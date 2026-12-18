/** @typedef {{id:string,name:string,upstreamUrl:string,localPort:number,callbackPort:number}} ServerConfig */
/** @typedef {{id:string,name:string,upstream:string,localPort:number,auth:string,activeCount:number,error?:string}} ServerInfo */

const list = get("servers");
const editor = get("editor");
const statusView = get("status-view");
const settingsView = get("settings-view");
const fields = /** @type {HTMLFieldSetElement} */ (get("config-fields"));
const saveButton = /** @type {HTMLButtonElement} */ (get("save"));
const addButton = /** @type {HTMLButtonElement} */ (get("add"));
const refreshButton = /** @type {HTMLButtonElement} */ (get("refresh"));
/** @type {ServerConfig[]} */
let draft = [];
/** @type {Set<ServerConfig>} */
let savedServers = new Set();
let version = "";
let savedJson = "[]";
let configLoaded = false;
let configBusy = false;
let statusBusy = false;

/** @param {string} id */
function get(id) {
	const node = document.getElementById(id);
	if (node === null) throw new Error(`Missing panel element: ${id}`);
	return node;
}

/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} [label] @param {string} [className] */
function element(tag, label = "", className = "") {
	const node = document.createElement(tag);
	node.textContent = label;
	node.className = className;
	return node;
}

/** @param {string} label @param {() => void} handler @param {string} [className] */
function button(label, handler, className) {
	const node = element("button", label, className);
	node.type = "button";
	node.addEventListener("click", handler);
	return node;
}

/** @param {string} name @param {import("orca/host").JsonValue} [input] @returns {Promise<unknown>} */
async function request(name, input) {
	// Orca injects the frame global before loading the panel script.
	// oxlint-disable-next-line typescript/no-unsafe-call, typescript/no-unsafe-member-access
	return await orca.plugin.request(name, input);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
	return value != null && typeof value === "object" && !Array.isArray(value);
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

/** @param {unknown} value @returns {value is ServerConfig} */
function isConfig(value) {
	return (
		isRecord(value) &&
		typeof value["id"] === "string" &&
		typeof value["name"] === "string" &&
		typeof value["upstreamUrl"] === "string" &&
		typeof value["localPort"] === "number" &&
		typeof value["callbackPort"] === "number"
	);
}

/** @param {"status" | "config"} view @param {string} label @param {boolean} [error] */
function announce(view, label, error = false) {
	const message = get(`${view}-message`);
	message.classList.toggle("error", error);
	message.textContent = label;
}

/** @param {"status" | "config"} view @param {unknown} error */
function showError(view, error) {
	announce(view, error instanceof Error ? error.message : String(error), true);
}

/** @param {boolean} editing */
function selectView(editing) {
	get("status").hidden = editing;
	get("settings").hidden = !editing;
	const active = editing ? settingsView : statusView;
	active.setAttribute("aria-current", "page");
	(editing ? statusView : settingsView).removeAttribute("aria-current");
	if (editing) {
		if (!configLoaded) void loadConfig();
	} else {
		void refresh();
	}
}

async function readStatus() {
	const response = await request("servers.list");
	if (
		!isRecord(response) ||
		!Array.isArray(response["servers"]) ||
		!response["servers"].every(isServer)
	) {
		throw new Error("Could not read the server list.");
	}
	const servers = response["servers"];
	list.replaceChildren(...servers.map(renderStatus));
	if (servers.length === 0) {
		const empty = element("div", "", "empty");
		empty.append(element("p", "No servers are running. Open Settings to add or review servers."));
		list.append(empty);
	}
}

/** @param {ServerInfo} server */
function renderStatus(server) {
	const card = element("article");
	const heading = element("div", "", "card-heading");
	heading.append(element("h3", server.name));
	if (server.id !== server.name) heading.append(element("code", server.id, "server-id muted"));
	const states = element("div", "", "states");
	const signedIn = server.auth === "signed-in";
	if (signedIn) states.append(element("span", "Signed in", "badge good"));
	else if (server.auth === "reauth-required") {
		states.append(element("span", "Sign-in expired", "badge warning"));
	} else if (server.auth === "signed-out") states.append(element("span", "Signed out", "badge"));
	if (server.error !== undefined) {
		states.append(element("span", "Proxy error", "badge error"));
	} else {
		const count = server.activeCount;
		const connection =
			count > 0
				? `${count} active ${count === 1 ? "connection" : "connections"}`
				: signedIn
					? "Waiting for Orca to connect"
					: "No active connections";
		states.append(element("span", connection, "muted"));
	}
	card.append(heading, states);
	if (server.error !== undefined) card.append(element("p", server.error, "error"));
	if (server.upstream) {
		const endpoints = element("dl", "", "endpoints");
		const upstream = element("div");
		upstream.append(element("dt", "Upstream URL"), element("dd", server.upstream));
		const local = element("div");
		local.append(element("dt", "Local proxy"), element("dd", `ws://127.0.0.1:${server.localPort}`));
		endpoints.append(upstream, local);
		card.append(endpoints);
	}
	const actions = element("div", "", "actions");
	if (server.error !== undefined) {
		actions.append(button("Retry connection", () => void runAction(server, "retry"), "primary"));
	} else if (!signedIn) {
		const label = server.auth === "reauth-required" ? "Sign in again" : "Sign in";
		actions.append(button(label, () => void runAction(server, "signIn"), "primary"));
	}
	const more = element("details");
	const options = element("div", "", "actions");
	if (server.error === undefined) {
		options.append(button("Retry connection", () => void runAction(server, "retry")));
	}
	if (signedIn || server.auth === "reauth-required") {
		options.append(button("Sign out", () => void runAction(server, "signOut")));
	}
	if (options.hasChildNodes()) {
		more.append(element("summary", "More actions"), options);
		actions.append(more);
	}
	card.append(actions);
	return card;
}

async function refresh() {
	if (statusBusy) return;
	statusBusy = true;
	refreshButton.disabled = true;
	announce("status", "");
	try {
		await readStatus();
	} catch (error) {
		showError("status", error);
	} finally {
		statusBusy = false;
		refreshButton.disabled = false;
	}
}

/** @param {ServerInfo} server @param {string} action */
async function runAction(server, action) {
	if (statusBusy) return;
	statusBusy = true;
	refreshButton.disabled = true;
	list.inert = true;
	announce("status", `${server.name}: working…`);
	try {
		const result = await request("servers.action", { serverId: server.id, action });
		await readStatus();
		const feedback =
			action === "retry"
				? `Connection status refreshed for ${server.name}.`
				: isRecord(result) && typeof result["message"] === "string"
					? result["message"]
					: "";
		announce("status", feedback);
	} catch (error) {
		showError("status", error);
	} finally {
		list.inert = false;
		statusBusy = false;
		refreshButton.disabled = false;
	}
}

function updatePreview() {
	const json = JSON.stringify(draft, null, 2);
	get("json-preview").textContent = json;
	const dirty = configLoaded && savedJson !== json;
	saveButton.disabled = !dirty;
	get("reload-config").textContent = dirty ? "Discard draft and reload" : "Reload saved settings";
	addButton.disabled = !configLoaded || configBusy;
}

/** @param {ServerConfig} server @param {keyof ServerConfig} key @param {string} title */
function configField(server, key, title) {
	const label = element("label", title);
	const input = element("input");
	const numeric = key === "localPort" || key === "callbackPort";
	input.type = numeric ? "number" : key === "upstreamUrl" ? "url" : "text";
	input.required = key !== "name";
	input.value = String(server[key]);
	if (numeric) {
		input.min = "1";
		input.max = "65535";
		input.step = "1";
	}
	if (key === "id") {
		input.pattern = "[a-zA-Z0-9][a-zA-Z0-9._\\-]{0,63}";
		input.readOnly = savedServers.has(server);
		input.title = input.readOnly
			? "The server ID identifies its saved credentials."
			: "Use up to 64 letters, numbers, dots, underscores or hyphens, starting with a letter or number.";
	}
	if (key === "upstreamUrl") input.placeholder = "https://orca.example.com";
	input.addEventListener("input", () => {
		if (key === "localPort" || key === "callbackPort") server[key] = input.valueAsNumber;
		else server[key] = input.value;
		updatePreview();
	});
	label.append(input);
	return label;
}

/** @param {ServerConfig} server */
function renderConfig(server) {
	const card = element("article");
	const heading = element("div", "", "card-heading");
	const title = element("h3", server.name || server.id || "New server");
	const formFields = element("div", "", "fields");
	const name = configField(server, "name", "Server name");
	const id = configField(server, "id", "Server ID");
	const upstream = configField(server, "upstreamUrl", "Upstream URL");
	const localPort = configField(server, "localPort", "Local proxy port");
	const callbackPort = configField(server, "callbackPort", "OAuth callback port");
	for (const field of [name, id]) {
		field.addEventListener("input", () => {
			title.textContent = server.name || server.id || "New server";
		});
	}
	heading.append(
		title,
		button("Remove", () => {
			draft = draft.filter((entry) => entry !== server);
			renderEditor();
			addButton.focus();
		}),
	);
	formFields.append(name, id, upstream, localPort, callbackPort);
	card.append(heading, formFields);
	return card;
}

function renderEditor() {
	editor.replaceChildren(...draft.map(renderConfig));
	if (configLoaded && draft.length === 0) {
		editor.append(
			element("p", "No servers in this list. Select Add server to get started.", "empty"),
		);
	}
	updatePreview();
}

function addServer() {
	if (!configLoaded || configBusy) return;
	const unavailable = new Set(draft.flatMap((server) => [server.localPort, server.callbackPort]));
	let port = 16768;
	while (port < 65535 && (unavailable.has(port) || unavailable.has(port + 1))) port += 1;
	if (port >= 65535) {
		announce("config", "Could not suggest two free ports. Check the ports in this list.", true);
		return;
	}
	let index = 1;
	while (draft.some((server) => server.id === `server-${index}`)) index += 1;
	const server = {
		id: `server-${index}`,
		name: "",
		upstreamUrl: "",
		localPort: port,
		callbackPort: port + 1,
	};
	draft.push(server);
	editor.querySelector(".empty")?.remove();
	const card = renderConfig(server);
	editor.append(card);
	updatePreview();
	card.querySelector("input")?.focus();
}

/** @param {boolean} busy */
function setConfigBusy(busy) {
	configBusy = busy;
	fields.disabled = busy;
	updatePreview();
}

async function readConfig() {
	const result = await request("servers.config");
	if (
		!isRecord(result) ||
		typeof result["version"] !== "string" ||
		!Array.isArray(result["servers"]) ||
		!result["servers"].every(isConfig)
	) {
		throw new Error("Could not read the saved server settings.");
	}
	version = result["version"];
	draft = result["servers"];
	savedServers = new Set(draft);
	savedJson = JSON.stringify(draft, null, 2);
	configLoaded = true;
	renderEditor();
}

async function loadConfig() {
	if (configBusy) return;
	setConfigBusy(true);
	announce("config", "");
	try {
		await readConfig();
	} catch (error) {
		showError("config", error);
	} finally {
		setConfigBusy(false);
	}
}

async function saveConfig() {
	if (!configLoaded || configBusy || saveButton.disabled) return;
	setConfigBusy(true);
	announce("config", "");
	try {
		await request("servers.save", { version, servers: draft });
		await readConfig();
		announce("config", "Server settings saved.");
	} catch (error) {
		showError("config", error);
	} finally {
		setConfigBusy(false);
	}
}

statusView.addEventListener("click", () => selectView(false));
settingsView.addEventListener("click", () => selectView(true));
refreshButton.addEventListener("click", () => void refresh());
addButton.addEventListener("click", addServer);
get("reload-config").addEventListener("click", () => void loadConfig());
get("config-form").addEventListener("submit", (event) => {
	event.preventDefault();
	void saveConfig();
});
void refresh();
