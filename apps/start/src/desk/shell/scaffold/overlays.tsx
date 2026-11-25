/**
 * The old overlays that stay mounted over every screen until their rebuilt
 * versions land: Find or ask (the command palette, ⌘K), the keyboard help,
 * the passkey notices and the add-project dialog. They are dialogs, not
 * pages, and removing them would remove a way to do something (add a project,
 * jump to a task) before its replacement exists.
 *
 * Temporary, like the rest of this directory.
 */

import "../../../styles/tokens.css";
import { KeyboardHelp } from "../../../components/KeyboardHelp";
import { PasskeyNotices } from "../../../components/PasskeyNotices";
import {
	GlobalDispatchButton,
	ProjectDispatchButton,
} from "../../../features/dispatch/DispatchControls";
import { CommandPalette } from "../../../features/palette/CommandPalette";
import { AddProjectDialog } from "../../../features/projects/AddProjectDialog";
import { useUsageFeed } from "../../../features/usage/UsageMeters";

export function LegacyOverlays({
	project,
	addDeskOpen,
	onAddDeskOpenChange,
}: {
	project: string | undefined;
	addDeskOpen: boolean;
	onAddDeskOpenChange: (open: boolean) => void;
}) {
	// The one 60 s usage refetch and change subscription; the old pages only read the cache.
	useUsageFeed();
	return (
		<>
			<KeyboardHelp />
			<CommandPalette project={project} />
			<PasskeyNotices />
			<AddProjectDialog open={addDeskOpen} onOpenChange={onAddDeskOpenChange} />
		</>
	);
}

/**
 * The dispatch switches: this desk's start/stop, and the global one (whether
 * mfw starts new work anywhere, with the daemon's status). The old sidebar and
 * project header carried them; they stay on the chrome until the board's "How
 * work starts" sheet and the room menu rebuild them, because a stop switch
 * must not disappear while agents can still be started.
 */
export function LegacyChromeExtras({ project }: { project: string | null }) {
	return (
		<>
			{project ? (
				<ProjectDispatchButton project={project} variant="icon" />
			) : null}
			<GlobalDispatchButton variant="icon" />
		</>
	);
}
