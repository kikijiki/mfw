/** WCAG 2.x contrast of two opaque `#rrggbb` colours, 1 to 21. */
export function contrast(a: string, b: string): number {
	const lum = (hex: string): number => {
		const h = hex.replace("#", "");
		const [r, g, bl] = [0, 2, 4].map((i) => {
			const c = Number.parseInt(h.slice(i, i + 2), 16) / 255;
			return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
		}) as [number, number, number];
		return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
	};
	const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
	return (hi + 0.05) / (lo + 0.05);
}
