import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { processRoots } from "../placed/processRoots";
import { readWindowsImages, readWindowsTable, windowsJobs } from "../placed/windowsProcesses";
import { answerTarget, probeLoopback } from "./pageAnswers";
import { PAGE_START_LOG, type PageStart, PageStarts } from "./pageStarts";

/**
 * A page's saved start on Windows (docs/task-browser.md, "Starting a page
 * again"): its Node loopback listener started through `open --start` leads a
 * Windows job of its own. Stopping the task's browser stops it at once, or at
 * the end of a crewmate's turn when one is running, including after the shell
 * that started it exits, without taskkill /T's stale PID tree. That ends the
 * real interpreter a virtual environment's python.exe starts, and what a
 * shell that exited before its page answered left running.
 */

// A hosted Windows machine at times stalls every program it starts by seconds;
// each case starts Git Bash and Node and waits for a real loopback server.
vi.setConfig({ testTimeout: 90_000 });

const WAIT_MS = 30_000;
const windows = process.platform === "win32";
const started: PageStarts[] = [];
const decoys: ChildProcess[] = [];
const serverPids: number[] = [];

afterEach(() => {
  for (const starts of started.splice(0)) starts.stopAll();
  for (const decoy of decoys.splice(0)) decoy.kill();
  for (const pid of serverPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already ended by the case or its stop.
    }
  }
});

function startsIn(folders: string): PageStarts {
  const starts = new PageStarts({ folderOf: (taskId) => join(folders, taskId) });
  started.push(starts);
  return starts;
}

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

function alive(pid: number): boolean {
  return readWindowsTable()?.some((row) => row.pid === pid && !row.exited) ?? false;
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
 * A CPython 3 on the search path, by the launcher Python's installer adds
 * or by `python`; the Microsoft Store's stand-in that only opens the Store
 * exits non-zero and is passed over.
 */
function findPython(): string {
  for (const [file, args] of [
    ["py", ["-3"]],
    ["python", []],
  ] as const) {
    const found = spawnSync(file, [...args, "-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: WAIT_MS,
    });
    if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  }
  throw new Error(
    "This case needs a CPython 3 on the search path, as GitHub's hosted Windows has.",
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
    const serverPid = Number(readFileSync(pidFile, "utf8"));
    serverPids.push(serverPid);
    expect(serverPid).toBeGreaterThan(0);
    expect(alive(serverPid)).toBe(true);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // An unrelated program outside this start's job must survive the stop.
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    decoys.push(decoy);
    const decoyPid = decoy.pid;
    expect(decoyPid).toEqual(expect.any(Number));
    await expect.poll(() => alive(decoyPid ?? 0), { timeout: WAIT_MS }).toBe(true);
    // The browser stops while the crewmate's turn runs: the build lives through the turn.
    starts.turn("t1", true, true);
    starts.stopWithBrowser("t1");
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(alive(serverPid)).toBe(true);
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // The turn ends with the browser still stopped: the whole job ends now.
    starts.turn("t1", false, false);
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => alive(serverPid), { timeout: WAIT_MS }).toBe(false);
    await expect
      .poll(() => windowsJobs.started(rootPid ?? 0), { timeout: WAIT_MS })
      .toBeUndefined();
    expect(alive(decoyPid ?? 0)).toBe(true);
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
    const serverPid = Number(readFileSync(pidFile, "utf8"));
    serverPids.push(serverPid);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    expect(alive(serverPid)).toBe(true);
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
    expect(alive(serverPid)).toBe(true);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    // The turn ends with the browser still stopped: the whole job ends now.
    starts.turn("t1", false, false);
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => alive(serverPid), { timeout: WAIT_MS }).toBe(false);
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
    const serverPid = Number(readFileSync(pidFile, "utf8"));
    serverPids.push(serverPid);
    const rootPid = [...processRoots.read()].find(([, owner]) => owner === "t1")?.[0];
    expect(rootPid).toEqual(expect.any(Number));
    // The shell exits while its listener keeps serving.
    writeFileSync(releaseShell, "");
    await expect
      .poll(() => [...processRoots.read()].find(([, owner]) => owner === "t1"), {
        timeout: WAIT_MS,
      })
      .toBeUndefined();
    expect(alive(serverPid)).toBe(true);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    expect(windowsJobs.started(rootPid ?? 0)).toEqual(expect.any(String));
    starts.stop("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => alive(serverPid), { timeout: WAIT_MS }).toBe(false);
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
    const [interpreter = 0, launcher = 0] = readFileSync(pidFile, "utf8").split(" ").map(Number);
    serverPids.push(interpreter, launcher);
    // The venv's python.exe is a launcher that started the interpreter serving the page.
    expect(launcher).not.toBe(interpreter);
    expect(alive(interpreter)).toBe(true);
    expect(
      readWindowsImages()
        ?.find((image) => image.pid === launcher)
        ?.name.toLowerCase(),
    ).toBe("python.exe");
    const decoy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    decoys.push(decoy);
    await expect.poll(() => alive(decoy.pid ?? 0), { timeout: WAIT_MS }).toBe(true);
    starts.stopWithBrowser("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: WAIT_MS }).toBe("refused");
    await expect.poll(() => alive(interpreter), { timeout: WAIT_MS }).toBe(false);
    await expect.poll(() => alive(launcher), { timeout: WAIT_MS }).toBe(false);
    expect(alive(decoy.pid ?? 0)).toBe(true);
  });

  it("ends what a start's shell left running after it exited before its page answered", async () => {
    const folders = scratchDir("infinitary-page-starts-win-");
    const starts = startsIn(folders);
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
    const leftPid = await pidIn(leftFile);
    serverPids.push(leftPid);
    // What the failed start left runs on until its browser stops, then goes.
    expect(alive(leftPid)).toBe(true);
    starts.stopWithBrowser("t1");
    await expect.poll(() => alive(leftPid), { timeout: WAIT_MS }).toBe(false);
    // Another such start fails, and the next start for the page runs afresh,
    // rather than answering with that failure, and ends what it left.
    const againFile = join(folders, "again.pid");
    const again = `${node} ${bashQuote(writeIdle(folders, "again", againFile))} & exit 4`;
    expect(await starts.run("t1", startFor(port, again, folders), target)).toMatchObject({
      kind: "failed",
      exit: 4,
    });
    const againPid = await pidIn(againFile);
    serverPids.push(againPid);
    expect(alive(againPid)).toBe(true);
    const page = join(folders, "page.txt");
    const serverFile = join(folders, "server.pid");
    writeFileSync(page, "ok");
    const server = writeServer(folders, port, page, serverFile);
    const serve = `${node} ${bashQuote(server)}`;
    expect((await starts.run("t1", startFor(port, serve, folders), target)).kind).toBe("answered");
    serverPids.push(await pidIn(serverFile));
    await expect.poll(() => alive(againPid), { timeout: WAIT_MS }).toBe(false);
  });
});
