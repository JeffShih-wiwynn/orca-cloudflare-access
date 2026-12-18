/** Formats fetch failures without serializing request/response data or arbitrary error fields. */
export function formatNetworkFailure(error: unknown): string {
	const entries: string[] = [];
	const seen = new Set<object>();
	const pending: { error: unknown; relation: string }[] = [{ error, relation: "root" }];
	while (pending.length > 0 && entries.length < 8) {
		const item = pending.shift();
		if (item === undefined) break;
		const { error: current, relation } = item;
		if (typeof current !== "object" || current == null || seen.has(current)) continue;
		const errorObject = current;
		seen.add(errorObject);
		const nameValue: unknown = Reflect.get(errorObject, "name");
		const messageValue: unknown = Reflect.get(errorObject, "message");
		const name = typeof nameValue === "string" ? nameValue : "Error";
		const message = typeof messageValue === "string" ? messageValue : "";
		const fields = [
			`${relation}: ${name}`,
			message === "" ? undefined : sanitize(message),
			...(["code", "syscall", "hostname", "address", "port"] as const).flatMap((key) => {
				const value: unknown = Reflect.get(errorObject, key);
				return value === undefined || (typeof value !== "string" && typeof value !== "number")
					? []
					: [`${key}=${sanitize(String(value))}`];
			}),
		].filter((value): value is string => value !== undefined && value !== "");
		entries.push(fields.join(" "));
		const cause: unknown = Reflect.get(errorObject, "cause");
		if (cause !== undefined) pending.push({ error: cause, relation: "cause" });
		const nestedErrors: unknown = Reflect.get(errorObject, "errors");
		if (Array.isArray(nestedErrors)) {
			for (const nested of nestedErrors.slice(0, 4))
				pending.push({ error: nested, relation: "aggregate" });
		}
	}
	return entries.length > 0 ? entries.join(" <- ") : sanitize(String(error));
}

function sanitize(value: string): string {
	return value
		.replaceAll(/\bBearer\s+[^\s,;]+/giu, "Bearer [redacted]")
		.replaceAll(
			/\b(access_token|refresh_token|id_token|client_secret|code|state|token)\s*[=:]\s*[^&#\s,;]+/giu,
			"$1=[redacted]",
		)
		.replaceAll(/https?:\/\/[^\s"'<>]+/giu, (url) => {
			try {
				const parsed = new URL(url.replace(/[),.;]+$/u, ""));
				parsed.username = "";
				parsed.password = "";
				parsed.search = parsed.search === "" ? "" : "?[redacted]";
				parsed.hash = "";
				return parsed.href;
			} catch {
				return "[redacted URL]";
			}
		})
		.replaceAll(/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[redacted JWT]")
		.replaceAll(/\b(?:oauth:)?[A-Za-z0-9_-]{32,}\b/gu, "[redacted credential]");
}
