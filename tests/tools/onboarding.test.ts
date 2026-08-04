import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Someone who installs Nous after months of Claude Code use gets an EMPTY memory
// system next to a large history, and nothing previously told them so. These
// cover the machine-readable state that /nous:init works from, plus the
// first-run hint that makes the command discoverable at all.
//
// Driven through the built CLI because both live in src/index.ts (the MCP server
// entrypoint), which isn't importable as a library.
const DIST = path.join(process.cwd(), "dist", "index.js");
const built = fs.existsSync(DIST);

describe.skipIf(!built)("onboarding state + first-run hint", () => {
  let home: string;
  let projectsRoot: string;
  let cwd: string;

  // Isolation is via HOME/USERPROFILE: getProjectsRoot() and the global memory
  // dir both derive from os.homedir(), so overriding it redirects every path.
  function run(args: string[]): string {
    return execFileSync(process.execPath, [DIST, ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
  }

  function projectHash(p: string): string {
    return p.replace(/:/g, "-").replace(/[\\/]/g, "-");
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "nous-home-"));
    projectsRoot = path.join(home, ".claude", "projects");
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "nous-proj-"));
    fs.mkdirSync(path.join(projectsRoot, projectHash(cwd)), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("reports a fresh install as needing a profile, memories and a registry", () => {
    const state = JSON.parse(run(["--onboard-state"]));
    expect(state.profile.exists).toBe(false);
    expect(state.memories).toBe(0);
    expect(state.needs).toContain("profile");
    expect(state.needs).toContain("seed-memories");
    expect(state.needs).toContain("registry");
  });

  it("does NOT create the memory dir — it is a read-only probe", () => {
    const memDir = path.join(projectsRoot, projectHash(cwd), "memory");
    expect(fs.existsSync(memDir)).toBe(false);
    run(["--onboard-state"]);
    expect(fs.existsSync(memDir)).toBe(false);
  });

  it("flags memory files carrying no Nous metadata for adoption", () => {
    const memDir = path.join(projectsRoot, projectHash(cwd), "memory");
    fs.mkdirSync(memDir, { recursive: true });
    // Claude Code's own auto-memory format — no metadata.nous block.
    fs.writeFileSync(
      path.join(memDir, "some_note.md"),
      "---\nname: some-note\ndescription: d\n---\nplain body\n"
    );
    const state = JSON.parse(run(["--onboard-state"]));
    expect(state.memories).toBe(1);
    expect(state.foreignMemories).toBe(1);
    expect(state.needs).toContain("adopt-existing-memories");
  });

  it("surfaces the first-run hint at session start while the store is empty", () => {
    const out = run(["--session-context"]);
    expect(out).toContain("NOUS — FIRST RUN");
    expect(out).toContain("/nous:init");
    expect(out).toContain("no user profile");
  });

  it("stays quiet in a NEW project when memories exist elsewhere", () => {
    // A new project directory is not a fresh install. Counting only the current
    // project made the notice fire for an established user starting new work.
    fs.mkdirSync(path.join(home, ".claude", "nous", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "nous", "memory", "user.md"),
      "---\nname: user\ndescription: p\nmetadata:\n  node_type: memory\n  type: usr\n  nous:\n    accessCount: 0\n---\n$cs -> midwest\n"
    );
    const otherDir = path.join(projectsRoot, "C--Users-me-someOtherProject", "memory");
    fs.mkdirSync(otherDir, { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, "project_y.md"),
      "---\nname: y\ndescription: d\nmetadata:\n  node_type: memory\n  type: proj\n  nous:\n    accessCount: 0\n---\nbody\n"
    );
    // cwd's own project dir has no memories at all.
    const out = run(["--session-context"]);
    expect(out).not.toContain("FIRST RUN");
  });

  it("goes quiet once a profile and a memory exist", () => {
    fs.mkdirSync(path.join(home, ".claude", "nous", "memory"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "nous", "memory", "user.md"),
      "---\nname: user\ndescription: p\nmetadata:\n  node_type: memory\n  type: usr\n  nous:\n    accessCount: 0\n---\n$cs -> midwest\n"
    );
    const memDir = path.join(projectsRoot, projectHash(cwd), "memory");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, "project_x.md"),
      "---\nname: x\ndescription: d\nmetadata:\n  node_type: memory\n  type: proj\n  nous:\n    accessCount: 0\n---\nbody\n"
    );
    const out = run(["--session-context"]);
    expect(out).not.toContain("FIRST RUN");
  });
});
