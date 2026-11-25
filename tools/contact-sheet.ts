#!/usr/bin/env bun
/**
 * `bun run tools/contact-sheet.ts --spec SPEC.json --out SHEET.png --chrome PATH`
 *
 * Lays our screenshots next to the prototype's (a spec file lists the pairs)
 * and photographs the sheet with headless Chrome. Images are served from a
 * throwaway local server that only knows the files the spec names.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ChromeBrowser } from "./screenshots/chrome.ts";
import { type SheetSpec, sheetHtml } from "./screenshots/contactSheet.ts";

const arg = (name: string) => {
	const i = process.argv.indexOf(`--${name}`);
	return i >= 0 ? process.argv[i + 1] : undefined;
};
const specPath = arg("spec");
const out = arg("out");
const chrome = arg("chrome");
if (!specPath || !out || !chrome) {
	console.error(
		"usage: contact-sheet --spec SPEC.json --out SHEET.png --chrome PATH",
	);
	process.exit(2);
}
const spec = JSON.parse(readFileSync(specPath, "utf8")) as SheetSpec;

// Every image the spec names gets a numbered URL; nothing else is served.
const files = new Map<string, string>();
const url = (p: string) => {
	const id = `/img/${files.size}.png`;
	files.set(id, resolve(p));
	return id;
};
const rows = spec.rows.map((r) => ({
	...r,
	ours: url(r.ours),
	proto: url(r.proto),
}));
const html = sheetHtml({ ...spec, rows });

const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch(req) {
		const path = new URL(req.url).pathname;
		if (path === "/")
			return new Response(html, { headers: { "content-type": "text/html" } });
		const file = files.get(path);
		return file
			? new Response(Bun.file(file))
			: new Response("no", { status: 404 });
	},
});

const browser = new ChromeBrowser();
try {
	await browser.launch({ binary: chrome });
	await browser.setViewport(spec.imageWidth * 2 + 80, 900, 1);
	await browser.goto(`http://127.0.0.1:${server.port}/`);
	await browser.settle(300, 20_000);
	const height = await browser.eval<number>(
		"document.documentElement.scrollHeight",
	);
	await browser.setViewport(spec.imageWidth * 2 + 80, height, 1);
	await Bun.sleep(300);
	await browser.screenshot(out);
	console.log(`${out}: ${spec.rows.length} pairs, ${height}px tall`);
} finally {
	await browser.close();
	server.stop(true);
}
