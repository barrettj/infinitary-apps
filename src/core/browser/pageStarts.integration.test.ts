import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { belowTaskScore } from "../../../tests/helpers/belowTaskScore";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { harness } from "../../../tests/helpers/taskBrowserStandIn";
import { processRoots } from "../placed/processRoots";
import { TASK_OOM_SCORE_ADJ } from "../taskPrograms";
import { answerTarget, probeLoopback } from "./pageAnswers";
import { PAGE_START_FILE_NAME, PAGE_START_LOG, type PageStart, PageStarts } from "./pageStarts";

/**
 * A page's saved start run for real (docs/task-browser.md, "Starting a
 * page again"): the kept file, a real shell starting a real loopback
 * server, the wait for it to answer, a start that fails, and the stop.
 */

// Each case's real work is under a second, except the wait that proves a
// stopped start never answers (3.5 s); a 15 s budget covers a slow runner.
vi.setConfig({ testTimeout: 15_000 });

const started: PageStarts[] = [];

afterEach(() => {
  for (const starts of started.splice(0)) starts.stopAll();
  vi.unstubAllEnvs();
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

/** A command that serves the port after a short build, as a project's server does. */
function serverCommand(port: number): string {
  const script = `setTimeout(() => require("http").createServer((q, s) => s.end("ok")).listen(${port}, "127.0.0.1", () => console.log("listening")), 300)`;
  return `echo building; ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function startFor(port: number, command: string, withinMs: number, folder: string): PageStart {
  return { command, folder, origin: `http://127.0.0.1:${port}`, withinMs };
}

describe("a page's saved start", () => {
  it("is kept owner-only in its task's folder, the newest replacing the last, and read again after a restart", () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const first = startFor(5173, "pnpm dev", 30_000, folders);
    starts.keep("t1", first);
    starts.keep("t1", { ...first, command: "pnpm dev --port 5173" });
    const file = join(folders, "t1", PAGE_START_FILE_NAME);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // A new run reads the start kept with the task.
    const after = startsIn(folders);
    expect(after.kept("t1", "http://127.0.0.1:5173")?.command).toBe("pnpm dev --port 5173");
    expect(after.kept("t1", "http://127.0.0.1:8080")).toBeUndefined();
    after.forget("t1");
    expect(after.kept("t1", "http://127.0.0.1:5173")).toBeUndefined();
  });

  // #480: on Linux a page's start is a task's program, which the kernel's out-of-memory killer stops before the app.
  it.runIf(process.platform === "linux")(
    "starts at a task program's out-of-memory score",
    async () => {
      belowTaskScore();
      const folders = scratchDir("infinitary-page-starts-");
      const starts = startsIn(folders);
      const port = await freePort();
      const target = answerTarget(`http://127.0.0.1:${port}/`);
      if (!target) throw new Error("no target");
      const outcome = await starts.run(
        "t1",
        startFor(port, "cat /proc/self/oom_score_adj; exit 3", 5_000, folders),
        target,
      );
      expect(outcome).toMatchObject({ kind: "failed", exit: 3 });
      const log = readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8");
      expect(log.trim()).toBe(String(TASK_OOM_SCORE_ADJ));
    },
  );

  it("starts the server in the saved folder, answers once it listens, and stops it on request", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const outcome = await starts.run(
      "t1",
      startFor(port, `pwd; ${serverCommand(port)}`, 20_000, folders),
      target,
    );
    expect(outcome).toEqual({ kind: "answered", log: join(folders, "t1", PAGE_START_LOG) });
    expect(starts.starting("t1")).toBe(false);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    // INF-18541's approved plan ends a held command, which a start is, unlike its crewmate's session.
    const [pid] = [...processRoots.read()].find(([, owner]) => owner === "t1") ?? [];
    expect(pid).toEqual(expect.any(Number));
    expect(processRoots.sessions().has(pid ?? 0)).toBe(false);
    const log = readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8");
    expect(log).toContain("building");
    expect(log).toContain("listening");
    expect(log.split("\n")[0]).toBe(realpathSync(folders));
    starts.stop("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: 5_000 }).toBe("refused");
  });

  // INF-18976's goal: "Every crew command enters the container ... page starts" among them.
  it("starts a contained task's server in its container and waits for it there, never on this computer", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const enter = join(folders, "enter");
    writeFileSync(enter, '#!/bin/sh\necho entered\nexec /bin/sh "$@"\n', { mode: 0o755 });
    const probed: number[] = [];
    const starts = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      enterOf: (taskId) => (taskId === "t1" ? enter : undefined),
      // This computer's own port answers, which must not count for the container's page.
      probe: async () => "answered",
      inside: async (taskId) =>
        taskId === "t1"
          ? {
              probe: async (_host, port) => {
                probed.push(port);
                return probed.length > 2 ? "answered" : "refused";
              },
              connect: () => {
                throw new Error("a start opens no connection");
              },
            }
          : undefined,
    });
    started.push(starts);
    const target = answerTarget("http://127.0.0.1:5173/");
    if (!target) throw new Error("no target");
    const start = startFor(5173, "sleep 10", 9_000, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    expect(probed).toEqual([5173, 5173, 5173]);
    expect(readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8")).toContain("entered");
    expect((await starts.run("t2", start, target)).kind).toBe("answered");
    expect(probed).toHaveLength(3);
    expect(readFileSync(join(folders, "t2", PAGE_START_LOG), "utf8")).not.toContain("entered");
  });

  // The review of INF-18976: a page start of a task whose container is gone must not run here.
  it("runs nothing on this computer while its task's container is not open, and says why", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      enterOf: () => {
        throw new Error("the container is not open");
      },
    });
    started.push(starts);
    const target = answerTarget("http://127.0.0.1:5173/");
    if (!target) throw new Error("no target");
    const ran = join(folders, "ran");
    const log = join(folders, "t1", PAGE_START_LOG);
    expect(
      await starts.run("t1", startFor(5173, `touch '${ran}'`, 9_000, folders), target),
    ).toEqual({ kind: "failed", exit: null, log });
    expect(existsSync(ran)).toBe(false);
    expect(readFileSync(log, "utf8")).toContain("the container is not open");
  });

  it("lives through its crewmate's turn when its browser stops, and stops at the turn's end", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const start = startFor(port, serverCommand(port), 20_000, folders);
    const running = starts.run("t1", start, target);
    expect((await running).kind).toBe("answered");
    // The browser stops while a turn runs: the build is left alone.
    starts.turn("t1", true, true);
    starts.stopWithBrowser("t1");
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    // The browser opened again before the turn ended: the build keeps running.
    starts.turn("t1", false, true);
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    // Stopped again during the next turn, and still stopped at its end: it
    // stops then, and not before, though a failed open with no browser open
    // asks to stop this very start during that turn.
    starts.turn("t1", true, true);
    starts.stopWithBrowser("t1");
    starts.stopRun("t1", running);
    // Long enough for a stop's signal to have ended the build.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(await probeLoopback("127.0.0.1", port)).toBe("answered");
    starts.turn("t1", false, false);
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: 5_000 }).toBe("refused");
  });

  it("stops at once when its browser stops with no turn running, or when its task closes mid-turn", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const start = startFor(port, serverCommand(port), 20_000, folders);
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    starts.stopWithBrowser("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: 5_000 }).toBe("refused");
    expect((await starts.run("t1", start, target)).kind).toBe("answered");
    starts.turn("t1", true, true);
    starts.forget("t1");
    await expect.poll(() => probeLoopback("127.0.0.1", port), { timeout: 5_000 }).toBe("refused");
  });

  it("fails with the exit code when the program ends before anything answers", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const outcome = await starts.run(
      "t1",
      startFor(port, "echo cannot build; exit 3", 20_000, folders),
      target,
    );
    expect(outcome).toEqual({
      kind: "failed",
      exit: 3,
      log: join(folders, "t1", PAGE_START_LOG),
    });
    expect(readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8")).toContain("cannot build");
  });

  it("on Windows, runs its command only once its shell leads the start's job, with nothing to read", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const ran = join(folders, "ran");
    // What the command does before it reads, so a shell with no gate shows it at once.
    const began = join(folders, "began");
    let ranFirst: boolean | undefined;
    const starts = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      // A POSIX shell stands in for Git Bash, which runs the same lines.
      platform: "win32",
      windowsBash: () => "/bin/sh",
      jobs: {
        // The app is slow to make the job: the command waits for it.
        lead: () => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
          ranFirst = existsSync(began);
          return "win:1";
        },
        holdsAll: () => true,
        end: () => false,
        started: () => undefined,
      },
    });
    started.push(starts);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const command = `: > ${JSON.stringify(began)}; read -r line; printf '[%s]' "$line" > ${JSON.stringify(ran)}; exit 3`;
    const outcome = await starts.run("t1", startFor(port, command, 20_000, folders), target);
    expect(ranFirst).toBe(false);
    expect(outcome).toMatchObject({ kind: "failed", exit: 3 });
    // The host's line opened the gate alone: the command's own input is empty.
    expect(readFileSync(ran, "utf8")).toBe("[]");
  });

  it("on Windows, runs nothing for a task in a container or virtual machine, and says why", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const entered = join(folders, "entered");
    const enter = join(folders, "enter");
    writeFileSync(enter, `: > ${JSON.stringify(entered)}\nexec /bin/sh "$@"\n`, { mode: 0o755 });
    let led = false;
    const starts = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      // Bash stands in for Git Bash, which would run a container's entry as a script.
      platform: "win32",
      windowsBash: () => "/bin/bash",
      enterOf: () => enter,
      jobs: {
        lead: () => {
          led = true;
          return "win:1";
        },
        holdsAll: () => true,
        end: () => false,
        started: () => undefined,
      },
    });
    started.push(starts);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const log = join(folders, "t1", PAGE_START_LOG);
    expect(await starts.run("t1", startFor(port, "exit 3", 20_000, folders), target)).toEqual({
      kind: "failed",
      exit: null,
      log,
    });
    expect(readFileSync(log, "utf8")).toContain("Infinitary did not run this command");
    // No shell started, so nothing entered the container.
    expect(led).toBe(false);
    // Saving and the words that offer --start ask the same: so does a container not open now.
    expect(starts.startable("t1")).toBe(false);
    const closed = new PageStarts({
      folderOf: (taskId) => join(folders, taskId),
      platform: "win32",
      enterOf: () => {
        throw new Error("not open");
      },
    });
    expect(closed.startable("t1")).toBe(false);
    expect(new PageStarts({ folderOf: () => folders, platform: "win32" }).startable("t1")).toBe(
      true,
    );
    expect(
      new PageStarts({
        folderOf: () => folders,
        platform: "linux",
        enterOf: () => enter,
      }).startable("t1"),
    ).toBe(true);
    expect(starts.starting("t1")).toBe(false);
    expect(existsSync(entered)).toBe(false);
  });

  it("on Windows, runs nothing and fails, saying why, where its job would not hold its shell and all it started", async () => {
    for (const jobs of [
      // Windows made no job for the shell.
      { lead: () => undefined, holdsAll: () => true, end: () => false, started: () => undefined },
      // It made one, but a program the shell started is outside it.
      { lead: () => "win:1", holdsAll: () => false, end: () => false, started: () => undefined },
    ]) {
      const folders = scratchDir("infinitary-page-starts-");
      const starts = new PageStarts({
        folderOf: (taskId) => join(folders, taskId),
        // A POSIX shell stands in for Git Bash, which runs the same lines.
        platform: "win32",
        windowsBash: () => "/bin/sh",
        jobs,
      });
      started.push(starts);
      const port = await freePort();
      const target = answerTarget(`http://127.0.0.1:${port}/`);
      if (!target) throw new Error("no target");
      const ran = join(folders, "ran");
      const log = join(folders, "t1", PAGE_START_LOG);
      expect(
        await starts.run("t1", startFor(port, `touch '${ran}'`, 20_000, folders), target),
      ).toEqual({ kind: "failed", exit: null, log });
      expect(readFileSync(log, "utf8")).toContain("Infinitary did not run this command");
      // Its shell exits having run nothing.
      await expect.poll(() => starts.starting("t1"), { timeout: 5_000 }).toBe(false);
      expect(existsSync(ran)).toBe(false);
    }
  });

  // Linux's bash stands in for Git Bash's, both bash 5: a Mac's /bin/bash 3.2 reads no
  // BASHOPTS, and the command lines are read from Linux's /proc.
  it.runIf(process.platform === "linux")(
    "on Windows, runs nothing the environment has bash run first until its job holds the shell, keeps it off command lines, and gives it back to the command",
    async () => {
      const folders = scratchDir("infinitary-page-starts-");
      const early = join(folders, "early");
      // Every value carries this, which no command line may show.
      const token = "private-startup-value";
      const hook = join(folders, `${token}.sh`);
      writeFileSync(hook, `echo startup >> '${early}'\n`);
      // A startup file, a function taking a builtin's name, and options, tracing through a prompt's command.
      vi.stubEnv("BASH_ENV", hook);
      vi.stubEnv("BASH_FUNC_read%%", `() { echo function >> '${early}'; : ${token}; }`);
      vi.stubEnv("SHELLOPTS", "xtrace");
      vi.stubEnv("BASHOPTS", "extglob");
      vi.stubEnv("PS4", `$(echo trace >> '${early}')+ `);
      const commandLine = (pid: number) => readFileSync(`/proc/${pid}/cmdline`, "utf8");
      let before: string | undefined;
      let waiting = "";
      const starts = new PageStarts({
        folderOf: (taskId) => join(folders, taskId),
        // Bash stands in for Git Bash, which reads the same environment.
        platform: "win32",
        windowsBash: () => "/bin/bash",
        jobs: {
          lead: (pid) => {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            before = existsSync(early) ? readFileSync(early, "utf8") : "";
            waiting = commandLine(pid);
            return "win:1";
          },
          holdsAll: () => true,
          end: () => false,
          started: () => undefined,
        },
      });
      started.push(starts);
      const port = await freePort();
      const target = answerTarget(`http://127.0.0.1:${port}/`);
      if (!target) throw new Error("no target");
      const lines = join(folders, "lines");
      const command = `read; shopt extglob >> '${early}'; cat /proc/$$/cmdline > '${lines}'; exit 3`;
      const outcome = await starts.run("t1", startFor(port, command, 20_000, folders), target);
      expect(before).toBe("");
      expect(outcome).toMatchObject({ kind: "failed", exit: 3 });
      const after = readFileSync(early, "utf8");
      for (const each of ["startup", "function", "trace"]) expect(after).toContain(each);
      expect(after).toMatch(/extglob\s+on/);
      // The shell waiting at the gate, and the command's own.
      for (const line of [waiting, readFileSync(lines, "utf8")]) {
        expect(line).toContain("-c");
        expect(line).not.toContain(token);
        expect(line).not.toContain("xtrace");
      }
    },
  );

  // Linux's bash stands in for Git Bash's, as above.
  it.runIf(process.platform === "linux")(
    "on Windows, has bash read the startup file once where its job holds the shell, and never where it does not or the task is in a container",
    async () => {
      for (const { holds, contained, reads } of [
        { holds: true, contained: false, reads: 1 },
        { holds: false, contained: false, reads: 0 },
        { holds: true, contained: true, reads: 0 },
      ]) {
        const folders = scratchDir("infinitary-page-starts-");
        const count = join(folders, "reads");
        const hook = join(folders, "startup.sh");
        writeFileSync(hook, `echo read >> '${count}'\n`);
        vi.stubEnv("BASH_ENV", hook);
        const enter = join(folders, "enter");
        writeFileSync(enter, 'exec /bin/sh "$@"\n', { mode: 0o755 });
        const starts = new PageStarts({
          folderOf: (taskId) => join(folders, taskId),
          // Bash stands in for Git Bash, which reads the same startup file.
          platform: "win32",
          windowsBash: () => "/bin/bash",
          ...(contained ? { enterOf: () => enter } : {}),
          jobs: {
            lead: () => "win:1",
            holdsAll: () => holds,
            end: () => false,
            started: () => undefined,
          },
        });
        started.push(starts);
        const port = await freePort();
        const target = answerTarget(`http://127.0.0.1:${port}/`);
        if (!target) throw new Error("no target");
        const outcome = await starts.run("t1", startFor(port, "exit 3", 20_000, folders), target);
        // Its shell has exited, having read what it reads.
        await expect.poll(() => starts.starting("t1"), { timeout: 5_000 }).toBe(false);
        const lines = existsSync(count)
          ? readFileSync(count, "utf8").split("\n").filter(Boolean)
          : [];
        expect({ holds, contained, reads: lines.length }).toEqual({ holds, contained, reads });
        expect(outcome).toMatchObject({ kind: "failed", exit: reads ? 3 : null });
      }
    },
  );

  it("on Windows, stops only through its job or its shell's own handle, never by the shell's number, and keeps a job Windows would not end until a later stop of its browser ends it, with no browser open", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    // Windows' taskkill, which finds a tree by its root's number, stands in here.
    const named = join(folders, "taskkill-named");
    const taskkill = join(folders, "windows", "System32", "taskkill.exe");
    mkdirSync(dirname(taskkill), { recursive: true });
    writeFileSync(taskkill, `#!/bin/sh\necho "$@" >> '${named}'\n`, { mode: 0o755 });
    vi.stubEnv("SystemRoot", join(folders, "windows"));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // The gate refused one start, and the other runs.
    for (const led of [undefined, "win:1"]) {
      // Windows refuses three times to end the job, and then ends it: here, the shell's process group.
      let refusals = 3;
      const starts = new PageStarts({
        folderOf: (taskId) => join(folders, taskId),
        platform: "win32",
        windowsBash: () => "/bin/sh",
        jobs: {
          lead: () => led,
          holdsAll: () => true,
          started: () => led,
          end: (pid) => {
            if (refusals-- > 0) return false;
            process.kill(-pid, "SIGKILL");
            return true;
          },
        },
      });
      started.push(starts);
      const port = await freePort();
      const target = answerTarget(`http://127.0.0.1:${port}/`);
      if (!target) throw new Error("no target");
      const shell = join(folders, "shell");
      // The shell becomes the program, so stopping the shell leaves nothing running.
      const running = starts.run(
        "t1",
        startFor(port, `echo $$ > '${shell}'; exec sleep 10`, 20_000, folders),
        target,
      );
      if (led === undefined) {
        // A failed open stops it before its shell's exit is heard.
        expect(await running).toMatchObject({ kind: "failed", exit: null });
        starts.stopRun("t1", running);
      } else {
        await expect.poll(() => existsSync(shell), { timeout: 5_000 }).toBe(true);
        const pid = Number(readFileSync(shell, "utf8"));
        // The stops come through the task's browser, the captain's and the crewmate's.
        const { browsers } = harness({ starts });
        await browsers.forTask("t1").navigate({ url: "http://localhost:5173/" });
        browsers.stopByCaptain("t1");
        expect(await running).toEqual({ kind: "stopped" });
        // Its record stays: no start runs beside it, trying again to end it first.
        const next = await starts.run("t1", startFor(port, "exit 0", 20_000, folders), target);
        expect(next).toMatchObject({ kind: "failed", exit: null });
        expect(readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8")).toContain(
          "Windows would not end the programs",
        );
        // With no browser left, the crewmate's stop tries again, and then the captain's ends it.
        await browsers.forTask("t1").close();
        expect(alive(pid)).toBe(true);
        browsers.stopByCaptain("t1");
        await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(named)).toBe(false);
    }
  });

  it("fails at once, saying why, when its folder is gone, and starts again once it is fixed", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    const gone = startFor(port, serverCommand(port), 20_000, join(folders, "removed"));
    const outcome = await starts.run("t1", gone, target);
    expect(outcome).toEqual({
      kind: "failed",
      exit: null,
      log: join(folders, "t1", PAGE_START_LOG),
    });
    expect(starts.starting("t1")).toBe(false);
    expect(readFileSync(join(folders, "t1", PAGE_START_LOG), "utf8")).toContain("ENOENT");
    // The crewmate's corrected start runs, rather than the failure coming back.
    const fixed = await starts.run("t1", { ...gone, folder: folders }, target);
    expect(fixed.kind).toBe("answered");
  });

  it("stops the program and fails when its wait runs out", async () => {
    const folders = scratchDir("infinitary-page-starts-");
    const starts = startsIn(folders);
    const port = await freePort();
    const target = answerTarget(`http://127.0.0.1:${port}/`);
    if (!target) throw new Error("no target");
    // It would answer only after the wait the crewmate gave.
    const slow = `sleep 2; ${serverCommand(port)}`;
    const outcome = await starts.run("t1", startFor(port, slow, 500, folders), target);
    expect(outcome).toEqual({
      kind: "failed",
      ranOut: true,
      log: join(folders, "t1", PAGE_START_LOG),
    });
    expect(starts.starting("t1")).toBe(false);
    // Its group was stopped, so the server never comes up.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(await probeLoopback("127.0.0.1", port)).toBe("refused");
  });
});
