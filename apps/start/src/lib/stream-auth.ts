/**
 * The one place the transport says "the server no longer knows this
 * credential". The stream's fetch reports a 401/403 here, and the live hub
 * answers by showing "signed out" and not redialing: a revoked session must
 * not reconnect forever.
 */
const listeners = new Set<() => void>();

export function onStreamUnauthorized(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function reportStreamUnauthorized(): void {
	for (const listener of [...listeners]) listener();
}
