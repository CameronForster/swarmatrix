import { describe, expect, test } from "bun:test";
import { isoToSqliteUtc, sqliteUtcToIso } from "./sqlite-time.ts";

describe("sqliteUtcToIso", () => {
	test("marks a zone-less SQLite UTC timestamp as UTC", () => {
		expect(sqliteUtcToIso("2026-12-04T02:52:38.685")).toBe("2026-12-04T02:52:38.685Z");
	});

	test("accepts SQLite datetime() output with a space separator", () => {
		expect(sqliteUtcToIso("2026-12-04 02:52:38")).toBe("2026-12-04T02:52:38Z");
	});

	test("leaves values that already carry a zone untouched", () => {
		expect(sqliteUtcToIso("2026-12-04T02:52:38.685Z")).toBe("2026-12-04T02:52:38.685Z");
		expect(sqliteUtcToIso("2026-12-04T12:52:38.685+10:00")).toBe("2026-12-04T12:52:38.685+10:00");
	});

	test("parses to the same instant regardless of the local time zone", () => {
		const previous = process.env.TZ;
		process.env.TZ = "Australia/Brisbane";
		try {
			expect(Date.parse(sqliteUtcToIso("2026-12-04T02:52:38.685"))).toBe(
				Date.UTC(2026, 11, 4, 2, 52, 38, 685),
			);
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});

	test("returns non-timestamp strings unchanged", () => {
		expect(sqliteUtcToIso("not a time")).toBe("not a time");
	});
});

describe("isoToSqliteUtc", () => {
	test("converts an ISO instant to the stored column format", () => {
		expect(isoToSqliteUtc("2026-12-04T02:52:38.685Z")).toBe("2026-12-04T02:52:38.685");
	});

	test("converts offsets to UTC", () => {
		expect(isoToSqliteUtc("2026-12-04T12:52:38.685+10:00")).toBe("2026-12-04T02:52:38.685");
	});

	test("treats zone-less input as UTC (the stored format round-trips)", () => {
		expect(isoToSqliteUtc("2026-12-04T02:52:38.685")).toBe("2026-12-04T02:52:38.685");
	});

	test("returns unparseable input unchanged", () => {
		expect(isoToSqliteUtc("garbage")).toBe("garbage");
	});
});
