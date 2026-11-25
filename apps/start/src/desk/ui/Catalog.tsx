import { Send } from "lucide-react";
import { useState } from "react";
import { MotionCatalog } from "../motion/MotionCatalog";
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
	return (
		<div
			className="dk-paper"
			style={{
				background: "var(--room)",
				color: "var(--ink)",
				fontFamily: "var(--font-text)",
				fontSize: "var(--fs-b)",
				padding: 24,
				display: "grid",
				gap: 24,
				maxWidth: 1100,
			}}
		>
			<section
				aria-label="Buttons and chips"
				style={{
					display: "flex",
					flexWrap: "wrap",
					gap: 8,
					alignItems: "center",
				}}
			>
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
			</section>

			<section aria-label="Claims">
				<p style={{ fontSize: "var(--fs-xl)", lineHeight: 1.5, margin: 0 }}>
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
				<div
					style={{ display: "flex", gap: 8, marginTop: 8, flexWrap: "wrap" }}
				>
					<Chip claim="host-observed">checks passed</Chip>
					<Chip claim="agent-reported">backoff is done</Chip>
					<Chip claim="inference">low risk</Chip>
				</div>
			</section>

			<section
				aria-label="Notes"
				style={{ display: "grid", gap: 12, maxWidth: 520 }}
			>
				<Note
					title="Spend $18 more this week?"
					actions={
						<>
							<Button variant="primary">Yes, go ahead</Button>
							<Button>Not this time</Button>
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
			</section>

			<section
				aria-label="Controls"
				style={{ display: "grid", gap: 8, maxWidth: 520 }}
			>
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
			</section>

			<Chalk
				className="dk-board"
				// The screen: the same primitives, chalk roles.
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
						<div
							style={{
								display: "flex",
								gap: 8,
								flexWrap: "wrap",
								alignItems: "center",
							}}
						>
							<Button variant="primary">Ask about this</Button>
							<Button>Open the agent's run</Button>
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
						<Empty action={<Button size="sm">Add a task</Button>}>
							A blank page. Tell me where we're going.
						</Empty>
						<Loading />
						<ErrorLine action={<Button size="sm">Try again</Button>}>
							I don't have a record that answers that, so I won't guess.
						</ErrorLine>
					</div>
				</TabPanel>
			</Chalk>

			<section
				aria-label="Overlays"
				style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
			>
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
			</section>
			<MotionCatalog />
		</div>
	);
}
