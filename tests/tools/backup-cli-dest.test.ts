import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// A filesystem path is the one --dest value shape a forgotten shell quote
// silently corrupts: unquoted, the shell splits "…/OneDrive - Company/nous"
// into several argv tokens BEFORE Node ever sees them, and naively taking only
// the first would silently write the backup to the wrong place — no error.
// %OneDrive% resolves to a space-containing path on real Windows machines
// ("OneDrive - <Company>, Inc"), so this is not a hypothetical.
//
// Must go through an actual SHELL (spawnSync with shell:true + a raw command
// string) to reproduce the bug: execFileSync with an argv array bypasses shell
// word-splitting entirely and could never exercise this path.
const DIST = path.join(process.cwd(), "dist", "index.js");
const built = fs.existsSync(DIST);

describe.skipIf(!built)("--dest survives an unquoted shell invocation", () => {
  let home: string;
  let base: string;

  function runShell(cmdLine: string): string {
    const r = spawnSync(cmdLine, {
      shell: true,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    return (r.stdout || "") + (r.stderr || "");
  }

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "nous-home-"));
    base = fs.mkdtempSync(path.join(os.tmpdir(), "nous-dest-"));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("lands in the full path when the destination is UNQUOTED and contains spaces", () => {
    const target = path.join(base, "space test dir", "truly unquoted");
    // Deliberately no quotes around the path — the real-world mistake.
    runShell(`"${process.execPath}" "${DIST}" --backup --dest ${target}`);
    const stamps = fs.existsSync(target)
      ? fs.readdirSync(target).filter((d) => d.startsWith("nous-"))
      : [];
    expect(stamps.length).toBeGreaterThan(0);
    // And it must NOT have silently landed at the truncated first-word path.
    expect(fs.existsSync(path.join(base, "space"))).toBe(false);
  });

  it("still works when properly quoted (no regression)", () => {
    const target = path.join(base, "quoted dir", "backups");
    runShell(`"${process.execPath}" "${DIST}" --backup --dest "${target}"`);
    const stamps = fs.existsSync(target)
      ? fs.readdirSync(target).filter((d) => d.startsWith("nous-"))
      : [];
    expect(stamps.length).toBeGreaterThan(0);
  });

  // The "stop at the next recognized flag" behavior of argValRest itself is
  // covered directly in tests/lib/cli-args.test.ts. It is NOT re-tested here
  // through a real second flag in argv: this CLI's dispatch is `argv.includes`
  // (presence anywhere in argv, checked in source order), so a genuine second
  // flag like --scan can trigger ITS OWN branch before the --backup branch is
  // even reached, regardless of argValRest's rejoin logic — a separate,
  // pre-existing dispatch characteristic, not a regression of this fix.
});
