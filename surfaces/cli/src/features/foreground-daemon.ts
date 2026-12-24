import { resolve } from "node:path";
import type { ForegroundDaemonOptions } from "../commands/shared.js";

const FOREGROUND_READY_FD_ENV = "SIGNET_DAEMON_READY_FD";

export function parseForegroundPort(raw: string): number {
	const value = raw.trim();
	if (!/^\d+$/.test(value)) throw new Error("--port must be an integer between 1 and 65535");
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65_535) {
		throw new Error("--port must be an integer between 1 and 65535");
	}
	return port;
}

export function parseForegroundReadyFd(raw: string | undefined): number | undefined {
	if (raw === undefined) return undefined;
	const value = raw.trim();
	if (!/^\d+$/.test(value)) throw new Error("--ready-fd must be an integer of at least 3");
	const fd = Number(value);
	if (!Number.isSafeInteger(fd) || fd < 3) throw new Error("--ready-fd must be an integer of at least 3");
	return fd;
}

export function foregroundDaemonEnvironment(options: ForegroundDaemonOptions): Record<string, string> {
	const path = resolve(options.path);
	const port = parseForegroundPort(options.port);
	const readyFd = parseForegroundReadyFd(options.readyFd);
	return {
		SIGNET_DAEMON_ENTRYPOINT: "1",
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_PATH: path,
		SIGNET_WORKSPACE: path,
		...(readyFd === undefined ? {} : { [FOREGROUND_READY_FD_ENV]: String(readyFd) }),
	};
}

export async function runForegroundDaemon(options: ForegroundDaemonOptions): Promise<void> {
	const environment = foregroundDaemonEnvironment(options);
	delete process.env[FOREGROUND_READY_FD_ENV];
	Object.assign(process.env, environment);
	await import("../../../../platform/daemon/src/daemon.js");
}
