import { createHash } from "node:crypto";

import { isRecord } from "./json";

export type ServerConfig = {
	id: string;
	name: string;
	upstreamUrl: URL;
	localPort: number;
	callbackPort: number;
};

export type Settings = { servers: ServerConfig[] };

export class SettingsError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SettingsError";
	}
}

export function hasNoServerSettings(raw: Record<string, unknown>): boolean {
	const upstream = raw["upstreamUrl"];
	return (
		(raw["serversJson"] === undefined || raw["serversJson"] === "") &&
		(upstream === undefined || (typeof upstream === "string" && upstream.trim() === ""))
	);
}

/** Legacy scalar settings remain a single server with a stable reserved ID. */
export function parseSettings(raw: Record<string, unknown>): Settings {
	const rawServers = raw["serversJson"];
	let records: unknown[];
	if (rawServers === undefined || rawServers === "") {
		records = [
			{
				id: "legacy-default",
				name: "Default server",
				upstreamUrl: raw["upstreamUrl"],
				localPort: raw["localPort"],
				callbackPort: raw["callbackPort"],
			},
		];
	} else {
		if (typeof rawServers !== "string") {
			throw new SettingsError("serversJson must be a JSON array of server objects.");
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(rawServers);
		} catch (error) {
			throw new SettingsError("serversJson is not valid JSON.", { cause: error });
		}
		if (!Array.isArray(parsed)) {
			throw new SettingsError("serversJson must contain a JSON array.");
		}
		records = parsed;
	}

	const servers = records.map(parseServer);
	const ids = new Set<string>();
	const ports = new Map<number, string>();
	for (const server of servers) {
		if (ids.has(server.id)) throw new SettingsError(`Duplicate server ID: ${server.id}.`);
		ids.add(server.id);
		for (const [port, label] of [
			[server.localPort, "proxy"],
			[server.callbackPort, "callback"],
		] as const) {
			const previous = ports.get(port);
			if (previous !== undefined) {
				throw new SettingsError(
					`Port ${port} is assigned to both ${previous} and ${server.name} ${label}.`,
				);
			}
			ports.set(port, `${server.name} ${label}`);
		}
	}
	return { servers };
}

function parseServer(value: unknown): ServerConfig {
	if (!isRecord(value)) {
		throw new SettingsError("Each serversJson entry must be an object.");
	}
	const record = value;
	const id = record["id"];
	if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(id)) {
		throw new SettingsError(
			"Server IDs must be 1–64 characters: letters, digits, dot, underscore, or hyphen; first character must be alphanumeric.",
		);
	}
	const nameValue = record["name"];
	const name = typeof nameValue === "string" && nameValue.trim() ? nameValue.trim() : id;
	const upstreamValue = record["upstreamUrl"];
	if (typeof upstreamValue !== "string" || upstreamValue.trim() === "") {
		throw new SettingsError(
			id === "legacy-default"
				? "Set Upstream URL in the Cloudflare Access Servers panel."
				: `Set upstreamUrl for server ${id}.`,
		);
	}
	let upstreamUrl: URL;
	try {
		upstreamUrl = new URL(upstreamValue.trim());
	} catch (error) {
		throw new SettingsError(`Upstream URL for ${id} is not a URL.`, { cause: error });
	}
	if (
		upstreamUrl.protocol !== "https:" ||
		upstreamUrl.pathname !== "/" ||
		upstreamUrl.search ||
		upstreamUrl.hash ||
		upstreamUrl.username ||
		upstreamUrl.password
	) {
		throw new SettingsError(
			`Upstream URL for ${id} must be an HTTPS origin such as https://orca.example.com.`,
		);
	}
	return {
		id,
		name,
		upstreamUrl,
		localPort: parsePort(record["localPort"], id, "Local proxy"),
		callbackPort: parsePort(record["callbackPort"], id, "OAuth callback"),
	};
}

function parsePort(value: unknown, id: string, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65_535) {
		throw new SettingsError(`${label} port for ${id} must be an integer from 1 to 65535.`);
	}
	return value;
}

/** Shares the runtime parser with the panel and serializes saves from multiple open panels. */
export function createSettingsEditor(
	readSettings: () => Promise<Record<string, unknown>>,
	writeServersJson: (json: string) => Promise<void>,
) {
	const readConfig = async () => {
		const raw = await readSettings();
		const snapshot = JSON.stringify([
			raw["serversJson"],
			raw["upstreamUrl"],
			raw["localPort"],
			raw["callbackPort"],
		]);
		const version = createHash("sha256").update(snapshot).digest("hex");
		return { raw, version };
	};
	const read = async () => {
		const { raw, version } = await readConfig();
		const servers = hasNoServerSettings(raw) ? [] : parseSettings(raw).servers;
		return {
			version,
			servers: servers.map((server) => ({ ...server, upstreamUrl: server.upstreamUrl.origin })),
		};
	};
	let saving: Promise<unknown> = Promise.resolve();
	const save = (input: unknown) => {
		if (!isRecord(input) || !Array.isArray(input["servers"])) {
			throw new Error("Expected a list of servers.");
		}
		const json = JSON.stringify(input["servers"]);
		const { servers } = parseSettings({ serversJson: json });
		const normalized = JSON.stringify(
			servers.map((server) => ({ ...server, upstreamUrl: server.upstreamUrl.origin })),
			null,
			2,
		);
		const pending = saving.then(async () => {
			const { version } = await readConfig();
			if (version !== input["version"]) {
				throw new Error("Settings changed elsewhere. Reload saved settings before trying again.");
			}
			await writeServersJson(normalized);
			return null;
		});
		saving = pending.catch(() => {});
		return pending;
	};
	return { read, save };
}
