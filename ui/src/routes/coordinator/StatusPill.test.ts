import { describe, expect, test } from "bun:test";

import { pillFor } from "./StatusPill";

describe("pillFor", () => {
	test("stopped when not running", () => {
		expect(pillFor({ running: false, headless: false }).label).toBe("stopped");
	});

	test("a headless coordinator with a live connection", () => {
		expect(
			pillFor({ running: true, headless: true, mode: "headless", connected: true }).label,
		).toBe("running (headless)");
	});

	test("a headless coordinator without a connection is reconnecting, never 'tmux'", () => {
		expect(
			pillFor({
				running: true,
				headless: false,
				tmuxSession: null,
				mode: "headless",
				connected: false,
			}).label,
		).toBe("reconnecting…");
		// Older servers without `mode`/`connected`: no tmux pane name means headless.
		expect(pillFor({ running: true, headless: false, tmuxSession: null }).label).toBe(
			"reconnecting…",
		);
	});

	test("tmux only when a pane exists", () => {
		expect(pillFor({ running: true, headless: false, tmuxSession: "ov-coordinator" }).label).toBe(
			"running (tmux)",
		);
	});
});
