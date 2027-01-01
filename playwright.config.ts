import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";
import { ciModeRefusal } from "./scripts/checks-mode.ts";
// Each listing and worker loads this config's imports through Playwright's
// compiler, so none of them reaches the message catalog (src/shared/loadCommand.ts).
import { ciJourneyWorkers, LOCAL_JOURNEY_WORKERS } from "./scripts/heavy-run-place.ts";
import { jobCores, jobMemory } from "./scripts/job-cores.ts";
import { laneFiles } from "./scripts/journey-groups.ts";
import { nodeFloorRefusal } from "./scripts/node-floor.ts";
// Each worker reloads this config, so each starts the load clock its waits run on (INF-1083).
import "./tests/helpers/budgets";
import { E2E_MAX_WORKERS, E2E_PROJECTS, isParallelJourney } from "./tests/e2e/lanes";
import { runDir } from "./tests/e2e/runEvidence";

const tooOld = nodeFloorRefusal();
if (tooOld) throw new Error(tooOld);

const root = fileURLToPath(new URL(".", import.meta.url));

// Only the CLI runner has the selection arguments; workers reload this config.
// Listing is discovery, not execution (tests/e2e-lanes.test.ts uses it locally).
if (process.argv[2] === "test" && !process.env.CI) {
  const flags = new Set([
    "--fail-on-flaky-tests",
    "--forbid-only",
    "--fully-parallel",
    "--headed",
    "--ignore-snapshots",
    "--last-failed",
    "--list",
    "--no-deps",
    "--pass-with-no-tests",
    "--quiet",
    "--ui",
    "-x",
  ]);
  const optionalValues = new Set(["--debug", "--only-changed", "--update-snapshots", "-u"]);
  const args = process.argv.slice(3);
  const enabledFlags = new Set<string>();
  const filters: string[] = [];
  let value: "required" | "optional" | "project" | "projects" | undefined;
  for (const arg of args) {
    // Playwright discards arguments after -- instead of using them as file filters.
    if (arg === "--") break;
    if (value === "required" || value === "project") {
      value = value === "project" ? "projects" : undefined;
    } else if (arg.startsWith("-")) {
      if (flags.has(arg)) enabledFlags.add(arg);
      // An attached short value, such as -j4, completes its option as --workers=4 would.
      value =
        flags.has(arg) || arg.includes("=") || /^-[^-]./.test(arg)
          ? undefined
          : arg === "--project"
            ? "project"
            : optionalValues.has(arg)
              ? "optional"
              : "required";
    } else if (value !== "projects") {
      if (!value) filters.push(arg);
      value = undefined;
    }
  }
  if (!enabledFlags.has("--list")) {
    const files = filters.map((arg) => {
      const file = arg.replace(/:\d+(?::\d+)?$/, "");
      return existsSync(file) ? file : join("tests/e2e", file);
    });
    if (!files.length || !files.every((file) => /\.spec\.tsx?$/.test(file) && existsSync(file))) {
      throw new Error(
        "Full end-to-end runs are CI-only. Start verify.yml for your branch: " +
          "gh workflow run verify.yml --ref <branch>. Locally, name the affected " +
          "test file: pnpm exec playwright test tests/e2e/<file>.spec.ts " +
          "(add --no-deps for styles, renderer and application specs).",
      );
    }
    // Playwright reads each filter as a case-insensitive pattern over full paths, so a bare
    // devices.spec.ts also selects the application lane's installed-devices.spec.ts.
    const patterns = filters.map((arg) => new RegExp(arg.replace(/:\d+(?::\d+)?$/, ""), "i"));
    const named = new Set(files.map((file) => resolve(file)));
    const selected = [
      ...new Set([
        ...named,
        ...[...laneFiles("parallel"), ...laneFiles("desktop")]
          .map((file) => resolve(root, file))
          .filter((file) => patterns.some((pattern) => pattern.test(file))),
      ]),
    ].map((file) => relative(process.cwd(), file));
    const parallel = selected.filter(isParallelJourney);
    const desktop = selected.filter((file) => !isParallelJourney(file));
    if (parallel.length && desktop.length) {
      throw new Error(
        "Run desktop specs separately from styles, renderer and application specs. " +
          `This run selects parallel ${parallel.join(", ")} and desktop ${desktop.join(", ")}. ` +
          (selected.length > named.size
            ? "A bare file name selects every spec whose path contains it, so name each file " +
              "by its path, such as tests/e2e/devices.spec.ts. "
            : "") +
          "Run the parallel specs first with --no-deps, then run the desktop specs on their own.",
      );
    }
    // Playwright adds the whole desktop teardown, ignoring the file filters.
    if (parallel.length && !enabledFlags.has("--no-deps")) {
      throw new Error(
        "Add --no-deps to run only the named styles, renderer or application specs. " +
          "Otherwise Playwright also runs the whole desktop lane.",
      );
    }
    // INF-800: committed journeys run through CI in CI mode; untracked demos still run locally.
    const refusal = ciModeRefusal("journeys", process.env, process.cwd(), args);
    if (
      refusal &&
      selected.some(
        (file) => spawnSync("git", ["ls-files", "--error-unmatch", "--", file]).status === 0,
      )
    ) {
      throw new Error(refusal);
    }
  }
}

/** The tag, such as MAC_ONLY_TAG, every lane keeps to; none keeps every test. */
function laneTag(tag: string | undefined): RegExp | undefined {
  if (!tag) return undefined;
  if (!/^@[\w-]+$/.test(tag)) throw new Error(`INFINITARY_E2E_TAG is not a tag: ${tag}`);
  return new RegExp(`${tag}(?![\\w-])`);
}

// Each run keeps its own evidence, so a second run never clears the first's
// (tests/e2e/runEvidence.ts, docs/testing.md "Per-run e2e evidence").
const run = runDir();
// `--last-failed` reads the working copy's last run, which no longer shares
// the new run's output directory.
process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE ??= join(root, "test-results", ".last-run.json");

export default defineConfig({
  testDir: "tests/e2e",
  // A journey is a *.spec.ts; a *.test.ts beside one is vitest's (vitest.config.ts),
  // and loading it here fails the whole listing (INF-1134). A lane's own testMatch wins.
  testMatch: "**/*.spec.ts",
  tsconfig: "./tsconfig.node.json",
  timeout: 60_000,
  // Playwright's own 5 seconds would leave one for a choice pressed on a card to reach the first
  // mate, since it waits 4 with Undo first (primitives/predicted-changes.md).
  expect: { timeout: 10_000 },
  // The whole run's limit, which the workflow names (docs/testing.md,
  // "Journey waits and check limits"); none on a run that names none.
  globalTimeout: Number(process.env.INFINITARY_E2E_RUN_MINUTES ?? 0) * 60_000,
  // One private TMPDIR per run, required empty at the end (runTempRoot.ts).
  globalSetup: "./tests/e2e/globalSetup.ts",
  outputDir: run,
  // Local journeys use the approved default; CI keeps its job-sized allowance,
  // as many as the job's cores and its memory hold (INF-5216).
  // Native work stays serial, and Playwright resolves explicit CLI overrides.
  workers: process.env.CI
    ? ciJourneyWorkers({ cores: jobCores(), memoryBytes: jobMemory(), most: E2E_MAX_WORKERS })
    : LOCAL_JOURNEY_WORKERS,
  // A tag every lane honors, the desktop teardown included: the command line's
  // --grep filters only the lanes a run names, so a teardown lane would still
  // run all its tests (docs/testing.md, "E2E scheduling and launch diagnostics").
  grep: laneTag(process.env.INFINITARY_E2E_TAG),
  projects: E2E_PROJECTS,
  reporter: [
    // The console reporter Playwright picks on its own: dots on CI, a line per test here.
    [process.env.CI ? "dot" : "list"],
    // Inside GitHub Actions, each failure as an annotation, so the check's
    // summary says which journey failed and why (docs/testing.md, "A failed
    // check says why"), not only the step's exit code.
    ...(process.env.GITHUB_ACTIONS === "true" ? [["github"] as ["github"]] : []),
    // The machine-readable result, beside the run's result directories;
    // verify.yml names the fixed path it keeps and summarizes (docs/testing.md).
    ["json", { outputFile: join(run, "e2e-results.json") }],
  ],
  use: {
    trace: "retain-on-failure",
    // Taken as each app closes; Playwright keeps it only when that test failed.
    screenshot: "only-on-failure",
  },
});
