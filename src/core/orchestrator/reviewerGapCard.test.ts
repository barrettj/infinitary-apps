/**
 * INA-30, from a Careful review's report: "A reviewer's card only looks for
 * gap requests on the review task, not the builder. The reviewer cannot send
 * a single usable approval choice for the builder's missing live proof." A
 * reviewer's card bound to its builder's recorded gap requests now records
 * the captain's exceptions on the builder, with the version checks the
 * builder's own gap card and the first mate's get. Each case drives a public
 * door - the builder's and the reviewer's report and emit_card, the
 * captain's click, a reply under the card - and reads the builder's record,
 * the stage and what each crewmate heard.
 */

import type { Card } from "@shared/cards";
import type { ValidationScenario } from "@shared/liveValidation";
import { VALIDATION_GAPS_FIELD } from "@shared/liveValidation";
import { describe, expect, it, vi } from "vitest";
import {
  askedOn,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  reportTurn,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { homeVoiceCardHost } from "../call/homeCardActs";
import { seedProject } from "../workspace/seedProject";
import { automaticChoiceNoteId } from "./automaticChoice";

fakeCrewTimersEachTest();

/** The gateway's three checks no live run reached, as the review that asked about them named them. */
const CHECKS: ValidationScenario[] = [
  ["script-models", "Send one request through the gateway for each approved script model."],
  ["refused-model", "Send a request naming a model the gateway does not allow."],
  ["usage-line", "Read the usage line the gateway keeps for those requests."],
].map(([id, action]) => ({
  id: id as string,
  source: "Allow the three approved script models on the gateway.",
  importance: "required",
  action: action as string,
  expected: "The gateway answers each approved model and refuses the rest.",
  adverse: "A refused model that gets an answer is a failure.",
  environment: "The deployed gateway",
  signal: "The gateway's answer to each request.",
  boundary: "The deployed gateway and its model provider",
}));
/** A check that runs on the captain's own provider account, which asks for its own approval. */
const PROVIDER_ACCOUNT: ValidationScenario = {
  ...(CHECKS[0] as ValidationScenario),
  id: "provider-account",
  action: "Send one request on your own provider account.",
  resources: "Your own provider account",
  cost: "One request's tokens",
};
const MISSING = "A deployed gateway this task may call";
const WHY = "The gateway deploys only after merge.";
const FIRST = "a".repeat(40);
const GAP_IDS = CHECKS.map((check) => `gap-${check.id}`);
const ACCEPT = { id: "accept-gaps", label: "Accept the ticked gaps", default: true };
const HOLD = { id: "keep-held", label: "Keep the change held" };

function tickedClick(ticked: string[]) {
  return { answers: [{ name: VALIDATION_GAPS_FIELD, values: ticked, changed: true }] };
}

/**
 * A reviewed change whose builder recorded the checks, a run where none ran
 * and a gap request for each, then committed; and its independent review,
 * reading it, both conversations started.
 */
async function reviewingGaps(given: { choose?: boolean } = {}) {
  const builder = fakeCrewmate();
  const reviewer = fakeCrewmate();
  const h = setup(builder, { crewmates: [reviewer] });
  seedProject(h.db, {
    id: "gateway",
    name: "gateway",
    path: scratchDir("infinitary-gateway-"),
    origin: "https://github.com/octo/gateway.git",
    delivery: "direct-pr",
  });
  if (given.choose) h.repos.configure("gateway", { decisionCards: "choose" });
  vi.mocked(h.workspace.branchHead).mockResolvedValue(FIRST);
  const { taskId: builderId } = await h.supervisor.intake.commission({
    title: "Allow the approved script models on the gateway",
    intent: intentOf("allow the three approved script models on the gateway"),
    repoId: "gateway",
    shape: { rigor_ask: "reviewed" },
  });
  await vi.waitFor(() => expect(builder.promptCalls).toHaveLength(1));
  const report = h.specs[0]?.onReport;
  if (!report) throw new Error("the builder's report is not bound");
  const plan = (scenarios: ValidationScenario[], previousRevision: number) =>
    report("The checks.", undefined, {
      validation: { kind: "plan", previousRevision, reason: "Prove the gateway.", scenarios },
    });
  /** A run at the first version where no check ran, over the plan's revision. */
  const untestedRun = (id: string, scenarioRevision: number) =>
    report("None could run.", undefined, {
      validation: {
        kind: "run",
        id,
        head: FIRST,
        scenarioRevision,
        completion: "complete",
        verdict: "inconclusive",
        reason: WHY,
        observations: [...CHECKS, PROVIDER_ACCOUNT].map((check) => ({
          scenario: check.id,
          result: "untested" as const,
          live: false,
          actual: "Not run.",
          evidence: [],
          standIns: ["The gateway's unit tests"],
          unproven: [check.expected],
          attempted: ["The gateway's unit tests"],
          missingCapability: MISSING,
          reason: WHY,
        })),
        evidence: [],
      },
    });
  const gapRequest = (id: string, scenario: string) =>
    report(`${scenario} needs your answer.`, undefined, {
      validation: {
        kind: "request",
        request: {
          kind: "gap",
          id,
          head: FIRST,
          scenario,
          missingCapability: MISSING,
          reason: WHY,
          alternatives: [{ attempted: "The gateway's unit tests", result: "They passed." }],
          remedies: ["Accept the gap, or keep the change held."],
        },
      },
    });
  await plan([...CHECKS, PROVIDER_ACCOUNT], 0);
  await untestedRun("before-deploy", 1);
  for (const check of CHECKS) await gapRequest(`gap-${check.id}`, check.id);
  await report("The provider check needs your approval.", undefined, {
    validation: {
      kind: "request",
      request: { kind: "check", id: "check-provider", head: FIRST, scenario: PROVIDER_ACCOUNT.id },
    },
  });
  await reportTurn(builder, builderId, "Committed; no live check could run before deploy.");
  const { taskId: reviewId } = await h.supervisor.intake.commission({
    title: "Review the gateway models",
    intent: intentOf("allow the three approved script models on the gateway"),
    repoId: "gateway",
    shape: { review_of: builderId },
  });
  await vi.waitFor(() => expect(reviewer.promptCalls).toHaveLength(1));
  const permissions = () => h.tasks.get(builderId)?.delivery?.liveValidation?.permissions ?? [];
  const stateOf = (request: string) =>
    permissions().find((item) => item.request.id === request)?.state;
  const show = async (card: Record<string, unknown>) =>
    h.specs[1]?.onCard?.(card as Parameters<NonNullable<(typeof h.specs)[1]["onCard"]>>[0]);
  const cardsOf = (taskId: string): Card[] =>
    h.supervisor.cards.snapshot().filter((card) => card.taskId === taskId);
  const builderHeard = () =>
    [...builder.promptCalls.slice(1), ...builder.steer.mock.calls.map(([text]) => text)]
      .map((text) => (typeof text === "string" ? text : JSON.stringify(text)))
      .join("\n");
  return {
    ...h,
    builder,
    reviewer,
    builderId,
    reviewId,
    plan,
    untestedRun,
    gapRequest,
    permissions,
    stateOf,
    show,
    cardsOf,
    builderHeard,
  };
}

type Reviewing = Awaited<ReturnType<typeof reviewingGaps>>;

/** The reviewer's one card asking about every gap of the version. */
async function reviewerGapCard(h: Reviewing, id = "gateway-gaps") {
  await h.show({
    id,
    title: "Proceed without three live gateway checks?",
    body: "<p>The gateway deploys only after merge, so no check could run. Tick the checks that may go ahead without live proof.</p>",
    actions: [ACCEPT, HOLD],
    validationDecision: {
      request: GAP_IDS[0] as string,
      action: ACCEPT.id,
      gaps: GAP_IDS.slice(1),
    },
  });
  await reportTurn(h.reviewer, h.reviewId, "The gap question is up.");
  const card = h.cardsOf(h.reviewId).find((entry) => entry.title.includes("three live gateway"));
  if (!card) throw new Error("the reviewer's gap card did not go up");
  return card;
}

describe("INA-30: the captain accepts a builder's proof gaps on its reviewer's card", () => {
  it("records the ticked gaps on the builder, keeps the rest held, and tells the builder", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    // The card stays its reviewer's, asking about the builder's work.
    expect(card.reviewTaskId).toBe(h.reviewId);
    // The host draws one checklist row per gap, with that check's own words.
    for (const check of CHECKS) expect(card.body).toContain(check.action);
    expect(card.body.match(new RegExp(`name="${VALIDATION_GAPS_FIELD}"`, "g"))).toHaveLength(3);
    expect(
      GAP_IDS.map((id) => h.permissions().find((item) => item.request.id === id)?.decision?.card),
    ).toEqual([card.id, card.id, card.id]);

    const ticked = [GAP_IDS[0] as string, GAP_IDS[2] as string];
    h.supervisor.cardActions.act(card.id, ACCEPT.id, "chrome", tickedClick(ticked));
    await tick();

    expect(GAP_IDS.map((id) => [id, h.stateOf(id)])).toEqual([
      [GAP_IDS[0], "approved"],
      [GAP_IDS[1], "declined"],
      [GAP_IDS[2], "approved"],
    ]);
    // The exception is the builder's record alone: the review keeps none.
    expect(h.tasks.get(h.reviewId)?.delivery?.liveValidation?.permissions ?? []).toEqual([]);
    await vi.waitFor(() =>
      expect(h.builderHeard()).toContain(
        `The captain answered your gap requests on your reviewer's card ${card.id}. Accepted without live proof: ${GAP_IDS[0]}, ${GAP_IDS[2]}. Still held: ${GAP_IDS[1]}.`,
      ),
    );
    expect(h.supervisor.cards.shown(card.id)).toBeUndefined();
  });

  it("keeps the card up when its review closes, and its click still records on the builder", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    await h.supervisor.settling.closing.closeTask(h.reviewId, {
      status: "done",
      reason: "finished",
      actor: "host",
    });
    await tick();
    expect(h.supervisor.cards.shown(card.id)?.actions.map((action) => action.id)).toEqual(
      expect.arrayContaining([ACCEPT.id, HOLD.id]),
    );
    h.supervisor.cardActions.act(card.id, ACCEPT.id, "chrome", tickedClick(GAP_IDS));
    await tick();
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["approved", "approved", "approved"]);
  });
});

describe("INA-30: a reviewer's gap card is checked as the builder's own", () => {
  const card = {
    title: "Proceed without the live gateway checks?",
    body: "<p>Tick the checks that may go ahead without live proof.</p>",
    actions: [ACCEPT, HOLD],
  };

  it("refuses a check approval, a request not on the builder, or a merge beside it, and names the gaps it can ask", async () => {
    const h = await reviewingGaps();
    const before = JSON.stringify(h.permissions());
    await expect(
      h.show({ ...card, validationDecision: { request: "check-provider", action: ACCEPT.id } }),
    ).rejects.toThrow("binds only a task's recorded gap requests");
    const unknown = h.show({
      ...card,
      validationDecision: { request: "gap-unknown", action: ACCEPT.id },
    });
    await expect(unknown).rejects.toThrow("That validation request is not on this task.");
    // The route names the builder's gaps, with no task_id: the card is bound to its builder.
    await expect(
      h.show({ ...card, validationDecision: { request: "gap-unknown", action: ACCEPT.id } }),
    ).rejects.toThrow(
      `show your card and validation_request naming its recorded gap requests of one version (one as request, the rest in gaps); the captain's click there records the ticked exceptions, as its builder's gap card does. Gap requests a card can ask now: ${GAP_IDS.join(", ")} (version ${FIRST.slice(0, 7)}).`,
    );
    await expect(
      h.show({
        ...card,
        actions: [{ ...ACCEPT, effect: { kind: "merge", after: "close" } }, HOLD],
        validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
      }),
    ).rejects.toThrow("cannot also merge or send another write");
    expect(JSON.stringify(h.permissions())).toBe(before);
    expect(h.cardsOf(h.reviewId)).toEqual([]);
  });

  it("refuses a gap whose check changed since it was asked", async () => {
    const h = await reviewingGaps();
    await h.plan(
      [
        ...CHECKS.map((check) =>
          check.id === "script-models"
            ? { ...check, signal: "The provider's own request log." }
            : check,
        ),
        PROVIDER_ACCOUNT,
      ],
      1,
    );
    const before = JSON.stringify(h.permissions());
    await expect(
      h.show({ ...card, validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id } }),
    ).rejects.toThrow("The required gap changed; report and ask about the current gap.");
    expect(JSON.stringify(h.permissions())).toBe(before);
  });

  it("refuses the builder's card for a gap the reviewer's card is asking, and tells the reviewer to revise its own", async () => {
    const h = await reviewingGaps();
    const reviewerCard = await reviewerGapCard(h);
    const before = JSON.stringify(h.permissions());
    const builderCard = h.specs[0]?.onCard?.({
      ...card,
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await expect(builderCard).rejects.toThrow(
      `${GAP_IDS[0]} is already asked on card ${reviewerCard.id}, which is still up, and the captain answers it there.`,
    );
    // The reviewer's card is not the builder's to revise or close.
    await expect(builderCard).rejects.not.toThrow("That card is yours");
    const second = h.show({
      ...card,
      id: "gateway-gap-again",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await expect(second).rejects.toThrow(
      "That card is yours: revise it, or close it and ask the gap here.",
    );
    expect(JSON.stringify(h.permissions())).toBe(before);
  });

  it("refuses the reviewer's revision that drops an unanswered gap, and the card's click still records it", async () => {
    const h = await reviewingGaps();
    const reviewerCard = await reviewerGapCard(h);
    await expect(
      h.show({ ...card, id: "gateway-gaps", title: "Proceed without these checks, now?" }),
    ).rejects.toThrow(`still asks the captain about gap request ${GAP_IDS[0]}`);
    h.supervisor.cardActions.act(
      reviewerCard.id,
      ACCEPT.id,
      "chrome",
      tickedClick([GAP_IDS[0] as string]),
    );
    await tick();
    expect(h.stateOf(GAP_IDS[0] as string)).toBe("approved");
  });
});

describe("INA-30: only the captain's own click answers a reviewer's gap card", () => {
  // One gap draws no checklist, so the card has a default and no question left unproposed.
  it("is left for the captain in a project set to Decide automatically", async () => {
    const h = await reviewingGaps({ choose: true });
    await h.show({
      id: "script-models-gap",
      title: "Proceed without the script models check?",
      body: "<p>The gateway deploys only after merge, so this check could not run.</p>",
      actions: [ACCEPT, HOLD],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await reportTurn(h.reviewer, h.reviewId, "The gap question is up.");
    await tick();
    const card = h.cardsOf(h.reviewId)[0];
    expect(card?.title).toBe("Proceed without the script models check?");
    expect(card?.actions.map((action) => action.id)).toEqual(
      expect.arrayContaining([ACCEPT.id, HOLD.id]),
    );
    expect(h.supervisor.cards.snapshot().map((entry) => entry.id)).not.toContain(
      automaticChoiceNoteId(card?.id ?? ""),
    );
    expect(h.stateOf(GAP_IDS[0] as string)).toBe("requested");
  });

  it("holds every button for a call's read-back", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    const voice = homeVoiceCardHost({
      supervisor: h.supervisor,
      drafts: h.cardDrafts,
      tasks: h.tasks,
    });
    expect(voice.holds(card).validationDecision).toBe(true);
  });

  it("refuses a body script's press and a reviewer's line marking it settled", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    expect(() =>
      h.supervisor.cardActions.act(card.id, ACCEPT.id, "frame", tickedClick(GAP_IDS)),
    ).toThrow();
    h.supervisor.cardActions.replyToCard(card.id, "Accept them all.");
    const answer = h.supervisor.cards.replyFromCrewmate(h.reviewId, {
      cardId: card.id,
      text: "You accepted every gap.",
      settles: "Accept every gap",
      answersMessage: askedOn(h.supervisor, card.id),
    });
    expect(answer).toContain("only the captain's click sends or allows");
    expect(h.supervisor.cards.shown(card.id)?.actions.map((action) => action.id)).toEqual(
      expect.arrayContaining([ACCEPT.id, HOLD.id]),
    );
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["requested", "requested", "requested"]);
  });

  it("expires the question when the gap changed before the click, and tells the builder to ask again", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    await h.plan(
      [
        ...CHECKS.map((check) =>
          check.id === "script-models"
            ? { ...check, signal: "The provider's own request log." }
            : check,
        ),
        PROVIDER_ACCOUNT,
      ],
      1,
    );
    expect(() =>
      h.supervisor.cardActions.act(card.id, ACCEPT.id, "chrome", tickedClick(GAP_IDS)),
    ).toThrow();
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["expired", "expired", "expired"]);
    expect(h.supervisor.cards.shown(card.id)?.title).toBe(
      "This validation question needs a new answer",
    );
    await vi.waitFor(() =>
      expect(h.builderHeard()).toContain(
        `The captain tried to accept your gaps on your reviewer's card ${card.id}, but nothing was approved:`,
      ),
    );
    // Closing the note the refused click left is no read of an answer, so
    // the reviewer may ask about the current gap under the same id.
    expect(h.supervisor.cards.pressNote(h.supervisor.cards.shown(card.id) as Card)).toBe("got-it");
    await h.untestedRun("after-reword", 2);
    await h.gapRequest("gap-script-models-again", "script-models");
    await h.show({
      id: "gateway-gaps",
      title: "Proceed without the reworded script models check?",
      body: "<p>The gateway deploys only after merge, so this check could not run.</p>",
      actions: [ACCEPT, HOLD],
      validationDecision: { request: "gap-script-models-again", action: ACCEPT.id },
    });
    expect(h.supervisor.cards.shown(card.id)?.title).toBe(
      "Proceed without the reworded script models check?",
    );
  });
});
