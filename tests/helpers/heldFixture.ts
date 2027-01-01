import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellWord } from "../../src/core/devices/shellWord";
import { writeNodeStandIn } from "./nodeStandIn";
import { scratchDir } from "./scratchDirs";

const waitForRelease = `
const { readFileSync, watch } = require("node:fs");
const [, , hold, limit] = process.argv;
function wait() {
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
  }, Number(limit));
  watcher.on("change", look);
  setImmediate(() => setImmediate(look));
}
wait();
`;

/** The fixture child watches its own hold file, so teardown never needs a process number. */
export function heldFixture(limitMs: number) {
  const dir = scratchDir("held-fixture-");
  const hold = join(dir, "hold");
  const waiter = join(dir, "wait.cjs");
  writeFileSync(hold, "");
  writeNodeStandIn(waiter, waitForRelease);
  return {
    command: `${shellWord(waiter)} ${shellWord(hold)} ${limitMs}`,
    release: () => appendFileSync(hold, "released\n"),
  };
}
