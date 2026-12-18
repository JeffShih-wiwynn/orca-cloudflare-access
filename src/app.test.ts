import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { App } from "./app";
import type { AppPorts } from "./app";
import type { Fetch } from "./oauth";
import type { StatusBarView } from "./status";

const UPSTREAM = "https://orca.example.com";
const TEAM = "https://team.cloudflareaccess.com";

describe("App", () => {
	const apps: App[] = [];

	afterEach(async () => {
		for (const app of apps.splice(0)) {
			await app.stop();
		}
	});

	it("サーバーが未設定なら接続数はゼロで、ログインを拒否する", async () => {
		const { app, statusBar } = await setup(apps, { settings: { localPort: 1, callbackPort: 2 } });

		expect(statusBar.at(-1)).toMatchObject({
			text: "0 servers connected",
			tone: "neutral",
			tooltip: "No servers configured",
		});
		await expect(app.signIn()).rejects.toThrow("No servers are configured");
	});

	it("ブラウザーでのログインを経て待機中になり、再ログインでは登録済みのクライアントを使い回す", async () => {
		const cloudflare = fakeCloudflare();
		const { app, statusBar, secrets, opened } = await setup(apps, { fetch: cloudflare.fetch });
		expect(app.status).toEqual({ kind: "signed-out" });

		await expect(app.signIn()).resolves.toBe("Opened the browser to sign in to Cloudflare Access.");
		await vi.waitFor(() => expect(app.status).toEqual({ kind: "idle" }));
		await app.signIn();
		await vi.waitFor(() => expect(cloudflare.tokenRequests).toBe(2));

		expect(cloudflare.registrations).toBe(1);
		expect(cloudflare.codes).toEqual(["code-1", "code-1"]);
		expect(opened).toHaveLength(2);
		expect(opened[0]?.searchParams.get("resource")).toBe(UPSTREAM);
		expect(statusBar.at(-1)).toMatchObject({
			text: "0 servers connected",
			tooltip: "Waiting for Orca: Default server",
		});
		expect(JSON.parse(secrets.get("credentials") ?? "")).toMatchObject({
			upstreamUrl: UPSTREAM,
			clientId: "client-1",
			refreshToken: "oauth:r",
		});
	});

	it("ログアウトすると資格情報を消して未ログインに戻る", async () => {
		const cloudflare = fakeCloudflare();
		const { app, secrets } = await setup(apps, { fetch: cloudflare.fetch });
		await app.signIn();
		await vi.waitFor(() => expect(app.status).toEqual({ kind: "idle" }));

		await app.signOut();

		expect(app.status).toEqual({ kind: "signed-out" });
		expect(secrets.has("credentials")).toBe(false);
	});

	it("ブラウザーを開けなければログインを失敗にし、コールバックのポートを解放する", async () => {
		const cloudflare = fakeCloudflare();
		const { app } = await setup(apps, {
			fetch: cloudflare.fetch,
			openBrowser: async () => {
				throw new Error("No browser.");
			},
		});

		await expect(app.signIn()).rejects.toThrow("No browser.");
		await expect(app.signIn()).rejects.toThrow("No browser.");
	});

	it("ログインを始められなければ理由を通知する", async () => {
		const { app, notifications } = await setup(apps, {
			fetch: async () => new Response(null, { status: 302 }),
		});

		await expect(app.signIn()).rejects.toThrow("Turn on Managed OAuth");

		expect(notifications).toEqual([
			{
				title: "Cloudflare Access sign-in failed",
				body: expect.stringContaining("Turn on Managed OAuth"),
			},
		]);
	});

	it("プロキシのポートが使用中ならエラーを表示する", async () => {
		const blocker = createServer();
		blocker.listen(0, "127.0.0.1");
		await once(blocker, "listening");
		const address = blocker.address();
		if (address == null || typeof address === "string") {
			throw new Error("Blocker has no TCP address.");
		}

		const { app } = await setup(apps, {
			settings: { upstreamUrl: UPSTREAM, localPort: address.port, callbackPort: await freePort() },
		});

		expect(app.status).toMatchObject({
			kind: "error",
			message: expect.stringContaining("the port is in use"),
		});
		blocker.close();
	});

	it("adds and removes servers by ID without interrupting an unaffected proxy", async () => {
		const serverA = {
			id: "server-a",
			name: "Server A",
			upstreamUrl: UPSTREAM,
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const serverB = {
			id: "server-b",
			name: "Server B",
			upstreamUrl: "https://server-b.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const { app, updateSettings } = await setup(apps, {
			settings: { serversJson: JSON.stringify([serverA]) },
		});
		const socket = createConnection({ host: "127.0.0.1", port: serverA.localPort });
		await once(socket, "connect");
		const renamedServerA = { ...serverA, name: "Server A edited" };
		updateSettings({ serversJson: JSON.stringify([renamedServerA, serverB]) });
		await app.reload();
		expect(socket.destroyed).toBe(false);
		expect(app.showServerStatus("server-a")).toContain("Server A edited");
		await expect(fetch(`http://127.0.0.1:${serverB.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
		updateSettings({ serversJson: JSON.stringify([renamedServerA]) });
		await app.reload();
		expect(socket.destroyed).toBe(false);
		socket.destroy();
		await expect(fetch(`http://127.0.0.1:${serverA.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
	});

	it("editing one server restarts only its proxy and invalidates its old-origin credentials", async () => {
		const serverA = {
			id: "server-a",
			name: "Server A",
			upstreamUrl: UPSTREAM,
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const oldServerB = {
			id: "server-b",
			name: "Server B",
			upstreamUrl: "https://old-server-b.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const { app, updateSettings, secrets } = await setup(apps, {
			settings: { serversJson: JSON.stringify([serverA, oldServerB]) },
			initialSecrets: {
				"credentials:server-b": JSON.stringify({
					upstreamUrl: oldServerB.upstreamUrl,
					clientId: "old",
					redirectUri: `http://127.0.0.1:${oldServerB.callbackPort}/callback`,
					refreshToken: "secret-old",
				}),
			},
		});
		const socket = createConnection({ host: "127.0.0.1", port: serverA.localPort });
		await once(socket, "connect");
		const edited = {
			...oldServerB,
			upstreamUrl: "https://new-server-b.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		updateSettings({ serversJson: JSON.stringify([serverA, edited]) });
		await app.reload();
		expect(socket.destroyed).toBe(false);
		expect(app.showServerStatus("server-b")).toContain("signed-out");
		expect(secrets.get("credentials:server-b")).toContain("old-server-b.example.com");
		await expect(fetch(`http://127.0.0.1:${edited.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
		socket.destroy();
	});

	it("rejects invalid edits without stopping an existing server", async () => {
		const serverA = {
			id: "server-a",
			name: "Server A",
			upstreamUrl: UPSTREAM,
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const { app, updateSettings } = await setup(apps, {
			settings: { serversJson: JSON.stringify([serverA]) },
		});
		const socket = createConnection({ host: "127.0.0.1", port: serverA.localPort });
		await once(socket, "connect");
		updateSettings({
			serversJson: JSON.stringify([
				serverA,
				{ ...serverA, id: "duplicate", localPort: serverA.callbackPort, callbackPort: await freePort() },
			]),
		});
		await app.reload();
		expect(app.status).toMatchObject({ kind: "error", message: expect.stringContaining("Port") });
		expect(socket.destroyed).toBe(false);
		socket.destroy();
		await expect(fetch(`http://127.0.0.1:${serverA.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
	});

	it("isolates a bind failure to one server while starting the others", async () => {
		const blocker = createServer();
		blocker.listen(0, "127.0.0.1");
		await once(blocker, "listening");
		const address = blocker.address();
		if (address == null || typeof address === "string") throw new Error("No blocker address.");
		const bad = {
			id: "bad",
			upstreamUrl: "https://bad.example.com",
			localPort: address.port,
			callbackPort: await freePort(),
		};
		const good = {
			id: "good",
			upstreamUrl: "https://good.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const { app } = await setup(apps, { settings: { serversJson: JSON.stringify([bad, good]) } });
		expect(app.showServerStatus("bad")).toContain("the port is in use");
		await expect(fetch(`http://127.0.0.1:${good.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
		await new Promise<void>((resolve) => {
			blocker.close(() => resolve());
		});
		await app.retryServer("bad");
		await expect(fetch(`http://127.0.0.1:${bad.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
	});

	it("keeps other servers running when one server's saved credentials are malformed", async () => {
		const bad = {
			id: "bad",
			upstreamUrl: "https://bad.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const good = {
			id: "good",
			upstreamUrl: "https://good.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const { app } = await setup(apps, {
			settings: { serversJson: JSON.stringify([bad, good]) },
			initialSecrets: { "credentials:bad": "{" },
		});
		expect(app.showServerStatus("bad")).toContain("error");
		await expect(fetch(`http://127.0.0.1:${good.localPort}`)).resolves.toMatchObject({
			status: 404,
		});
	});

	it("keeps one server authenticated when another server's OAuth discovery fails", async () => {
		const good = {
			id: "good",
			name: "Good",
			upstreamUrl: "https://good.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const bad = {
			id: "bad",
			name: "Bad",
			upstreamUrl: "https://bad.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const cloudflare = fakeMultiCloudflare([good.upstreamUrl, bad.upstreamUrl], bad.upstreamUrl);
		const { app } = await setup(apps, {
			settings: { serversJson: JSON.stringify([good, bad]) },
			fetch: cloudflare.fetch,
		});
		await expect(app.signIn("good")).resolves.toContain("Good");
		await vi.waitFor(() => expect(app.showServerStatus("good")).toContain("signed-in"));
		await expect(app.signIn("bad")).rejects.toThrow("got 503");
		expect(app.showServerStatus("good")).toContain("signed-in");
		expect(app.showServerStatus("bad")).toContain("signed-out");
	});

	it("logs a sanitized, server-specific network cause when only Server B discovery fails", async () => {
		const good = {
			id: "server-a",
			name: "Server A",
			upstreamUrl: "https://server-a.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const bad = {
			id: "server-b",
			name: "Server B",
			upstreamUrl: "https://server-b.example.com",
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const cloudflare = fakeMultiCloudflare(
			[good.upstreamUrl, bad.upstreamUrl],
			"https://unreachable.invalid",
		);
		const fetchWithServerBFailure: Fetch = async (input, init) => {
			if (requestUrl(input).startsWith(`${bad.upstreamUrl}/`)) {
				const cause = Object.assign(new Error("connect EHOSTUNREACH"), {
					code: "EHOSTUNREACH",
					syscall: "connect",
					hostname: "server-b.example.com",
				});
				throw Object.assign(new TypeError("fetch failed"), { cause });
			}
			return await cloudflare.fetch(input, init);
		};
		const { app, logs } = await setup(apps, {
			settings: { serversJson: JSON.stringify([good, bad]) },
			fetch: fetchWithServerBFailure,
		});

		await expect(app.signIn("server-a")).resolves.toContain("Server A");
		await vi.waitFor(() => expect(app.showServerStatus("server-a")).toContain("signed-in"));
		await expect(app.signIn("server-b")).rejects.toThrow("Could not reach");

		expect(app.showServerStatus("server-a")).toContain("signed-in");
		expect(logs.join("\n")).toContain("Server B [server-b] OAuth resource challenge failure");
		expect(logs.join("\n")).toContain("code=EHOSTUNREACH");
		expect(logs.join("\n")).toContain("hostname=server-b.example.com");
		expect(logs.join("\n")).not.toContain("access-");
		expect(logs.join("\n")).not.toContain("refresh-");
	});

	it("migrates only an exact legacy match and does not reuse it after an origin change", async () => {
		const legacy = {
			upstreamUrl: UPSTREAM,
			localPort: await freePort(),
			callbackPort: await freePort(),
		};
		const server = { id: "server-a", name: "Server A", ...legacy };
		const credentials = JSON.stringify({
			upstreamUrl: UPSTREAM,
			clientId: "legacy-client",
			redirectUri: `http://127.0.0.1:${legacy.callbackPort}/callback`,
			refreshToken: "legacy-refresh",
		});
		const { app, secrets, updateSettings } = await setup(apps, {
			settings: { ...legacy, serversJson: JSON.stringify([server]) },
			initialSecrets: { credentials },
		});
		expect(app.showServerStatus("server-a")).toContain("signed-in");
		expect(secrets.get("credentials:server-a")).toBe(credentials);
		expect(secrets.get("credentials")).toBe(credentials);
		updateSettings({
			serversJson: JSON.stringify([{ ...server, upstreamUrl: "https://changed.example.com" }]),
		});
		await app.reload();
		expect(app.showServerStatus("server-a")).toContain("signed-out");
	});
});

async function setup(
	apps: App[],
	overrides: {
		settings?: Record<string, unknown>;
		fetch?: Fetch;
		openBrowser?: AppPorts["openBrowser"];
		initialSecrets?: Record<string, string>;
	},
) {
	const statusBar: StatusBarView[] = [];
	const secrets = new Map<string, string>(Object.entries(overrides.initialSecrets ?? {}));
	const opened: URL[] = [];
	const notifications: { title: string; body: string }[] = [];
	const logs: string[] = [];
	let settings = overrides.settings ?? {
		upstreamUrl: UPSTREAM,
		localPort: await freePort(),
		callbackPort: await freePort(),
	};
	const app = new App({
		readSettings: async () => settings,
		secrets: {
			get: async (key) => secrets.get(key) ?? null,
			set: async (key, value) => {
				secrets.set(key, value);
			},
			delete: async (key) => {
				secrets.delete(key);
			},
		},
		updateStatusBar: async (view) => {
			statusBar.push(view);
		},
		notify: async (title, body) => {
			notifications.push({ title, body });
		},
		log: (message) => logs.push(message),
		fetch:
			overrides.fetch ??
			(async () => {
				throw new Error("Unexpected fetch.");
			}),
		openBrowser:
			overrides.openBrowser ??
			(async (url) => {
				opened.push(url);
				// IdP でのログインを済ませたブラウザーの代わりに、コールバックへリダイレクトする
				const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
				redirect.searchParams.set("code", "code-1");
				redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
				void fetch(redirect).catch(() => undefined);
			}),
		randomBytes,
		now: Date.now,
	});
	apps.push(app);
	await app.reload();

	return {
		app,
		statusBar,
		secrets,
		opened,
		notifications,
		logs,
		updateSettings: (value: Record<string, unknown>) => {
			settings = value;
		},
	};
}

function fakeCloudflare() {
	const codes: (string | null)[] = [];
	const state = { registrations: 0, tokenRequests: 0, codes };
	const fetch: Fetch = async (input, init) => {
		const url = requestUrl(input);
		switch (url) {
			case `${UPSTREAM}/`:
				return new Response(null, {
					status: 401,
					headers: {
						"www-authenticate": `Bearer resource_metadata="${UPSTREAM}/.well-known/cloudflare-access-protected-resource/"`,
					},
				});
			case `${UPSTREAM}/.well-known/cloudflare-access-protected-resource/`:
				return Response.json({ authorization_servers: [TEAM] });
			case `${TEAM}/.well-known/oauth-authorization-server`:
				return Response.json({
					authorization_endpoint: `${TEAM}/cdn-cgi/access/oauth/authorization`,
					token_endpoint: `${TEAM}/cdn-cgi/access/oauth/token`,
					registration_endpoint: `${TEAM}/cdn-cgi/access/oauth/registration`,
					code_challenge_methods_supported: ["S256"],
					token_endpoint_auth_methods_supported: ["none"],
				});
			case `${TEAM}/cdn-cgi/access/oauth/registration`:
				state.registrations += 1;
				return Response.json({ client_id: "client-1" }, { status: 201 });
			case `${TEAM}/cdn-cgi/access/oauth/token`: {
				state.tokenRequests += 1;
				state.codes.push(new URLSearchParams(bodyText(init)).get("code"));
				return Response.json({
					access_token: "oauth:a",
					token_type: "bearer",
					expires_in: 900,
					refresh_token: "oauth:r",
				});
			}
			default:
				throw new Error(`Unexpected request to ${url}.`);
		}
	};

	return {
		fetch,
		get registrations() {
			return state.registrations;
		},
		get tokenRequests() {
			return state.tokenRequests;
		},
		codes: state.codes,
	};
}

function fakeMultiCloudflare(upstreams: string[], failingUpstream: string) {
	const origins = new Set(upstreams.map((value) => new URL(value).origin));
	let registrations = 0;
	let tokenRequests = 0;
	const fetch: Fetch = async (input, init) => {
		const url = requestUrl(input);
		const parsed = new URL(url);
		if (origins.has(parsed.origin) && parsed.pathname === "/") {
			if (parsed.origin === new URL(failingUpstream).origin)
				return new Response(null, { status: 503 });
			return new Response(null, {
				status: 401,
				headers: {
					"www-authenticate": `Bearer resource_metadata="${parsed.origin}/.well-known/cloudflare-access-protected-resource/"`,
				},
			});
		}
		if (
			origins.has(parsed.origin) &&
			parsed.pathname === "/.well-known/cloudflare-access-protected-resource/"
		) {
			return Response.json({ authorization_servers: [TEAM] });
		}
		if (url === `${TEAM}/.well-known/oauth-authorization-server`)
			return Response.json({
				authorization_endpoint: `${TEAM}/cdn-cgi/access/oauth/authorization`,
				token_endpoint: `${TEAM}/cdn-cgi/access/oauth/token`,
				registration_endpoint: `${TEAM}/cdn-cgi/access/oauth/registration`,
				code_challenge_methods_supported: ["S256"],
				token_endpoint_auth_methods_supported: ["none"],
			});
		if (url === `${TEAM}/cdn-cgi/access/oauth/registration`) {
			registrations++;
			return Response.json({ client_id: `client-${registrations}` }, { status: 201 });
		}
		if (url === `${TEAM}/cdn-cgi/access/oauth/token`) {
			tokenRequests++;
			return Response.json({
				access_token: `access-${tokenRequests}`,
				token_type: "bearer",
				expires_in: 900,
				refresh_token: `refresh-${tokenRequests}`,
			});
		}
		throw new Error(`Unexpected request to ${url} (${bodyText(init)}).`);
	};
	return { fetch };
}

async function freePort(): Promise<number> {
	const server = createServer();
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	server.close();
	if (address == null || typeof address === "string") {
		throw new Error("Server has no TCP address.");
	}

	return address.port;
}

function requestUrl(input: Parameters<Fetch>[0]): string {
	if (input instanceof URL) {
		return input.href;
	}

	return typeof input === "string" ? input : input.url;
}

function bodyText(init: RequestInit | undefined): string {
	const body = init?.body;
	if (typeof body === "string") {
		return body;
	}
	if (body instanceof URLSearchParams) {
		return body.toString();
	}
	throw new Error("Unexpected request body.");
}
