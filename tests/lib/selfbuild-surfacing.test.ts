import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// stateDir() resolves from HOME, so point HOME at a temp dir before importing.
let tmpHome: string;
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;

// The surfacing ledger exists because proposals staged MID-session were only
// announced in the SessionStart block, so a staged condense could sit unnoticed
// indefinitely while the over-cap memory it would fix kept growing.
describe("proposal surfacing ledger", () => {
  let mod: typeof import("../../src/lib/selfbuild.js");

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nous-home-"));
    process.env.HOME = tmpHome;
    process.env.USERPROFILE = tmpHome;
    mod = await import("../../src/lib/selfbuild.js");
    // Start from a clean pending queue for each case.
    const sd = mod.stateDir();
    fs.mkdirSync(sd, { recursive: true });
    for (const f of ["pending.json", "surfaced.json"]) {
      const p = path.join(sd, f);
      if (fs.existsSync(p)) fs.rmSync(p);
    }
  });

  afterEach(() => {
    process.env.HOME = realHome;
    process.env.USERPROFILE = realUserProfile;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  function stage(note: string) {
    return mod.addProposal({
      kind: "memory",
      target: note,
      note,
      payload: "{}",
      baseHash: "h",
    });
  }

  it("reports a freshly staged proposal as unsurfaced", () => {
    const p = stage("condense A");
    expect(mod.unsurfacedProposals().map((x) => x.id)).toEqual([p.id]);
  });

  it("announces each proposal exactly once", () => {
    const p = stage("condense A");
    mod.markSurfaced([p.id]);
    expect(mod.unsurfacedProposals()).toHaveLength(0);

    // A later proposal is still reported — marking one doesn't mute the rest.
    const q = stage("condense B");
    expect(mod.unsurfacedProposals().map((x) => x.id)).toEqual([q.id]);
  });

  it("drops ledger entries when a proposal is cleared, so ids can't accumulate", () => {
    const p = stage("condense A");
    mod.markSurfaced([p.id]);
    mod.clearProposal(p.id);
    const ledger = path.join(mod.stateDir(), "surfaced.json");
    const ids = fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, "utf8")) : [];
    expect(ids).not.toContain(p.id);
  });

  // Naming the wrong tool is why staged condenses went unapplied: the block told
  // the user to review every kind with nous_rules/nous_skill.
  it("routes each proposal kind to the tool that actually applies it", () => {
    expect(mod.applyToolFor("memory")).toContain("nous_maintain");
    expect(mod.applyToolFor("rules")).toBe("nous_rules");
    expect(mod.applyToolFor("skill")).toBe("nous_skill");
  });

  // The review re-proposes a condense every round for a memory that is still
  // over cap, so without dedup the queue grew by one duplicate per round forever
  // (7 proposals for 3 memories, observed on a real store) and every duplicate
  // was announced as NEW.
  describe("staging dedup", () => {
    function stageFor(target: string, note: string) {
      return mod.addProposal({ kind: "memory", target, note, payload: "{}", baseHash: "h" });
    }

    it("replaces a pending proposal for the same target instead of appending", () => {
      stageFor("Big Memory", "condense 11733->2002");
      stageFor("Big Memory", "condense 11733->1865");
      const all = mod.listProposals("memory").filter((p) => p.target === "Big Memory");
      expect(all).toHaveLength(1);
      // Newest wins — a later proposal is the better-informed one.
      expect(all[0].note).toContain("1865");
    });

    it("keeps proposals for DIFFERENT targets", () => {
      stageFor("Memory A", "condense A");
      stageFor("Memory B", "condense B");
      stageFor("Memory A", "condense A again");
      const targets = mod.listProposals("memory").map((p) => p.target).sort();
      expect(targets).toEqual(["Memory A", "Memory B"]);
    });

    it("does not collapse across kinds with the same target", () => {
      mod.addProposal({ kind: "memory", target: "same", note: "m", payload: "{}", baseHash: "h" });
      mod.addProposal({ kind: "skill", target: "same", note: "s", payload: "x", baseHash: "h" });
      expect(mod.listProposals().filter((p) => p.target === "same")).toHaveLength(2);
    });

    it("drops the superseded id from the surfacing ledger so it cannot grow", () => {
      const first = stageFor("Big Memory", "v1");
      mod.markSurfaced([first.id]);
      stageFor("Big Memory", "v2");
      const ledger = path.join(mod.stateDir(), "surfaced.json");
      const ids = fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, "utf8")) : [];
      expect(ids).not.toContain(first.id);
      // The replacement is unsurfaced, so it gets announced once.
      expect(mod.unsurfacedProposals().map((p) => p.note)).toEqual(["v2"]);
    });
  });
});
