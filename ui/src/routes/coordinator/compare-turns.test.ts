import { describe, expect, test } from "bun:test";

import { compareTurns } from "./ConsolePage";
import type { ChatTurn } from "./Thread";

const turn = (id: string, createdAt: string, pending = false): ChatTurn => ({
	kind: pending ? "coordinator" : "operator",
	id,
	subject: "",
	body: "",
	createdAt,
	threadId: null,
	...(pending ? { pending: { clientToken: id, workEvents: [], status: "pending" as const } } : {}),
});

describe("compareTurns", () => {
	test("an in-progress bubble stays below the message it answers", () => {
		const turns = [
			turn("op", "2026-12-06T08:14:19.512Z"),
			turn("working", "2026-12-06T08:14:19.100Z", true),
			turn("older", "2026-12-06T08:13:48.000Z"),
		];
		expect(turns.sort(compareTurns).map((t) => t.id)).toEqual(["older", "op", "working"]);
	});
});
