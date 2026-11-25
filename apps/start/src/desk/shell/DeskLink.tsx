import type { ComponentPropsWithoutRef } from "react";
import { withBase } from "~/routes";

/**
 * An in-app link: a real `<a href>` (middle-click, copy address and the
 * status bar work); a plain left click goes through the router. `to` is an
 * in-app path without the mount prefix.
 */
export function DeskLink({
	to,
	navigate,
	onClick,
	...rest
}: Omit<ComponentPropsWithoutRef<"a">, "href"> & {
	to: string;
	navigate: (to: string) => void;
}) {
	return (
		<a
			{...rest}
			href={withBase(to)}
			onClick={(e) => {
				onClick?.(e);
				if (e.defaultPrevented) return;
				// A modified click belongs to the browser: new tab, new window.
				if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
					return;
				e.preventDefault();
				navigate(to);
			}}
		/>
	);
}
