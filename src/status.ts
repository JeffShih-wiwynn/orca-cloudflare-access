import type { HostParams } from "orca/host";

import type { AuthState } from "./token-store";

export type Status =
	| { kind: "error"; message: string }
	| { kind: "signed-out" }
	| { kind: "reauth-required" }
	| { kind: "relaying"; count: number }
	| { kind: "idle" };

export type StatusBarView = Omit<HostParams<"statusBar.update">, "id">;

export function deriveStatus({
	error,
	auth,
	activeCount,
}: {
	error: string | undefined;
	auth: AuthState;
	activeCount: number;
}): Status {
	if (error !== undefined) {
		return { kind: "error", message: error };
	}

	switch (auth) {
		case "signed-out":
			return { kind: "signed-out" };
		case "reauth-required":
			return { kind: "reauth-required" };
		case "signed-in":
			return activeCount > 0 ? { kind: "relaying", count: activeCount } : { kind: "idle" };
		default: {
			const unknown: never = auth;
			throw new Error(`Unknown auth state: ${String(unknown)}.`);
		}
	}
}

type ServerStatus = {
	name: string;
	auth: string;
	activeCount: number;
	error?: string;
};

export function toStatusBarView(servers: ServerStatus[], hasSettingsError: boolean): StatusBarView {
	const connected = servers.filter((server) => server.activeCount > 0).map((server) => server.name);
	const proxyErrors = servers
		.filter((server) => server.error !== undefined)
		.map((server) => server.name);
	const signedOut = servers
		.filter((server) => server.error === undefined && server.auth === "signed-out")
		.map((server) => server.name);
	const expired = servers
		.filter((server) => server.error === undefined && server.auth === "reauth-required")
		.map((server) => server.name);
	const waiting = servers
		.filter(
			(server) =>
				server.error === undefined && server.auth === "signed-in" && server.activeCount === 0,
		)
		.map((server) => server.name);

	const tooltip: string[] = [];
	if (connected.length > 0) tooltip.push(`Connected: ${connected.join(", ")}`);
	if (hasSettingsError) tooltip.push("Check server settings");
	appendNames(tooltip, "Proxy error", proxyErrors);
	appendNames(tooltip, "Sign-in needed", signedOut);
	appendNames(tooltip, "Sign in again", expired);
	appendNames(tooltip, "Waiting for Orca", waiting);
	return {
		text: `${connected.length} ${connected.length === 1 ? "server" : "servers"} connected`,
		icon: "cloud",
		tone:
			hasSettingsError || proxyErrors.length > 0
				? "danger"
				: signedOut.length > 0 || expired.length > 0
					? "warning"
					: connected.length > 0
						? "success"
						: "neutral",
		tooltip: tooltip.join(" · ") || "No servers configured",
	};
}

function appendNames(tooltip: string[], label: string, names: string[]): void {
	if (names.length === 0) return;
	const shown = names
		.slice(0, 3)
		.map((name) => (name.length > 24 ? `${name.slice(0, 23)}…` : name));
	if (names.length > shown.length) shown.push(`and ${names.length - shown.length} more`);
	tooltip.push(`${label}: ${shown.join(", ")}`);
}
