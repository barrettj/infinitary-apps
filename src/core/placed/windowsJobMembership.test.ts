import { beforeEach, describe, expect, it, vi } from "vitest";
import { WindowsJobs } from "./windowsProcesses";

const { func } = vi.hoisted(() => ({ func: vi.fn<(signature: string) => unknown>() }));
vi.mock("koffi", () => ({ default: { load: () => ({ func }) } }));

const leader = 101;
const member = 102;
const reused = 103;
const unreadable = 104;
const gone = 105;
const job = { kind: "job" };
const current = { kind: "current" };
type Process = { pid: number };

const native = {
  OpenJobObjectW: () => job,
  GetCurrentProcess: () => current,
  QueryInformationJobObject: vi.fn((_job: object, _kind: number, buffer: Buffer) => {
    const snapshot = [leader, member, reused, unreadable, gone];
    buffer.writeUInt32LE(snapshot.length, 0);
    buffer.writeUInt32LE(snapshot.length, 4);
    snapshot.forEach((pid, index) => {
      buffer.writeBigUInt64LE(BigInt(pid), 8 + index * 8);
    });
    return 1;
  }),
  OpenProcess: vi.fn((_access: number, _inherit: number, pid: number) =>
    pid === gone ? null : { pid },
  ),
  IsProcessInJob: vi.fn(({ pid }: Process, _job: object, result: number[]) => {
    result[0] = pid === reused ? 0 : 1;
    // The result is not trustworthy when the call fails, even if it is nonzero.
    return pid === unreadable ? 0 : 1;
  }),
  TerminateProcess: vi.fn<(process: Process, exitCode: number) => number>().mockReturnValue(1),
  DuplicateHandle: vi
    .fn<
      (
        source: object,
        handle: object,
        target: Process,
        received: unknown[],
        access: number,
        inherit: number,
        options: number,
      ) => number
    >()
    .mockReturnValue(1),
  CloseHandle: vi.fn<(handle: Process) => number>().mockReturnValue(1),
};

func.mockImplementation((signature) => {
  const name = signature.match(/__stdcall (\w+)\(/)?.[1];
  return (
    native[name as keyof typeof native] ??
    (() => {
      throw new Error(`Unexpected Win32 call: ${signature}`);
    })
  );
});

beforeEach(() => {
  vi.clearAllMocks();
});

function expectMembershipChecks(pids: number[], access: number) {
  expect(native.OpenProcess.mock.calls).toEqual(pids.map((pid) => [access, 0, pid]));
  const opened = native.OpenProcess.mock.results.flatMap(({ value }) => (value ? [value] : []));
  expect(native.IsProcessInJob.mock.calls).toHaveLength(opened.length);
  opened.forEach((process, index) => {
    expect(native.IsProcessInJob.mock.calls[index]?.[0]).toBe(process);
    expect(native.IsProcessInJob.mock.calls[index]?.[1]).toBe(job);
    expect(native.CloseHandle.mock.calls[index]?.[0]).toBe(process);
  });
  expect(native.CloseHandle).toHaveBeenCalledTimes(opened.length);
}

describe("Windows job effects on listed process numbers", () => {
  it("cancels only confirmed members other than the leader", () => {
    const jobs = new WindowsJobs();
    native.QueryInformationJobObject.mockReturnValueOnce(1);
    expect(jobs.adopt(leader, "win:1")).toBe(true);

    expect(jobs.stop(leader, false)).toBe(true);

    expect(native.TerminateProcess.mock.calls).toEqual([[{ pid: member }, 143]]);
    expectMembershipChecks([member, reused, unreadable, gone], 0x1001);
    expect(native.TerminateProcess.mock.calls[0]?.[0]).toBe(
      native.IsProcessInJob.mock.calls[0]?.[0],
    );
  });

  it("hands out read access only to confirmed members", () => {
    expect(new WindowsJobs().adopt(leader, "win:1")).toBe(true);

    expect(native.DuplicateHandle.mock.calls).toEqual([
      [current, job, { pid: leader }, [null], 0x0004, 1, 0],
      [current, job, { pid: member }, [null], 0x0004, 1, 0],
    ]);
    expectMembershipChecks([leader, member, reused, unreadable, gone], 0x1040);
    native.DuplicateHandle.mock.calls.forEach((call, index) => {
      expect(call[2]).toBe(native.IsProcessInJob.mock.calls[index]?.[0]);
    });
  });
});
