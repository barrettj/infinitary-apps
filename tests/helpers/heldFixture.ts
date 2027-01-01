import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellWord } from "../../src/core/devices/shellWord";
import { writeNodeStandIn } from "./nodeStandIn";
import { reachMark } from "./reachMark";
import { scratchDir } from "./scratchDirs";

const waitForRelease = (hold: string, limitMs: number) => `
(() => {
  const { readFileSync, watch } = require("node:fs");
  const hold = ${JSON.stringify(hold)};
  let watcher;
  try {
    watcher = watch(hold);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const finish = () => {
    clearTimeout(deadline);
    watcher.close();
  };
  const look = () => {
    try {
      if (readFileSync(hold, "utf8") === "") return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    finish();
  };
  const deadline = setTimeout(() => {
    process.exitCode = 1;
    finish();
  }, ${limitMs});
  watcher.on("change", look);
  setImmediate(() => setImmediate(look));
})();
`;

/** The fixture child watches its own hold file, so teardown never needs a process number. */
export function fixtureRelease(limitMs: number) {
  const dir = scratchDir("held-fixture-");
  const hold = join(dir, "hold");
  writeFileSync(hold, "");
  return {
    dir,
    mark: hold,
    wait: waitForRelease(hold, limitMs),
    releaseCommand: `printf 'released\\n' >> ${shellWord(hold)}`,
    release: () => appendFileSync(hold, "released\n"),
  };
}

export function heldFixture(limitMs: number, { ignoreTerm = false } = {}) {
  const fixture = fixtureRelease(limitMs);
  const waiter = join(fixture.dir, "wait.cjs");
  const mark = ignoreTerm ? join(fixture.dir, "ready") : undefined;
  const ready = mark ? reachMark(mark) : Promise.resolve();
  const trap = mark
    ? `process.on("SIGTERM", () => {}); require("node:fs").appendFileSync(${JSON.stringify(mark)}, "ready");`
    : "";
  writeNodeStandIn(waiter, `${trap}${fixture.wait}`);
  return { command: shellWord(waiter), ready, release: fixture.release };
}
