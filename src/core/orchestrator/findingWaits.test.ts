import { describe, expect, it, vi } from "vitest";
import type { InboxRow } from "../storage/inboxStore";
import { fitWaitWords } from "./findingWaits";
import { pushConditionLine } from "./reviewBrief";

// A review's brief on its lane, as a turn cut short gives it back to be
// delivered again (docs/delivery-rigor.md, "A finding that waits on other work").
const brief = (noWaitsOn: boolean) =>
  ({ id: 7, text: `Review it.\n${pushConditionLine(undefined, noWaitsOn)}` }) as InboxRow;

describe("a review's brief delivered again", () => {
  it("is worded for the computer that takes it, and left as it is when it fits", () => {
    const inbox = { revise: vi.fn(() => true) };
    // Only the row the brief's receipt names is its brief.
    expect(fitWaitWords(inbox, [brief(false)], false, 8)[0]).toEqual(brief(false));
    const [older] = fitWaitWords(inbox, [brief(false)], false, 7);
    expect(older?.text).toContain("do not record that finding: hand it to the first mate");
    expect(older?.text).not.toContain("waitsOn");
    expect(inbox.revise).toHaveBeenCalledWith(7, older?.text);

    const [kept] = fitWaitWords(inbox, [brief(true)], true, 7);
    expect(kept?.text).toContain("keep that finding with the task's key in waitsOn");
    expect(fitWaitWords(inbox, [brief(false)], true, 7)[0]).toEqual(brief(false));
    expect(inbox.revise).toHaveBeenCalledTimes(2);
  });
});
