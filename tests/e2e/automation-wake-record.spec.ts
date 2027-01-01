import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { AutomationRun } from "@shared/automation";
import { NOTICE_WORDS } from "../../src/core/orchestrator/noticeWakes";
import { Scheduler } from "../../src/core/orchestrator/scheduler";
import { openDatabase } from "../../src/core/storage/db";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../../src/core/storage/inboxStore";
import { ScheduleStore } from "../../src/core/storage/scheduleStore";
import { scratchDir } from "../helpers/scratchDirs";
import { launchApp } from "./launch";
import { readSavedData } from "./savedData";
import {
  automationWakeRecord,
  WAKE_RECORD,
  type WakeRecordSeen,
} from "./scenarios/automationWakeRecord";

/**
 * A scheduled wake binds to its run's record, so a time-sensitive prompt
 * can tell a late or folded run from one on time before acting on it
 * (docs/automation.md, "Running" and "Deliveries").
 *
 * - Promised result: each clock rule's wake names its run, and the first
 *   mate's read of that run (`automation.history` with `run`) answers the
 *   same run with the times the wake names: one on time, planned and fired a
 *   second apart with nothing folded in, and one whose next occurrence
 *   folded into it while it waited, keeping its first planned and fired
 *   times, marked catch-up with one occurrence folded in. Each delivery
 *   waits while the turn holds it and is handled once the turn ends.
 * - Data: two rules saved through the core's own `Scheduler`, fired through
 *   its tick at times the test chooses, before launch, so the launch's first
 *   drain serves both.
 * - Completion signal: the first mate's request carrying both reads'
 *   results, then each run's saved delivery.
 * - Platform prerequisites: none beyond the hermetic launcher.
 * - Shared resources: none; its own userData and HOME.
 */

type Fired = { id: number; planned_at: number; fired_at: number; delivery: string | null };

test("a scheduled wake names its run and exact times, and the run's record answers the same", async () => {
  test.setTimeout(3 * 60_000);
  const userDataDir = scratchDir("infinitary-automation-wake-record-");
  const db = openDatabase(userDataDir);
  const inbox = new InboxStore(db);
  const store = new ScheduleStore(db);
  const scheduler = new Scheduler({
    store,
    inbox,
    notify: (wake, origin) => inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, origin),
    broadcastEvent: () => {},
  });
  const now = Date.now();

  // Planned 45 minutes ago and fired a second later; the next occurrence,
  // 30 minutes on, folds into that delivery while it still waits unsent.
  const folded = scheduler.create(
    { kind: "every", minutes: 30 },
    WAKE_RECORD.folded.prompt,
    true,
    WAKE_RECORD.folded.name,
  );
  const foldedPlanned = now - 45 * 60_000;
  store.setNextFire(folded.id, foldedPlanned);
  scheduler.tick(foldedPlanned + 1_000);
  scheduler.tick((store.get(folded.id)?.nextFire ?? 0) + 2_000);

  const onTime = scheduler.create(
    { kind: "daily", hour: 14, minute: 0, timeZone: "America/Los_Angeles" },
    WAKE_RECORD.onTime.prompt,
    true,
    WAKE_RECORD.onTime.name,
  );
  const onTimePlanned = now - 60_000;
  store.setNextFire(onTime.id, onTimePlanned);
  scheduler.tick(onTimePlanned + 1_000);
  db.close();

  const seen: WakeRecordSeen = { turns: [], reads: [] };
  const app = await launchApp({
    withMockProvider: true,
    userDataDir,
    scenarios: [automationWakeRecord(seen)],
  });
  try {
    await expect.poll(() => seen.reads.length, { timeout: 90_000 }).toBe(2);
    const runOf = (rule: string) =>
      readSavedData(
        userDataDir,
        (saved) =>
          saved
            .prepare(
              "SELECT id, planned_at, fired_at, delivery FROM schedule_runs WHERE schedule_id = ?",
            )
            .all(rule) as Fired[],
      );
    const [onTimeRun] = runOf(onTime.id);
    const [foldedRun] = runOf(folded.id);
    if (!onTimeRun || !foldedRun) throw new Error("a rule's run was not recorded");
    expect(runOf(folded.id)).toHaveLength(1);
    expect([onTimeRun.planned_at, onTimeRun.fired_at]).toEqual([
      onTimePlanned,
      onTimePlanned + 1_000,
    ]);
    expect([foldedRun.planned_at, foldedRun.fired_at]).toEqual([
      foldedPlanned,
      foldedPlanned + 1_000,
    ]);

    const served = seen.turns.join("\n");
    const wake = (
      rule: typeof onTime,
      run: Fired,
      fold: { catchUp: boolean; missed?: number; waited?: true },
    ) =>
      NOTICE_WORDS.scheduled(
        {
          kind: "scheduled",
          prompt: rule.prompt,
          captainRequested: true,
          ...fold,
          run: run.id,
          plannedAt: run.planned_at,
          firedAt: run.fired_at,
          rule: { id: rule.id, ...(rule.name ? { name: rule.name } : {}) },
        },
        { ways: [], text: "" },
      );
    expect(served).toContain(wake(onTime, onTimeRun, { catchUp: false }));
    expect(served).toContain(wake(folded, foldedRun, { catchUp: true, missed: 1, waited: true }));

    // The first mate's read of each named run answers that run's record.
    const reads = seen.reads.map(
      (result) => (JSON.parse(result) as { read: string; value: AutomationRun }).value,
    );
    const readOf = (run: Fired) => reads.find((read) => read.id === run.id);
    expect(readOf(onTimeRun)).toMatchObject({
      plannedAt: onTimePlanned,
      firedAt: onTimePlanned + 1_000,
      catchUp: false,
      missed: 0,
      delivery: "waiting",
    });
    expect(readOf(foldedRun)).toMatchObject({
      plannedAt: foldedPlanned,
      firedAt: foldedPlanned + 1_000,
      catchUp: true,
      missed: 1,
      delivery: "waiting",
    });

    // The turn that read them ends clean, and each delivery is handled.
    await expect
      .poll(() => [...runOf(onTime.id), ...runOf(folded.id)].map((run) => run.delivery), {
        timeout: 60_000,
      })
      .toEqual(["handled", "handled"]);

    const kept = [
      "The first mate's turn, as served:",
      served,
      "",
      "Its reads of each named run:",
      ...reads.map((read) => JSON.stringify(read)),
      "",
      `Saved runs after the turn: ${JSON.stringify([...runOf(onTime.id), ...runOf(folded.id)])}`,
    ].join("\n");
    writeFileSync(test.info().outputPath("wake-record.txt"), kept);
    const evidence = process.env.INFINITARY_TASK_EVIDENCE_DIR;
    if (evidence) writeFileSync(join(evidence, "wake-record.txt"), kept);
  } finally {
    await app.close();
  }
});
