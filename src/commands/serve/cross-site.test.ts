import { describe, expect, test } from "bun:test";
import { isCrossSiteWrite } from "./rest.ts";

const URL_7321 = new URL("http://127.0.0.1:7321/api/agents/builder-1/stop");

function req(method: string, headers: Record<string, string> = {}): Request {
	return new Request(URL_7321, { method, headers });
}

describe("isCrossSiteWrite", () => {
	test("the dashboard itself and local tools are allowed", () => {
		expect(isCrossSiteWrite(req("POST", { "sec-fetch-site": "same-origin" }), URL_7321)).toBe(
			false,
		);
		expect(isCrossSiteWrite(req("POST", { origin: "http://127.0.0.1:7321" }), URL_7321)).toBe(
			false,
		);
		expect(isCrossSiteWrite(req("POST"), URL_7321)).toBe(false); // curl, ov
	});

	test("writes from another web page are refused", () => {
		expect(isCrossSiteWrite(req("POST", { "sec-fetch-site": "cross-site" }), URL_7321)).toBe(true);
		expect(isCrossSiteWrite(req("POST", { "sec-fetch-site": "same-site" }), URL_7321)).toBe(true);
		expect(isCrossSiteWrite(req("POST", { origin: "https://evil.example" }), URL_7321)).toBe(true);
		expect(isCrossSiteWrite(req("DELETE", { origin: "null" }), URL_7321)).toBe(true);
	});

	test("reads are never blocked", () => {
		expect(isCrossSiteWrite(req("GET", { "sec-fetch-site": "cross-site" }), URL_7321)).toBe(false);
	});
});
