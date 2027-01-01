import { describe, expect, it } from "vitest";
import type { ProcessReading } from "./processResources";
import {
  imagesFromSystemInformation,
  jobHoldsTree,
  joinStarted,
  type Native,
  processesFromSystemInformation,
  setGroupsFromJobs,
  vmmemWslResidentBytes,
  type WindowsImage,
  windowsBirth,
} from "./windowsProcesses";

// Windows has no process groups, so a program's group is the smallest job the
// app made that holds it (INF-4253). Numbers are shaped like the Windows live
// proof's: a crewmate shell 15884 led a job, and a heavy run it started, led by
// 16020, leads a job made later inside it, which also holds the run's 16100.
const SHELL_BIRTH = "win:134077411306182311";
const RUN_BIRTH = "win:134077411952230017";
const births = new Map([
  [15884, SHELL_BIRTH],
  [16020, RUN_BIRTH],
]);

function grouped(lists: Map<number, number[]>): Record<number, Partial<ProcessReading>> {
  const rows: ProcessReading[] = [15884, 16020, 16100, 17000].map((pid) => ({
    pid,
    parent: 0,
    group: 0,
    started: `win:${pid}`,
    residentBytes: 0,
  }));
  setGroupsFromJobs(rows, lists, (leader) => births.get(leader));
  return Object.fromEntries(
    rows.map(({ pid, group, groupStarted, outerGroups }) => [
      pid,
      { group, ...(groupStarted ? { groupStarted } : {}), ...(outerGroups ? { outerGroups } : {}) },
    ]),
  );
}

describe("each Windows program's group from the app's jobs", () => {
  it("puts a heavy run's programs in the run's job, inside its shell's", () => {
    expect(
      grouped(
        new Map([
          [15884, [15884, 16020, 16100]],
          [16020, [16020, 16100]],
        ]),
      ),
    ).toEqual({
      15884: { group: 15884, groupStarted: SHELL_BIRTH },
      16020: {
        group: 16020,
        groupStarted: RUN_BIRTH,
        outerGroups: [{ group: 15884, started: SHELL_BIRTH }],
      },
      16100: {
        group: 16020,
        groupStarted: RUN_BIRTH,
        outerGroups: [{ group: 15884, started: SHELL_BIRTH }],
      },
      17000: { group: 0 },
    });
  });

  it("gives the later job a tie, once the shell that led the outer one has ended", () => {
    // The shell ended and the jobs now list the same programs; the run's job,
    // made later, is the inner one, so the run's line still finds its group.
    expect(
      grouped(
        new Map([
          [15884, [16020, 16100]],
          [16020, [16020, 16100]],
        ]),
      ),
    ).toEqual({
      15884: { group: 0 },
      16020: {
        group: 16020,
        groupStarted: RUN_BIRTH,
        outerGroups: [{ group: 15884, started: SHELL_BIRTH }],
      },
      16100: {
        group: 16020,
        groupStarted: RUN_BIRTH,
        outerGroups: [{ group: 15884, started: SHELL_BIRTH }],
      },
      17000: { group: 0 },
    });
  });
});

/**
 * Outside request #698: the WSL 2 machine is the one program named vmmemWSL in
 * the system's table. Rows follow SYSTEM_PROCESS_INFORMATION's x64 layout
 * (0x100 bytes, ImageName at 0x38, pid at 0x50, working set at 0x90, private
 * memory at 0xb8), each name
 * after its row as the system writes it; numbers are the hosted Windows lab's.
 */
const ROW = 0x100;
const BASE = 0x1_f000_0000n;

function table(
  rows: { pid: number; name: string; resident: number; committed?: number; pointer?: bigint }[],
): Buffer {
  const names = rows.map((row) => Buffer.from(row.name, "utf16le"));
  const sizes = names.map((name) => ROW + Math.ceil(name.length / 8) * 8);
  const buffer = Buffer.alloc(sizes.reduce((sum, size) => sum + size, 0));
  let offset = 0;
  rows.forEach((row, index) => {
    const name = names[index] ?? Buffer.alloc(0);
    const size = sizes[index] ?? ROW;
    buffer.writeUInt32LE(index === rows.length - 1 ? 0 : size, offset);
    buffer.writeUInt16LE(name.length, offset + 0x38);
    buffer.writeUInt16LE(name.length, offset + 0x3a);
    buffer.writeBigUInt64LE(row.pointer ?? BASE + BigInt(offset + ROW), offset + 0x40);
    buffer.writeBigUInt64LE(BigInt(row.pid), offset + 0x50);
    buffer.writeBigUInt64LE(BigInt(row.resident), offset + 0x90);
    buffer.writeBigUInt64LE(BigInt(row.committed ?? 0), offset + 0xb8);
    name.copy(buffer, offset + ROW);
    offset += size;
  });
  return buffer;
}

const VMMEM_WSL = { pid: 7756, name: "vmmemWSL", resident: 8_114_165_350 };
const NODE = { pid: 2004, name: "node.exe", resident: 65_498_726 };

describe("each Windows program's memory from the system's table (#3556)", () => {
  it("reads the memory it committed apart from the memory it touched", () => {
    // The reproduction's refused program: 5,206 MiB committed, 288 MiB resident.
    const refused = {
      pid: 4312,
      name: "python.exe",
      resident: 301_989_888,
      committed: 5_458_886_656,
    };
    expect(processesFromSystemInformation(table([refused]))).toMatchObject([
      { pid: 4312, residentBytes: 301_989_888, committedBytes: 5_458_886_656 },
    ]);
  });
});

describe("each Windows program's image name from the system's table (#698)", () => {
  it("reads each name through its pointer into the same buffer", () => {
    expect(imagesFromSystemInformation(table([VMMEM_WSL, NODE]), BASE)).toEqual<WindowsImage[]>([
      { pid: 7756, name: "vmmemWSL", residentBytes: 8_114_165_350 },
      { pid: 2004, name: "node.exe", residentBytes: 65_498_726 },
    ]);
  });

  it("skips a name whose pointer lands outside the buffer", () => {
    const outside = { ...NODE, pointer: BASE - 0x1000n };
    expect(imagesFromSystemInformation(table([VMMEM_WSL, outside]), BASE)).toEqual([
      { pid: 7756, name: "vmmemWSL", residentBytes: 8_114_165_350 },
    ]);
  });

  it("finds the one vmmemWSL, and no figure for none, two, or the older shared vmmem", () => {
    const one = imagesFromSystemInformation(table([VMMEM_WSL, NODE]), BASE) ?? [];
    expect(vmmemWslResidentBytes(one)).toBe(8_114_165_350);
    const two = imagesFromSystemInformation(
      table([VMMEM_WSL, { ...VMMEM_WSL, pid: 9120 }, NODE]),
      BASE,
    );
    expect(vmmemWslResidentBytes(two ?? [])).toBeUndefined();
    const inbox = imagesFromSystemInformation(table([{ ...VMMEM_WSL, name: "vmmem" }]), BASE);
    expect(vmmemWslResidentBytes(inbox ?? [])).toBeUndefined();
    expect(
      vmmemWslResidentBytes(
        [NODE].map(({ resident, ...row }) => ({ ...row, residentBytes: resident })),
      ),
    ).toBeUndefined();
  });
});

describe("whether a page start's job holds its shell and all it started", () => {
  // A Git Bash launcher 100 leads the job; its bash 110, that bash's 120, and
  // the console host 130 Windows started for the bash's console.
  const row = (pid: number, parent: number): ProcessReading => ({
    pid,
    parent,
    group: 0,
    started: `win:${pid}`,
    residentBytes: 0,
  });
  const rows = [row(100, 4), row(110, 100), row(120, 110), row(130, 110), row(300, 4)];
  const hosts = new Set([130]);

  it("holds them when every program under the leader but its console host is in the job", () => {
    expect(jobHoldsTree(rows, [100, 110, 120], 100, "win:100", hosts)).toBe(true);
    expect(jobHoldsTree(rows, [100, 110, 120], 100, "win:100", new Set())).toBe(false);
  });

  it("does not, when a program the leader started before joining stayed out", () => {
    expect(jobHoldsTree(rows, [100, 120], 100, "win:100", hosts)).toBe(false);
    expect(jobHoldsTree(rows, [100, 110], 100, "win:100", hosts)).toBe(false);
  });

  it("does not, when another program now holds the leader's number or it has ended", () => {
    expect(jobHoldsTree(rows, [100, 110, 120], 100, "win:99", hosts)).toBe(false);
    expect(jobHoldsTree(rows.slice(1), [110, 120], 100, "win:100", hosts)).toBe(false);
  });
});

describe("a program a page start's leader started before it joined its job", () => {
  it("joins only while it still has the birth the table read, never a later program under its number", () => {
    const row = (pid: number, parent: number, created: bigint): ProcessReading => ({
      pid,
      parent,
      group: 0,
      started: windowsBirth(created),
      residentBytes: 0,
    });
    // The launcher 100 leads; its bash 110 ended and another program took
    // its number since the table was read; that bash's 120 still runs.
    const rows = [row(100, 4, 10n), row(110, 100, 11n), row(120, 110, 12n)];
    const createdNow = new Map([
      [100, 10n],
      [110, 99n],
      [120, 12n],
    ]);
    const joined: number[] = [];
    const native = {
      openProcess: (_access: number, _inherit: number, pid: number) => ({ pid }),
      closeHandle: () => 1,
      processTimes: (process: { pid: number }, created: Buffer) => {
        created.writeBigInt64LE(createdNow.get(process.pid) ?? 0n, 0);
        return 1;
      },
      assign: (_job: unknown, process: { pid: number }) => {
        joined.push(process.pid);
        return 1;
      },
    } as unknown as Native;
    joinStarted("job", 100, rows, native);
    expect(joined).toEqual([120]);
  });
});
