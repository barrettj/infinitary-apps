import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { basename, delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { flush, harness } from "../../../tests/helpers/taskBrowserStandIn";
import { processRoots } from "../placed/processRoots";
import {
  endWindowsRun,
  readWindowsImages,
  readWindowsTable,
  type WindowsJobs,
  windowsBirth,
  windowsJobs,
} from "../placed/windowsProcesses";
import { answerTarget, probeLoopback } from "./pageAnswers";
import { PAGE_START_LOG, type PageStart, PageStarts } from "./pageStarts";

/**
 * A page's saved start on Windows (docs/task-browser.md, "Starting a page
 * again"): its Node loopback listener started through `open --start` leads a
 * Windows job of its own. Stopping the task's browser stops it at once, or at
 * the end of a crewmate's turn when one is running, including after the shell
 * that started it exits, without taskkill /T's stale PID tree. That ends the
 * real interpreter a virtual environment's python.exe starts, and what a
 * shell that exited before its page answered left running, even when the
 * app was slow to make the job. A task in a container or virtual machine
 * gets no start at all.
 */

// A hosted Windows machine at times stalls every program it starts by seconds;
// each case starts Git Bash and Node and waits for a real loopback server.
vi.setConfig({ testTimeout: 90_000 });

const WAIT_MS = 30_000;
/** How long the slow app takes to make a start's job: longer than Git Bash takes to start a program and exit. */
const SLOW_LEAD_MS = 3_000;
const windows = process.platform === "win32";
const NODE = basename(process.execPath).toLowerCase();
/** How long a fixture runs at most, past every case's time limit, should no stop or cleanup reach it. */
const FIXTURE_LIFETIME_MS = 180_000;
const KOFFI = createRequire(import.meta.url).resolve("koffi");
const started: PageStarts[] = [];
const decoys: ChildProcess[] = [];
/**
 * A fixture program by its number and its birth, which no later program
 * under that number shares.
 */
type Program = { pid: number; started: string; created: bigint };
/**
 * Where each fixture of the running case writes who it is, kept before it
 * starts, so the cleanup ends it whatever the case's assertions found.
 */
const idFiles: string[] = [];

afterEach(() => {
  for (const starts of started.splice(0)) starts.stopAll();
  for (const decoy of decoys.splice(0)) decoy.kill();
  // By the birth each fixture read of itself: a number Windows gave another program since is left alone.
  for (const file of idFiles.splice(0)) {
    const program = programIn(file);
    if (program) endWindowsRun(program.pid, program.started);
  }
});

function startsIn(
  folders: string,
  jobs?: Pick<WindowsJobs, "lead" | "holdsAll" | "end" | "started">,
): PageStarts {
  const starts = new PageStarts({
    folderOf: (taskId) => join(folders, taskId),
    ...(jobs ? { jobs } : {}),
  });
  started.push(starts);
  return starts;
}

/**
 * The app slow to make a start's shell lead its job, as when its main
 * process is busy: a shell that ran its command at once would have started
 * its program and exited before the job was made.
 */
const slowLead: Pick<WindowsJobs, "lead" | "holdsAll" | "end" | "started"> = {
  lead: (...args) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SLOW_LEAD_MS);
    return windowsJobs.lead(...args);
  },
  holdsAll: (...args) => windowsJobs.holdsAll(...args),
  end: (...args) => windowsJobs.end(...args),
  started: (...args) => windowsJobs.started(...args),
};

/** A loopback port nothing listens on now. */
async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

function startFor(port: number, command: string, folder: string): PageStart {
  return { command, folder, origin: `http://127.0.0.1:${port}`, withinMs: 60_000 };
}

/** A path in the form Git Bash reads on its command line. */
function bashPath(path: string): string {
  return path.replaceAll("\\", "/");
}

function bashQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A command that starts the server in the background and leaves its shell waiting to exit. */
function backgroundServerCommand(server: string, readyFile: string, releaseShell: string): string {
  const quoted = (path: string) => bashQuote(bashPath(path));
  return `${quoted(process.execPath)} ${quoted(server)} & while [ ! -f ${quoted(readyFile)} ]; do sleep 0.05; done; while [ ! -f ${quoted(releaseShell)} ]; do sleep 0.05; done`;
}

/** Where the fixture `name` will write who it is, kept for the cleanup before it starts. */
function idFileFor(folders: string, name: string): string {
  const file = join(folders, `${name}.id`);
  idFiles.push(file);
  return file;
}

/**
 * A Node fixture's script: it first writes its own number and its creation
 * time, as Windows keeps them, to `idFile`, whole by a rename, then runs
 * `body`, and ends itself once its lifetime is up.
 */
function nodeFixture(folders: string, name: string, idFile: string, body: string): string {
  const script = join(folders, `${name}.cjs`);
  const part = `${idFile}.part`;
  writeFileSync(
    script,
    [
      `const fs = require("node:fs");`,
      `const kernel32 = require(${JSON.stringify(KOFFI)}).load("kernel32.dll");`,
      `const self = kernel32.func("void * __stdcall GetCurrentProcess()")();`,
      `const times = kernel32.func("int32_t __stdcall GetProcessTimes(void *process, _Out_ void *created, _Out_ void *exited, _Out_ void *kernel, _Out_ void *user)");`,
      "const created = Buffer.alloc(8);",
      `if (!times(self, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) throw new Error("no creation time");`,
      `fs.writeFileSync(${JSON.stringify(part)}, \`\${process.pid} \${created.readBigInt64LE(0)}\`);`,
      `fs.renameSync(${JSON.stringify(part)}, ${JSON.stringify(idFile)});`,
      `setTimeout(() => process.exit(0), ${FIXTURE_LIFETIME_MS});`,
      body,
      "",
    ].join("\n"),
  );
  return bashPath(script);
}

/**
 * A server fixture that reads the page's content once when it starts and
 * serves that response on the loopback port, writing, when asked, a ready
 * file once it listens.
 */
function writeServer(
  folders: string,
  port: number,
  page: string,
  idFile: string,
  readyFile?: string,
): string {
  return nodeFixture(
    folders,
    `server-${port}`,
    idFile,
    [
      `const http = require("node:http");`,
      `const body = fs.readFileSync(${JSON.stringify(page)}, "utf8");`,
      `const ready = ${JSON.stringify(readyFile ?? null)};`,
      `http.createServer((q, s) => s.end(body)).listen(${port}, "127.0.0.1", () => {`,
      `  console.log("listening");`,
      `  if (ready) fs.writeFileSync(ready, "");`,
      "});",
    ].join("\n"),
  );
}

/**
 * The program a fixture's file names, by its number and creation time, or
 * none before it is written. Only a file kept for the cleanup is written by
 * its program of itself (`idFileFor`); the launcher's is its interpreter's
 * reading.
 */
function programIn(file: string): Program | undefined {
  const [pid = "", created = ""] = existsSync(file)
    ? readFileSync(file, "utf8").trim().split(" ")
    : [];
  if (!/^\d+$/.test(pid) || !/^\d+$/.test(created)) return undefined;
  return { pid: Number(pid), started: windowsBirth(BigInt(created)), created: BigInt(created) };
}

/**
 * The program a fixture's file names, once written, running now as `image`
 * under the birth the file records, rather than whatever program Windows
 * holds under its number.
 */
async function fixture(file: string, image: string): Promise<Program> {
  await expect.poll(() => programIn(file), { timeout: WAIT_MS }).toBeDefined();
  const program = programIn(file);
  if (!program) throw new Error(`nothing wrote ${file}`);
  const name = readWindowsImages()
    ?.find((each) => each.pid === program.pid)
    ?.name.toLowerCase();
  // Running under that birth after its name was read: the name was that program's.
  expect(running(program), `program ${program.pid} runs as its file says`).toBe(true);
  expect(name).toBe(image);
  return program;
}

/** Whether the program still runs; unknown while Windows' table cannot be read, so only a reading says it ended. */
function running(program: Program): boolean | undefined {
  return readWindowsTable()?.some(
    (row) => row.pid === program.pid && row.started === program.started && !row.exited,
  );
}

/** A Node fixture that runs until it is ended or its lifetime is up. */
function writeIdle(folders: string, name: string, idFile: string): string {
  return nodeFixture(folders, name, idFile, "setInterval(() => {}, 1000);");
}

/** A Node fixture started outside every page start, which a stop must leave running. */
async function unrelated(folders: string): Promise<Program> {
  const idFile = idFileFor(folders, "decoy");
  const script = writeIdle(folders, "decoy", idFile);
  decoys.push(spawn(process.execPath, [script], { stdio: "ignore", windowsHide: true }));
  return fixture(idFile, NODE);
}

/**
 * A CPython 3 installed on this machine, found by its folders alone: a
 * python.exe beside its own standard library's venv, on the search path or
 * where Python's installers put it. Nothing runs to find it, so neither the
 * Store's stand-in nor Python's install manager, whose commands are aliases
 * under WindowsApps, can open the Store or install a runtime.
 */
function findPython(): string {
  const installs = (folder: string, name: RegExp) => {
    try {
      return readdirSync(folder)
        .filter((each) => name.test(each))
        .map((each) => join(folder, each));
    } catch {
      return [];
    }
  };
  const local = process.env.LOCALAPPDATA ?? "";
  const homes = [
    ...(process.env.PATH ?? "").split(delimiter),
    ...(local ? installs(join(local, "Programs", "Python"), /^Python3\d+/i) : []),
    ...(local ? installs(join(local, "Python"), /^pythoncore-3\./i) : []),
    ...(process.env.ProgramFiles ? installs(process.env.ProgramFiles, /^Python3\d+/i) : []),
  ];
  for (const home of homes) {
    if (!home || /[\\/]WindowsApps[\\/]*$/i.test(home)) continue;
    const python = join(home, "python.exe");
    if (existsSync(python) && existsSync(join(home, "Lib", "venv", "__init__.py"))) return python;
  }
  throw new Error(
    "This case needs a CPython 3 installed on the machine, as GitHub's hosted Windows has.",
  );
}

describe.skipIf(!windows)("a page start's Windows job", () => {
  it("keeps a listener serving through its crewmate's turn, then ends only that job when the turn ends", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const page = join(folders, "page.txt");
    const idFile = idFileFor(folders, "server");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, idFile);
    const command = `${bashQuote(bashPath(process.execPath))} ${bashQuote(server)}`;
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = await fixture(idFile, NODE);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // An unrelated program outside this start's job must survive the stop.
    const decoy = await unrelated(folders);
    // The browser stops while the crewmate's turn runs: the build lives through the turn.
    starts.turn("t1", true, true);
    starts.stopWithBrowser("t1");
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(running(listener)).toBe(true);
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // The turn ends with the browser still stopped: the whole job ends now.
    starts.turn("t1", false, false);
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => running(listener), { timeout: WAIT_MS }).toBe(false);
    await expect
      .poll(() => windowsJobs.started(rootPid ?? 0), { timeout: WAIT_MS })
      .toBeUndefined();
    expect(running(decoy)).toBe(true);
    expect(readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8")).toContain("listening");
  });

  it("keeps a listener serving after its shell exits during a turn, then ends its whole job at the turn's end", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const page = join(folders, "page.txt");
    const idFile = idFileFor(folders, "server");
    const readyFile = join(folders, "ready");
    const releaseShell = join(folders, "release-shell");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, idFile, readyFile);
    const command = backgroundServerCommand(server, readyFile, releaseShell);
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = await fixture(idFile, NODE);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    expect(running(listener)).toBe(true);
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // The browser stops while the crewmate's turn runs; the start remains until the turn ends.
    starts.turn("t1", true, true);
    starts.stopWithBrowser("t1");
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    // The shell exits before the turn does; its listener keeps serving in the job.
    writeFileSync(releaseShell, "");
    await expect
      .poll(() => [...processRoots.read()].find(([, owner]) => owner === "t1"), {
        timeout: WAIT_MS,
      })
      .toBeUndefined();
    expect(running(listener)).toBe(true);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // The turn ends with the browser still stopped: the whole job ends now.
    starts.turn("t1", false, false);
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => running(listener), { timeout: WAIT_MS }).toBe(false);
    await expect
      .poll(() => windowsJobs.started(rootPid ?? 0), { timeout: WAIT_MS })
      .toBeUndefined();
  });

  it("still ends a listener the start's shell left behind after it exits", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const page = join(folders, "page.txt");
    const idFile = idFileFor(folders, "server");
    const readyFile = join(folders, "ready");
    const releaseShell = join(folders, "release-shell");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, idFile, readyFile);
    const command = backgroundServerCommand(server, readyFile, releaseShell);
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = await fixture(idFile, NODE);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    // The shell exits while its listener keeps serving.
    writeFileSync(releaseShell, "");
    await expect
      .poll(() => [...processRoots.read()].find(([, owner]) => owner === "t1"), {
        timeout: WAIT_MS,
      })
      .toBeUndefined();
    expect(running(listener)).toBe(true);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    starts.stop("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => running(listener), { timeout: WAIT_MS }).toBe(false);
    await expect
      .poll(() => windowsJobs.started(rootPid ?? 0), { timeout: WAIT_MS })
      .toBeUndefined();
  });
  it("ends the real interpreter a virtual environment's python.exe starts when its browser stops", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const venv = join(folders, "venv");
    const made = spawnSync(findPython(), ["-m", "venv", "--without-pip", venv], {
      encoding: "utf8",
      windowsHide: true,
      timeout: WAIT_MS,
    });
    expect(made.status, made.stderr).toBe(0);
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const idFile = idFileFor(folders, "interpreter");
    // Not kept for the cleanup: the interpreter reads it of another program,
    // whoever holds its parent's number, and the launcher ends as its
    // interpreter does.
    const launcherFile = join(folders, "launcher.id");
    const script = join(folders, "serve.py");
    // The interpreter writes its own number and creation time, then its
    // launcher's to a file of its own, each whole by a rename, and ends
    // itself once its lifetime is up.
    writeFileSync(
      script,
      [
        "import ctypes, http.server, os, sys, threading",
        "from ctypes import wintypes",
        `timer = threading.Timer(${FIXTURE_LIFETIME_MS / 1000}, os._exit, (0,))`,
        "timer.daemon = True",
        "timer.start()",
        "kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)",
        "kernel32.GetCurrentProcess.restype = wintypes.HANDLE",
        "kernel32.OpenProcess.restype = wintypes.HANDLE",
        "kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)",
        "kernel32.GetProcessTimes.argtypes = (wintypes.HANDLE,) + (ctypes.POINTER(ctypes.c_longlong),) * 4",
        "kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)",
        "def created(process):",
        "    when, ignored = ctypes.c_longlong(), ctypes.c_longlong()",
        "    if not kernel32.GetProcessTimes(process, ctypes.byref(when), ctypes.byref(ignored), ctypes.byref(ignored), ctypes.byref(ignored)):",
        "        raise ctypes.WinError(ctypes.get_last_error())",
        "    return when.value",
        "def write(file, words):",
        "    with open(file + '.part', 'w') as written:",
        "        written.write(words)",
        "    os.replace(file + '.part', file)",
        "write(sys.argv[2], f'{os.getpid()} {created(kernel32.GetCurrentProcess())}')",
        "launcher = kernel32.OpenProcess(0x1000, False, os.getppid())",
        "if not launcher:",
        "    raise ctypes.WinError(ctypes.get_last_error())",
        "try:",
        "    write(sys.argv[3], f'{os.getppid()} {created(launcher)}')",
        "finally:",
        "    kernel32.CloseHandle(launcher)",
        "server = http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), http.server.SimpleHTTPRequestHandler)",
        "print('listening', flush=True)",
        "server.serve_forever()",
        "",
      ].join("\n"),
    );
    const python = bashQuote(bashPath(join(venv, "Scripts", "python.exe")));
    const command = `${python} -I ${bashQuote(bashPath(script))} ${port} ${bashQuote(bashPath(idFile))} ${bashQuote(bashPath(launcherFile))}`;
    expect((await starts.run("t1", startFor(port, command, folders), target)).kind).toBe(
      "answered",
    );
    const interpreter = await fixture(idFile, "python.exe");
    const launcher = await fixture(launcherFile, "python.exe");
    // The venv's python.exe is a launcher that started the interpreter serving the page.
    expect(launcher.pid).not.toBe(interpreter.pid);
    expect(launcher.created).toBeLessThan(interpreter.created);
    const decoy = await unrelated(folders);
    starts.stopWithBrowser("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => running(interpreter), { timeout: WAIT_MS }).toBe(false);
    await expect.poll(() => running(launcher), { timeout: WAIT_MS }).toBe(false);
    expect(running(decoy)).toBe(true);
  });

  it("ends what a start's shell left running after it exited before its page answered, though the app was slow to make its job", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const starts = startsIn(folders, slowLead);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const node = bashQuote(bashPath(process.execPath));
    const leftFile = idFileFor(folders, "left");
    const left = `${node} ${bashQuote(writeIdle(folders, "left", leftFile))} & exit 3`;
    expect(await starts.run("t1", startFor(port, left, folders), target)).toMatchObject({
      kind: "failed",
      exit: 3,
    });
    expect(starts.starting("t1")).toBe(false);
    const leftover = await fixture(leftFile, NODE);
    // What the failed start left runs on until its browser stops, then goes.
    expect(running(leftover)).toBe(true);
    starts.stopWithBrowser("t1");
    await expect.poll(() => running(leftover), { timeout: WAIT_MS }).toBe(false);
    // Another such start fails, and the next start for the page runs afresh,
    // rather than answering with that failure, and ends what it left.
    const againFile = idFileFor(folders, "again");
    const again = `${node} ${bashQuote(writeIdle(folders, "again", againFile))} & exit 4`;
    expect(await starts.run("t1", startFor(port, again, folders), target)).toMatchObject({
      kind: "failed",
      exit: 4,
    });
    const againLeft = await fixture(againFile, NODE);
    expect(running(againLeft)).toBe(true);
    const page = join(folders, "page.txt");
    const serverFile = idFileFor(folders, "server");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, serverFile);
    const serve = `${node} ${bashQuote(server)}`;
    expect((await starts.run("t1", startFor(port, serve, folders), target)).kind).toBe("answered");
    await fixture(serverFile, NODE);
    await expect.poll(() => running(againLeft), { timeout: WAIT_MS }).toBe(false);
  });

  it("refuses a contained task's --start before any shell starts, and never runs a start saved for it earlier", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    // The entry is the only way into the task's guest: it would leave this mark, and never runs.
    const entered = join(folders, "entered");
    const enter = join(folders, "enter");
    writeFileSync(enter, `: > ${bashQuote(bashPath(entered))}\n`);
    const led: number[] = [];
    const starts = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      enterOf: () => enter,
      jobs: {
        lead: (...args) => {
          led.push(args[0]);
          return windowsJobs.lead(...args);
        },
        holdsAll: (...args) => windowsJobs.holdsAll(...args),
        end: (...args) => windowsJobs.end(...args),
        started: (...args) => windowsJobs.started(...args),
      },
    });
    started.push(starts);
    const children = () =>
      new Set(
        (readWindowsTable() ?? [])
          .filter((row) => row.parent === process.pid)
          .map((row) => row.pid),
      );
    const before = children();
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/`;
    let reading: "answered" | "refused" = "answered";
    const { browsers, unanswered } = harness({
      starts,
      session: "run-1",
      probe: async () => reading,
    });
    const ran = join(folders, "ran");
    const ask = { command: `: > ${bashQuote(bashPath(ran))}`, withinSeconds: 60, cwd: folders };
    // Whether or not its page answers, the open is refused with the way that works.
    for (const now of ["answered", "refused"] as const) {
      reading = now;
      const answer = await browsers.forTask("t1").navigate({ url, start: ask });
      expect(answer.refused).toBe("refused");
      expect(answer.text).toContain("in the background so it outlives your command");
      expect(answer.text).toContain("open the page without --start");
    }
    expect(starts.kept("t1", `http://127.0.0.1:${port}`)).toBeUndefined();
    // A start saved for it earlier, before its starts stopped running there.
    starts.keep("t1", startFor(port, ask.command, folders));
    reading = "answered";
    await browsers.forTask("t1").navigate({ url });
    browsers.stopByCaptain("t1");
    reading = "refused";
    await browsers.reopen("t1");
    await flush();
    // Its crewmate is woken once, as for a page with no start, never told it ran.
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0]?.unanswered).not.toHaveProperty("start");
    expect(browsers.unstarted("t1")).toBe(false);
    // No shell started, so nothing entered the guest and nothing ran here.
    expect(led).toEqual([]);
    expect([...children()].filter((pid) => !before.has(pid))).toEqual([]);
    expect(existsSync(entered)).toBe(false);
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(join(folders, "t1", PAGE_START_LOG))).toBe(false);
  });
});
