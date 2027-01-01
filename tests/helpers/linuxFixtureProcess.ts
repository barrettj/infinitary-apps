import { closeSync, readlinkSync } from "node:fs";
import { constants } from "node:os";
import koffi from "koffi";

function carriesMark(pid: number, mark: string): boolean {
  try {
    return readlinkSync(`/proc/${pid}/fd/3`) === mark;
  } catch {
    return false;
  }
}

function linuxPidfds() {
  const libc = koffi.load("libc.so.6");
  return {
    open: libc.func("int pidfd_open(int pid, unsigned int flags)"),
    signal: libc.func("int pidfd_send_signal(int fd, int sig, void *info, unsigned int flags)"),
  };
}
let pidfds: ReturnType<typeof linuxPidfds> | undefined;

/** Keep a kernel handle to the fixture, never reopen its process number during teardown. */
export function linuxFixtureProcess(pid: number, mark: string) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !carriesMark(pid, mark)) return undefined;
  pidfds ??= linuxPidfds();
  const calls = pidfds;
  let fd = calls.open(pid, 0) as number;
  if (fd < 0) return undefined;
  if (!carriesMark(pid, mark)) {
    closeSync(fd);
    return undefined;
  }
  return {
    signal: (signal: NodeJS.Signals) =>
      fd >= 0 && calls.signal(fd, constants.signals[signal], null, 0) === 0,
    close: () => {
      if (fd < 0) return;
      closeSync(fd);
      fd = -1;
    },
  };
}
