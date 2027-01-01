import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { processRoots } from "../placed/processRoots";
import {
  endWindowsRun,
  readWindowsImages,
  readWindowsTable,
  type WindowsJobs,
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
 * app was slow to make the job.
 */

// A hosted Windows machine at times stalls every program it starts by seconds;
// each case starts Git Bash and Node and waits for a real loopback server.
vi.setConfig({ testTimeout: 90_000 });

const WAIT_MS = 30_000;
/** How long the slow app takes to make a start's job: longer than Git Bash takes to start a program and exit. */
const SLOW_LEAD_MS = 3_000;
const windows = process.platform === "win32";
const NODE = basename(process.execPath).toLowerCase();
const started: PageStarts[] = [];
const decoys: ChildProcess[] = [];
/** A program a case started, by its number and its birth, which no later program under that number shares. */
type Program = { pid: number; started: string };
const owned: Program[] = [];
let caseBegan = 0;

beforeEach(() => {
  caseBegan = Date.now();
});

afterEach(() => {
  for (const starts of started.splice(0)) starts.stopAll();
  for (const decoy of decoys.splice(0)) decoy.kill();
  // By birth: a number Windows gave another program since is left alone.
  for (const program of owned.splice(0)) endWindowsRun(program.pid, program.started);
});

function startsIn(folders: string, jobs?: Pick<WindowsJobs, "lead">): PageStarts {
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
const slowLead: Pick<WindowsJobs, "lead"> = {
  lead: (...args) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SLOW_LEAD_MS);
    return windowsJobs.lead(...args);
  },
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

/**
 * A server script that reads the page's content once when it starts and
 * serves that response on the loopback port, writing its own PID and, when
 * asked, a ready file once it listens.
 */
function writeServer(
  folders: string,
  port: number,
  page: string,
  pidFile: string,
  readyFile?: string,
): string {
  const script = join(folders, `server-${port}.cjs`);
  writeFileSync(
    script,
    `const fs = require("node:fs");\nconst http = require("node:http");\nconst body = fs.readFileSync(${JSON.stringify(page)}, "utf8");\nconst ready = ${JSON.stringify(readyFile ?? null)};\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nhttp.createServer((q, s) => s.end(body)).listen(${port}, "127.0.0.1", () => {\n  console.log("listening");\n  if (ready) fs.writeFileSync(ready, "");\n});\n`,
  );
  return bashPath(script);
}

/**
 * The program under `pid`, checked as this case's own before the cleanup
 * keeps it: running now as `image`, born since the case began.
 */
function own(pid: number, image: string): Program {
  const row = readWindowsTable()?.find((each) => each.pid === pid && !each.exited);
  expect(row, `no program ${pid} runs`).toBeDefined();
  expect(
    readWindowsImages()
      ?.find((each) => each.pid === pid)
      ?.name.toLowerCase(),
  ).toBe(image);
  // The table's birth is at whole seconds at worst.
  expect(row?.bornMs).toBeGreaterThanOrEqual(caseBegan - 2_000);
  const program = { pid, started: row?.started ?? "" };
  owned.push(program);
  return program;
}

/** Whether the program still runs; unknown while Windows' table cannot be read, so only a reading says it ended. */
function running(program: Program): boolean | undefined {
  return readWindowsTable()?.some(
    (row) => row.pid === program.pid && row.started === program.started && !row.exited,
  );
}

/** A Node program that writes its own PID to `pidFile` and runs until it is ended. */
function writeIdle(folders: string, name: string, pidFile: string): string {
  const script = join(folders, `${name}.cjs`);
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
  );
  return bashPath(script);
}

/** A Node program started outside every page start, which a stop must leave running. */
function unrelated(): Program {
  const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  decoys.push(decoy);
  return own(decoy.pid ?? 0, NODE);
}

/** The process number a program wrote, once it has written it. */
async function pidIn(file: string): Promise<number> {
  await expect
    .poll(() => existsSync(file) && readFileSync(file, "utf8") !== "", {
      timeout: WAIT_MS,
    })
    .toBe(true);
  return Number(readFileSync(file, "utf8"));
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
    const pidFile = join(folders, "server.pid");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, pidFile);
    const command = `${bashQuote(bashPath(process.execPath))} ${bashQuote(server)}`;
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = own(Number(readFileSync(pidFile, "utf8")), NODE);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // An unrelated program outside this start's job must survive the stop.
    const decoy = unrelated();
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
    const pidFile = join(folders, "server.pid");
    const readyFile = join(folders, "ready");
    const releaseShell = join(folders, "release-shell");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, pidFile, readyFile);
    const command = backgroundServerCommand(server, readyFile, releaseShell);
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = own(Number(readFileSync(pidFile, "utf8")), NODE);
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
    const pidFile = join(folders, "server.pid");
    const readyFile = join(folders, "ready");
    const releaseShell = join(folders, "release-shell");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, pidFile, readyFile);
    const command = backgroundServerCommand(server, readyFile, releaseShell);
    const start = startFor(port, command, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    const listener = own(Number(readFileSync(pidFile, "utf8")), NODE);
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
    const pidFile = join(folders, "interpreter.pid");
    const script = join(folders, "serve.py");
    writeFileSync(
      script,
      [
        "import http.server, os, sys",
        "server = http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), http.server.SimpleHTTPRequestHandler)",
        "open(sys.argv[2], 'w').write(f'{os.getpid()} {os.getppid()}')",
        "print('listening', flush=True)",
        "server.serve_forever()",
        "",
      ].join("\n"),
    );
    const python = bashQuote(bashPath(join(venv, "Scripts", "python.exe")));
    const command = `${python} -I ${bashQuote(bashPath(script))} ${port} ${bashQuote(bashPath(pidFile))}`;
    expect((await starts.run("t1", startFor(port, command, folders), target)).kind).toBe(
      "answered",
    );
    await expect
      .poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes(" "), {
        timeout: WAIT_MS,
      })
      .toBe(true);
    const [serving = 0, parent = 0] = readFileSync(pidFile, "utf8").split(" ").map(Number);
    // The venv's python.exe is a launcher that started the interpreter serving the page.
    expect(parent).not.toBe(serving);
    const interpreter = own(serving, "python.exe");
    const launcher = own(parent, "python.exe");
    const decoy = unrelated();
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
    const leftFile = join(folders, "left.pid");
    const left = `${node} ${bashQuote(writeIdle(folders, "left", leftFile))} & exit 3`;
    expect(await starts.run("t1", startFor(port, left, folders), target)).toMatchObject({
      kind: "failed",
      exit: 3,
    });
    expect(starts.starting("t1")).toBe(false);
    const leftover = own(await pidIn(leftFile), NODE);
    // What the failed start left runs on until its browser stops, then goes.
    expect(running(leftover)).toBe(true);
    starts.stopWithBrowser("t1");
    await expect.poll(() => running(leftover), { timeout: WAIT_MS }).toBe(false);
    // Another such start fails, and the next start for the page runs afresh,
    // rather than answering with that failure, and ends what it left.
    const againFile = join(folders, "again.pid");
    const again = `${node} ${bashQuote(writeIdle(folders, "again", againFile))} & exit 4`;
    expect(await starts.run("t1", startFor(port, again, folders), target)).toMatchObject({
      kind: "failed",
      exit: 4,
    });
    const againLeft = own(await pidIn(againFile), NODE);
    expect(running(againLeft)).toBe(true);
    const page = join(folders, "page.txt");
    const serverFile = join(folders, "server.pid");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, serverFile);
    const serve = `${node} ${bashQuote(server)}`;
    expect((await starts.run("t1", startFor(port, serve, folders), target)).kind).toBe("answered");
    own(await pidIn(serverFile), NODE);
    await expect.poll(() => running(againLeft), { timeout: WAIT_MS }).toBe(false);
  });
});
