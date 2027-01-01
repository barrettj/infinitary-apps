import { expect, type Page, test } from "@playwright/test";
import { renderWake } from "../../src/core/orchestrator/wakes";
import { openDatabase } from "../../src/core/storage/db";
import { LIVE_VALIDATION_RESULT_WORDS } from "../../src/shared/liveValidationSummary";
import type { TaskView } from "../../src/shared/tasks";
import { scratchDir } from "../helpers/scratchDirs";
import { cardBody } from "./frames";
import { type GitHubStub, seedGitHubSignIn, seedRepo, startGitHubStub } from "./githubStub";
import { type LaunchedApp, launchApp } from "./launch";
import { resizeWindow } from "./layout";
import { SPAWN_PROMPT_MARKER } from "./mockProvider";
import { seedHostedOrigins, seedProject } from "./projectSeed";
import { promptInput } from "./prompt";
import {
  GATEWAY_CHECKS,
  REVIEWER_GAP_ACCEPT,
  REVIEWER_GAP_CARD,
  REVIEWER_GAP_MARKER,
  reviewerGapCard,
} from "./scenarios/reviewerGapCard";
import { expectNoCard, showCard, shownCard } from "./stack";
import { focusOn, pressKey } from "./windowKeys";

/**
 * INA-30, from a Careful review's report: "A reviewer's card only looks for
 * gap requests on the review task, not the builder. The reviewer cannot send
 * a single usable approval choice for the builder's missing live proof."
 * A reviewer's card bound to its builder's gap requests draws each gap's
 * check, and the captain's click accepts the ticked gaps on the builder, as
 * the builder's own gap card does; the builder is told.
 *
 * Real: the repository and the builder's working copy and commit, the
 * review the first mate starts, the validation record and its one writer,
 * the host-drawn checklist, the card frame's answers and the captain's
 * chrome click. Stand-ins: the models (`reviewerGapCard`) and GitHub
 * (`./githubStub.ts`), which the record never reaches.
 */

const REPO_NAME = "gateway";
let launched: LaunchedApp;
let github: GitHubStub;

test.beforeAll(async () => {
  const userDataDir = scratchDir("infinitary-reviewer-gap-card-");
  const repo = seedRepo(userDataDir);
  github = await startGitHubStub();
  seedGitHubSignIn(userDataDir);
  const db = openDatabase(userDataDir);
  seedProject(db, {
    id: "repo-gateway",
    path: repo.repoDir,
    name: REPO_NAME,
    setupKind: "clone",
    origin: "https://github.com/o/gateway.git",
    runsOn: null,
    delivery: "direct-pr",
  });
  seedHostedOrigins(db, userDataDir);
  db.close();
  launched = await launchApp({
    withMockProvider: true,
    scenarios: [reviewerGapCard],
    userDataDir,
    env: github.env,
  });
  await resizeWindow(launched.app, launched.page, { width: 1280, height: 900 });
});

test.afterAll(async () => {
  await launched.close();
  await github.close();
});

async function builderTask(page: Page): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(async () => {
      id = (await page.evaluate(() => window.infinitary.tasks.board())).tasks.find(
        (item: TaskView) => item.title.includes(REVIEWER_GAP_MARKER),
      )?.id;
      return id;
    })
    .toBeDefined();
  return String(id);
}

test("a reviewer's card bound to its builder's gaps accepts exactly the ticked ones there", async () => {
  const { page } = launched;
  const input = promptInput(page);
  await input.click();
  await input.fill(`${SPAWN_PROMPT_MARKER} ${REPO_NAME} ${REVIEWER_GAP_MARKER}`);
  await input.press("Enter");

  await expect(shownCard(page, REVIEWER_GAP_CARD)).toBeVisible({ timeout: 90_000 });
  await showCard(page, REVIEWER_GAP_CARD);
  const frame = cardBody(page, REVIEWER_GAP_CARD);
  await expect(frame.locator('input[name="inf-accepted-gaps"]')).toHaveCount(GATEWAY_CHECKS.length);
  for (const [, action] of GATEWAY_CHECKS) await expect(frame.getByLabel(action)).not.toBeChecked();

  const [ticked, held] = GATEWAY_CHECKS;
  await pressKey(frame.getByLabel(ticked[1]), "Space");
  await expect(frame.getByLabel(ticked[1])).toBeChecked();
  const accept = page.getByRole("button", { name: REVIEWER_GAP_ACCEPT.label, exact: true });
  await expect(accept).not.toHaveAttribute("aria-disabled", "true");
  await focusOn(accept);
  await accept.press("Enter");
  await expectNoCard(page, REVIEWER_GAP_CARD);

  // The exception lands on the builder, whose change the review reads.
  const id = await builderTask(page);
  await expect
    .poll(async () =>
      (
        await page.evaluate((task) => window.infinitary.tasks.detail(task), id)
      ).liveValidation?.rows.map((row) => [row.id, row.result]),
    )
    .toEqual([
      [ticked[0], LIVE_VALIDATION_RESULT_WORDS.exception],
      [held[0], LIVE_VALIDATION_RESULT_WORDS.notRun],
    ]);
  // The builder hears which gaps the captain accepted and which stay held,
  // on its reviewer's card, whose id the wake names between these words.
  const [opening, rest] = renderWake({
    facts: {
      kind: "validation-gaps-decided",
      card: "\u0000",
      accepted: [`gap-${ticked[0]}`],
      held: [`gap-${held[0]}`],
      reviewerCard: true,
    },
  }).split("\u0000");
  await expect
    .poll(() =>
      (launched.mockProvider?.requestBodies() ?? []).some(
        (body) => body.includes(String(opening)) && body.includes(String(rest)),
      ),
    )
    .toBe(true);
});
