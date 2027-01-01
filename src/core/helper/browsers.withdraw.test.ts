import { describe, expect, it, vi } from "vitest";
import { workComputerBrowsers } from "../../../tests/helpers/workComputerBrowsers";

/**
 * A refused card's request on a computer that runs work (docs/task-browser.md,
 * "From a card"). Intent: a refused gap card strands no placed browser: the
 * home asks that computer, which decides against the browser the card
 * paused as its control changes.
 */
const request = {
  site: "club.example",
  reason: "The page needs your account",
  after: "read the member list",
};

describe("a refused card's request on a computer that runs work", () => {
  it("is taken back there only while the browser it paused still waits on it", async () => {
    const { home, computer } = await workComputerBrowsers({
      url: "https://club.example/",
      changes: ["browser-request-withdraw"],
    });
    const paused = await home.requestHelp("t1", request);
    if (!paused.ok) throw new Error(paused.text);
    const stale = { ...paused.handle, generation: paused.handle.generation + 1 };
    expect(await home.withdrawRequest("t1", stale)).toMatchObject({ ok: false });
    expect(computer.browsers.fact("t1")).toMatchObject({ control: "waiting" });
    expect(await home.withdrawRequest("t1", paused.handle)).toEqual({ ok: true });
    expect(computer.browsers.fact("t1")).not.toHaveProperty("control");
    await vi.waitFor(() => expect(home.fact("t1")).not.toHaveProperty("control"));
  });

  it("leaves one the captain took there in between as theirs", async () => {
    const { home, computer } = await workComputerBrowsers({
      url: "https://club.example/",
      changes: ["browser-request-withdraw"],
    });
    const paused = await home.requestHelp("t1", request);
    if (!paused.ok) throw new Error(paused.text);
    expect(await home.takeControl("t1", paused.handle)).toEqual({ ok: true });
    expect(await home.withdrawRequest("t1", paused.handle)).toMatchObject({ ok: false });
    expect(computer.browsers.fact("t1")).toMatchObject({ control: "captain" });
  });

  it("asks nothing of a computer not yet updated, whose browser keeps the request", async () => {
    const { home, computer } = await workComputerBrowsers({
      url: "https://club.example/",
      changes: [],
    });
    const paused = await home.requestHelp("t1", request);
    if (!paused.ok) throw new Error(paused.text);
    expect(await home.withdrawRequest("t1", paused.handle)).toMatchObject({ ok: false });
    expect(computer.browsers.fact("t1")).toMatchObject({ control: "waiting" });
    // What the home still reads, so the refused card tells its crewmate to withdraw.
    await vi.waitFor(() =>
      expect(home.fact("t1")).toMatchObject({
        control: "waiting",
        session: paused.handle.session,
        generation: paused.handle.generation,
      }),
    );
  });
});
