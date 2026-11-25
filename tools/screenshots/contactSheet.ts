/**
 * The pure half of `tools/contact-sheet.ts`: the HTML of a side-by-side sheet,
 * our screenshot on the left and the prototype's on the right, one row per
 * pair, each captioned. No disk, no browser: unit tested.
 */

export interface SheetRow {
	label: string;
	/** Our screenshot (a URL the page can load). */
	ours: string;
	/** The prototype's. */
	proto: string;
	/** Show only a band of OUR image (for a long page): top and height in source pixels. */
	crop?: { y: number; h: number };
	/** The same for the prototype's image (its source width is `sourceWidth` too). */
	protoCrop?: { y: number; h: number };
	/** What still differs, said in one line under the pair. */
	note?: string;
}

export interface SheetSpec {
	title: string;
	/** Width of one image in the sheet, in CSS pixels. */
	imageWidth: number;
	/** Source width of our screenshots (to scale a crop band). */
	sourceWidth: number;
	rows: SheetRow[];
}

const esc = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

export function sheetHtml(spec: SheetSpec): string {
	const scale = spec.imageWidth / spec.sourceWidth;
	const rows = spec.rows
		.map((r) => {
			const crop = r.crop
				? `style="height:${Math.round(r.crop.h * scale)}px;overflow:hidden"`
				: "";
			const shift = r.crop
				? `style="margin-top:-${Math.round(r.crop.y * scale)}px"`
				: "";
			const pcrop = r.protoCrop
				? `style="height:${Math.round(r.protoCrop.h * scale)}px;overflow:hidden"`
				: "";
			const pshift = r.protoCrop
				? `style="margin-top:-${Math.round(r.protoCrop.y * scale)}px"`
				: "";
			return `<section>
<h2>${esc(r.label)}</h2>
<div class="pair">
<figure><figcaption>mfw (built app)</figcaption><div class="frame" ${crop}><img src="${esc(r.ours)}" width="${spec.imageWidth}" ${shift} alt=""></div></figure>
<figure><figcaption>prototype</figcaption><div class="frame" ${pcrop}><img src="${esc(r.proto)}" width="${spec.imageWidth}" ${pshift} alt=""></div></figure>
</div>
${r.note ? `<p class="note">${esc(r.note)}</p>` : ""}
</section>`;
		})
		.join("\n");
	return `<!doctype html><meta charset="utf-8"><title>${esc(spec.title)}</title>
<style>
body{margin:0;padding:20px 24px;background:#ddd5c4;color:#2a251e;font:15px/1.4 Georgia,serif}
h1{margin:0 0 14px;font-weight:400;font-size:26px}
h2{margin:18px 0 6px;font-weight:400;font-size:19px;font-style:italic}
.pair{display:flex;gap:16px;align-items:flex-start}
figure{margin:0}
figcaption{font:12px/1.3 monospace;color:#5f5547;margin-bottom:3px}
.frame{box-shadow:0 0 0 1px #b9ad95;background:#fff}
img{display:block}
.note{margin:4px 0 0;font-size:13px;color:#5f5547;max-width:${spec.imageWidth * 2}px}
</style>
<h1>${esc(spec.title)}</h1>
${rows}`;
}
