import { describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { buildHermeticEnvironment } from "../../../../scripts/run-hermetic-tests";

const repoRoot = join(import.meta.dir, "../../../..");
const cliScript = join(import.meta.dir, "../cli.ts");

interface ShutdownMessage {
	readonly protocol: number;
	readonly command: "shutdown";
	readonly controlToken: string;
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
	}
	return new Promise((resolveExit) => {
		child.once("exit", (code, signal) => resolveExit({ code, signal }));
	});
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(message)), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function readLine(stream: Readable): Promise<string> {
	return new Promise((resolveLine, reject) => {
		let buffer = "";
		const cleanup = (): void => {
			stream.off("data", onData);
			stream.off("end", onEnd);
		};
		const onData = (chunk: Buffer | string): void => {
			buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			cleanup();
			resolveLine(buffer.slice(0, newline));
		};
		const onEnd = (): void => {
			cleanup();
			reject(new Error("lifecycle channel ended before the listening handshake"));
		};
		stream.on("data", onData);
		stream.once("end", onEnd);
	});
}

async function freePort(): Promise<number> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
	const port = server.port;
	server.stop(true);
	return port;
}

function workspaceConfig(): string {
	return [
		"version: 1",
		"configVersion: 9",
		"embedding:",
		"  provider: none",
		"auth:",
		"  mode: team",
		"capabilities:",
		"  identity:",
		"    mode: off",
		"memory:",
		"  pipelineV2:",
		"    enabled: false",
		"",
	].join("\n");
}

describe("signet daemon run", () => {
	it("stays attached, hands over its actual endpoint, and stops through the authenticated control channel", async () => {
		const root = mkdtempSync(join(tmpdir(), "signet-foreground-run-"));
		const workspace = join(root, "workspace");
		const port = await freePort();
		mkdirSync(join(workspace, "data"), { recursive: true });
		writeFileSync(join(workspace, "workspace-layout.json"), `${JSON.stringify({ version: 2 })}\n`);
		writeFileSync(join(workspace, "data", "signet.db"), "");
		writeFileSync(join(workspace, "agent.yaml"), workspaceConfig());

		const env = buildHermeticEnvironment({ ...process.env, PATH: process.env.PATH, LANG: "C.UTF-8" }, root);
		delete env.SIGNET_DAEMON_ENTRYPOINT;
		delete env.SIGNET_DAEMON_READY_FD;
		env.SIGNET_EMBEDDING_WARM_NATIVE = "false";
		env.SIGNET_ANALYTICS_DISABLED = "1";
		env.SIGNET_TELEMETRY_OPTOUT = "1";

		const child = spawn(
			process.execPath,
			[cliScript, "daemon", "run", "--path", workspace, "--port", String(port), "--ready-fd", "3"],
			{
				cwd: repoRoot,
				env,
				stdio: ["pipe", "pipe", "pipe", "pipe"],
				windowsHide: true,
			},
		);
		let output = "";
		child.stdout?.on("data", (chunk) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk) => {
			output += chunk.toString();
		});
		const channel = child.stdio[3];
		const stdin = child.stdin;
		try {
			if (!(channel instanceof Readable) || !stdin) throw new Error("foreground stdio pipe was not created");
			const handshake = await withTimeout(
				Promise.race([
					readLine(channel).then(
						(line) => ({ line }),
						(error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }),
					),
					waitForExit(child).then((exit) => ({ exit })),
				]),
				30_000,
				`foreground daemon did not emit a handshake. Output:\n${output}`,
			);
			if ("error" in handshake) {
				throw new Error(`foreground daemon handshake failed: ${handshake.error.message}\n${output}`);
			}
			if ("exit" in handshake) {
				throw new Error(`foreground daemon exited before its handshake: ${JSON.stringify(handshake.exit)}\n${output}`);
			}
			const message = JSON.parse(handshake.line) as Record<string, unknown>;
			expect(message.protocol).toBe(1);
			expect(message.event).toBe("listening");
			expect(message.pid).toBe(child.pid);
			expect(message.workspace).toBe(resolve(workspace));
			expect(message.endpoint).toBe(`http://127.0.0.1:${port}`);
			expect(typeof message.controlToken).toBe("string");
			expect((message.controlToken as string).length).toBeGreaterThanOrEqual(40);
			expect(output).not.toContain(message.controlToken as string);
			expect(child.exitCode).toBeNull();

			const live = await fetch(`${message.endpoint}/health/live`, { signal: AbortSignal.timeout(5_000) });
			expect(live.ok).toBe(true);
			expect(((await live.json()) as { pid?: number }).pid).toBe(child.pid);

			const invalid: ShutdownMessage = {
				protocol: 1,
				command: "shutdown",
				controlToken: "0".repeat((message.controlToken as string).length),
			};
			stdin.write(`${JSON.stringify(invalid)}\n`);
			await Bun.sleep(300);
			expect(child.exitCode).toBeNull();

			stdin.end(`${JSON.stringify({ protocol: 1, command: "shutdown", controlToken: message.controlToken })}\n`);
			const exit = await withTimeout(
				waitForExit(child),
				25_000,
				`foreground daemon did not stop after authenticated shutdown. Output:\n${output}`,
			);
			expect(exit.code).toBe(0);
		} finally {
			if (child.exitCode === null) {
				child.kill("SIGKILL");
				await waitForExit(child);
			}
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
});
