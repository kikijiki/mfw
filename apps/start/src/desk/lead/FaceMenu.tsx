import { type ReactNode, useState } from "react";
import { Menu, type MenuItem } from "../ui/Menu";
import { Confirm } from "../ui/Sheet";
import type { Dispatch } from "./dispatch";

/**
 * The menu behind the lead's face. On a desk: Hold on or Carry on (the lead's
 * own pause, `brain.setPaused`: the agents keep working), What did I miss, The
 * lead's plan, Settings for this desk, and the desk's stop switch. At Home: the
 * master stop, Capacity and Settings. The stop switches live here, not in the
 * bar, so a stray click on the chrome cannot stop anything.
 *
 * Starting again asks first (it spends a subscription); stopping does not.
 */
export interface DeskMenuProps {
	kind: "desk";
	name: string;
	/** Is the lead on hold? `null` when there is no lead to hold. */
	paused: boolean | null;
	canHold: boolean;
	onHold: (paused: boolean) => void;
	onSince: () => void;
	onPlan: () => void;
	onSettings: () => void;
	dispatch: Dispatch;
	light?: LightSwitch;
}

/** The Lamp switch, offered here on a phone where the bar has no room for it. */
export interface LightSwitch {
	lamp: boolean;
	toggle: () => void;
}

export interface HomeMenuProps {
	kind: "home";
	onCapacity: () => void;
	onSettings: () => void;
	dispatch: Dispatch;
	light?: LightSwitch;
}

export function FaceMenu({
	trigger,
	...props
}: (DeskMenuProps | HomeMenuProps) & { trigger: ReactNode }) {
	const [confirm, setConfirm] = useState(false);
	const { dispatch } = props;
	const everywhere = props.kind === "home";

	const stopItem: MenuItem = dispatch.playing
		? {
				id: "stop",
				label: everywhere
					? "Stop starting new work everywhere"
					: "Stop starting new work here",
				hint: "Agents already running finish. Nothing new starts.",
				disabled: dispatch.pending,
				onSelect: dispatch.stop,
			}
		: {
				id: "start",
				label: everywhere
					? "Start new work again everywhere"
					: "Start new work again here",
				hint:
					dispatch.playing === null
						? "I can't read the dispatch state yet."
						: dispatch.canStart
							? "Starting spends your subscription, so I ask first."
							: "A desk's state can't be read, so starting is held back.",
				disabled: dispatch.pending || !dispatch.canStart,
				onSelect: () => setConfirm(true),
			};

	const items: MenuItem[] =
		props.kind === "desk"
			? [
					props.paused
						? {
								id: "carry-on",
								label: "Carry on",
								hint: "Let your lead make decisions again",
								disabled: !props.canHold,
								onSelect: () => props.onHold(false),
							}
						: {
								id: "hold-on",
								label: "Hold on a moment",
								hint: "Your lead stops deciding. Agents keep working.",
								disabled: !props.canHold,
								onSelect: () => props.onHold(true),
							},
					{
						id: "since",
						label: "What did I miss?",
						hint: "The story since you left",
						onSelect: props.onSince,
					},
					{
						id: "plan",
						label: "The lead's plan",
						hint: "Its plan, decisions and turns",
						onSelect: props.onPlan,
					},
					{
						id: "settings",
						label: "Settings for this desk",
						onSelect: props.onSettings,
					},
					{ id: "sep", separator: true },
					stopItem,
				]
			: [
					stopItem,
					{
						id: "capacity",
						label: "Capacity",
						hint: "Machines, subscriptions, budgets",
						onSelect: props.onCapacity,
					},
					{
						id: "settings",
						label: "Settings",
						hint: "Passkeys, tokens, health",
						onSelect: props.onSettings,
					},
				];

	if (props.light) {
		const { lamp, toggle } = props.light;
		items.push(
			{ id: "sep-light", separator: true },
			{
				id: "light",
				label: lamp ? "Switch to daylight" : "Switch to the lamp",
				onSelect: toggle,
			},
		);
	}

	return (
		<>
			<Menu trigger={trigger} items={items} />
			<Confirm
				open={confirm}
				onOpenChange={setConfirm}
				title={
					everywhere ? "Start new work everywhere?" : "Start new work here?"
				}
				body="New agents start again, and they use your subscription. Agents already running are not affected."
				confirmLabel="Start"
				onConfirm={() => {
					setConfirm(false);
					dispatch.start();
				}}
			/>
		</>
	);
}
