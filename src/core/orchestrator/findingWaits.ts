import type { LiveValidation } from "@shared/liveValidation";
import type { ReviewFinding } from "@shared/rigor";
import { contractChange } from "../connection/contractChanges";
import type { CrewMachines } from "../placed/crewMachines";
import { LOCAL_MACHINE_ID } from "../session/session";
import type { InboxRow, InboxStore } from "../storage/inboxStore";
import type { TaskLink } from "../storage/taskLinkStore";
import type { TaskRecord } from "../storage/taskRecords";
import type { TaskService } from "../tasks/taskService";
import { waitingFindings } from "./repeatedFixes";
import { fitBriefWaits } from "./reviewBrief";

/** A review finding's waitsOn (`review-finding-waits-on.md`). */
export const REVIEW_FINDING_WAITS = contractChange("review-finding-waits-on");

/**
 * Whether a review on `deviceId` keeps a finding's waitsOn: here, or on a
 * computer that lists the change. Its report tool elsewhere drops the field,
 * so the words it is served name none (docs/delivery-rigor.md, "A finding
 * that waits on other work").
 */
export function keepsFindingWaits(
  machines: Pick<CrewMachines, "listsChange"> | undefined,
  deviceId: string | null | undefined,
): boolean {
  if (!deviceId || deviceId === LOCAL_MACHINE_ID) return true;
  return machines?.listsChange?.(deviceId, REVIEW_FINDING_WAITS) === true;
}

/**
 * The one way a fix sent before its finding waited goes again (`repeatedFixes`),
 * in the words a reviewer whose computer keeps waits is served.
 */
// i18n-exempt: served to the reviewer crewmate, stays English
export const RESEND_AFTER_WAIT =
  "A finding whose fix went before a later record of yours kept it waiting on another task's work goes to the builder as auto-fix once more at this version once that wait is over, as when that task closed or the builder showed the cause is its own; the host refuses it after that";

/**
 * The moves that carried a wait of `waiterId`'s on to the task doing that
 * work, oldest first: each keeps when its link was written and names the
 * move on the waiter's timeline (`TaskLinkWrites.moveWait`), as a replaced
 * task's and an after-merge step's handover do.
 */
function waitMoves(
  tasks: TaskService,
  waiterId: string,
): { at: number; from: string; to: string }[] {
  return tasks.eventsOfKinds(waiterId, ["unlinked"]).flatMap((event) => {
    const from = event.data?.fromId;
    const to = event.data?.movedTo;
    return typeof from === "string" && typeof to === "string" ? [{ at: event.at, from, to }] : [];
  });
}

/** The tasks a wait on `from` went through by `moves` made at or after `since`, `from` first. */
function movedPath(
  moves: readonly { at: number; from: string; to: string }[],
  from: string,
  since = Number.NEGATIVE_INFINITY,
): string[] {
  const path = [from];
  for (const move of moves) if (move.at >= since && move.from === path.at(-1)) path.push(move.to);
  return path;
}

/**
 * The task a wait named by `ref` is recorded on: the named task, or the one
 * carrying its work since it was replaced (INF-1826), and for `waiterId`'s
 * own wait the one its wait moved on to, as an after-merge step's handover
 * moves it with no replacement. A report's `waits_on` and a review
 * finding's `waitsOn` both resolve through it.
 */
export function waitTarget(
  tasks: TaskService,
  ref: string,
  waiterId?: string,
): { named: TaskRecord; carrier: TaskRecord } | undefined {
  const named = tasks.resolve(ref);
  if (!named) return undefined;
  const end =
    waiterId === undefined ? undefined : movedPath(waitMoves(tasks, waiterId), named.id).at(-1);
  const moved = (end === undefined ? undefined : tasks.get(end)) ?? named;
  return { named, carrier: tasks.graph.carrierOf(moved.id) ?? moved };
}

/** A `blocks` link a review's record wrote: the task it waits on and when the graph wrote it. */
export type LinkedWait = { task: string; at: number };

/**
 * The `blocks` links into `ownerId` that a review's records wrote (`made`)
 * and that stand now as theirs alone: each followed through the moves that
 * carried its wait on to the task doing that work (`waitMoves`), and matched
 * by when it was written, so a link anyone wrote again since is not one of
 * them, nor one a writer named again since, as a builder's report does
 * (`TaskDelivery.waitClaims`).
 */
export function madeWaitLinks(
  tasks: TaskService,
  ownerId: string,
  made: readonly LinkedWait[],
): TaskLink[] {
  if (!made.length) return [];
  const moves = waitMoves(tasks, ownerId);
  const claims = tasks.get(ownerId)?.delivery?.waitClaims ?? [];
  const links = tasks.graph.linksTo(ownerId).filter((link) => link.type === "blocks");
  return made.flatMap(({ task, at }) => {
    const path = movedPath(moves, task, at);
    if (claims.some((claim) => claim.at >= at && path.includes(claim.task))) return [];
    const id = path.at(-1);
    const link = links.find((candidate) => candidate.fromId === id && candidate.createdAt === at);
    return link ? [link] : [];
  });
}

/**
 * The waits a reviewer's newest record keeps (`own`, its records oldest
 * first) of builder `builderId`'s, each on the task carrying that work now
 * (`waitTarget`) and with when it began: the first record of the reviewer's
 * unbroken run that kept the same finding waiting on the same task. Its
 * builder hears of a wait once, when it begins, so one the reviewer drops
 * and names again is told again ("A finding that waits on other work").
 */
export function keptWaits(
  tasks: TaskService,
  builderId: string,
  own: readonly Pick<LiveValidation["reviews"][number], "findings" | "at">[],
): { finding: ReviewFinding; carrier: TaskRecord; since: number }[] {
  const newest = own.at(-1);
  if (!newest) return [];
  const carrierOf = (finding: ReviewFinding | undefined) =>
    finding?.waitsOn ? waitTarget(tasks, finding.waitsOn, builderId)?.carrier : undefined;
  return waitingFindings(newest.findings).flatMap((finding) => {
    const carrier = carrierOf(finding);
    if (!carrier) return [];
    let since = newest.at;
    for (const entry of own.slice(0, -1).toReversed()) {
      const earlier = waitingFindings(entry.findings).find((kept) => kept.id === finding.id);
      if (carrierOf(earlier)?.id !== carrier.id) break;
      since = entry.at;
    }
    return [{ finding, carrier, since }];
  });
}

/**
 * A lane row's words as a brief: a prose row's text, or the words a brief
 * with the captain's pictures rides in beside them (`withAttachmentsKept`).
 * Its rewording (`fitWaitWords`) and a new conversation's recovery of its
 * brief (`CrewTurns`) read a brief through it.
 */
export function briefWords(row: InboxRow | undefined): string | undefined {
  if (!row?.facts) return row?.text;
  return row.facts.kind === "attachments-kept" && typeof row.facts.guidance === "string"
    ? row.facts.guidance
    : undefined;
}

/**
 * `row` carrying brief words `words` in place of its own, its pictures and
 * everything else kept; unchanged when no turn took it yet is not so
 * (`InboxStore.revise`).
 */
export function reviseBriefWords(
  inbox: Pick<InboxStore, "revise">,
  row: InboxRow,
  words: string,
): InboxRow {
  const facts =
    row.facts?.kind === "attachments-kept" ? { ...row.facts, guidance: words } : undefined;
  const body = facts ? { facts, ...(row.ways ? { ways: row.ways } : {}) } : words;
  if (!inbox.revise(row.id, body)) return row;
  return facts ? { ...row, facts } : { ...row, text: words };
}

/**
 * A reviewer's card and reread handoffs, and its brief when it is delivered
 * again, with or without the captain's pictures (`briefWords`), worded for
 * the computer that takes them, at delivery (`keeps`, `keepsFindingWaits`):
 * its build may have changed since they were queued. A row reworded keeps
 * its place (`InboxStore.revise`); one a turn already holds stays as it is.
 */
export function fitWaitWords(
  inbox: Pick<InboxStore, "revise">,
  rows: readonly InboxRow[],
  keeps: boolean,
): InboxRow[] {
  return rows.map((row) => {
    const words = briefWords(row);
    if (words !== undefined) {
      const fitted = fitBriefWaits(words, keeps);
      return fitted === words ? row : reviseBriefWords(inbox, row, fitted);
    }
    const facts = row.facts;
    if (facts?.kind !== "review-handoff" || (facts.stage !== "card" && facts.stage !== "reread"))
      return row;
    if (!facts.noWaitsOn === keeps) return row;
    const { noWaitsOn: _held, ...rest } = facts;
    const fitted = keeps ? rest : { ...rest, noWaitsOn: true as const };
    const body = { facts: fitted, ...(row.ways ? { ways: row.ways } : {}) };
    return inbox.revise(row.id, body) ? { ...row, facts: fitted } : row;
  });
}
