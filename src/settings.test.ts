import { describe, expect, it } from "vitest";

import { parseSettings, SettingsError } from "./settings";

const server = (
	id: string,
	localPort: number,
	callbackPort: number,
	upstreamUrl = `https://${id}.example.com`,
) => ({ id, name: id, upstreamUrl, localPort, callbackPort });

describe("parseSettings", () => {
	it("parses arbitrary server lists", () => {
		const { servers } = parseSettings({
			serversJson: JSON.stringify([server("alpha", 16768, 16769), server("beta", 16770, 16771)]),
		});
		expect(servers).toHaveLength(2);
		expect(servers[0]?.upstreamUrl.origin).toBe("https://alpha.example.com");
	});
	it("preserves legacy scalar settings", () => {
		const { servers } = parseSettings({
			upstreamUrl: "https://orca.example.com",
			localPort: 16768,
			callbackPort: 16769,
		});
		expect(servers[0]).toMatchObject({
			id: "legacy-default",
			localPort: 16768,
			callbackPort: 16769,
		});
	});
	it("rejects malformed JSON and non-arrays", () => {
		expect(() => parseSettings({ serversJson: "{" })).toThrow("not valid JSON");
		expect(() => parseSettings({ serversJson: "{}" })).toThrow("JSON array");
	});
	it("rejects invalid IDs, URLs, ports, duplicate IDs and all port collisions", () => {
		for (const value of [
			server("bad/id", 1, 2),
			server("a", 1, 2, "http://a.example.com"),
			server("a", 0, 2),
		]) {
			expect(() => parseSettings({ serversJson: JSON.stringify([value]) })).toThrow(SettingsError);
		}
		expect(() =>
			parseSettings({ serversJson: JSON.stringify([server("x", 1, 2), server("x", 3, 4)]) }),
		).toThrow("Duplicate server ID");
		expect(() =>
			parseSettings({ serversJson: JSON.stringify([server("x", 1, 2), server("y", 2, 3)]) }),
		).toThrow("Port 2");
	});
});
