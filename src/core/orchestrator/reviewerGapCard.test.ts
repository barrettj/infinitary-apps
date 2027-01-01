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
  type FakeCrewmate,
  fakeCrewmate,
  fakeCrewTimersEachTest,
  fakeQueuedSteerCrewmate,
  intentOf,
  reportTurn,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { browserCommand } from "../browser/commandWords";
import { homeVoiceCardHost } from "../call/homeCardActs";
import { seedProject } from "../workspace/seedProject";
import { automaticChoiceNoteId } from "./automaticChoice";
import { CardChoiceUnavailableError } from "./cardActions";
import type { CrewSupervisorOptions } from "./crewSupervisorOptions";
import { REVIEW_HANDOFF_NEXT } from "./reportWakes";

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
/** A later version whose run still reaches no check. */
const LATER = "b".repeat(40);
const GAP_IDS = CHECKS.map((check) => `gap-${check.id}`);
const ACCEPT = { id: "accept-gaps", label: "Accept the ticked gaps", default: true };
const HOLD = { id: "keep-held", label: "Keep the change held" };

type Browsers = NonNullable<CrewSupervisorOptions["browsers"]>;

/**
 * An open task browser whose hand-off to the captain waits until the test
 * lets it go, as a real one waits on the host's pause. Its request marks it
 * waiting at once, and a withdrawal naming it gives it back while it still
 * waits, as its owner does (`BrowserControl.withdraw`, tested with the real
 * owners in the browser tests); a replacement is a new generation of it, back
 * with its crewmate.
 */
function waitingBrowser() {
  let release: (() => void) | undefined;
  let generation = 2;
  let control: "waiting" | "captain" | undefined;
  let updated = true;
  let newsLags = false;
  const withdraw = vi.fn(async (_task: string, handle: { session: string; generation: number }) => {
    if (!updated)
      return {
        ok: false as const,
        text: "zeus keeps the request until Infinitary there is updated.",
      };
    if (control !== "waiting" || handle.generation !== generation)
      return { ok: false as const, text: "No request of that browser waits." };
    control = undefined;
    return { ok: true as const };
  });
  const browsers = {
    forTask: () => ({}),
    withdrawRequest: withdraw,
    fact: () => ({
      state: "open",
      session: "run-1",
      generation,
      ...(control && !(newsLags && control === "waiting") ? { control } : {}),
    }),
    withCaptain: () => false,
    requestHelp: vi.fn(async () => {
      control = "waiting";
      const handle = { session: "run-1", generation };
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true as const, handle };
    }),
    takeControl: vi.fn(async () => ({ ok: true as const })),
    savedSignInFor: vi.fn(() => undefined),
    markSavedSignInFailed: vi.fn(() => false),
    grantSavedSignIn: vi.fn(async () => ({ ok: true as const })),
  };
  return {
    browsers: browsers as unknown as Browsers,
    letGo: () => release?.(),
    withdraw,
    waiting: () => control === "waiting",
    replace: () => {
      generation += 1;
      control = undefined;
    },
    /** The current browser now waits on a request of its own. */
    waitsAgain: () => {
      control = "waiting";
    },
    captainTakes: () => {
      control = "captain";
    },
    /** It runs on a computer whose Infinitary takes no request back. */
    notUpdated: () => {
      updated = false;
    },
    /** Its computer's news that it waits has not reached the home yet. */
    newsLags: () => {
      newsLags = true;
    },
  };
}

function tickedClick(ticked: string[]) {
  return { answers: [{ name: VALIDATION_GAPS_FIELD, values: ticked, changed: true }] };
}

/**
 * A reviewed change whose builder recorded the checks, a run where none ran
 * and a gap request for each, then committed; and its independent review,
 * reading it, both conversations started.
 */
async function reviewingGaps(
  given: { choose?: boolean; browsers?: Browsers; builder?: FakeCrewmate } = {},
) {
  const builder = given.builder ?? fakeCrewmate();
  const reviewer = fakeCrewmate();
  const h = setup(builder, {
    crewmates: [reviewer],
    ...(given.browsers ? { browsers: given.browsers } : {}),
  });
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
  /** A run where no check ran, over the plan's revision, at the first version unless named. */
  const untestedRun = (id: string, scenarioRevision: number, head = FIRST) =>
    report("None could run.", undefined, {
      validation: {
        kind: "run",
        id,
        head,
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
  const gapRequest = (id: string, scenario: string, head = FIRST) =>
    report(`${scenario} needs your answer.`, undefined, {
      validation: {
        kind: "request",
        request: {
          kind: "gap",
          id,
          head,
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
  const builderMessages = () =>
    [...builder.promptCalls.slice(1), ...builder.steer.mock.calls.map(([text]) => text)].map(
      (text) => (typeof text === "string" ? text : JSON.stringify(text)),
    );
  const builderHeard = () => builderMessages().join("\n");
  return {
    ...h,
    builder,
    reviewer,
    builderId,
    reviewId,
    report,
    plan,
    untestedRun,
    gapRequest,
    permissions,
    stateOf,
    show,
    cardsOf,
    builderMessages,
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
    // One handoff carries the choice and the outcome, and never a
    // decision's words to make a change: accepting a gap changes no code.
    await tick();
    const told = h.builderMessages().filter((text) => text.includes(card.id));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(`The captain chose "${ACCEPT.label}" on "${card.title}".`);
    expect(told[0]).toContain("This answer asks for no code change.");
    expect(told[0]).not.toContain(REVIEW_HANDOFF_NEXT.decision);
    expect(h.supervisor.cards.shown(card.id)).toBeUndefined();
  });

  it("returns the builder's report answering the click to the reviewer before its first verdict, and no other", async () => {
    const h = await reviewingGaps();
    const card = await reviewerGapCard(h);
    // A handoff reaches an idle reviewer as a turn and a running one as a steer.
    const handoffs = () =>
      [...h.reviewer.promptCalls, ...h.reviewer.steer.mock.calls.map(([text]) => text)]
        .map((text) => (typeof text === "string" ? text : JSON.stringify(text)))
        .filter((text) => text.includes("Host handoff from"));
    const builderReports = async (words: string) => {
      await h.report(words);
      await reportTurn(h.builder, h.builderId, words);
    };
    // A report before the verdict that answers no click waits for the verdict.
    await h.supervisor.steer.steerCrewmate(h.builderId, "How is the gateway change?");
    await tick();
    await builderReports("Waiting on my review.");
    expect(handoffs()).toHaveLength(0);

    h.supervisor.cardActions.act(card.id, ACCEPT.id, "chrome", tickedClick(GAP_IDS));
    await tick();
    const answer = "The captain accepted all three gaps, so the change needs nothing more.";
    await builderReports(answer);
    await vi.waitFor(() => expect(handoffs()).toHaveLength(1));
    expect(handoffs()[0]).toContain(answer);

    // The click's one report went; the next waits for the verdict again,
    // with nothing queued behind the reviewer's turn either.
    await reportTurn(h.reviewer, h.reviewId, "Read the captain's answer; the review goes on.");
    await h.supervisor.steer.steerCrewmate(h.builderId, "Anything else?");
    await tick();
    await builderReports("Nothing else.");
    await tick();
    expect(handoffs()).toHaveLength(1);
    expect(
      h.inbox.allFor(h.reviewId).filter((row) => row.facts?.kind === "review-handoff"),
    ).toEqual([]);
  });

  it("returns the report of the builder's turn that took the click's handoff, not one the handoff queued behind", async () => {
    const h = await reviewingGaps({ builder: fakeQueuedSteerCrewmate() });
    const card = await reviewerGapCard(h);
    const handoffs = () =>
      [...h.reviewer.promptCalls, ...h.reviewer.steer.mock.calls.map(([text]) => text)]
        .map((text) => (typeof text === "string" ? text : JSON.stringify(text)))
        .filter((text) => text.includes("Host handoff from"));
    const told = `The captain answered your gap requests on your reviewer's card ${card.id}.`;
    // The builder's session takes a message only between turns, so the
    // click's handoff waits behind the turn that is running.
    const turns = h.builder.promptCalls.length;
    void h.supervisor.steer.steerCrewmate(h.builderId, "How is the gateway change?");
    await vi.waitFor(() => expect(h.builder.promptCalls.length).toBeGreaterThan(turns));
    h.supervisor.cardActions.act(card.id, ACCEPT.id, "chrome", tickedClick(GAP_IDS));
    await tick();
    expect(h.builderHeard()).not.toContain(told);
    await h.report("Waiting on my review.");
    await reportTurn(h.builder, h.builderId, "Waiting on my review.");
    await vi.waitFor(() => expect(h.builderHeard()).toContain(told));
    await tick();
    expect(handoffs()).toEqual([]);

    const answer = "The captain accepted all three gaps, so the change needs nothing more.";
    await h.report(answer);
    await reportTurn(h.builder, h.builderId, answer);
    await vi.waitFor(() => expect(handoffs()).toHaveLength(1));
    expect(handoffs()[0]).toContain(answer);
    expect(handoffs()[0]).not.toContain("Waiting on my review.");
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
    // No reviewer reads the answer now, and nothing asks for a new delivery.
    await vi.waitFor(() =>
      expect(h.builderHeard()).toContain(
        `Still held: none. An accepted gap stays accepted on every later version until its check runs and fails or leaves the list of checks, so ask about it on no card again. This answer asks for no code change. Its review has closed, so no reviewer reads this answer: go on with your brief's next step for your current version.`,
      ),
    );
    expect(h.builderHeard()).not.toContain(REVIEW_HANDOFF_NEXT.decided);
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

  it("refuses an effect, gaps of two versions and a gap the builder's card asks, changing neither its record nor its card", async () => {
    const h = await reviewingGaps();
    await h.report("Deploying the gateway needs your yes.", undefined, {
      validation: {
        kind: "request",
        request: {
          kind: "effect",
          id: "deploy-gateway",
          head: FIRST,
          scenario: "script-models",
          action: "Deploy the gateway to its staging address",
          destination: "The staging gateway",
          audience: "Everyone with access to the staging gateway",
          visibility: "others",
          persistent: true,
          purpose: "Send the approved models a real request",
          lastingEffects: "The staging gateway runs this version",
          cleanup: "Deploy the previous version again",
          access: "The staging deploy key",
          preChange: false,
          prerequisitePublication: false,
        },
      },
    });
    // A fix moves the branch, and its run still reaches no check.
    vi.mocked(h.workspace.branchHead).mockResolvedValue(LATER);
    await h.untestedRun("after-fix", 1, LATER);
    await h.gapRequest("gap-usage-line-later", "usage-line", LATER);
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      title: "Proceed without the refused model check?",
      validationDecision: { request: GAP_IDS[1] as string, action: ACCEPT.id },
    });
    const builderCard = h.cardsOf(h.builderId).find((entry) => entry.title.includes("refused"));
    if (!builderCard) throw new Error("the builder's gap card did not go up");
    const before = JSON.stringify(h.permissions());
    const shownBefore = JSON.stringify(h.supervisor.cards.shown(builderCard.id));

    await expect(
      h.show({ ...card, validationDecision: { request: "deploy-gateway", action: ACCEPT.id } }),
    ).rejects.toThrow("binds only a task's recorded gap requests");
    await expect(
      h.show({
        ...card,
        validationDecision: {
          request: GAP_IDS[0] as string,
          action: ACCEPT.id,
          gaps: ["gap-usage-line-later"],
        },
      }),
    ).rejects.toThrow("One decision approves only one validation request, the gaps of one version");
    const asked = h.show({
      ...card,
      validationDecision: { request: GAP_IDS[1] as string, action: ACCEPT.id },
    });
    await expect(asked).rejects.toThrow(
      `${GAP_IDS[1]} is already asked on card ${builderCard.id}, which is still up, and the captain answers it there.`,
    );
    // The builder's card is not the reviewer's to revise or close.
    await expect(asked).rejects.not.toThrow("That card is yours");

    expect(JSON.stringify(h.permissions())).toBe(before);
    expect(JSON.stringify(h.supervisor.cards.shown(builderCard.id))).toBe(shownBefore);
    expect(h.cardsOf(h.reviewId)).toEqual([]);
  });

  it("checks the gaps again after a browser hand-off waited on the captain", async () => {
    const { browsers, letGo, withdraw, waiting: browserWaits } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    const waiting = h.show({
      ...card,
      title: "Sign in to the gateway console, then proceed without its check?",
      browserHandoff: {
        site: "console.gateway.example",
        reason: "The console needs your account to show the model list",
        after: "read the approved model list",
      },
      actions: [
        ACCEPT,
        {
          id: "sign-in",
          label: "Open browser and sign in",
          effect: { kind: "open", target: "browser" },
        },
      ],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    // While the hand-off waits, the builder asks the same gap on its own card.
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    const builderCard = h.cardsOf(h.builderId)[0];
    if (!builderCard) throw new Error("the builder's gap card did not go up");
    const before = JSON.stringify(h.permissions());

    letGo();
    await expect(waiting).rejects.toThrow(
      `${GAP_IDS[0]} is already asked on card ${builderCard.id}, which is still up, and the captain answers it there.`,
    );
    expect(JSON.stringify(h.permissions())).toBe(before);
    expect(h.permissions().find((item) => item.request.id === GAP_IDS[0])?.decision?.card).toBe(
      builderCard.id,
    );
    expect(h.cardsOf(h.reviewId)).toEqual([]);
    // No card asks the captain to take the browser, so it is the reviewer's again.
    expect(withdraw).toHaveBeenCalledWith(h.reviewId, { session: "run-1", generation: 2 });
    expect(browserWaits()).toBe(false);
  });

  it("checks the builder's own gap card again after its hand-off waited, while its reviewer asked", async () => {
    const { browsers, letGo, withdraw, waiting: browserWaits } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    const waiting = h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      browserHandoff: {
        site: "console.gateway.example",
        reason: "The console needs your account to show the model list",
        after: "read the approved model list",
      },
      actions: [
        ACCEPT,
        {
          id: "sign-in",
          label: "Open browser and sign in",
          effect: { kind: "open", target: "browser" },
        },
      ],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    const reviewerCard = await reviewerGapCard(h);
    const before = JSON.stringify(h.permissions());

    letGo();
    await expect(waiting).rejects.toThrow(
      `${GAP_IDS[0]} is already asked on card ${reviewerCard.id}, which is still up, and the captain answers it there.`,
    );
    expect(JSON.stringify(h.permissions())).toBe(before);
    expect(h.cardsOf(h.builderId)).toEqual([]);
    expect(withdraw).toHaveBeenCalledWith(h.builderId, { session: "run-1", generation: 2 });
    expect(browserWaits()).toBe(false);
  });

  it("keeps the gaps asked while the reviewer's note waits behind the approval the captain sees", async () => {
    const h = await reviewingGaps();
    const reviewerCard = await reviewerGapCard(h);
    // The reviewer's next turn withdraws its question as a note; the stage
    // shows the approval until that turn ends.
    await h.supervisor.steer.steerCrewmate(h.reviewId, "The builder asks about its gaps itself.");
    await tick();
    await h.show({
      id: "gateway-gaps",
      title: "The gap question is withdrawn",
      body: "<p>The builder asks about its gaps itself.</p>",
      actions: [],
    });
    expect(h.supervisor.cards.get(reviewerCard.id)?.actions).toEqual([]);
    expect(h.supervisor.cards.shown(reviewerCard.id)?.actions.map((action) => action.id)).toContain(
      ACCEPT.id,
    );
    const before = JSON.stringify(h.permissions());
    await expect(
      h.specs[0]?.onCard?.({
        ...card,
        id: "own-gap",
        validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
      }),
    ).rejects.toThrow(
      `${GAP_IDS[0]} is already asked on card ${reviewerCard.id}, which is still up, and the captain answers it there.`,
    );
    expect(JSON.stringify(h.permissions())).toBe(before);
    // The approval the captain still sees records the ticked exceptions.
    h.supervisor.cardActions.act(reviewerCard.id, ACCEPT.id, "chrome", tickedClick(GAP_IDS));
    await tick();
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["approved", "approved", "approved"]);
  });

  it("lets the builder ask once the reviewer's note reaches the stage", async () => {
    const h = await reviewingGaps();
    const reviewerCard = await reviewerGapCard(h);
    await h.supervisor.steer.steerCrewmate(h.reviewId, "The builder asks about its gaps itself.");
    await tick();
    await h.show({
      id: "gateway-gaps",
      title: "The gap question is withdrawn",
      body: "<p>The builder asks about its gaps itself.</p>",
      actions: [],
    });
    await reportTurn(h.reviewer, h.reviewId, "Withdrew the gap question.");
    expect(
      h.supervisor.cards.shown(reviewerCard.id)?.actions.map((action) => action.id),
    ).not.toContain(ACCEPT.id);
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    const builderCard = h.cardsOf(h.builderId)[0];
    if (!builderCard) throw new Error("the builder's gap card did not go up");
    expect(h.permissions().find((item) => item.request.id === GAP_IDS[0])?.decision?.card).toBe(
      builderCard.id,
    );
  });

  it("refuses the approval the captain sees while a revision that took some of its gaps waits, and records nothing", async () => {
    const h = await reviewingGaps();
    const reviewerCard = await reviewerGapCard(h);
    // The reviewer's next turn narrows its list to two gaps; the stage
    // shows all three until that turn ends.
    await h.supervisor.steer.steerCrewmate(h.reviewId, "Ask about the first two gaps only.");
    await tick();
    await h.show({
      ...card,
      id: "gateway-gaps",
      validationDecision: {
        request: GAP_IDS[0] as string,
        action: ACCEPT.id,
        gaps: [GAP_IDS[1] as string],
      },
    });
    const rows = new RegExp(`name="${VALIDATION_GAPS_FIELD}"`, "g");
    expect(h.supervisor.cards.shown(reviewerCard.id)?.body.match(rows)).toHaveLength(3);
    const before = JSON.stringify(h.permissions());
    // The captain ticks only the first of the three rows they see.
    expect(() =>
      h.supervisor.cardActions.act(
        reviewerCard.id,
        ACCEPT.id,
        "chrome",
        tickedClick([GAP_IDS[0] as string]),
      ),
    ).toThrow(CardChoiceUnavailableError);
    await tick();
    expect(JSON.stringify(h.permissions())).toBe(before);
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["requested", "requested", "requested"]);
    // Once the turn ends, the captain answers the list the reviewer asks now.
    await reportTurn(h.reviewer, h.reviewId, "Narrowed the gap question.");
    expect(h.supervisor.cards.shown(reviewerCard.id)?.body.match(rows)).toHaveLength(2);
    h.supervisor.cardActions.act(
      reviewerCard.id,
      ACCEPT.id,
      "chrome",
      tickedClick([GAP_IDS[0] as string]),
    );
    await tick();
    expect(GAP_IDS.map((id) => h.stateOf(id))).toEqual(["approved", "declined", "requested"]);
  });

  it("gives back the browser its refused gap card paused, while an older browser's request card stays up", async () => {
    const { browsers, letGo, withdraw, waiting: browserWaits, replace } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    const browserHandoff = {
      site: "console.gateway.example",
      reason: "The console needs your account to show the model list",
      after: "read the approved model list",
    };
    const signIn = {
      id: "sign-in",
      label: "Open browser and sign in",
      effect: { kind: "open", target: "browser" },
    };
    const older = h.show({
      id: "console-sign-in",
      title: "Sign in to the gateway console?",
      body: "<p>The console needs your account to show the model list.</p>",
      browserHandoff,
      actions: [
        { ...signIn, default: true },
        { id: "later", label: "Leave it waiting" },
      ],
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    letGo();
    await older;
    await reportTurn(h.reviewer, h.reviewId, "Asked for the console.");
    const olderCard = h.cardsOf(h.reviewId).find((entry) => entry.title.includes("console?"));
    if (!olderCard) throw new Error("the older request card did not go up");
    // A new browser replaces that one, and its request card stays up.
    replace();
    await h.supervisor.steer.steerCrewmate(h.reviewId, "Ask about the gap on the new browser.");
    await tick();
    const waiting = h.show({
      ...card,
      title: "Sign in to the gateway console, then proceed without its check?",
      browserHandoff,
      actions: [ACCEPT, signIn],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(2));
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    letGo();
    await expect(waiting).rejects.toThrow(`${GAP_IDS[0]} is already asked on card`);
    expect(withdraw).toHaveBeenCalledWith(h.reviewId, { session: "run-1", generation: 3 });
    expect(browserWaits()).toBe(false);
    expect(h.supervisor.cards.shown(olderCard.id)?.attachment).toMatchObject({
      kind: "browser",
      handoff: true,
      generation: 2,
    });
  });

  it("leaves a browser opened while its gap card's hand-off waited as it is when that card is refused", async () => {
    const {
      browsers,
      letGo,
      withdraw,
      waiting: browserWaits,
      replace,
      waitsAgain,
    } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    const waiting = h.show({
      ...card,
      title: "Sign in to the gateway console, then proceed without its check?",
      browserHandoff: {
        site: "console.gateway.example",
        reason: "The console needs your account to show the model list",
        after: "read the approved model list",
      },
      actions: [
        ACCEPT,
        {
          id: "sign-in",
          label: "Open browser and sign in",
          effect: { kind: "open", target: "browser" },
        },
      ],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    // Meanwhile a new browser replaced the paused one, and waits on a request of its own.
    replace();
    waitsAgain();
    letGo();
    const refusal = await waiting.then(String, (error: Error) => error.message);
    expect(refusal).toContain(`${GAP_IDS[0]} is already asked on card`);
    // The withdrawal names the paused browser, which its owner no longer holds waiting.
    expect(withdraw).toHaveBeenCalledWith(h.reviewId, { session: "run-1", generation: 2 });
    expect(browserWaits()).toBe(true);
    // The new browser's own request is not the reviewer's to take back here.
    expect(refusal).not.toContain(browserCommand("withdraw"));
  });

  it.each([
    ["as waiting", false],
    ["as its own, before news of the pause arrives", true],
  ])(
    "tells its reviewer how to take back the request its browser's computer keeps, read %s",
    async (_read, lags) => {
      const {
        browsers,
        letGo,
        withdraw,
        waiting: browserWaits,
        notUpdated,
        newsLags,
      } = waitingBrowser();
      notUpdated();
      if (lags) newsLags();
      const h = await reviewingGaps({ browsers });
      const waiting = h.show({
        ...card,
        title: "Sign in to the gateway console, then proceed without its check?",
        browserHandoff: {
          site: "console.gateway.example",
          reason: "The console needs your account to show the model list",
          after: "read the approved model list",
        },
        actions: [
          ACCEPT,
          {
            id: "sign-in",
            label: "Open browser and sign in",
            effect: { kind: "open", target: "browser" },
          },
        ],
        validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
      });
      await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
      await h.specs[0]?.onCard?.({
        ...card,
        id: "own-gap",
        validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
      });
      letGo();
      const refusal = await waiting.then(String, (error: Error) => error.message);
      expect(refusal).toContain(`${GAP_IDS[0]} is already asked on card`);
      expect(withdraw).toHaveBeenCalledWith(h.reviewId, { session: "run-1", generation: 2 });
      expect(browserWaits()).toBe(true);
      // No card shows its request, so the reviewer is told how to take it back.
      expect(refusal).toContain(
        `The captain will not see this card, so do not wait on it. If your browser commands still say the browser is paused for the captain's help, and no other card of yours asks the captain to take it, ${browserCommand("withdraw")} takes this card's request back`,
      );
    },
  );

  it("tells its reviewer how to take back a request it asked again before the home heard its withdrawal", async () => {
    const { browsers, letGo, withdraw, waitsAgain } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    // The reviewer withdrew an earlier request there, and the home still
    // reads the browser as waiting on it.
    waitsAgain();
    const waiting = h.show({
      ...card,
      title: "Sign in to the gateway console, then proceed without its check?",
      browserHandoff: {
        site: "console.gateway.example",
        reason: "The console needs your account to show the model list",
        after: "read the approved model list",
      },
      actions: [
        ACCEPT,
        {
          id: "sign-in",
          label: "Open browser and sign in",
          effect: { kind: "open", target: "browser" },
        },
      ],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    letGo();
    const refusal = await waiting.then(String, (error: Error) => error.message);
    expect(refusal).toContain(`${GAP_IDS[0]} is already asked on card`);
    // A pause this card may not have made is not taken back on its own.
    expect(withdraw).not.toHaveBeenCalled();
    expect(refusal).toContain(
      `The captain will not see this card, so do not wait on it. If your browser commands still say the browser is paused for the captain's help, and no other card of yours asks the captain to take it, ${browserCommand("withdraw")} takes this card's request back`,
    );
  });

  it("names no withdrawal for a browser the captain took while its refused gap card waited", async () => {
    const { browsers, letGo, withdraw, captainTakes } = waitingBrowser();
    const h = await reviewingGaps({ browsers });
    const waiting = h.show({
      ...card,
      title: "Sign in to the gateway console, then proceed without its check?",
      browserHandoff: {
        site: "console.gateway.example",
        reason: "The console needs your account to show the model list",
        after: "read the approved model list",
      },
      actions: [
        ACCEPT,
        {
          id: "sign-in",
          label: "Open browser and sign in",
          effect: { kind: "open", target: "browser" },
        },
      ],
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    await vi.waitFor(() => expect(browsers.requestHelp).toHaveBeenCalledTimes(1));
    await h.specs[0]?.onCard?.({
      ...card,
      id: "own-gap",
      validationDecision: { request: GAP_IDS[0] as string, action: ACCEPT.id },
    });
    captainTakes();
    letGo();
    const refusal = await waiting.then(String, (error: Error) => error.message);
    expect(refusal).toContain(`${GAP_IDS[0]} is already asked on card`);
    expect(withdraw).toHaveBeenCalledWith(h.reviewId, { session: "run-1", generation: 2 });
    expect(refusal).not.toContain(browserCommand("withdraw"));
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
