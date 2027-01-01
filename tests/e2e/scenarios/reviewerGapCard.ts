import type { LiveValidationInput, ValidationScenario } from "../../../src/shared/liveValidation";
import type { ScriptedCall } from "../../helpers/scriptedCalls";
import { type Scenario, SPAWN_PROMPT_MARKER } from "../mockProvider";
import { sinceLastUser } from "../providerRequest";
import { REVIEW_BRIEF_MARKER } from "./reviewedTier";

/**
 * INA-30, from a Careful review's report: a reviewer's card bound only to
 * gap requests on its own review, which holds none, so the reviewer could
 * not give the captain one usable choice for the builder's missing live
 * proof. Three parts here:
 *
 * - The builder (`REVIEWER_GAP_MARKER`) commits, records two checks no run
 *   could reach and a gap request for each, and asks the first mate for a
 *   review.
 * - The first mate starts that review with `review_of`.
 * - The reviewer shows its own card bound to the builder's two gap
 *   requests, naming no task, and its turn ends.
 */
export const REVIEWER_GAP_MARKER = "reviewer gap card";
export const REVIEWER_GAP_CARD = "Proceed without the two gateway checks?";
export const REVIEWER_GAP_ACCEPT = { id: "accept", label: "Accept the checked gaps" };
/** What the builder's report asks; the scripted first mate answers it. */
const REVIEW_ASKED = "My committed gateway change waits on its review";
const MISSING = "A deployed gateway this task may call";
const WHY = "The gateway deploys only after merge.";

/** The two gateway checks the review that filed INA-30 could not see run. */
export const GATEWAY_CHECKS = [
  ["script-models", "Send one request for each approved script model"],
  ["refused-model", "Send a request naming a model the gateway refuses"],
] as const;

const scenario = ([id, action]: readonly [string, string]): ValidationScenario => ({
  id,
  source: "Allow the approved script models on the gateway.",
  importance: "required",
  action,
  expected: "The gateway answers each approved model and refuses the rest.",
  adverse: "A refused model that gets an answer is a failure.",
  environment: "The deployed gateway",
  signal: "The gateway's answer to each request.",
  boundary: "The deployed gateway and its model provider",
});

const record = (text: string, validation: LiveValidationInput): ScriptedCall => ({
  name: "report",
  args: { text, validation },
});

function builderSteps(head: string): ScriptedCall[] {
  return [
    record("Each check needs the deployed gateway.", {
      kind: "plan",
      previousRevision: 0,
      reason: "You asked that the gateway allow the approved script models.",
      scenarios: GATEWAY_CHECKS.map(scenario),
    }),
    record("No gateway check can run before deploy.", {
      kind: "run",
      id: "before-deploy",
      head,
      scenarioRevision: 1,
      completion: "complete",
      verdict: "inconclusive",
      reason: "Proving them needs the deployed gateway.",
      observations: GATEWAY_CHECKS.map(([check]) => ({
        scenario: check,
        result: "untested",
        live: false,
        actual: "Not run.",
        evidence: [],
        standIns: ["The gateway's unit tests"],
        unproven: ["The gateway answers each approved model and refuses the rest."],
        attempted: ["The gateway's unit tests passed, but they cannot reach the deployed gateway."],
        missingCapability: MISSING,
        reason: WHY,
      })),
      evidence: [],
    }),
    ...GATEWAY_CHECKS.map(([id, action]) =>
      record(`${action}: that gap needs your answer.`, {
        kind: "request",
        request: {
          kind: "gap",
          id: `gap-${id}`,
          head,
          scenario: id,
          missingCapability: MISSING,
          reason: WHY,
          alternatives: [
            { attempted: "The gateway's unit tests", result: "They cannot reach the gateway." },
          ],
          remedies: ["Accept the gap, or keep the change held."],
        },
      }),
    ),
    {
      name: "report",
      args: {
        text: `${REVIEW_ASKED}.`,
        needs_firstmate: `${REVIEW_ASKED}: please start the review of my committed version.`,
      },
    },
  ];
}

const HEAD = /[0-9a-f]{40}/;
const CHANGE = "feat: allow the approved script models on the gateway";

export const reviewerGapCard: Scenario =
  () =>
  ({ isFirstmate, wantsStream, body, latestUserTail, hasToolResults }) => {
    if (!wantsStream) return undefined;
    if (isFirstmate) {
      if (!latestUserTail.includes(REVIEW_ASKED)) return undefined;
      if (hasToolResults) return { text: "The review of the gateway change started." };
      const builder = [...body.matchAll(/reported on task ([\w-]+)/g)].at(-1)?.[1];
      if (!builder) throw new Error("The scripted first mate needs the reporting task's id.");
      return {
        calls: [
          {
            name: "spawn_crewmate",
            args: {
              title: "Review the gateway models",
              goal: "The gateway change is reviewed.",
              user_words: "Review the gateway change before it ships.",
              shape: { review_of: builder },
            },
          },
        ],
      };
    }
    const turn = sinceLastUser(body);
    // The reviewer's brief carries the builder's words, so it is read first.
    if (body.includes(REVIEW_BRIEF_MARKER)) {
      if (!turn.user.includes(REVIEW_BRIEF_MARKER)) return { text: "The gaps wait on you." };
      if (turn.results.length)
        return { text: "The builder's two gateway gaps wait on the captain's answer." };
      return {
        calls: [
          {
            name: "emit_card",
            args: {
              title: REVIEWER_GAP_CARD,
              body: "<p>The gateway deploys only after merge, so neither check could run.</p>",
              validation_request: {
                request: `gap-${GATEWAY_CHECKS[0][0]}`,
                action: REVIEWER_GAP_ACCEPT.id,
                gaps: [`gap-${GATEWAY_CHECKS[1][0]}`],
              },
              actions: [
                { ...REVIEWER_GAP_ACCEPT, default: true },
                { id: "keep-held", label: "Keep all held" },
              ],
            },
          },
        ],
      };
    }
    // Only the builder's brief carries the spawn's words; a later wake never
    // restarts its steps, which would record at a new version.
    if (!turn.user.includes(SPAWN_PROMPT_MARKER) || !turn.user.includes(REVIEWER_GAP_MARKER))
      return undefined;
    if (!turn.results.length)
      return {
        calls: [
          {
            name: "bash",
            args: { command: `git commit --allow-empty -q -m "${CHANGE}" && git rev-parse HEAD` },
          },
        ],
      };
    const head = turn.results[0]?.match(HEAD)?.[0];
    if (!head) throw new Error("The scripted builder needs its commit.");
    const next = builderSteps(head)[turn.results.length - 1];
    return next ? { calls: [next] } : { text: `${REVIEW_ASKED}.` };
  };
