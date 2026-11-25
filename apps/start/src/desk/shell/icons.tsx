import type { ReactNode } from "react";

/** The few glyphs the chrome and the screen head need: 24x24, `currentColor`, no emoji. */

/** Every glyph is decoration: the button or link around it carries the name. */
function Svg({
	children,
	strokeWidth = 1.7,
}: {
	children: ReactNode;
	strokeWidth?: number;
}) {
	return (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={strokeWidth}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
		>
			{children}
		</svg>
	);
}

export const SearchIcon = () => (
	<Svg>
		<circle cx="10.5" cy="10.5" r="6" />
		<path d="M15 15l5 5" />
	</Svg>
);

export const PileIcon = () => (
	<Svg>
		<path d="M5 8h12v11H5z" />
		<path d="M8 5h11v11" />
	</Svg>
);

export const MenuIcon = () => (
	<Svg>
		<path d="M4 7h16M4 12h16M4 17h16" />
	</Svg>
);

export const PlusIcon = () => (
	<Svg>
		<path d="M12 5v14M5 12h14" />
	</Svg>
);

export const BackIcon = () => (
	<Svg>
		<path d="M19 12H6M11 6l-6 6 6 6" />
	</Svg>
);

export const ForwardIcon = () => (
	<Svg>
		<path d="M5 12h13M13 6l6 6-6 6" />
	</Svg>
);

/** Lean in: the screen takes the room; the arrow flips when you are leaning in. */
export const LeanIcon = () => (
	<Svg>
		<path d="M4 5v14M9 12h11M14 7l-5 5 5 5" />
	</Svg>
);

export const CaretIcon = () => (
	<Svg strokeWidth={2}>
		<path d="M7 10l5 5 5-5" />
	</Svg>
);

export const MicIcon = () => (
	<Svg>
		<rect x="9" y="3" width="6" height="11" rx="3" />
		<path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
	</Svg>
);

/** Send: the same arrow as Forward, drawn once more under its own name. */
export const SendIcon = ForwardIcon;
