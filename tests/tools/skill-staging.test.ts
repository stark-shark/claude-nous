import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// The background review stages SKILL proposals through --stage-proposals. A
// skill proposal is only useful if applyProposal can later apply it, which needs
// the real SKILL.md path and the CURRENT content hash as its drift guard —
// staging with an empty hash produced proposals that could never be applied.
const DIST = path.join(process.cwd(), "dist", "index.js");
const built = fs.existsSync(DIST);

describe.skipIf(!built)("skill proposal staging", () => {
  let home: string;
  let cwd: string;

  function run(args: string[], stdin?: string): string {
    return execFileSync(process.execPath, [DIST, ...args], {
      cwd,
      encoding: "utf8",
      input: stdin,
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
  }

  const GOOD_SKILL =
    "---\nname: deploy-verification\ndescription: Verify a deploy end to end before declaring it done.\n---\n" +
    "# Deploy Verification\n\n## When to Use\n- after any production deploy\n\n## Procedure\n1. check the build\n";

  function stage(items: unknown[]): string {
    return run(["--stage-proposals"], JSON.stringify(items));
  }
  function pending(): Array<{ kind: string; target: string; baseHash: string; payload: string }> {
    const p = path.join(home, ".claude", "nous", "state", "pending.json");
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : [];
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "nous-home-"));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nous-proj-"));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("stages a new skill against its real path and an empty-content hash", () => {
    const out = stage([
      { kind: "skill", name: "deploy-verification", note: "create: verify deploys", payload: GOOD_SKILL },
    ]);
    expect(out).toContain("staged 1");
    const [p] = pending();
    expect(p.kind).toBe("skill");
    // Real target path, not the bare name.
    expect(p.target.replace(/\\/g, "/")).toContain("skills/deploy-verification/SKILL.md");
    // sha of "" — the drift guard for a file that does not exist yet.
    expect(p.baseHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("hashes the CURRENT content when patching an existing skill", () => {
    const dir = path.join(home, ".claude", "skills", "deploy-verification");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), GOOD_SKILL);

    stage([{ kind: "skill", name: "deploy-verification", note: "patch: add a pitfall", payload: GOOD_SKILL + "\n## Pitfalls\n- cache\n" }]);
    const [p] = pending();
    // Not the empty hash — the guard must reflect the file actually on disk.
    const emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(p.baseHash).not.toBe(emptyHash);
  });

  it("rejects a payload that is not a valid SKILL.md instead of staging it", () => {
    const out = stage([{ kind: "skill", name: "no-frontmatter", note: "create", payload: "just a body" }]);
    expect(out).toContain("staged 0");
    expect(out).toContain("rejected 1");
    expect(pending()).toHaveLength(0);
  });

  it("rejects a reserved or malformed skill name", () => {
    const out = stage([
      { kind: "skill", name: "nous", note: "create", payload: GOOD_SKILL },
      { kind: "skill", name: "Not Kebab Case", note: "create", payload: GOOD_SKILL },
    ]);
    expect(out).toContain("staged 0");
    expect(out).toContain("rejected 2");
    expect(out).toContain("reserved");
  });

  function projectHash(p: string): string {
    return p.replace(/:/g, "-").replace(/[\\/]/g, "-");
  }
  function memoryDir(): string {
    return path.join(home, ".claude", "projects", projectHash(cwd), "memory");
  }

  // review.approvalGate defaults OFF for memory (a gate nobody acted on left
  // over-cap memories unfixed), while skills stay gated. One batch exercises
  // both halves.
  it("auto-applies memory but keeps skills staged for approval", () => {
    const out = stage([
      { kind: "memory", name: "X Notes", type: "proj", description: "d", note: "+ proj 'x'", payload: "x -> y" },
      { kind: "skill", name: "deploy-verification", note: "create", payload: GOOD_SKILL },
      { kind: "skill", name: "bad", note: "create", payload: "no frontmatter" },
    ]);
    expect(out).toContain("auto-applied 1");
    expect(out).toContain("staged 1");
    expect(out).toContain("rejected 1");
    // Only the skill is left waiting — the memory is already written.
    expect(pending().map((p) => p.kind)).toEqual(["skill"]);
  });

  // A memory proposal is applied by JSON.parsing its payload into a nous_save
  // spec. The review used to stage a RAW body string, so every review-proposed
  // memory died with "payload is not valid JSON". A successful auto-apply is now
  // the end-to-end proof that the spec is built correctly.
  it("writes a memory to disk from a raw body (spec built correctly)", () => {
    const out = stage([
      { kind: "memory", name: "FK Cascade", type: "fb", description: "FKs need cascade", note: "+ fb", payload: "fk -> cascade" },
    ]);
    expect(out).toContain("auto-applied 1");
    expect(out).not.toContain("not valid JSON");
    const f = path.join(memoryDir(), "feedback_fk_cascade.md");
    expect(fs.existsSync(f)).toBe(true);
    expect(fs.readFileSync(f, "utf8")).toContain("fk -> cascade");
    expect(pending()).toHaveLength(0); // applied proposals are cleared
  });

  it("rejects a memory proposal that could never be applied", () => {
    // No name/type: there would be nothing to save it as.
    const out = stage([{ kind: "memory", note: "+ something", payload: "raw body" }]);
    expect(out).toContain("staged 0");
    expect(out).toContain("needs name + type");
    expect(pending()).toHaveLength(0);
  });

  it("applies an already-JSON payload without double-wrapping it", () => {
    // The condense path builds its own JSON spec; it must pass through intact.
    const inner = JSON.stringify({ name: "Big", type: "proj", description: "d", content: "tightened" });
    const out = stage([{ kind: "memory", target: "Big", note: "condense Big", payload: inner }]);
    expect(out).toContain("auto-applied 1");
    const f = path.join(memoryDir(), "project_big.md");
    expect(fs.readFileSync(f, "utf8")).toContain("tightened");
  });

  it("--skill-index lists authored skills with descriptions for the reviewer", () => {
    const dir = path.join(home, ".claude", "skills", "deploy-verification");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), GOOD_SKILL);
    const idx = JSON.parse(run(["--skill-index"]));
    expect(idx).toHaveLength(1);
    expect(idx[0].name).toBe("deploy-verification");
    expect(idx[0].description).toContain("Verify a deploy");
  });

  it("--skill-index is empty (not an error) when no skills exist", () => {
    expect(JSON.parse(run(["--skill-index"]))).toEqual([]);
  });

  // Re-staging the same target must REPLACE, not append. Without this the review
  // accrued one duplicate per round for any memory that stayed over cap.
  it("re-staging the same skill replaces the pending proposal", () => {
    stage([{ kind: "skill", name: "deploy-verification", note: "create v1", payload: GOOD_SKILL }]);
    stage([
      { kind: "skill", name: "deploy-verification", note: "patch v2", payload: GOOD_SKILL + "\n## Pitfalls\n- cache\n" },
    ]);
    const p = pending().filter((x) => x.kind === "skill");
    expect(p).toHaveLength(1);
    expect(p[0].payload).toContain("Pitfalls");
  });
});
