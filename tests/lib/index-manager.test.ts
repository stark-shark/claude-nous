import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  upsertIndexEntry,
  readIndex,
  clipDescription,
  ARCHIVE_FILENAME,
} from "../../src/lib/index-manager.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// The index is injected at session start, so its binding constraint is bytes.
// A 243-entry index sat legally under indexMaxLines:400 yet still exceeded the
// injection budget and was silently truncated at load — hiding most of it with
// no signal. These cover the byte budget that closes that gap.
describe("index-manager byte budget", () => {
  let tmpDir: string;
  let indexPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nous-index-"));
    indexPath = path.join(tmpDir, "MEMORY.md");
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  function add(n: number, desc: string, budget = {}) {
    return upsertIndexEntry(indexPath, `mem_${n}.md`, `Mem ${n}`, desc, 1000, budget);
  }

  it("reports byte size and stays under an ample budget", () => {
    const r = add(1, "a short hook", { maxBytes: 10000 });
    expect(r.archived).toBe(0);
    expect(r.overBudget).toBe(false);
    expect(r.bytes).toBe(fs.statSync(indexPath).size);
  });

  it("rotates oldest entries into the archive when bytes exceed the budget", () => {
    const desc = "x".repeat(120);
    // Entry count stays far under maxEntries (1000) — only the byte cap bites,
    // which is exactly the case indexMaxLines could never catch.
    for (let i = 1; i <= 12; i++) add(i, desc, { maxBytes: 700 });

    const final = fs.readFileSync(indexPath, "utf-8");
    expect(Buffer.byteLength(final, "utf8")).toBeLessThanOrEqual(700);

    // Newest survives, oldest rotated out — and rotation preserves, not deletes.
    const names = readIndex(indexPath).map((e) => e.filename);
    expect(names).toContain("mem_12.md");
    expect(names).not.toContain("mem_1.md");
    const archive = fs.readFileSync(path.join(tmpDir, ARCHIVE_FILENAME), "utf-8");
    expect(archive).toContain("mem_1.md");
  });

  it("flags overBudget instead of deleting non-entry prose it may not touch", () => {
    // Header prose alone blows the budget; there is nothing legal left to rotate.
    fs.writeFileSync(indexPath, `# Memory Index\n\n${"prose ".repeat(200)}\n`);
    const r = add(1, "hook", { maxBytes: 200 });
    expect(r.overBudget).toBe(true);
    expect(fs.readFileSync(indexPath, "utf-8")).toContain("prose");
  });

  it("clips an over-long description rather than letting one line blow the budget", () => {
    // 409-char index lines were observed in a real index.
    add(1, "y".repeat(409), { maxEntryChars: 200 });
    const entry = readIndex(indexPath)[0];
    expect(entry.description.length).toBeLessThanOrEqual(200);
    expect(entry.description.endsWith("…")).toBe(true);
  });

  it("leaves descriptions alone when no per-entry cap is set", () => {
    const long = "z".repeat(300);
    add(1, long, {});
    expect(readIndex(indexPath)[0].description).toBe(long);
    expect(clipDescription(long, 0)).toBe(long);
  });

  // Rotation used to evict the TOPMOST line, which reflects insertion order —
  // so a heavily-used memory written long ago was evicted ahead of an untouched
  // one added yesterday. Eviction is now driven by real access data.
  function writeMemory(file: string, accessCount: number, updated: string) {
    fs.writeFileSync(
      path.join(tmpDir, file),
      `---\nname: ${file.replace(".md", "")}\ndescription: "d"\nmetadata:\n  node_type: memory\n  type: proj\n  nous:\n    updated: ${updated}\n    accessCount: ${accessCount}\n---\nbody\n`
    );
  }

  it("evicts the least-accessed entry, not the topmost line", () => {
    const NOW = Date.UTC(2026, 7, 1);
    // hot is FIRST in the index but heavily used; cold is last but untouched.
    writeMemory("hot.md", 40, "2026-01-01");
    writeMemory("cold.md", 0, "2026-07-30");
    upsertIndexEntry(indexPath, "hot.md", "Hot", "x".repeat(100), 1000, { now: NOW });
    upsertIndexEntry(indexPath, "cold.md", "Cold", "x".repeat(100), 1000, { now: NOW });
    // Force a one-entry overflow with a third write.
    writeMemory("new.md", 0, "2026-08-01");
    upsertIndexEntry(indexPath, "new.md", "New", "x".repeat(100), 2, { now: NOW });

    const kept = readIndex(indexPath).map((e) => e.filename);
    expect(kept).toContain("hot.md");   // survives despite being oldest by position
    expect(kept).not.toContain("cold.md");
    const archive = fs.readFileSync(path.join(tmpDir, ARCHIVE_FILENAME), "utf-8");
    expect(archive).toContain("cold.md");
    // The access data that justified the eviction is recorded in the cold tier.
    expect(archive).toContain("used: 0");
  });

  it("never rotates the entry currently being written", () => {
    const NOW = Date.UTC(2026, 7, 1);
    writeMemory("a.md", 99, "2026-07-31");
    writeMemory("b.md", 0, "2026-01-01");
    upsertIndexEntry(indexPath, "a.md", "A", "d", 1000, { now: NOW });
    // maxEntries 1 while writing b: b is coldest, but it is the current entry.
    upsertIndexEntry(indexPath, "b.md", "B", "d", 1, { now: NOW });
    expect(readIndex(indexPath).map((e) => e.filename)).toEqual(["b.md"]);
  });

  // Age-based tiering lives in the curation scan (see curate.test.ts), NOT here:
  // running it per-save would force a frontmatter sweep of the whole index on
  // every write. A save that is within budget must do no rotation at all.
  it("does not rotate anything when the index is within budget", () => {
    const NOW = Date.UTC(2026, 7, 1);
    writeMemory("ancient.md", 0, "2025-01-01"); // ancient and never loaded
    writeMemory("fresh.md", 0, "2026-07-30");
    upsertIndexEntry(indexPath, "ancient.md", "Ancient", "d", 1000, { now: NOW });
    const r = upsertIndexEntry(indexPath, "fresh.md", "Fresh", "d", 1000, {
      now: NOW,
      maxBytes: 10000,
    });
    expect(r.archived).toBe(0);
    expect(readIndex(indexPath).map((e) => e.filename).sort()).toEqual([
      "ancient.md",
      "fresh.md",
    ]);
  });

  it("rotates BOTH lines when the index holds a duplicate link", () => {
    // A corrupted or concurrently-written index can hold two lines for one file.
    // Keying rotation candidates by filename left the duplicate un-rotatable.
    const NOW = Date.UTC(2026, 7, 1);
    writeMemory("dup.md", 0, "2026-01-01");
    writeMemory("keep.md", 5, "2026-07-30");
    fs.writeFileSync(
      indexPath,
      [
        "# Memory Index",
        "",
        "- [Dup](dup.md) — first copy",
        "- [Dup](dup.md) — second copy",
        "",
      ].join("\n")
    );
    upsertIndexEntry(indexPath, "keep.md", "Keep", "d", 1, { now: NOW, maxBytes: 10000 });
    const left = readIndex(indexPath).map((e) => e.filename);
    expect(left.filter((f) => f === "dup.md")).toHaveLength(0);
    expect(left).toContain("keep.md");
  });

  it("replaces an existing rotation stamp instead of stacking a second one", () => {
    const NOW = Date.UTC(2026, 7, 1);
    writeMemory("again.md", 0, "2026-01-01");
    writeMemory("cur.md", 9, "2026-07-30");
    // Simulates a line restored from the archive with its comment left attached.
    fs.writeFileSync(
      indexPath,
      [
        "# Memory Index",
        "",
        "- [Again](again.md) — hook  <!-- rotated: over indexMaxLines (1); used: 0; updated: 2026-01-01 -->",
        "",
      ].join("\n")
    );
    upsertIndexEntry(indexPath, "cur.md", "Cur", "d", 1, { now: NOW });
    const archive = fs.readFileSync(path.join(tmpDir, ARCHIVE_FILENAME), "utf-8");
    const line = archive.split("\n").find((l) => l.includes("(again.md)")) ?? "";
    expect(line.match(/<!--/g) ?? []).toHaveLength(1);
  });

  it("treats a dangling index line as coldest so it rotates first", () => {
    const NOW = Date.UTC(2026, 7, 1);
    writeMemory("real.md", 0, "2026-07-30");
    upsertIndexEntry(indexPath, "missing.md", "Missing", "d", 1000, { now: NOW }); // no file
    upsertIndexEntry(indexPath, "real.md", "Real", "d", 2, { now: NOW });
    writeMemory("third.md", 0, "2026-07-31");
    upsertIndexEntry(indexPath, "third.md", "Third", "d", 2, { now: NOW });
    expect(readIndex(indexPath).map((e) => e.filename)).not.toContain("missing.md");
  });

  it("updating an entry in place neither duplicates nor archives", () => {
    add(1, "first hook", { maxBytes: 10000 });
    const r = add(1, "second hook", { maxBytes: 10000 });
    const entries = readIndex(indexPath);
    expect(entries).toHaveLength(1);
    expect(entries[0].description).toBe("second hook");
    expect(r.archived).toBe(0);
  });
});
