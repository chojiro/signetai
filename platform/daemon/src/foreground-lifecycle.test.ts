import { describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";
import { createForegroundLifecycle, FOREGROUND_PROTOCOL_VERSION, parseForegroundReadyFd } from "./foreground-lifecycle";

describe("foreground lifecycle ready fd", () => {
	it("treats an absent fd as disabled and rejects inherited standard streams", () => {
		expect(parseForegroundReadyFd(undefined)).toBeNull();
		expect(parseForegroundReadyFd("   ")).toBeNull();
		expect(parseForegroundReadyFd("3")).toBe(3);
		expect(() => parseForegroundReadyFd("2")).toThrow("at least 3");
		expect(() => parseForegroundReadyFd("3.5")).toThrow("integer");
	});
});

describe("foreground lifecycle control channel", () => {
	it("announces the actual endpoint once with a process-scoped token", () => {
		const input = new PassThrough();
		const lines: string[] = [];
		const lifecycle = createForegroundLifecycle({
			readyFd: 3,
			workspace: "C:\\signet-workspace",
			pid: 42,
			input,
			write: (line) => lines.push(line),
			onShutdown: () => {},
		});

		lifecycle.announceListening({ address: "::1", port: 51234 });
		lifecycle.announceListening({ address: "127.0.0.1", port: 51235 });

		expect(lines).toHaveLength(1);
		expect(JSON.parse(lines[0] ?? "")).toEqual({
			protocol: FOREGROUND_PROTOCOL_VERSION,
			event: "listening",
			pid: 42,
			workspace: "C:\\signet-workspace",
			endpoint: "http://[::1]:51234",
			controlToken: lifecycle.controlToken,
		});
		expect(lifecycle.controlToken.length).toBeGreaterThanOrEqual(40);
		lifecycle.close();
	});

	it("ignores invalid shutdown commands and accepts a complete matching token once", () => {
		const input = new PassThrough();
		let shutdowns = 0;
		const lifecycle = createForegroundLifecycle({
			readyFd: 3,
			workspace: "C:\\signet-workspace",
			pid: 42,
			input,
			write: () => {},
			onShutdown: () => {
				shutdowns += 1;
			},
		});
		const command = {
			protocol: FOREGROUND_PROTOCOL_VERSION,
			command: "shutdown",
			controlToken: lifecycle.controlToken,
		};

		input.write(`${JSON.stringify({ ...command, controlToken: "wrong" })}\n`);
		input.write(`${JSON.stringify({ protocol: 1, command: "shutdown" })}\n`);
		input.write("not json\n");
		expect(shutdowns).toBe(0);

		const line = `${JSON.stringify(command)}\n`;
		input.write(line.slice(0, 17));
		input.write(line.slice(17));
		expect(shutdowns).toBe(1);

		input.write(line);
		expect(shutdowns).toBe(1);
	});
});
