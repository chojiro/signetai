import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeSync } from "node:fs";
import type { Readable } from "node:stream";

export const FOREGROUND_READY_FD_ENV = "SIGNET_DAEMON_READY_FD";
export const FOREGROUND_PROTOCOL_VERSION = 1;

export interface ForegroundReadyMessage {
	readonly protocol: typeof FOREGROUND_PROTOCOL_VERSION;
	readonly event: "listening";
	readonly pid: number;
	readonly workspace: string;
	readonly endpoint: string;
	readonly controlToken: string;
}

export interface ForegroundLifecycle {
	readonly controlToken: string;
	announceListening(info: { readonly address: string; readonly port: number }): void;
	close(): void;
}

export interface ForegroundLifecycleOptions {
	readonly readyFd: number;
	readonly workspace: string;
	readonly onShutdown: () => void;
	readonly input?: Readable;
	readonly write?: (line: string) => void;
	readonly pid?: number;
}

const MAX_CONTROL_LINE_BYTES = 16 * 1024;

export function parseForegroundReadyFd(raw: string | undefined): number | null {
	const value = raw?.trim();
	if (!value) return null;
	if (!/^\d+$/.test(value)) throw new Error("SIGNET_DAEMON_READY_FD must be an integer of at least 3");
	const fd = Number(value);
	if (!Number.isSafeInteger(fd) || fd < 3) {
		throw new Error("SIGNET_DAEMON_READY_FD must be an integer of at least 3");
	}
	return fd;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenMatches(expected: string, actual: string): boolean {
	const expectedBytes = Buffer.from(expected);
	const actualBytes = Buffer.from(actual);
	return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

function formatEndpoint(address: string, port: number): string {
	const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
	return `http://${host}:${port}`;
}

export function createForegroundLifecycle(options: ForegroundLifecycleOptions): ForegroundLifecycle {
	const input = options.input ?? process.stdin;
	const writeLine =
		options.write ??
		((line: string): void => {
			writeSync(options.readyFd, line);
		});
	const pid = options.pid ?? process.pid;
	const controlToken = randomBytes(32).toString("base64url");
	let buffer = "";
	let closed = false;
	let announced = false;

	const acceptLine = (line: string): void => {
		if (closed) return;
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			return;
		}
		if (!isRecord(parsed) || parsed.protocol !== FOREGROUND_PROTOCOL_VERSION || parsed.command !== "shutdown") return;
		if (typeof parsed.controlToken !== "string" || !tokenMatches(controlToken, parsed.controlToken)) return;
		close();
		options.onShutdown();
	};

	const onData = (chunk: Buffer | string): void => {
		if (closed) return;
		buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			acceptLine(line);
			if (closed) return;
			newline = buffer.indexOf("\n");
		}
		if (buffer.length > MAX_CONTROL_LINE_BYTES) buffer = "";
	};

	function close(): void {
		if (closed) return;
		closed = true;
		buffer = "";
		input.off("data", onData);
	}

	input.on("data", onData);

	return {
		controlToken,
		announceListening(info): void {
			if (announced || closed) return;
			announced = true;
			const message: ForegroundReadyMessage = {
				protocol: FOREGROUND_PROTOCOL_VERSION,
				event: "listening",
				pid,
				workspace: options.workspace,
				endpoint: formatEndpoint(info.address, info.port),
				controlToken,
			};
			writeLine(`${JSON.stringify(message)}\n`);
		},
		close,
	};
}
