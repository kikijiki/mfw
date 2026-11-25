# Fonts

Same-origin only (the CSP allows `font-src 'self' data:`), SIL Open Font
License only. Each licence sits next to the files it covers.

| File | Family | Source | Licence |
|---|---|---|---|
| `LibertinusSerif-Regular.woff2`, `-Italic`, `-Bold` | Libertinus Serif 7.051 | the project's release archive (`static/WOFF2`), unmodified | `OFL-Libertinus.txt` |
| `NotoSansMono-latin-wght.woff2` | Noto Sans Mono, variable weight, Latin subset | the Fontsource build of Noto Sans Mono 5.3.0, unmodified | `OFL-NotoSansMono.txt` |

The desk's reading face is Libertinus Serif (a Palatino-like serif). The
design prototype used TeX Gyre Pagella, which is GUST-licensed and not OFL,
so it is not vendored. `src/desk/ui/fonts.css` declares the faces and
`tokens.css` keeps a system fallback stack behind them.

Subsetting to the glyphs the app uses is a later size optimisation.
