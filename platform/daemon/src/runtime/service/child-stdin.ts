import type { ChildProcess } from "@signet/core/child-process";

export function endStdin(child: Pick<ChildProcess, "stdin" | "emit">, input?: string): void {
	child.stdin?.on("error", (error) => {
		if (Reflect.get(error, "code") !== "EPIPE") child.emit("error", error);
	});
	child.stdin?.end(input);
}
