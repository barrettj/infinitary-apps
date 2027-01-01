import { type ChildProcess, spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hostEnv } from "../hostEnv";
import { killGroup } from "../jobs/jobManager";
import { windowsBash } from "../pi/windowsBash";
import { processRoots } from "../placed/processRoots";
import { type WindowsJobs, windowsJobs } from "../placed/windowsProcesses";
import { hostPlatform } from "../platform";
import { asTaskProgram } from "../taskPrograms";
import { shellQuote } from "../terminalStep/wrapper";
import { atUtilityQos } from "../utilityQos";
import {
  type AnswerProbe,
  type AnswerTarget,
  answerProbeOf,
  type InsideLoopback,
} from "./pageAnswers";

/**
 * The command that starts a task's page, as its crewmate saved it with
 * `open <url> --start '<command>' --within <seconds>` (docs/task-browser.md,
 * "Starting a page again"): kept owner-only in the task's own folder on the
 * computer that runs its browser, beside its kept page, one for each task,
 * the newest replacing the last. When nothing answers at its address and
 * the captain waits there, the host runs it itself, and wakes the crewmate
 * only when it fails. Never part of a card or of a fact a view reads.
 */

export const PAGE_START_FILE_NAME = "page-start.json";

/** Where a start's output goes: the task's temporary folder, beside its other bulk output. */
export const PAGE_START_LOG = join("temp", "page-start.log");

const pageStartSchema = z.object({
  /** The command, run by a shell exactly as the crewmate wrote it. */
  command: z.string().min(1),
  /** The shell's folder when the crewmate saved it. */
  folder: z.string().min(1),
  /** The page's origin, the only address it starts. */
  origin: z.string().min(1),
  /** How long the crewmate said the build may take to answer. */
  withinMs: z.number().int().positive(),
});

export type PageStart = z.infer<typeof pageStartSchema>;

/** How one start ended: its address answered, or it failed. */
export type StartOutcome =
  | { kind: "answered"; log: string }
  | { kind: "failed"; exit?: number | null; ranOut?: true; log: string }
  /** It was stopped by the host before it answered (the browser stopped, the task closed). */
  | { kind: "stopped" };

/** A started command as the host holds it: its process and the run's own promise. */
type Running = {
  child: ChildProcess;
  windows: boolean;
  /** The birth of the Windows job this start's shell leads, when it leads one. */
  led?: string;
  origin: string;
  outcome: Promise<StartOutcome>;
  /** Ends its wait now, with this outcome, and clears its timers. */
  settle: (outcome: StartOutcome) => void;
  stopped: boolean;
  /** Its address answered: the program runs on, and no one waits for it. */
  answered: boolean;
  /** Its shell exited while the host kept its record, as on Windows (`run`). */
  exited: boolean;
};

/** How often the host tries the address while a start runs. */
const ANSWER_POLL_MS = 250;

/**
 * Ahead of a start's command on Windows: its shell waits for the host's
 * line, which comes once the start's job holds the shell and every program
 * it started, so every program the command starts is born in that job, and
 * a shell that exits at once cannot leave it unmade. The command's input
 * then reads as empty, as before. With no line, as when Windows would not
 * hold them or the app ended first, nothing runs.
 */
// i18n-exempt: a shell line the app runs, never shown to a person.
const WINDOWS_GATE = "IFS= read -r _ || exit 125; exec </dev/null";

/**
 * What in the environment bash runs before a script's first line, and so
 * before `WINDOWS_GATE`: its startup file, exported functions, which can
 * take the names of the gate's own builtins, and options that can trace
 * through a prompt's commands. The gate's shell starts without them, and
 * the command's own shell, started once the gate opens, has them back.
 */
const EARLY_BASH = /^(BASH_ENV|BASHOPTS|SHELLOPTS)$|^BASH_FUNC_/;

/** Why a Windows start ran nothing, in its log, which the crewmate reads. */
// i18n-exempt: a log line served to the crewmate, never shown to a person.
const UNHELD =
  "Infinitary did not run this command: Windows would not hold its shell in the start's own job, so stopping the browser could not have ended the programs it starts.\n";

export type PageStartsOptions = {
  /** A task's own folder on this computer; a task with none keeps no start. */
  folderOf: (taskId: string) => string | undefined;
  /** Tries a loopback port; the real connection attempt when absent. */
  probe?: AnswerProbe;
  /** Runs a task's commands in its container (`TaskShell.enter`); none for a task in a working copy, and a throw for a container that is not open. */
  enterOf?: (taskId: string) => string | undefined;
  /** The loopback of a task's container, where its page answers. */
  inside?: (taskId: string) => Promise<InsideLoopback | undefined>;
  /** The system it runs on (tests); absent reads this computer's. */
  platform?: NodeJS.Platform;
  /** Where a start's shell leads its Windows job, and ends it (tests); absent, the app's own. */
  jobs?: Pick<WindowsJobs, "lead" | "holdsAll" | "end">;
};

export class PageStarts {
  private readonly running = new Map<string, Running>();
  /** Tasks whose crewmate's turn runs now: a build started for them is left alone. */
  private readonly turns = new Set<string>();
  /** Tasks whose browser stopped during that turn: the build stops at its end. */
  private readonly afterTurn = new Set<string>();

  constructor(private readonly options: PageStartsOptions) {}

  /** Keep a task's start, replacing the one it had. */
  keep(taskId: string, start: PageStart): void {
    const folder = this.options.folderOf(taskId);
    if (!folder) return;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const path = join(folder, PAGE_START_FILE_NAME);
      const next = `${path}.next`;
      writeFileSync(next, `${JSON.stringify(start)}\n`, { mode: 0o600 });
      chmodSync(next, 0o600);
      renameSync(next, path);
    } catch (error) {
      // A start not kept leaves the crewmate's wake as the way back, as before.
      console.warn(
        `[task-browser] could not keep a page's start: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** The task's kept start for this origin; none for any other. */
  kept(taskId: string, origin: string): PageStart | undefined {
    const folder = this.options.folderOf(taskId);
    if (!folder) return undefined;
    try {
      const parsed = pageStartSchema.safeParse(
        JSON.parse(readFileSync(join(folder, PAGE_START_FILE_NAME), "utf8")),
      );
      return parsed.success && parsed.data.origin === origin ? parsed.data : undefined;
    } catch {
      // A missing or unreadable file keeps no start.
      return undefined;
    }
  }

  /** Whether a start the host began for this task still runs and waits for its answer. */
  starting(taskId: string): boolean {
    const run = this.running.get(taskId);
    return run !== undefined && !run.stopped && !run.answered && !run.exited;
  }

  /**
   * Run a task's start and wait until its address answers, its program
   * exits first, or its wait runs out. One start runs for each task at a
   * time: a second call while one waits shares its outcome. A program that
   * answered keeps running until the host stops it (`stop`), and on Windows
   * so does what a start whose shell exited first left in its job.
   */
  run(taskId: string, start: PageStart, target: AnswerTarget): Promise<StartOutcome> {
    const current = this.running.get(taskId);
    // One that waits is shared; one that answered or exited, and no longer waits, is started again.
    if (current && !current.answered && !current.exited && current.origin === start.origin)
      return current.outcome;
    if (current) this.stop(taskId);
    const folder = this.options.folderOf(taskId);
    const log = folder ? join(folder, PAGE_START_LOG) : undefined;
    if (!log) return Promise.resolve({ kind: "failed", exit: null, log: "" });
    const platform = this.options.platform ?? hostPlatform();
    const windows = platform === "win32";
    let child: ChildProcess;
    try {
      mkdirSync(join(log, ".."), { recursive: true, mode: 0o700 });
      const enter = this.options.enterOf?.(taskId);
      const sh = windows ? windowsBash() : (enter ?? "/bin/sh");
      if (!sh) return Promise.resolve({ kind: "failed", exit: 127, log });
      const fd = openSync(log, "a", 0o600);
      // Below the window's priority, first for the system's out-of-memory
      // killer on Linux, in a process group of its own, with the person's
      // environment and the folder the crewmate saved it in.
      const env = hostEnv();
      const early = windows ? Object.keys(env).filter((name) => EARLY_BASH.test(name)) : [];
      // Windows starts no script by its name, so past the gate its Git Bash runs the one that goes inside.
      const inside =
        windows && enter
          ? `exec "$BASH" ${shellQuote(enter)} -c ${shellQuote(start.command)}`
          : start.command;
      const script = windows ? `${WINDOWS_GATE}\n${afterGate(inside, env, early)}` : start.command;
      for (const name of early) delete env[name];
      const qos = atUtilityQos(sh, ["-c", script]);
      const command = asTaskProgram(qos.file, qos.args, platform, {
        owner: taskId,
        label: start.command,
      });
      try {
        child = spawn(command.file, command.args, {
          cwd: start.folder,
          env,
          detached: true,
          windowsHide: true,
          stdio: [windows ? "pipe" : "ignore", fd, fd],
        });
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      writeLog(log, `${error instanceof Error ? error.message : String(error)}\n`);
      return Promise.resolve({ kind: "failed", exit: null, log });
    }
    const release = child.pid ? processRoots.add(child.pid, taskId, true) : () => undefined;
    // On Windows a job ends exactly the programs this start launched, even
    // after the shell itself exited, without taskkill /T's stale PID tree (#2088).
    const jobs = this.jobs;
    const led = windows && child.pid ? jobs.lead(child.pid) : undefined;
    // Only once that job holds the shell and all it started does the command
    // run (`WINDOWS_GATE`). Where Windows holds less, a stop could not end
    // what it would start: the shell gets no line, runs nothing and exits,
    // and the start fails, saying why in its log.
    const unheld = windows && !(led !== undefined && child.pid && jobs.holdsAll(child.pid, led));
    if (windows) {
      child.stdin?.on("error", () => undefined);
      if (unheld) writeLog(log, UNHELD);
      child.stdin?.end(unheld ? undefined : "\n");
    }
    const probe = answerProbeOf(this.options, taskId);
    const run: Running = {
      child,
      windows,
      ...(led === undefined ? {} : { led }),
      origin: start.origin,
      stopped: false,
      answered: false,
      exited: false,
      outcome: Promise.resolve({ kind: "stopped" }),
      settle: () => undefined,
    };
    run.outcome = new Promise<StartOutcome>((resolve) => {
      let settled = false;
      const settle = (outcome: StartOutcome) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(limit);
        resolve(outcome);
      };
      run.settle = settle;
      // A shell that never started (its folder gone) ends the run as an exit does, saying why.
      const ended = (code: number | null, error?: Error) => {
        release();
        if (error) writeLog(log, `${error.message}\n`);
        // On Windows a start keeps its record and job until the host stops
        // it, whether its address answered or its shell exited first: the
        // shell may exit while a program it left still runs, and the job's
        // birth keeps a reused PID out of it. Elsewhere the record goes on
        // shell exit, so a later stop never signals a recycled process-group id.
        if (run.windows && !run.stopped && (run.answered || run.led !== undefined))
          run.exited = true;
        else if (this.running.get(taskId) === run) this.running.delete(taskId);
        settle(run.stopped ? { kind: "stopped" } : { kind: "failed", exit: code, log });
      };
      child.once("error", (error) => ended(null, error));
      child.once("exit", (code) => ended(code));
      const poll = setInterval(() => {
        void probe(target.host, target.port).then((reading) => {
          if (reading !== "answered" || run.stopped || settled) return;
          run.answered = true;
          settle({ kind: "answered", log });
        });
      }, ANSWER_POLL_MS);
      const limit = setTimeout(() => {
        if (run.stopped) return;
        settle({ kind: "failed", ranOut: true, log });
        this.stop(taskId);
      }, start.withinMs);
      // A start that ran nothing has failed now, whatever answers at its address.
      if (unheld) settle({ kind: "failed", exit: null, log });
    });
    this.running.set(taskId, run);
    return run.outcome;
  }

  /** Stop the program the host started for this task, if one runs; never anything else. */
  stop(taskId: string, signal: NodeJS.Signals = "SIGTERM"): void {
    this.afterTurn.delete(taskId);
    const run = this.running.get(taskId);
    if (!run) return;
    run.stopped = true;
    this.running.delete(taskId);
    run.settle({ kind: "stopped" });
    // On Windows only through what the app holds: the start's job, or else its
    // shell's own handle, never a number another program may hold by now. A
    // shell the gate refused exits at the end of its input.
    const pid = run.child.pid;
    if (!run.windows) killGroup(run, signal);
    else if (run.led === undefined || !pid || !this.jobs.end(pid, run.led)) run.child.kill(signal);
  }

  private get jobs(): Pick<WindowsJobs, "lead" | "holdsAll" | "end"> {
    return this.options.jobs ?? windowsJobs;
  }

  /**
   * Stop the start whose outcome this is, while it is still the task's; never
   * a later one. Where its browser stopped during a turn, it waits for that
   * turn's end instead, as `stopWithBrowser` has it.
   */
  stopRun(taskId: string, outcome: Promise<StartOutcome>): void {
    if (this.afterTurn.has(taskId)) return;
    if (this.running.get(taskId)?.outcome === outcome) this.stop(taskId);
  }

  /**
   * The task's browser stopped: the build stops with it, unless its
   * crewmate's turn runs now, when it stops at that turn's end instead.
   */
  stopWithBrowser(taskId: string): void {
    if (this.turns.has(taskId) && this.running.has(taskId)) this.afterTurn.add(taskId);
    else this.stop(taskId);
  }

  /**
   * A turn of the task's crewmate began or ended. At its end, a build whose
   * browser stopped during it stops, unless the browser is open again.
   */
  turn(taskId: string, running: boolean, browserOpen: boolean): void {
    if (running) {
      this.turns.add(taskId);
      return;
    }
    this.turns.delete(taskId);
    if (!this.afterTurn.delete(taskId)) return;
    if (!browserOpen) this.stop(taskId);
  }

  /** The task closed: its program stops and its kept start goes. */
  forget(taskId: string): void {
    this.stop(taskId);
    this.turns.delete(taskId);
    const folder = this.options.folderOf(taskId);
    if (!folder) return;
    try {
      rmSync(join(folder, PAGE_START_FILE_NAME), { force: true });
    } catch {
      // A file that cannot be removed starts nothing once its task closed.
    }
  }

  /** Infinitary quits: every program the host started stops, at once, since the app is going. */
  stopAll(): void {
    for (const taskId of [...this.running.keys()]) this.stop(taskId, "SIGKILL");
  }
}

/**
 * The command the gate lets run: where the environment held what bash runs
 * first (`EARLY_BASH`), in a shell of its own that has it back.
 */
function afterGate(command: string, env: NodeJS.ProcessEnv, early: readonly string[]): string {
  if (early.length === 0) return command;
  const given = early.map((name) => shellQuote(`${name}=${env[name] ?? ""}`)).join(" ");
  // i18n-exempt: a shell line the app runs, never shown to a person.
  return `exec /usr/bin/env ${given} "$BASH" -c ${shellQuote(command)}`;
}

/** One line more in a start's log; a log that cannot be written loses only that line. */
function writeLog(log: string, line: string): void {
  try {
    appendFileSync(log, line, { mode: 0o600 });
  } catch {
    // The wake still names the log and how the start failed.
  }
}
