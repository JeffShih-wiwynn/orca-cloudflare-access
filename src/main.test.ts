import { mountWorker, mockHost } from "orca/testing";
import { describe, expect, it } from "vitest";

import * as main from "./main";

describe("activate", () => {
	it("宣言した権限だけでステータスバーを更新し、コマンドに応える", async () => {
		const host = mockHost({ settings: { upstreamUrl: "" } });
		const worker = await mountWorker(main, { host });

		const status = await worker.command("showStatus");

		expect(status).toBe("Error: Set Upstream URL in the plugin settings.");
		expect(host.callsOf("statusBar.update")).toContainEqual(
			expect.objectContaining({ id: "status", text: "Access: error" }),
		);
		expect(worker.refusals).toEqual([]);
		await worker.deactivate();
	});

	it("serves sanitized per-server data through the supported panel request bridge", async () => {
		const host = mockHost({
			settings: {
				serversJson: JSON.stringify([
					{
						id: "desk",
						name: "Desk",
						upstreamUrl: "https://desk.example.com",
						localPort: 16768,
						callbackPort: 16769,
					},
				]),
			},
		});
		const worker = await mountWorker(main, { host });
		const result = await worker.request("servers.list", undefined, { panel: "servers" });
		expect(result).toMatchObject({
			servers: [{ id: "desk", name: "Desk", auth: "signed-out", activeCount: 0 }],
		});
		await worker.deactivate();
	});
});
