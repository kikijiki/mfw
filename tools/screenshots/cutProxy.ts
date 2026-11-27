/**
 * A TCP pass-through to the capture server that can be cut: one browser's
 * network goes away (its open stream drops, new connections are closed at
 * once) while the daemon and every other client carry on. For checks of what a
 * device does after it was disconnected.
 */

import type { Socket } from "bun";

interface CutProxy {
	base: string;
	cut(): void;
	restore(): void;
	stop(): void;
}

interface Pipe {
	peer: Socket<Pipe> | null;
	/** Bytes that arrived before the other side was open, or did not fit it. */
	waiting: Uint8Array[];
}

function push(to: Socket<Pipe>, data: Uint8Array): void {
	if (to.data.waiting.length > 0) {
		to.data.waiting.push(new Uint8Array(data));
		return;
	}
	const sent = to.write(data);
	if (sent < data.length)
		to.data.waiting.push(new Uint8Array(data.slice(sent)));
}

function drain(socket: Socket<Pipe>): void {
	const queue = socket.data.waiting;
	while (queue.length > 0) {
		const chunk = queue[0] as Uint8Array;
		const sent = socket.write(chunk);
		if (sent < chunk.length) {
			queue[0] = chunk.slice(Math.max(0, sent));
			return;
		}
		queue.shift();
	}
}

export function cutProxy(target: string): CutProxy {
	const port = Number(new URL(target).port);
	const open = new Set<Socket<Pipe>>();
	let down = false;
	const server = Bun.listen<Pipe>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(client) {
				client.data = { peer: null, waiting: [] };
				if (down) {
					client.end();
					return;
				}
				open.add(client);
				const early: Uint8Array[] = [];
				(client.data as Pipe & { early?: Uint8Array[] }).early = early;
				void Bun.connect<Pipe>({
					hostname: "127.0.0.1",
					port,
					socket: {
						data: (_s, chunk) => push(client, chunk),
						drain,
						close: () => client.end(),
						error: () => client.end(),
					},
				}).then(
					(upstream) => {
						upstream.data = { peer: client, waiting: [] };
						if (down || !open.has(client)) {
							upstream.end();
							return;
						}
						client.data.peer = upstream;
						open.add(upstream);
						for (const chunk of early) push(upstream, chunk);
						early.length = 0;
					},
					() => client.end(),
				);
			},
			data(client, chunk) {
				if (client.data.peer) push(client.data.peer, chunk);
				else
					(client.data as Pipe & { early?: Uint8Array[] }).early?.push(
						new Uint8Array(chunk),
					);
			},
			drain,
			close(client) {
				open.delete(client);
				const peer = client.data?.peer;
				if (peer) {
					open.delete(peer);
					peer.end();
				}
			},
			error() {},
		},
	});
	const dropAll = () => {
		for (const s of [...open]) s.terminate();
		open.clear();
	};
	return {
		base: `http://127.0.0.1:${server.port}`,
		cut() {
			down = true;
			dropAll();
		},
		restore() {
			down = false;
		},
		stop() {
			down = true;
			dropAll();
			server.stop(true);
		},
	};
}
