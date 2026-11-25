import { Send } from "lucide-react";
import { useState } from "react";
import { MotionCatalog } from "../motion/MotionCatalog";
import { MicIcon, SendIcon } from "../shell/icons";
import { MiniFace, RoomDots } from "../shell/MiniFace";
import { PAIRS, ratio, TOKEN_ROWS, TYPE_SCALE } from "./catalogTokens";
import {
	Button,
	Chalk,
	Checkbox,
	Chip,
	ClaimSpan,
	Confirm,
	Cost,
	Empty,
	ErrorLine,
	IconButton,
	Input,
	Loading,
	Menu,
	Note,
	NoteSlip,
	Paper,
	Peek,
	Receipt,
	RelativeTime,
	Segmented,
	Select,
	Sheet,
	SheetActions,
	Switch,
	TabPanel,
	Tabs,
	Textarea,
	Tip,
} from "./index";
import { useAppearance } from "./useAppearance";

const NAV: readonly [string, string][] = [
	["tokens", "Tokens"],
	["type", "Type"],
	["faces", "Faces"],
	["status", "Status marks"],
	["claims", "Claims"],
	["buttons", "Buttons and chips"],
	["inputs", "Inputs"],
	["notes", "Notes"],
	["tabs", "Tabs"],
	["lists", "Lists and tables"],
	["code", "Code and transcripts"],
	["charts", "Charts and metrics"],
	["time", "Time and the plan"],
	["states", "Empty, loading, error"],
	["overlays", "Overlays"],
];

const STATUS_MARKS = [
	["done", "landed"],
	["live", "working"],
	["held", "needs you"],
	["review", "in review"],
	["failed", "failed"],
	["wait", "up next"],
	["draft", "draft"],
	["goal", "goal reached"],
] as const;
const BEADS = [
	["b1", "done"],
	["b2", "done"],
	["b3", "live"],
	["b4", "held"],
	["b5", "failed"],
	["b6", "review"],
	["b7", ""],
] as const;

/** A documented section: an anchor, a heading and the reason for it, then the specimens. */
function Part({
	id,
	title,
	why,
	children,
}: {
	id: string;
	title: string;
	why?: string;
	children: React.ReactNode;
}) {
	return (
		<section id={id} className="dk-cat__part" aria-labelledby={`${id}-h`}>
			<h2 id={`${id}-h`}>{title}</h2>
			{why ? <p className="dk-cat__why">{why}</p> : null}
			{children}
		</section>
	);
}

/**
 * The kitchen sink: every primitive, on paper and on chalk, in one page. It is
 * what the render tests walk and what the screenshots photograph. It has no
 * route of its own; the shell WP may mount it behind the scaffold flag.
 */
export function Catalog({ now = Date.now() }: { now?: number }) {
	const [tab, setTab] = useState("plan");
	const [lens, setLens] = useState("status");
	const [on, setOn] = useState(true);
	const [checked, setChecked] = useState(true);
	const appearance = useAppearance();
	const lamp = appearance.resolved === "lamp";
	return (
		<div className="dk-paper dk-cat">
			<header className="dk-cat__head">
				<h1>The Desk: catalog</h1>
				<nav aria-label="Sections">
					{NAV.map(([id, label]) => (
						<a key={id} href={`#${id}`}>
							{label}
						</a>
					))}
				</nav>
				<Button
					size="sm"
					onClick={() => appearance.setLight(lamp ? "day" : "lamp")}
				>
					{lamp ? "Daylight" : "Lamp"}
				</Button>
			</header>
			<p className="dk-cat__why">
				Two surfaces, one language. Paper (the room and the lead&rsquo;s side)
				is where people talk and decide. Chalk (the lead&rsquo;s screen) is
				where things are shown. Anything you must decide is paper, even on the
				screen. This page is every primitive the desk is made of, in Daylight
				and in the Lamp; the switch above changes the whole page.
			</p>

			<Part
				id="tokens"
				title="Tokens"
				why="Colours are named for what they are in the room. Each has a Lamp (dark) value, and the table is read from tokens.css by a test. Status never relies on colour alone."
			>
				<div className="dk-cat__swatches">
					{TOKEN_ROWS.map((t) => (
						<div key={t.name} className="dk-cat__swatch">
							<span
								className="dk-cat__chip"
								style={{ background: `var(--${t.name})` }}
								aria-hidden="true"
							/>
							<b>{t.name}</b>
							<span className="dk-cat__hex">
								{t.day}
								{t.lamp === t.day ? "" : ` / ${t.lamp}`}
							</span>
							<span>{t.role}</span>
						</div>
					))}
				</div>
				<h3>Contrast, by pair</h3>
				<p className="dk-cat__why">
					WCAG 2.x. Text needs 4.5:1; the marks and borders that identify a
					control need 3:1. Every pair below passes in both lights.
				</p>
				<table className="dk-cat__table">
					<thead>
						<tr>
							<th scope="col">Pair</th>
							<th scope="col">Used for</th>
							<th scope="col" className="r">
								Daylight
							</th>
							<th scope="col" className="r">
								Lamp
							</th>
							<th scope="col" className="r">
								Needs
							</th>
						</tr>
					</thead>
					<tbody>
						{PAIRS.map((p) => (
							<tr key={`${p.fg}-${p.bg}`}>
								<td>
									<span
										className="dk-cat__pair"
										style={{
											color: `var(--${p.fg})`,
											background: `var(--${p.bg})`,
										}}
									>
										Aa
									</span>{" "}
									{p.fg} on {p.bg}
								</td>
								<td>{p.use}</td>
								<td className="r">{ratio(p, "day").toFixed(1)}:1</td>
								<td className="r">{ratio(p, "lamp").toFixed(1)}:1</td>
								<td className="r">{p.min}:1</td>
							</tr>
						))}
					</tbody>
				</table>
				<dl className="dk-cat__kv">
					<dt>Radius</dt>
					<dd>6 cards and rows · 10 menus · 14 the screen · pill · 3 paper</dd>
					<dt>Spacing</dt>
					<dd>4 · 8 · 12 · 16 · 24 · 32 · 48</dd>
					<dt>Motion</dt>
					<dd>
						settle cubic-bezier(.22,.8,.26,1) · move cubic-bezier(.45,.05,.25,1)
						· quick 160 · move 420 · arrive 700 ms. Reduced motion holds still.
					</dd>
					<dt>Fonts</dt>
					<dd>
						Libertinus Serif for everything people read; a mono face only where
						characters matter (ids, diffs, transcripts).
					</dd>
				</dl>
			</Part>

			<Part
				id="type"
				title="Type"
				why="One serif. Size says how recent and how important: the lead's newest sentence is the largest thing in the room."
			>
				<div className="dk-cat__type">
					{TYPE_SCALE.map((t) => (
						<p key={t.token} style={{ fontSize: t.px }}>
							<span className="dk-cat__px">
								{t.px} · {t.token}
							</span>{" "}
							{t.use}
						</p>
					))}
					<p>
						<i>
							Italic is the lead&rsquo;s own voice: state lines, placeholders.
						</i>{" "}
						<code className="dk-cat__mono">HARBORAPI-10</code> is mono, for ids
						only.
					</p>
				</div>
			</Part>

			<div id="faces">
				<MotionCatalog />
				<div className="dk-cat__row">
					<span className="dk-cat__spec">
						<RoomDots />
						Home: three solid dots
					</span>
					{(
						[
							["resting", "resting"],
							["working", "watching agents"],
							["waiting", "has a question"],
							["thinking", "thinking"],
							["paused", "on hold"],
							["stuck", "stuck"],
							["off", "no lead set up"],
						] as const
					).map(([state, words]) => (
						<span key={state} className="dk-cat__spec">
							<MiniFace state={state} size="m" />
							{words}
						</span>
					))}
				</div>
			</div>

			<Part
				id="status"
				title="Status marks"
				why="Shape first, then position, then words. The same shapes appear on the route, the board, the beads, the timeline and lists."
			>
				<div className="dk-chalk dk-cat-stage">
					<div className="dk-cat-row">
						{STATUS_MARKS.map(([s, word]) => (
							<span key={s}>
								<span className="dk-cat-sdot" data-s={s} aria-hidden="true" />
								{word}
							</span>
						))}
					</div>
					<p className="dk-cat-beads">
						Beads (the phone strip, every-desk rows):
						{BEADS.map(([id, s]) => (
							<span
								key={id}
								className="dk-cat-bead"
								data-s={s}
								aria-hidden="true"
							/>
						))}
						<span className="dk-sr">
							landed, landed, working, needs you, failed, in review, up next
						</span>
					</p>
				</div>
			</Part>

			<Part
				id="claims"
				title="Claim classes"
				why="Every status statement says who vouches for it. In speech it is an underline (solid seen, dashed told, dotted my read); in facts and lists it is a small labelled mark. Only a phrase that states a fact carries one; connecting words, quote marks and punctuation stay plain."
			>
				<p className="dk-cat__speech">
					<ClaimSpan claim="host-observed">
						The delivery worker landed
					</ClaimSpan>{" "}
					overnight.{" "}
					<ClaimSpan claim="agent-reported">
						The agent says backoff is done
					</ClaimSpan>
					, but{" "}
					<ClaimSpan claim="inference" onSelect={() => {}}>
						I think it lands within the hour
					</ClaimSpan>
					.
				</p>
				<div className="dk-cat__row">
					<Chip claim="host-observed">checks passed</Chip>
					<Chip claim="agent-reported">backoff is done</Chip>
					<Chip claim="inference">low risk</Chip>
				</div>
			</Part>

			<Part id="buttons" title="Buttons and chips">
				<div className="dk-cat__row">
					<Button variant="primary">Yes, go ahead</Button>
					<Button>Not this time</Button>
					<Button variant="link">What happens?</Button>
					<Button variant="danger">Delete it</Button>
					<Button size="sm">Small</Button>
					<Button disabled>Disabled</Button>
					<IconButton label="Send" icon={<Send />} variant="primary" />
					<Chip onClick={() => {}}>What changed?</Chip>
					<Chip kind="go" onClick={() => {}}>
						Yes, do it
					</Chip>
					<Chip kind="about">about Retry queue</Chip>
				</div>
			</Part>

			<Part id="inputs" title="Inputs and controls">
				<div className="dk-cat__stack">
					<form className="dk-composer" onSubmit={(e) => e.preventDefault()}>
						<input
							className="dk-composer__input"
							aria-label="Say anything"
							placeholder="Say anything…"
						/>
						<button
							type="button"
							className="dk-composer__icon"
							aria-label="Speak instead of typing"
						>
							<MicIcon />
						</button>
						<button
							type="submit"
							className="dk-composer__send"
							aria-label="Send"
						>
							<SendIcon />
						</button>
					</form>
					<Input
						label="Name"
						hint="Shown on the desk tab."
						placeholder="laptop MCP"
					/>
					<Input
						label="Port"
						error="Use a number from 1 to 65535."
						defaultValue="seven"
					/>
					<Textarea
						label="Done when"
						defaultValue="Retries follow the schedule"
					/>
					<Select
						label="Default agent"
						defaultValue="claude"
						options={[
							{ value: "claude", label: "Claude" },
							{ value: "codex", label: "Codex" },
						]}
					/>
					<Switch
						label="Start new work by itself"
						checked={on}
						onCheckedChange={setOn}
					/>
					<Checkbox
						label="Tell me when it lands"
						checked={checked}
						onCheckedChange={setChecked}
					/>
					<Segmented
						label="View"
						value={lens}
						onValueChange={setLens}
						options={[
							{ value: "status", label: "By status" },
							{ value: "route", label: "The route" },
						]}
					/>
				</div>
			</Part>

			<Part
				id="notes"
				title="Notes: decisions on the desk"
				why="One object for everything that is yours to decide, whoever asks. The kind changes the top rule and the buttons, never the shape. A resolved note becomes a one-line receipt."
			>
				<div className="dk-cat__stack dk-cat__notes">
					<Note
						title="Spend $18 more this week?"
						actions={
							<>
								<Button variant="primary">Yes, go ahead</Button>
								<Button>Not this time</Button>
								<Button variant="link">What happens?</Button>
							</>
						}
					>
						The load test needs about two hours on a bigger machine.
					</Note>
					<Note
						kind="review"
						title="Image CDN is ready for your eyes"
						facts={<Chip claim="host-observed">inside scope</Chip>}
					>
						4 files, +62 -18.
					</Note>
					<NoteSlip title="Round per line, or per invoice?" onOpen={() => {}} />
					<Receipt onUndo={() => {}}>
						You approved $18 more. Ceiling is now $58.
					</Receipt>
					<a className="dk-lead__held" href="#notes">
						I held back 2 smaller things. Show them
					</a>
					<p className="dk-leftmark">
						<span>you left here, yesterday 18:40</span>
					</p>
				</div>
			</Part>

			<Part
				id="tabs"
				title="Tabs on the screen"
				why="Folder tabs: every page of a desk one click away. They are links, so open in a new tab works."
			>
				<Chalk
					className="dk-board"
					style={{ overflow: "hidden", display: "grid" }}
				>
					<Tabs
						idBase="catalog"
						label="Pages of Retry queue"
						value={tab}
						onValueChange={setTab}
						tabs={[
							{ id: "plan", label: "Plan" },
							{ id: "board", label: "Board", count: 12 },
							{ id: "runs", label: "Runs" },
							{ id: "week", label: "Week" },
							{ id: "spend", label: "Spend" },
							{ id: "docs", label: "Docs" },
							{ id: "repo", label: "Repo" },
							{ id: "settings", label: "Settings" },
						]}
					/>
					<TabPanel idBase="catalog" id={tab}>
						<div style={{ padding: "16px 24px", display: "grid", gap: 12 }}>
							<div className="dk-cat__row">
								<Button variant="primary">Ask about this</Button>
								<Button>Open the agent&rsquo;s run</Button>
								<Button variant="danger">Stop</Button>
								<Button variant="link">More...</Button>
								<Input
									variant="find"
									aria-label="Find on the board"
									placeholder="Find on the board"
								/>
								<Segmented
									label="View"
									value={lens}
									onValueChange={setLens}
									options={[
										{ value: "status", label: "By status" },
										{ value: "route", label: "The route" },
									]}
								/>
							</div>
							<p style={{ margin: 0 }}>
								Started <RelativeTime value={now - 38 * 60_000} />, cost{" "}
								<Cost usd={1.2345} />.
							</p>
							<Paper>
								<Note title="Decisions stay paper, even here">
									The decide bar goes back to paper.
								</Note>
							</Paper>
						</div>
					</TabPanel>
				</Chalk>
			</Part>

			<Part
				id="lists"
				title="Lists and tables on chalk"
				why="A ledger, not a grid: hairlines, no fills, no zebra. Italic headers, tabular lining figures right-aligned, mono only for ids. Rows highlight on hover; on a phone each row stacks."
			>
				<div className="dk-chalk dk-cat-stage">
					<table className="dk-cat-ledger">
						<thead>
							<tr>
								<th scope="col">Agent</th>
								<th scope="col" className="r">
									Attempts
								</th>
								<th scope="col" className="r">
									First pass
								</th>
								<th scope="col" className="r">
									Cost per merge
								</th>
								<th scope="col" className="r">
									Typical time
								</th>
							</tr>
						</thead>
						<tbody>
							<tr>
								<td>Claude · sonnet 4.5</td>
								<td className="r dk-cat-mono">10</td>
								<td className="r dk-cat-mono">30%</td>
								<td className="r dk-cat-mono">$0.62</td>
								<td className="r dk-cat-mono">27m</td>
							</tr>
							<tr>
								<td>Codex · gpt-5</td>
								<td className="r dk-cat-mono">3</td>
								<td className="r dk-cat-mono">100%</td>
								<td className="r dk-cat-mono">$0.97</td>
								<td className="r dk-cat-mono">34m</td>
							</tr>
						</tbody>
					</table>
					<div className="dk-cat-grid2">
						<section className="dk-cat-col" aria-label="Working">
							<h3 className="dk-cat-colhead">
								<span
									className="dk-cat-sdot"
									data-s="live"
									aria-hidden="true"
								/>
								<span>Working</span>
								<span className="n">1</span>
							</h3>
							<button type="button" className="dk-cat-card" data-s="live">
								<span className="cid">H-44</span>
								<span className="ct">Retry queue</span>
								<span className="cagent">
									<span className="dk-cat-aface" aria-hidden="true" />
									Claude · 38m
								</span>
								<span className="cacc">1 of 3 criteria met</span>
							</button>
							<button type="button" className="dk-cat-card" data-s="held">
								<span className="cid">H-47</span>
								<span className="ct">Load test</span>
								<span className="cn">needs your OK</span>
								<span className="cmargin">I need your OK on this one</span>
							</button>
						</section>
						<dl className="dk-cat-kv">
							<dt>CPU</dt>
							<dd>41%</dd>
							<dt>Memory</dt>
							<dd>58%</dd>
							<dt>Reserved by mfw</dt>
							<dd>2 of 4 agent slots</dd>
						</dl>
					</div>
				</div>
			</Part>

			<Part
				id="code"
				title="Code, diffs and transcripts"
				why="Monospace only where characters matter. Syntax colours come from the palette: sun for keywords, moss for strings, warm for numbers, chalk3 for comments. Added and removed lines are tinted and signed; removed lines are also struck."
			>
				<div className="dk-chalk dk-cat-stage dk-cat-grid2">
					<div className="dk-cat-diff">
						<div className="dk-cat-dhead">
							<span className="dk-cat-mono">src/delivery/worker.ts</span>
							<span className="dk-cat-add">+5</span>
							<span className="dk-cat-del">−1</span>
						</div>
						<div className="dk-cat-hunk">@@ -84,4 +84,8 @@</div>
						<table>
							<tbody>
								<tr data-d="c">
									<td className="ln">84</td>
									<td className="ln">84</td>
									<td className="sg" />
									<td className="code">
										<span className="dk-cat-hk">const</span> res ={" "}
										<span className="dk-cat-hk">await</span> post(endpoint,
										body);
									</td>
								</tr>
								<tr data-d="d">
									<td className="ln">85</td>
									<td className="ln" />
									<td className="sg">−</td>
									<td className="code">
										<span className="dk-cat-hk">if</span> (!res.ok){" "}
										<span className="dk-cat-hk">throw</span> err;
									</td>
								</tr>
								<tr data-d="a">
									<td className="ln" />
									<td className="ln">85</td>
									<td className="sg">+</td>
									<td className="code">
										<span className="dk-cat-hk">const</span> delay = nextDelay(
										<span className="dk-cat-hn">0</span>,{" "}
										<span className="dk-cat-hs">&quot;30s&quot;</span>);{" "}
										<span className="dk-cat-hc">{"// first retry"}</span>
									</td>
								</tr>
							</tbody>
						</table>
					</div>
					<ol className="dk-cat-tx" aria-label="A run's transcript">
						<li data-k="say">
							<span className="t">00:22</span>
							<span className="k">said</span>
							<span className="txt">
								The first attempt has no delay. Fixing.
							</span>
							<span className="st" />
						</li>
						<li data-k="edit">
							<span className="t">00:23</span>
							<span className="k" />
							<span className="txt">
								<span className="tool">Edit</span>{" "}
								<span className="dk-cat-mono">src/delivery/retry.ts</span>{" "}
								<span className="dk-cat-add">+1</span>{" "}
								<span className="dk-cat-del">−1</span>
							</span>
							<span className="st ok" role="img" aria-label="succeeded">
								<svg
									viewBox="0 0 12 12"
									width="12"
									height="12"
									aria-hidden="true"
									focusable="false"
								>
									<path
										d="M2 6.5l2.6 2.6L10 3.4"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.6"
										strokeLinecap="round"
										strokeLinejoin="round"
									/>
								</svg>
							</span>
						</li>
						<li data-k="tool">
							<span className="t">00:24</span>
							<span className="k" />
							<span className="txt">
								<span className="tool">Bash</span>{" "}
								<span className="dk-cat-mono">bun test</span>
								<span className="out">6 pass, 0 fail</span>
							</span>
							<span className="st ok" role="img" aria-label="succeeded">
								<svg
									viewBox="0 0 12 12"
									width="12"
									height="12"
									aria-hidden="true"
									focusable="false"
								>
									<path
										d="M2 6.5l2.6 2.6L10 3.4"
										fill="none"
										stroke="currentColor"
										strokeWidth="1.6"
										strokeLinecap="round"
										strokeLinejoin="round"
									/>
								</svg>
							</span>
						</li>
						<li data-k="you">
							<span className="t">00:25</span>
							<span className="k">you</span>
							<span className="txt">Make sure 429 respects Retry-After.</span>
							<span className="st" />
						</li>
						<li data-k="think">
							<span className="t">00:26</span>
							<span className="k">thought</span>
							<span className="txt">
								Retry-After can be a date, not seconds.
							</span>
							<span className="st" />
						</li>
						<li data-k="live">
							<span className="t" />
							<span className="k" />
							<span className="txt">
								<span className="dk-cat-pip" aria-hidden="true" /> working…
							</span>
							<span className="st" />
						</li>
					</ol>
				</div>
			</Part>

			<Part
				id="charts"
				title="Charts and metrics"
				why="A trace is one chalk line and one sun dot at “now”. Meters are thin rules with the number in words; above 80% they turn sun and say “high”. Every chart has a text equivalent for screen readers."
			>
				<div className="dk-chalk dk-cat-stage dk-cat-grid2">
					<div>
						<div className="dk-cat-meter">
							<span className="ml">5 hours</span>
							<span className="dk-cat-mbar" role="img" aria-label="62 percent">
								<u style={{ width: "62%" }} />
							</span>
							<span className="mv">62%</span>
						</div>
						<div className="dk-cat-meter" data-high="">
							<span className="ml">7 days</span>
							<span
								className="dk-cat-mbar"
								role="img"
								aria-label="83 percent, high"
							>
								<u style={{ width: "83%" }} />
								<i style={{ left: "80%" }} />
							</span>
							<span className="mv">83% · high</span>
						</div>
						<div className="dk-cat-budget">
							<span>Harbor</span>
							<span
								className="dk-cat-mbar"
								role="img"
								aria-label="78 percent of the budget"
							>
								<u style={{ width: "78%" }} />
							</span>
							<span className="dk-cat-mono">$31.40 of $40</span>
							<small>this week</small>
						</div>
					</div>
					<div className="dk-cat-hm">
						CPU 41%
						<svg
							className="dk-cat-trace"
							viewBox="0 0 160 30"
							width="160"
							height="30"
							role="img"
							aria-label="CPU over the last hour: between 10 and 22 percent, now 14"
						>
							<polyline points="0,22 14,19 29,20 43,17 58,13 72,15 87,14 101,11 116,10 130,15 145,16 160,14" />
							<circle cx="160" cy="14" r="2.6" />
						</svg>
						<span
							className="dk-cat-trail"
							role="img"
							aria-label="Eight events in the last minutes"
						>
							{[6, 12, 4, 15, 9, 13, 7, 11].map((h, i) => (
								// biome-ignore lint/suspicious/noArrayIndexKey: a fixed specimen row
								<i key={i} style={{ height: h }} />
							))}
						</span>
					</div>
				</div>
			</Part>

			<Part
				id="time"
				title="Time and the plan"
				why="The route (plan lens), the timeline's spans and marks, and the since-you-left rule share the same shapes."
			>
				<div className="dk-chalk dk-cat-stage">
					<svg
						className="dk-cat-svg"
						viewBox="0 0 900 120"
						role="img"
						aria-label="A route: two tasks landed, one working, one needs you, then the goal"
					>
						<path className="dk-cat-edge" data-s="done" d="M60 40 H240" />
						<path className="dk-cat-edge" data-s="active" d="M240 40 H420" />
						<path className="dk-cat-edge" d="M420 40 H600" />
						<g
							className="dk-cat-node"
							data-s="done"
							transform="translate(60 40)"
						>
							<circle className="dot" r="10" />
							<text y="38">Landed</text>
						</g>
						<g
							className="dk-cat-node"
							data-s="done"
							transform="translate(240 40)"
						>
							<circle className="dot" r="10" />
							<text y="38">Landed</text>
						</g>
						<g
							className="dk-cat-node"
							data-s="live"
							transform="translate(420 40)"
						>
							<circle className="dot" r="14" />
							<ellipse className="eye" cx="-3.6" cy="-1" rx="1.5" ry="2.9" />
							<ellipse className="eye" cx="3.6" cy="-1" rx="1.5" ry="2.9" />
							<text y="38">Working</text>
						</g>
						<g
							className="dk-cat-node"
							data-s="held"
							transform="translate(600 40)"
						>
							<circle className="dot" r="10" />
							<circle className="inner" r="3.5" />
							<text y="38">Needs you</text>
						</g>
						<g
							className="dk-cat-node"
							data-s="goal"
							transform="translate(800 40)"
						>
							<circle className="dot" r="13" />
							<circle className="inner" r="6" />
							<text y="38">The goal</text>
						</g>
					</svg>
					<svg
						className="dk-cat-svg"
						viewBox="0 0 900 70"
						role="img"
						aria-label="A timeline: a span that landed, one that failed, one still working, a question, and the line where you left"
					>
						<rect
							className="sp-done"
							x="20"
							y="10"
							width="200"
							height="10"
							rx="5"
						/>
						<circle className="mk-land" cx="220" cy="15" r="6" />
						<rect
							className="sp-failed"
							x="260"
							y="10"
							width="90"
							height="10"
							rx="5"
						/>
						<path className="mk-fail" d="M346 11l8 8m0-8l-8 8" />
						<rect
							className="sp-live"
							x="420"
							y="10"
							width="200"
							height="10"
							rx="5"
						/>
						<circle className="mk-ask" cx="680" cy="15" r="5.5" />
						<path className="bt" d="M760 8l4 5-4 5-4-5z" />
						<line className="leftline" x1="380" x2="380" y1="0" y2="60" />
						<text className="lefttxt" x="386" y="50">
							you left, 18:40
						</text>
						<line className="nowline" x1="880" x2="880" y1="0" y2="60" />
					</svg>
				</div>
			</Part>

			<Part
				id="states"
				title="Empty, loading, error, offline"
				why="The lead says it, in one sentence. Loading is still lines that fade in after 400 ms (no shimmer: nothing is happening yet). Offline freezes and dates everything."
			>
				<div className="dk-cat__two">
					<div className="dk-chalk dk-board dk-cat__demo">
						<Empty action={<Button size="sm">Add a task</Button>}>
							A blank page. Tell me where we&rsquo;re going.
						</Empty>
						<Loading />
						<ErrorLine action={<Button size="sm">Try again</Button>}>
							I don&rsquo;t have a record that answers that, so I won&rsquo;t
							guess.
						</ErrorLine>
					</div>
					<div className="dk-cat__stack">
						<div className="dk-banner" role="status">
							<span>
								I lost the connection 4 min ago. What you see is as of then.
							</span>
							<Button variant="link" size="sm">
								Try again
							</Button>
						</div>
						<div className="dk-banner" role="status">
							<span>Reconnecting…</span>
						</div>
						<Empty>
							A blank room. Add a desk and I&rsquo;ll show you who&rsquo;s
							where.
						</Empty>
					</div>
				</div>
			</Part>

			<Part
				id="overlays"
				title="Overlays"
				why="Peek (anchored, small), sheet (paper over the dimmed desk, for rare forms and destructive confirmations), the palette, tooltips for claims and toasts for receipts that need no decision."
			>
				<div className="dk-cat__row">
					<Tip label="Nothing has confirmed it yet." heading="An agent told me">
						<Button size="sm">Hover for a tip</Button>
					</Tip>
					<Menu
						trigger={<Button size="sm">Menu</Button>}
						footer="Lean in is remembered for this kind of screen."
						items={[
							{
								id: "a",
								label: "Hold on",
								hint: "Pause new work",
								onSelect: () => {},
							},
							{ id: "sep", separator: true },
							{
								id: "b",
								label: "Settings",
								key: "g s",
								current: true,
								onSelect: () => {},
							},
						]}
					/>
					<Peek
						open={false}
						onOpenChange={() => {}}
						trigger={<Button size="sm">Peek</Button>}
						title="Session test"
						status="failed"
					>
						A test that fails when two sessions write at once.
					</Peek>
					<Sheet open={false} onOpenChange={() => {}} title="Name the project">
						<SheetActions>
							<Button variant="primary">Save</Button>
						</SheetActions>
					</Sheet>
					<Confirm
						open={false}
						onOpenChange={() => {}}
						title="Stop Claude on Retry queue?"
						body="The run ends now. Its commits stay on its branch."
						confirmLabel="Stop the run"
						tone="danger"
						onConfirm={() => {}}
					/>
				</div>
			</Part>
		</div>
	);
}
