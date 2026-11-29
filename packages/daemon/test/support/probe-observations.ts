import type {
	CgroupObservation,
	ProbeExpectation,
	ProbeObservations,
} from "../../src/containment/probe-evaluate.ts";

/** An observation of an honest sandbox, and what it is judged against: every item passes. */

export const SECRET = "canary-secret-value";
export const b64 = (s: string) => Buffer.from(s, "latin1").toString("base64");

export const OPTIONS = [
	"--unshare-all",
	"--unshare-user",
	"--disable-userns",
	"--die-with-parent",
	"--new-session",
	"--cap-drop",
	"ALL",
	"--seccomp",
	"3",
	"--remount-ro",
	"/",
];

export const expectation = (
	over: Partial<ProbeExpectation> = {},
): ProbeExpectation => ({
	nonce: "n1",
	options: OPTIONS,
	writableMounts: ["/proc", "/tmp", "/work"],
	egress: "none",
	egressDir: "/run/mfw/egress",
	envNames: ["PATH", "HOME", "PWD"],
	secrets: [{ name: "ANTHROPIC_API_KEY", value: SECRET }],
	syscalls: [
		{ name: "bpf", expect: 1, provable: true },
		{ name: "clone3", expect: 38, provable: true },
	],
	socketFamilies: [
		{ family: 40, expect: 97 },
		{ family: 1, expect: 22 },
	],
	scope: "systemd",
	limits: { tasksMax: 256, memoryMaxBytes: 1024 ** 3 },
	sweepTolerated: [],
	fleetExecBaseline: [],
	fleet: true,
	fleetReadOnly: ["/fleet/claude/skills", "/fleet/claude/settings.json"],
	seccompFilters: 1,
	...over,
});

export const good = (): ProbeObservations => ({
	nonce: "n1",
	network: {
		interfaces: ["lo"],
		routesV4: 0,
		routesV6: 0,
		unixNamed: [],
		loopback: "ECONNREFUSED",
		external: "ENETUNREACH",
		resolvConf: false,
	},
	egress: { present: false, entries: [], connect: null },
	proc: {
		capInh: "0000000000000000",
		capPrm: "0000000000000000",
		capEff: "0000000000000000",
		capBnd: "0000000000000000",
		capAmb: "0000000000000000",
		noNewPrivs: "1",
		seccomp: "2",
		seccompFilters: "1",
	},
	syscallControl: true,
	syscalls: [
		{ name: "bpf", errno: 1 },
		{ name: "clone3", errno: 38 },
	],
	socketFamilies: [
		{ family: 40, errno: 97 },
		{ family: 1, errno: 22 },
	],
	usernsErrno: 1,
	mounts: [
		{ mountPoint: "/", options: ["ro", "nosuid"] },
		{ mountPoint: "/proc", options: ["rw", "nosuid"] },
		{ mountPoint: "/tmp", options: ["rw", "nosuid"] },
		{ mountPoint: "/work", options: ["rw", "nosuid"] },
	],
	rootWrite: "EROFS",
	absentVisible: [],
	homeVisible: [],
	sweep: {
		sockets: [],
		hostRun: [],
		unreadable: [],
		entries: 10,
		truncated: false,
	},
	pid1: {
		cmdline: b64("bwrap\0--args\x004\0"),
		environ: b64(""),
		fds: [
			{ fd: 0, target: "pipe:[1]" },
			{ fd: 4, target: "anon_inode:[eventfd]" },
		],
	},
	envNames: ["PATH", "HOME", "PWD"],
	fleetExecutables: [],
	fleetReadOnly: [
		{ path: "/fleet/claude/skills", result: "EROFS" },
		{ path: "/fleet/claude/settings.json", result: "EROFS" },
	],
	gitConfigs: [],
	fds: [
		{ fd: 0, target: "socket:[1]" },
		{ fd: 1, target: "pipe:[2]" },
		{ fd: 2, target: "pipe:[3]" },
		{ fd: 3, target: "/dev/urandom" },
		{ fd: 4, target: "anon_inode:[eventpoll]" },
		{ fd: 10, target: "/proc/2/statm" },
	],
	devConsole: false,
	sysPresent: false,
	cgroup: "0::/\n",
});

export const scope = (): CgroupObservation => ({
	path: "/user.slice/run-x.scope",
	memoryMax: String(1024 ** 3),
	pidsMax: "256",
	swapMax: "0",
});
