/** @typedef {{id:string,name:string,upstream:string,localPort:number,auth:string,activeCount:number,error?:string}} ServerInfo */
/** @typedef {{servers:ServerInfo[]}} ServerList */

const list = document.querySelector("#servers");
const message = document.querySelector("#message");

/** @param {string} name @param {{serverId:string,action:string}|undefined} input @returns {Promise<unknown>} */
async function request(name, input) {
	// Orca injects the typed `orca` frame global when it loads this HTML panel.
	// oxlint cannot link ambient frame globals into a standalone JavaScript file.
	// oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-member-access
	return await orca.plugin.request(name, input);
}

/** @param {unknown} value @returns {value is ServerList} */
function isServerList(value) {
	return isRecord(value) && Array.isArray(value["servers"]) && value["servers"].every(isServer);
}

/** @param {unknown} value @returns {value is ServerInfo} */
function isServer(value) {
	return (
		isRecord(value) &&
		typeof value["id"] === "string" &&
		typeof value["name"] === "string" &&
		typeof value["upstream"] === "string" &&
		typeof value["localPort"] === "number" &&
		typeof value["auth"] === "string" &&
		typeof value["activeCount"] === "number" &&
		(value["error"] === undefined || typeof value["error"] === "string")
	);
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}

async function refresh() {
	if (list == null || message == null) return;
	message.textContent = "";
	try {
		const response = await request("servers.list", undefined);
		if (!isServerList(response)) throw new Error("The server list response was malformed.");
		list.replaceChildren();
		if (response.servers.length === 0) {
			message.textContent =
				"No valid servers are configured. Add servers in Settings → Plugins → Cloudflare Access Multi-server (Development) → Servers (JSON).";
			return;
		}
		for (const server of response.servers) {
			const card = document.createElement("article");
			const title = document.createElement("h2");
			title.textContent = `${server.name} (${server.id})`;
			const state = document.createElement("p");
			state.textContent =
				server.error !== undefined
					? `Error: ${server.error}`
					: `${server.auth}; ${server.activeCount} connection(s) relaying`;
			const endpoint = document.createElement("p");
			endpoint.textContent =
				server.upstream.length > 0
					? `${server.upstream} → ws://127.0.0.1:${server.localPort}`
					: "Session initialization failed";
			const actions = document.createElement("div");
			actions.className = "actions";
			/** @type {[string,string][]} */
			const actionsList = [
				["signIn", "Sign in"],
				["signOut", "Sign out"],
				["status", "Refresh status"],
				["retry", "Retry connection"],
			];
			for (const [action, label] of actionsList) {
				const button = document.createElement("button");
				button.textContent = label;
				button.addEventListener("click", () => {
					void performAction(button, server, action);
				});
				actions.append(button);
			}
			card.append(title, state, endpoint, actions);
			list.append(card);
		}
	} catch (error) {
		message.textContent = errorMessage(error);
	}
}

/** @param {HTMLButtonElement} button @param {ServerInfo} server @param {string} action */
async function performAction(button, server, action) {
	button.disabled = true;
	try {
		const output = await request("servers.action", { serverId: server.id, action });
		message.textContent =
			isRecord(output) && typeof output["message"] === "string"
				? output["message"]
				: "Action completed.";
		await refresh();
	} catch (error) {
		message.textContent = errorMessage(error);
	} finally {
		button.disabled = false;
	}
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

void refresh();
