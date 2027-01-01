import type { Scenario } from "../mockProvider";
import { sinceLastUser } from "../providerRequest";

/**
 * Two clock rules whose runs reach the first mate: one on time, and one
 * whose next occurrence folded into its delivery while it waited unsent.
 */
export const WAKE_RECORD = {
  onTime: { name: "Hourly collector check", prompt: "Check this hour's collector totals." },
  folded: {
    name: "Half-hourly collector check",
    prompt: "Check the half hour's collector totals.",
  },
} as const;

/** A scheduled wake's rule and the run it delivers, as its words name them. */
const NAMED_RUN = /\[fm-op\] scheduled by automation (\S+) "[^"]*", run (\d+)/g;

/** What the first mate was served: each turn's words, and each read of a run's record. */
export type WakeRecordSeen = { turns: string[]; reads: string[] };

/**
 * The first mate reads the record of each run a scheduled wake names
 * before acting on it, as a time-sensitive prompt asks, and hands the test
 * the tool's own answers.
 */
export function automationWakeRecord(seen: WakeRecordSeen): Scenario {
  return () =>
    ({ body, isFirstmate, wantsStream }) => {
      if (!isFirstmate || !wantsStream) return undefined;
      const { user, results } = sinceLastUser(body);
      const named = [...user.matchAll(NAMED_RUN)];
      if (named.length === 0) return undefined;
      if (results.length === 0) {
        seen.turns.push(user);
        return {
          calls: named.map(([, id, run]) => ({
            name: "app_state",
            args: { read: "automation.history", args: { id, run: Number(run) } },
          })),
        };
      }
      seen.reads.push(...results);
      return { text: "Read each run's record before acting on it." };
    };
}
