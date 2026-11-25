import { describe, expect, test } from "bun:test";
import { deskName } from "./deskName";

describe("deskName: a short name that is a piece of the real one", () => {
	const all = ["northwind-site", "harbor-api", "orders", "tidewater"];
	const table: [string, string][] = [
		["northwind-site", "Northwind"],
		["harbor-api", "Harbor"],
		["orders", "Orders"],
		["tidewater", "Tidewater"],
	];
	for (const [name, short] of table)
		test(`${name} is ${short}`, () => expect(deskName(name, all)).toBe(short));

	test("two desks that start alike keep their full names", () => {
		const both = ["harbor-api", "harbor-web"];
		expect(deskName("harbor-api", both)).toBe("harbor-api");
		expect(deskName("harbor-web", both)).toBe("harbor-web");
	});
	test("a name already in capitals is left alone", () => {
		expect(deskName("MFW", ["MFW"])).toBe("MFW");
	});
	test("a very short first word falls back to the whole name", () => {
		expect(deskName("ab-service", ["ab-service"])).toBe("ab-service");
	});
	test("markup stays markup: it is only ever rendered as text", () => {
		expect(deskName("<b>x</b>", [])).toBe("<b>x</b>");
	});
});
