import { contractChange } from "../connection/contractChanges";
import type { CrewMachines } from "../placed/crewMachines";
import { LOCAL_MACHINE_ID } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import type { TaskService } from "../tasks/taskService";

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

/** The way on for a reviewer whose computer cannot keep a finding's wait on another task. */
// i18n-exempt: served to the reviewer crewmate, stays English
export const WAIT_TO_FIRST_MATE =
  "this computer's Infinitary cannot keep that wait in a review record, so leave the review unrecorded: report with no validation, with needs_firstmate naming that task and the finding, and end your turn";

/**
 * The task a wait named by `ref` is recorded on: the named task, or the one
 * carrying its work since it was replaced (INF-1826). A report's `waits_on`
 * and a review finding's `waitsOn` both resolve through it.
 */
export function waitTarget(
  tasks: TaskService,
  ref: string,
): { named: TaskRecord; carrier: TaskRecord } | undefined {
  const named = tasks.resolve(ref);
  if (!named) return undefined;
  return { named, carrier: tasks.graph.carrierOf(named.id) ?? named };
}
