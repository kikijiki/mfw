import type { ComponentPropsWithoutRef } from "react";
import { cx } from "./cx";

/**
 * The two surfaces. PAPER (the room, the lead's side, notes, sheets) is where
 * people talk and decide; CHALK (the lead's screen) is where things are shown.
 * Primitives read the surface's roles, so they are right on either. Anything
 * you must decide is paper, even inside chalk: wrap it in `<Paper>`.
 */
export function Paper({
	className,
	...props
}: ComponentPropsWithoutRef<"div">) {
	return <div className={cx("dk-paper", className)} {...props} />;
}

export function Chalk({
	className,
	...props
}: ComponentPropsWithoutRef<"div">) {
	return <div className={cx("dk-chalk", className)} {...props} />;
}
