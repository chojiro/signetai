import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { foregroundDaemonEnvironment, parseForegroundPort, parseForegroundReadyFd } from "./foreground-daemon.js";

describe("foreground daemon command environment", () => {
	it("selects the given workspace on loopback before the daemon module loads", () => {
		expect(
			foregroundDaemonEnvironment({
				path: "./foreground-workspace",
				port: "43127",
				readyFd: "3",
			}),
		).toEqual({
			SIGNET_DAEMON_ENTRYPOINT: "1",
			SIGNET_PORT: "43127",
			SIGNET_HOST: "127.0.0.1",
			SIGNET_BIND: "127.0.0.1",
			SIGNET_PATH: resolve("./foreground-workspace"),
			SIGNET_WORKSPACE: resolve("./foreground-workspace"),
			SIGNET_DAEMON_READY_FD: "3",
		});
	});

	it("omits the lifecycle fd unless the parent supplies a valid dedicated descriptor", () => {
		const environment = foregroundDaemonEnvironment({ path: resolve("./foreground-workspace"), port: "43127" });
		expect(environment.SIGNET_DAEMON_READY_FD).toBeUndefined();
		expect(parseForegroundReadyFd(undefined)).toBeUndefined();
		expect(() => parseForegroundReadyFd("2")).toThrow("at least 3");
	});

	it("does not fall back to the default port for invalid values", () => {
		expect(parseForegroundPort("43127")).toBe(43127);
		for (const invalid of ["0", "65536", "abc", "12.5", ""]) {
			expect(() => parseForegroundPort(invalid)).toThrow("--port");
		}
	});
});
