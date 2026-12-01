/**
 * The server's git runner allows no transport. A fixture that clones, pulls or
 * pushes between repositories on this machine, which the server itself never
 * does through it, asks for `file`.
 */
export const LOCAL_TRANSPORT = { env: { GIT_ALLOW_PROTOCOL: "file" } };
