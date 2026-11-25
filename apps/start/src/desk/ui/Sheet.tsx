import { AlertDialog, Dialog } from "radix-ui";
import { Fragment, type ReactNode, useState } from "react";
import { Button } from "./Button";
import { Input } from "./Form";

interface OverlayProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	/** Mount in <body> (default). `false` keeps it in place: server render and tests. */
	portal?: boolean;
}

/**
 * A sheet: paper over the dimmed desk, for the rare form and the consequential
 * confirmation. Modal: focus moves in, Tab stays inside, Escape and the scrim
 * close it, and focus returns to what opened it.
 */
export function Sheet({
	open,
	onOpenChange,
	portal = true,
	title,
	kicker,
	description,
	closeLabel = "Close",
	children,
}: OverlayProps & {
	title: string;
	kicker?: string;
	description?: string;
	closeLabel?: string;
	children?: ReactNode;
}) {
	const Wrap = portal ? Dialog.Portal : Fragment;
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Wrap>
				<Dialog.Overlay className="dk-scrim" />
				{/* No description: say so, so Radix does not look for one. */}
				<Dialog.Content
					className="dk-sheet"
					{...(description ? {} : { "aria-describedby": undefined })}
				>
					{kicker ? <p className="dk-sheet__kicker">{kicker}</p> : null}
					<Dialog.Title className="dk-sheet__title">{title}</Dialog.Title>
					{description ? (
						<Dialog.Description className="dk-sheet__desc">
							{description}
						</Dialog.Description>
					) : null}
					{children}
					<Dialog.Close className="dk-sheet__close">{closeLabel}</Dialog.Close>
				</Dialog.Content>
			</Wrap>
		</Dialog.Root>
	);
}

/** The row of buttons at the foot of a sheet. */
export function SheetActions({ children }: { children: ReactNode }) {
	return <div className="dk-sheet__actions">{children}</div>;
}

/**
 * Confirm: the destructive question. The safe choice (Cancel) is focused
 * first; Escape cancels; the dialog is an `alertdialog`. For a wipe, `expect`
 * makes the owner type the name before the button works.
 */
export function Confirm({
	open,
	onOpenChange,
	portal = true,
	title,
	body,
	confirmLabel,
	cancelLabel = "Cancel",
	tone = "default",
	expect,
	onConfirm,
}: OverlayProps & {
	title: string;
	body: ReactNode;
	confirmLabel: string;
	cancelLabel?: string;
	tone?: "default" | "danger";
	/** The exact text to type before the confirm button is enabled. */
	expect?: string;
	onConfirm: () => void;
}) {
	const [typed, setTyped] = useState("");
	const Wrap = portal ? AlertDialog.Portal : Fragment;
	const ready = expect === undefined || typed === expect;
	return (
		<AlertDialog.Root
			open={open}
			onOpenChange={(next) => {
				if (!next) setTyped("");
				onOpenChange(next);
			}}
		>
			<Wrap>
				<AlertDialog.Overlay className="dk-scrim" />
				<AlertDialog.Content className="dk-sheet">
					<AlertDialog.Title className="dk-sheet__title">
						{title}
					</AlertDialog.Title>
					<AlertDialog.Description asChild>
						<div className="dk-sheet__desc">{body}</div>
					</AlertDialog.Description>
					{expect !== undefined ? (
						<Input
							label={`Type ${expect} to confirm`}
							value={typed}
							onChange={(e) => setTyped(e.target.value)}
							autoComplete="off"
						/>
					) : null}
					<SheetActions>
						<AlertDialog.Cancel asChild>
							<Button>{cancelLabel}</Button>
						</AlertDialog.Cancel>
						<AlertDialog.Action asChild>
							<Button
								variant={tone === "danger" ? "danger" : "primary"}
								disabled={!ready}
								onClick={onConfirm}
							>
								{confirmLabel}
							</Button>
						</AlertDialog.Action>
					</SheetActions>
				</AlertDialog.Content>
			</Wrap>
		</AlertDialog.Root>
	);
}
