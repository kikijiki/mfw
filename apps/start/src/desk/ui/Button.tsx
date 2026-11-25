import {
	type ComponentPropsWithoutRef,
	forwardRef,
	type ReactNode,
} from "react";
import { cx } from "./cx";
import { Tip } from "./Tip";

export type ButtonVariant = "default" | "primary" | "link" | "danger";

export interface ButtonProps extends ComponentPropsWithoutRef<"button"> {
	/** `primary` is the one yes on a note; `danger` stops or deletes; `link` is a quiet underline. */
	variant?: ButtonVariant;
	size?: "md" | "sm";
	/** The work is in flight: the button stays put, says so to assistive tech and ignores clicks. */
	pending?: boolean;
}

/** A pill. Never submits a form unless asked (`type="submit"`). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
	function Button(
		{
			variant = "default",
			size = "md",
			pending,
			type = "button",
			className,
			onClick,
			...props
		},
		ref,
	) {
		return (
			<button
				ref={ref}
				type={type}
				className={cx("dk-btn", className)}
				data-variant={variant}
				data-size={size}
				aria-busy={pending ? true : undefined}
				onClick={pending ? undefined : onClick}
				{...props}
			/>
		);
	},
);

export interface IconButtonProps
	extends Omit<ComponentPropsWithoutRef<"button">, "children" | "aria-label"> {
	/** The accessible name. An icon alone is never a name. */
	label: string;
	/** The icon: a 24x24 SVG that draws with `currentColor`. */
	icon: ReactNode;
	variant?: "default" | "primary";
	size?: "md" | "sm";
	/** Pressed state for a toggle (`aria-pressed`). */
	pressed?: boolean;
	/** Extra words in a tooltip (a key, a verb phrase); omit when `label` says it all. */
	tip?: string;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
	function IconButton(
		{
			label,
			icon,
			variant = "default",
			size = "md",
			pressed,
			tip,
			type = "button",
			className,
			...props
		},
		ref,
	) {
		const button = (
			<button
				ref={ref}
				type={type}
				className={cx("dk-iconbtn", className)}
				data-variant={variant}
				data-size={size}
				aria-label={label}
				aria-pressed={pressed}
				{...props}
			>
				<span aria-hidden="true" style={{ display: "contents" }}>
					{icon}
				</span>
			</button>
		);
		return tip ? <Tip label={tip}>{button}</Tip> : button;
	},
);
