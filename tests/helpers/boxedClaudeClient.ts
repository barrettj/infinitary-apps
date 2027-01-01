import type { ChildProcess } from "node:child_process";
import { beforeEach, vi } from "vitest";
import { ClaudeClientExit } from "../../src/core/claude/claudeClientProcess";

export function processRunning(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

/** Receive the SDK client from its real spawn hook rather than rediscovering its process number. */
export function trackBoxedClaudeClients() {
  const clients: ChildProcess[] = [];
  const stopped: ChildProcess[] = [];
  let restore: (() => void) | undefined;
  beforeEach(() => {
    const watch = ClaudeClientExit.prototype.watch;
    const spy = vi.spyOn(ClaudeClientExit.prototype, "watch").mockImplementation(function (
      this: ClaudeClientExit,
      child,
    ) {
      watch.call(this, child);
      clients.push(child);
    });
    restore = () => spy.mockRestore();
  });
  return {
    stop() {
      const child = clients.findLast(processRunning);
      if (!child) throw new Error("the boxed client is not running");
      stopped.push(child);
      const killed = child.killed;
      if (!child.kill("SIGSTOP")) throw new Error("the boxed client did not stop");
      // The SDK skips shutdown if Node marks a suspended client as killed.
      Object.defineProperty(child, "killed", { value: killed });
      return child;
    },
    cleanup() {
      restore?.();
      clients.length = 0;
      for (const child of stopped.splice(0)) if (processRunning(child)) child.kill("SIGKILL");
    },
  };
}
