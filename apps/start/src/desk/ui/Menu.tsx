import { DropdownMenu } from "radix-ui";
import { Fragment, type ReactNode } from "react";

export type MenuItem =
	| {
			id: string;
			label: string;
			/** One quiet line under the label. */
			hint?: string;
			/** A small decorative picture before the label (a lead's face); the words carry what it shows. */
			icon?: ReactNode;
			/** The key, as the keyboard help prints it. */
			key?: string;
			/** The one that is on now (a view, a light): marked in a stripe and `aria-current`. */
			current?: boolean;
			disabled?: boolean;
			tone?: "danger";
			onSelect: () => void;
	  }
	| { id: string; separator: true };

/**
 * A menu: paper, keyboard-complete (arrows, Home/End, type-ahead, Enter or
 * Space to choose, Escape to close, focus back on the trigger). The trigger is
 * the caller's own element (`asChild`), so it is a real button with
 * `aria-haspopup="menu"`.
 */
export function Menu({
	trigger,
	items,
	footer,
	align = "start",
	portal = true,
	open,
	onOpenChange,
}: {
	trigger: ReactNode;
	items: readonly MenuItem[];
	/** A closing italic line ("Lean in is remembered for this kind of screen"). */
	footer?: string;
	align?: "start" | "center" | "end";
	portal?: boolean;
	open?: boolean;
	onOpenChange?: (open: boolean) => void;
}) {
	const Wrap = portal ? DropdownMenu.Portal : Fragment;
	return (
		<DropdownMenu.Root open={open} onOpenChange={onOpenChange}>
			<DropdownMenu.Trigger asChild>{trigger}</DropdownMenu.Trigger>
			<Wrap>
				<DropdownMenu.Content
					className="dk-menu"
					align={align}
					sideOffset={6}
					collisionPadding={8}
				>
					{items.map((item) =>
						"separator" in item ? (
							<DropdownMenu.Separator key={item.id} className="dk-menu__sep" />
						) : (
							<DropdownMenu.Item
								key={item.id}
								className="dk-menu__item"
								data-tone={item.tone}
								aria-current={item.current ? "true" : undefined}
								disabled={item.disabled}
								onSelect={item.onSelect}
							>
								{item.icon ? (
									<span className="dk-menu__icon">{item.icon}</span>
								) : null}
								<span className="dk-menu__words">
									{item.label}
									{item.hint ? (
										<small className="dk-menu__hint">{item.hint}</small>
									) : null}
								</span>
								{item.key ? (
									<kbd className="dk-menu__key">{item.key}</kbd>
								) : null}
							</DropdownMenu.Item>
						),
					)}
					{footer ? <div className="dk-menu__foot">{footer}</div> : null}
				</DropdownMenu.Content>
			</Wrap>
		</DropdownMenu.Root>
	);
}
