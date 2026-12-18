import type { OpenBrowser } from "./browser";
import { callbackRedirectUri, startCallbackServer } from "./callback-server";
import { formatNetworkFailure } from "./network-diagnostics";
import {
	buildAuthorizationUrl,
	createPkce,
	createState,
	discoverAuthorizationServer,
	exchangeAuthorizationCode,
	refreshAccessToken,
	registerClient,
} from "./oauth";
import type { AuthorizationServer, Fetch, RandomBytes } from "./oauth";
import { startProxy } from "./proxy";
import type { Proxy } from "./proxy";
import { parseSettings } from "./settings";
import type { ServerConfig } from "./settings";
import { deriveStatus, describeStatus, needsSignIn, toStatusBarView } from "./status";
import type { Status, StatusBarView } from "./status";
import { TokenStore } from "./token-store";
import type { RegisteredClient, SecretsPort } from "./token-store";

export type AppPorts = {
	readSettings: () => Promise<Record<string, unknown>>;
	secrets: SecretsPort;
	updateStatusBar: (view: StatusBarView) => Promise<void>;
	notify: (title: string, body: string) => Promise<void>;
	log: (message: string) => void;
	fetch: Fetch;
	openBrowser: OpenBrowser;
	randomBytes: RandomBytes;
	now: () => number;
};
type SignIn = { controller: AbortController; done: Promise<void> };
type Session = {
	settings: ServerConfig;
	tokens: TokenStore;
	proxy?: Proxy;
	proxyError?: string;
	authorizationServer?: Promise<AuthorizationServer>;
	signIn?: SignIn;
	activeCount: number;
};
class AppError extends Error {}
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;

export class App {
	readonly #ports: AppPorts;
	readonly #sessions = new Map<string, Session>();
	readonly #sessionErrors = new Map<string, { name: string; message: string }>();
	readonly #configs = new Map<string, ServerConfig>();
	#setupError: string | undefined;
	#reloading: Promise<void> = Promise.resolve();
	#shownStatus: Status | undefined;
	constructor(ports: AppPorts) {
		this.#ports = ports;
	}
	async reload(): Promise<void> {
		this.#reloading = this.#reloading.then(async () => await this.#reload());
		await this.#reloading;
	}
	async stop(): Promise<void> {
		await this.#reloading;
		for (const id of this.#sessions.keys()) await this.#stopSession(id);
	}
	get status(): Status {
		if (this.#setupError !== undefined) return { kind: "error", message: this.#setupError };
		const sessions = [...this.#sessions.values()];
		const startupError = this.#sessionErrors.values().next().value;
		if (startupError !== undefined)
			return { kind: "error", message: `${startupError.name}: ${startupError.message}` };
		const failed = sessions.find((s) => s.proxyError !== undefined);
		if (failed !== undefined)
			return {
				kind: "error",
				message: `${failed.settings.name}: ${failed.proxyError ?? "Proxy startup failed."}`,
			};
		if (sessions.some((s) => s.tokens.authState === "reauth-required"))
			return { kind: "reauth-required" };
		if (sessions.length === 0 || sessions.some((s) => s.tokens.authState === "signed-out"))
			return { kind: "signed-out" };
		return deriveStatus({
			error: undefined,
			auth: "signed-in",
			activeCount: sessions.reduce((n, s) => n + s.activeCount, 0),
		});
	}
	async signIn(serverId?: string): Promise<string> {
		const session = this.#select(serverId);
		await this.#cancelSignIn(session);
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
		const { promise: done, resolve: finish } = Promise.withResolvers<void>();
		session.signIn = { controller, done };
		try {
			const { completion } = await this.#beginSignIn(session, signal);
			completion.then(finish, (error: unknown) => {
				this.#reportSignInFailure(error, controller.signal, session);
				finish();
			});
		} catch (error) {
			this.#reportSignInFailure(error, controller.signal, session);
			finish();
			throw error;
		}
		return session.settings.id === "legacy-default"
			? "Opened the browser to sign in to Cloudflare Access."
			: `Opened the browser to sign in to Cloudflare Access for ${session.settings.name}.`;
	}
	async signOut(serverId?: string): Promise<string> {
		const session = this.#select(serverId);
		await this.#cancelSignIn(session);
		await session.tokens.signOut();
		this.#render();
		return `Signed out of ${session.settings.name}.`;
	}
	describe(): string {
		const lines = [describeStatus(this.status)];
		for (const s of this.#sessions.values())
			lines.push(
				`${s.settings.name} [${s.settings.id}]: ${s.tokens.authState}${s.proxyError !== undefined ? `; error: ${s.proxyError}` : `; ${s.activeCount} relaying`}`,
				`Upstream: ${s.settings.upstreamUrl.origin}`,
				`Local proxy: ws://127.0.0.1:${s.settings.localPort}`,
			);
		for (const [id, failure] of this.#sessionErrors)
			lines.push(`${failure.name} [${id}]: error: ${failure.message}`);
		return lines.join("\n");
	}
	showServerStatus(serverId: string): string {
		const failure = this.#sessionErrors.get(serverId);
		if (failure !== undefined) return `${failure.name} [${serverId}]: error: ${failure.message}`;
		const s = this.#select(serverId);
		return `${s.settings.name} [${serverId}]: ${s.proxyError !== undefined ? `error: ${s.proxyError}` : s.tokens.authState}; ${s.activeCount} relaying\nUpstream: ${s.settings.upstreamUrl.origin}\nLocal proxy: ws://127.0.0.1:${s.settings.localPort}`;
	}
	async retryServer(serverId: string): Promise<string> {
		const config = this.#configs.get(serverId);
		if (config === undefined) throw new AppError(`No server is configured with ID ${serverId}.`);
		await this.#stopSession(serverId);
		this.#sessionErrors.delete(serverId);
		try {
			this.#sessions.set(serverId, await this.#openSession(config, false));
		} catch (error) {
			this.#sessionErrors.set(serverId, { name: config.name, message: errorMessage(error) });
		}
		this.#render();
		return this.showServerStatus(serverId);
	}
	listServers(): {
		servers: {
			id: string;
			name: string;
			upstream: string;
			localPort: number;
			auth: string;
			activeCount: number;
			error?: string;
		}[];
	} {
		const active = [...this.#sessions.values()].map((s) => {
			const server: {
				id: string;
				name: string;
				upstream: string;
				localPort: number;
				auth: string;
				activeCount: number;
				error?: string;
			} = {
				id: s.settings.id,
				name: s.settings.name,
				upstream: s.settings.upstreamUrl.origin,
				localPort: s.settings.localPort,
				auth: s.tokens.authState,
				activeCount: s.activeCount,
			};
			if (s.proxyError !== undefined) server.error = s.proxyError;
			return server;
		});
		return {
			servers: [
				...active,
				...[...this.#sessionErrors].map(([id, e]) => ({
					id,
					name: e.name,
					upstream: "",
					localPort: 0,
					auth: "error",
					activeCount: 0,
					error: e.message,
				})),
			],
		};
	}
	async runStatusBarAction(): Promise<string> {
		return this.#sessions.size === 1 && needsSignIn(this.status)
			? await this.signIn()
			: this.describe();
	}
	async #reload(): Promise<void> {
		try {
			const raw = await this.#ports.readSettings();
			const parsed = parseSettings(raw);
			this.#setupError = undefined;
			const wanted = new Map(parsed.servers.map((s) => [s.id, s]));
			this.#configs.clear();
			for (const config of parsed.servers) this.#configs.set(config.id, config);
			for (const id of this.#sessionErrors.keys())
				if (!wanted.has(id)) this.#sessionErrors.delete(id);
			let legacyMatchId: string | undefined;
			if (
				typeof raw["upstreamUrl"] === "string" &&
				typeof raw["localPort"] === "number" &&
				typeof raw["callbackPort"] === "number"
			) {
				try {
					const oldOrigin = new URL(raw["upstreamUrl"]).origin;
					const matches = parsed.servers.filter(
						(s) =>
							s.upstreamUrl.origin === oldOrigin &&
							s.localPort === raw["localPort"] &&
							s.callbackPort === raw["callbackPort"],
					);
					if (matches.length === 1 && matches[0]?.id !== "legacy-default")
						legacyMatchId = matches[0]?.id;
				} catch {
					// Malformed unused legacy values must not invalidate a valid serversJson list.
				}
			}
			for (const [id, current] of this.#sessions)
				if (!wanted.has(id) || !sameRuntimeConfig(current.settings, wanted.get(id)!))
					await this.#stopSession(id);
			for (const config of parsed.servers) {
				const current = this.#sessions.get(config.id);
				if (current !== undefined && sameRuntimeConfig(current.settings, config))
					current.settings = config;
			}
			for (const config of parsed.servers) {
				if (this.#sessions.has(config.id)) continue;
				try {
					this.#sessions.set(
						config.id,
						await this.#openSession(config, config.id === legacyMatchId),
					);
					this.#sessionErrors.delete(config.id);
				} catch (error) {
					const message = errorMessage(error);
					this.#sessionErrors.set(config.id, { name: config.name, message });
					this.#ports.log(`${config.name}: could not initialize server session: ${message}`);
				}
			}
		} catch (error) {
			this.#setupError = errorMessage(error);
			this.#ports.log(`Configuration rejected; active sessions kept: ${this.#setupError}`);
		}
		this.#render();
	}
	async #openSession(settings: ServerConfig, migrateLegacy: boolean): Promise<Session> {
		let session: Session | undefined;
		const tokens = await TokenStore.load({
			upstreamUrl: settings.upstreamUrl,
			serverId: settings.id,
			migrateLegacy,
			secrets: this.#ports.secrets,
			now: this.#ports.now,
			onChange: () => this.#render(),
			refresh: async ({ clientId, refreshToken }) => {
				if (session === undefined) throw new AppError("Server session is not initialized.");
				return await refreshAccessToken({
					server: await this.#authorizationServer(session),
					clientId,
					refreshToken,
					fetch: this.#ports.fetch,
					diagnose: (stage, error) => {
						if (session !== undefined) this.#reportNetworkFailure(session, stage, error);
					},
				});
			},
		});
		const currentSession: Session = { settings, tokens, activeCount: 0 };
		session = currentSession;
		try {
			currentSession.proxy = await startProxy({
				port: settings.localPort,
				upstreamUrl: settings.upstreamUrl,
				getAccessToken: async () => await currentSession.tokens.getAccessToken(),
				onUpstreamUnauthorized: () => currentSession.tokens.invalidateAccessToken(),
				onActiveCountChange: (count) => {
					currentSession.activeCount = count;
					this.#render();
				},
				log: this.#ports.log,
			});
		} catch (error) {
			currentSession.proxyError = errorMessage(error);
			this.#ports.log(`${settings.name}: ${currentSession.proxyError}`);
		}
		return currentSession;
	}
	async #stopSession(id: string): Promise<void> {
		const session = this.#sessions.get(id);
		if (!session) return;
		await this.#cancelSignIn(session);
		this.#sessions.delete(id);
		await session.proxy?.close();
	}
	#select(id?: string): Session {
		if (id !== undefined) {
			const s = this.#sessions.get(id);
			if (s !== undefined) return s;
			const failure = this.#sessionErrors.get(id);
			if (failure !== undefined) throw new AppError(`${failure.name}: ${failure.message}`);
			throw new AppError(`No server is configured with ID ${id}.`);
		}
		if (this.#sessions.size === 1) {
			const session = this.#sessions.values().next().value;
			if (session !== undefined) return session;
		}
		if (this.#sessions.size === 0)
			throw new AppError(this.#setupError ?? "No servers are configured.");
		throw new AppError("Specify a server ID because multiple servers are configured.");
	}
	async #beginSignIn(
		session: Session,
		signal: AbortSignal,
	): Promise<{ completion: Promise<void> }> {
		const { settings, tokens } = session;
		const server = await this.#authorizationServer(session, signal);
		const client = await this.#registeredClient(session, server, signal);
		const pkce = createPkce(this.#ports.randomBytes);
		const state = createState(this.#ports.randomBytes);
		signal.throwIfAborted();
		const callback = await startCallbackServer({ port: settings.callbackPort, state, signal });
		try {
			await this.#ports.openBrowser(
				buildAuthorizationUrl({
					server,
					clientId: client.clientId,
					redirectUri: client.redirectUri,
					challenge: pkce.challenge,
					state,
					resource: settings.upstreamUrl,
				}),
			);
		} catch (error) {
			await callback.close();
			throw error;
		}
		const completion = (async () => {
			try {
				const code = await callback.code;
				const tokenSet = await exchangeAuthorizationCode({
					server,
					clientId: client.clientId,
					code,
					verifier: pkce.verifier,
					redirectUri: client.redirectUri,
					fetch: this.#ports.fetch,
					diagnose: (stage, error) => this.#reportNetworkFailure(session, stage, error),
					signal,
				});
				await tokens.completeSignIn({ client, tokens: tokenSet });
				this.#ports.log(`Signed in to ${settings.name}`);
			} finally {
				await callback.close();
			}
		})();
		return { completion };
	}
	async #registeredClient(
		session: Session,
		server: AuthorizationServer,
		signal?: AbortSignal,
	): Promise<RegisteredClient> {
		const redirectUri = callbackRedirectUri(session.settings.callbackPort);
		const registered = session.tokens.registeredClient;
		if (registered?.redirectUri === redirectUri) return registered;
		const clientId = await registerClient({
			server,
			redirectUri,
			resource: session.settings.upstreamUrl,
			fetch: this.#ports.fetch,
			diagnose: (stage, error) => this.#reportNetworkFailure(session, stage, error),
			signal,
		});
		return { clientId, redirectUri };
	}
	async #authorizationServer(session: Session, signal?: AbortSignal): Promise<AuthorizationServer> {
		session.authorizationServer ??= discoverAuthorizationServer({
			resource: session.settings.upstreamUrl,
			fetch: this.#ports.fetch,
			diagnose: (stage, error) => this.#reportNetworkFailure(session, stage, error),
			signal,
		});
		try {
			return await session.authorizationServer;
		} catch (error) {
			session.authorizationServer = undefined;
			throw error;
		}
	}
	async #cancelSignIn(session: Session): Promise<void> {
		const signIn = session.signIn;
		session.signIn = undefined;
		signIn?.controller.abort();
		await signIn?.done;
	}
	#reportSignInFailure(error: unknown, signal: AbortSignal, session: Session): void {
		this.#ports.log(`${session.settings.name} sign-in failed: ${errorMessage(error)}`);
		if (!signal.aborted)
			this.#notify(
				"Cloudflare Access sign-in failed",
				`${session.settings.name}: ${errorMessage(error)}`,
			);
	}
	#reportNetworkFailure(session: Session, stage: string, error: unknown): void {
		this.#ports.log(
			`${session.settings.name} [${session.settings.id}] OAuth ${stage} failure: ${formatNetworkFailure(error)}`,
		);
	}
	#render(): void {
		const status = this.status;
		if (
			this.#shownStatus !== undefined &&
			JSON.stringify(this.#shownStatus) === JSON.stringify(status)
		)
			return;
		const previous = this.#shownStatus;
		this.#shownStatus = status;
		if (status.kind === "reauth-required" && previous?.kind !== "reauth-required")
			this.#notify(
				"Cloudflare Access: sign in again",
				"A server session expired. Open the Cloudflare Access Servers panel to sign in again.",
			);
		this.#ports
			.updateStatusBar(toStatusBarView(status))
			.catch((e: unknown) => this.#ports.log(`Updating the status bar failed: ${errorMessage(e)}`));
	}
	#notify(title: string, body: string): void {
		this.#ports
			.notify(title, body)
			.catch((e: unknown) => this.#ports.log(`Showing a notification failed: ${errorMessage(e)}`));
	}
}
function sameRuntimeConfig(a: ServerConfig, b: ServerConfig): boolean {
	return (
		a.upstreamUrl.origin === b.upstreamUrl.origin &&
		a.localPort === b.localPort &&
		a.callbackPort === b.callbackPort
	);
}
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
