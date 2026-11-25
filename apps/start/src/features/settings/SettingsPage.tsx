import { Page, PageHeader, Panel, Scroller } from "../../components/Page";
import {
	DENSITIES,
	type Density,
	LIGHT_CHOICES,
	LIGHT_LABEL,
	type LightChoice,
} from "../../desk/ui/appearance";
import { useAppearance } from "../../desk/ui/useAppearance";
import { Segmented, Setting } from "./controls";
import { HealthPanel } from "./HealthPanel";
import { OpenRouterSettingsPanel } from "./OpenRouterSettingsPanel";
import { PasskeysPanel } from "./PasskeysPanel";
import { ProvidersPanel } from "./ProvidersPanel";
import { RunPodSettingsPanel } from "./RunPodSettingsPanel";
import { SessionPanel } from "./SessionPanel";
import { TokensPanel } from "./TokensPanel";

/** Global machine/browser settings. Project policy stays on each project. */

export const SETTINGS_SECTIONS = [
	"providers",
	"runpod",
	"openrouter",
	"appearance",
	"health",
] as const;
export type SettingsTab = (typeof SETTINGS_SECTIONS)[number];

/**
 * Coerce anything into a known tab, or null.
 *
 * The route's `validateSearch` receives `Record<string, unknown>` for a real
 * reason: TanStack's search parser turns `?tab=1` into the NUMBER 1 and
 * `?tab=true` into the BOOLEAN true, so a `typeof === "string"` guard is load
 * bearing, not decoration. Anything else, including the retired `?tab=project`
 *, yields null and opens the page at the top rather than throwing.
 */
export function parseSettingsTab(value: unknown): SettingsTab | null {
	return typeof value === "string" &&
		(SETTINGS_SECTIONS as readonly string[]).includes(value)
		? (value as SettingsTab)
		: null;
}

export interface SettingsPageProps {
	/** Tab to reveal on arrival, from `?tab=`. */
	tab: SettingsTab | null;
	/** Writes selection back to `?tab=` so browser history and deep links agree. */
	onTabChange: (tab: SettingsTab) => void;
}

export function SettingsPage({ tab, onTabChange }: SettingsPageProps) {
	// The URL is the state. Keeping each panel mounted below also retains local
	// drafts and open dialogs when an operator briefly checks another section.
	const active = tab ?? "providers";
	const runpodActive = active === "runpod";
	const openrouterActive = active === "openrouter";
	return (
		<Page className="h-full">
			<PageHeader title="Settings" />
			<Scroller className="flex flex-col gap-3 p-3">
				<Segmented
					label="Settings section"
					value={active}
					options={[
						"providers",
						"runpod",
						"openrouter",
						"appearance",
						"health",
					]}
					onChange={(value) => onTabChange(value as SettingsTab)}
				/>
				<section hidden={active !== "providers"}>
					<ProvidersPanel />
				</section>
				<section hidden={!runpodActive}>
					<RunPodSettingsPanel />
				</section>
				<section hidden={!openrouterActive}>
					<OpenRouterSettingsPanel />
				</section>
				<section hidden={active !== "appearance"}>
					<Panel title="Appearance">
						<AppearanceSection />
					</Panel>
				</section>
				<section hidden={active !== "health"}>
					<HealthPanel active={active === "health"} />
				</section>
				<Panel title="Session">
					<SessionPanel />
				</Panel>
				<Panel title="Passkeys">
					<PasskeysPanel />
				</Panel>
				<Panel title="API tokens">
					<TokensPanel />
				</Panel>
			</Scroller>
		</Page>
	);
}

function AppearanceSection() {
	const { light, setLight, density, setDensity } = useAppearance();
	return (
		<div className="flex flex-col gap-3">
			<Setting label="light">
				<Segmented
					label="Light"
					value={LIGHT_LABEL[light]}
					options={LIGHT_CHOICES.map((c) => LIGHT_LABEL[c])}
					onChange={(v) =>
						setLight(
							LIGHT_CHOICES.find((c) => LIGHT_LABEL[c] === v) as LightChoice,
						)
					}
				/>
			</Setting>
			<Setting label="density">
				<Segmented
					label="Density"
					value={density}
					options={[...DENSITIES]}
					onChange={(v) => setDensity(v as Density)}
				/>
			</Setting>
		</div>
	);
}
