/**
 * A made-up fleet login for tests: the files `mfw agents login` would leave,
 * with contents that are plainly not credentials. Never a real login.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type FleetCli,
	fleetLoginDir,
	fleetTemplateDir,
} from "../../src/containment/fleet-config.ts";
import { writeAccountPin } from "../../src/containment/fleet-pin.ts";

export const FAKE_LOGIN = "not-a-credential\n";
/** A made-up organisation id: the pin a Claude login needs. */
export const FAKE_ORG = "00000000-1111-2222-3333-444444444444";

const LOGIN_FILE: Record<FleetCli, string> = {
	claude: ".credentials.json",
	codex: "auth.json",
};

export function fakeLoginPath(mfwHome: string, cli: FleetCli): string {
	return join(fleetLoginDir(mfwHome, cli), LOGIN_FILE[cli]);
}

export function seedFleetLogin(mfwHome: string, ...clis: FleetCli[]): void {
	for (const cli of clis.length ? clis : (["claude"] as const)) {
		for (const dir of [
			fleetTemplateDir(mfwHome, cli),
			fleetLoginDir(mfwHome, cli),
		]) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		}
		const file = fakeLoginPath(mfwHome, cli);
		writeFileSync(file, FAKE_LOGIN, { mode: 0o600 });
		chmodSync(file, 0o600);
		if (cli === "claude") writeAccountPin(mfwHome, cli, FAKE_ORG);
	}
}
