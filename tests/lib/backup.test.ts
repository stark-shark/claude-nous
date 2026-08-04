import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { expandDest, runBackup, backupDue, formatBackup } from "../../src/lib/backup.js";
import { DEFAULT_CONFIG } from "../../src/lib/config.js";

// The store lives under ~/.claude, which nothing backs up by default. These
// cover the destination handling, the two backup layers, retention, and the
// interval gate that stops an automatic backup rewriting a synced folder after
// every short session.
describe("backup", () => {
  let tmp: string;
  let src: string;
  let dest: string;
  const realHome = process.env.HOME;
  const realUserProfile = process.env.USERPROFILE;

  function cfg(over: Record<string, unknown> = {}) {
    return { ...DEFAULT_CONFIG, backup: { ...DEFAULT_CONFIG.backup, ...over } };
  }
  function writeExportStub(n: number) {
    return (outputPath: string) => {
      fs.writeFileSync(outputPath, JSON.stringify({ memories: new Array(n).fill({}) }));
      return n;
    };
  }
  const dirs = () => [{ projectHash: "projA", memoryDir: src }];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nous-backup-"));
    // stateDir() resolves from HOME; isolate the last-run marker.
    process.env.HOME = tmp;
    process.env.USERPROFILE = tmp;
    src = path.join(tmp, "memory");
    dest = path.join(tmp, "dest");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "project_x.md"), "---\nname: x\n---\nbody\n");
    fs.writeFileSync(path.join(src, "MEMORY.md"), "# Memory Index\n");
    fs.writeFileSync(path.join(src, "notes.txt"), "ignored");
  });
  afterEach(() => {
    process.env.HOME = realHome;
    process.env.USERPROFILE = realUserProfile;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  describe("expandDest", () => {
    it("expands ~ to the home directory", () => {
      expect(expandDest("~/nous")).toBe(path.normalize(path.join(os.homedir(), "nous")));
    });

    it("expands %VAR% and $VAR so a synced folder is portable", () => {
      process.env.NOUS_TEST_DEST = path.join(tmp, "synced");
      expect(expandDest("%NOUS_TEST_DEST%/b")).toBe(path.normalize(path.join(tmp, "synced", "b")));
      expect(expandDest("$NOUS_TEST_DEST/b")).toBe(path.normalize(path.join(tmp, "synced", "b")));
      delete process.env.NOUS_TEST_DEST;
    });

    it("returns empty for an empty dest rather than guessing a location", () => {
      expect(expandDest("")).toBe("");
      expect(expandDest("   ")).toBe("");
    });
  });

  it("writes both layers: a restorable export AND raw .md copies", () => {
    const r = runBackup(dirs(), cfg({ dest }), { writeExport: writeExportStub(7) });
    expect(r.skipped).toBeUndefined();
    const [stampDir] = fs.readdirSync(dest);
    // Layer 1 — the portable export.
    expect(fs.existsSync(path.join(dest, stampDir, "memories.json"))).toBe(true);
    expect(r.memories).toBe(7);
    // Layer 2 — plain files, readable without the plugin.
    const files = fs.readdirSync(path.join(dest, stampDir, "files", "projA"));
    expect(files).toContain("project_x.md");
    expect(files).toContain("MEMORY.md");
    // Non-memory files aren't swept up.
    expect(files).not.toContain("notes.txt");
  });

  it("skips with a reason instead of inventing a destination", () => {
    const r = runBackup(dirs(), cfg({ dest: "" }), { writeExport: writeExportStub(1) });
    expect(r.skipped).toContain("no destination");
    expect(r.skipped).toContain("ask the user");
    expect(formatBackup(r)).toContain("skipped");
  });

  it("keeps only the newest `keep` backups", () => {
    // Distinct timestamps so the names sort deterministically. Capture the names
    // as they're created rather than hardcoding them — stamp() uses LOCAL time,
    // so an asserted literal would pass only in one timezone.
    const base = Date.UTC(2026, 7, 1, 12, 0, 0);
    const created: string[] = [];
    for (let i = 0; i < 5; i++) {
      const before = new Set(fs.existsSync(dest) ? fs.readdirSync(dest) : []);
      runBackup(dirs(), cfg({ dest, keep: 3 }), {
        writeExport: writeExportStub(1),
        now: base + i * 60_000,
      });
      const added = fs.readdirSync(dest).find((d) => d.startsWith("nous-") && !before.has(d));
      if (added) created.push(added);
    }
    expect(created).toHaveLength(5);
    const left = fs.readdirSync(dest).filter((d) => d.startsWith("nous-")).sort();
    expect(left).toHaveLength(3);
    // Exactly the newest three survive, and the two oldest are gone.
    expect(left).toEqual(created.slice(2).sort());
    expect(left).not.toContain(created[0]);
  });

  it("keep:0 retains everything", () => {
    const base = Date.UTC(2026, 7, 1, 12, 0, 0);
    for (let i = 0; i < 3; i++) {
      runBackup(dirs(), cfg({ dest, keep: 0 }), { writeExport: writeExportStub(1), now: base + i * 60_000 });
    }
    expect(fs.readdirSync(dest).filter((d) => d.startsWith("nous-"))).toHaveLength(3);
  });

  it("includes nous.db only when includeSessions is on", () => {
    const db = path.join(tmp, "nous.db");
    fs.writeFileSync(db, "x".repeat(1000));

    const off = runBackup(dirs(), cfg({ dest }), { writeExport: writeExportStub(1), dbPath: db });
    expect(off.includedSessions).toBe(false);

    const dest2 = path.join(tmp, "dest2");
    const on = runBackup(dirs(), cfg({ dest: dest2, includeSessions: true }), {
      writeExport: writeExportStub(1),
      dbPath: db,
    });
    expect(on.includedSessions).toBe(true);
    const [s] = fs.readdirSync(dest2);
    expect(fs.existsSync(path.join(dest2, s, "nous.db"))).toBe(true);
  });

  describe("backupDue (interval gate)", () => {
    it("is false when disabled or when no dest is set", () => {
      expect(backupDue(cfg({ enabled: false, dest }))).toBe(false);
      expect(backupDue(cfg({ enabled: true, dest: "" }))).toBe(false);
    });

    it("is true on a first run, then false until the interval elapses", () => {
      const c = cfg({ enabled: true, dest, minIntervalHours: 12 });
      const t0 = Date.UTC(2026, 7, 1, 12, 0, 0);
      expect(backupDue(c, t0)).toBe(true);

      runBackup(dirs(), c, { writeExport: writeExportStub(1), now: t0 });
      // Same day, 1h later — a short session must not rewrite a synced folder.
      expect(backupDue(c, t0 + 3600_000)).toBe(false);
      // Past the window.
      expect(backupDue(c, t0 + 13 * 3600_000)).toBe(true);
    });

    it("minIntervalHours:0 means every session", () => {
      const c = cfg({ enabled: true, dest, minIntervalHours: 0 });
      const t0 = Date.UTC(2026, 7, 1, 12, 0, 0);
      runBackup(dirs(), c, { writeExport: writeExportStub(1), now: t0 });
      expect(backupDue(c, t0 + 1000)).toBe(true);
    });
  });
});
