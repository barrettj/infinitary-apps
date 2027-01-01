import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { shellWord } from "../../src/core/devices/shellWord";
import { writeNodeStandIn } from "./nodeStandIn";
import { scratchDir } from "./scratchDirs";

const waitForRelease = `
const { existsSync } = require("node:fs");
const [, , hold, limit] = process.argv;
if (existsSync(hold)) {
  const check = setInterval(() => {
    if (!existsSync(hold)) clearInterval(check);
  }, 25);
  setTimeout(() => clearInterval(check), Number(limit)).unref();
}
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
    release: () => rmSync(hold, { force: true }),
  };
}
