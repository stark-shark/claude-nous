import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { openDb, type Db, sqliteAvailable } from "../../src/lib/db.js";
import {
  buildTranscriptChunks,
  buildTranscript,
  chunkSummarizerPrompt,
  reducerPrompt,
} from "../../src/lib/summarize.js";
import { DEFAULT_CONFIG } from "../../src/lib/config.js";

const d = sqliteAvailable() ? describe : describe.skip;

// buildTranscript() keeps only the TAIL that fits maxTranscriptChars, so a very
// long session was summarized as if it were its last few turns. Chunking exists
// to cover the whole arc — while keeping the single-chunk case exactly as cheap.
d("buildTranscriptChunks", () => {
  let tmpDir: string;
  let db: Db;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nous-chunk-"));
    db = openDb(path.join(tmpDir, "t.db"))!;
    db.raw
      .prepare("INSERT INTO sessions(session_id,project,started,ended,turns) VALUES('s1','p','2026-07-01','2026-07-01',0)")
      .run();
  });
  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedTurns(n: number, chars: number) {
    const stmt = db.raw.prepare(
      "INSERT INTO messages(session_id,project,role,ts,turn_idx,content,redacted) VALUES('s1','p','user','2026-07-01T00:00:00Z',?,?,0)"
    );
    for (let i = 0; i < n; i++) stmt.run(i, `turn${i} ` + "x".repeat(chars));
  }

  function cfg(over: Record<string, unknown>) {
    return { ...DEFAULT_CONFIG, capture: { ...DEFAULT_CONFIG.capture, ...over } };
  }

  it("returns a single chunk for a short session (the cheap path is preserved)", () => {
    seedTurns(3, 50);
    const chunks = buildTranscriptChunks(db, "s1", DEFAULT_CONFIG);
    expect(chunks).toHaveLength(1);
    // Single chunk carries the same content the one-shot path would summarize.
    expect(chunks[0]).toContain("turn0");
    expect(chunks[0]).toContain("turn2");
  });

  it("covers the WHOLE session, including the head the tail-only path dropped", () => {
    seedTurns(40, 400);
    const c = cfg({ maxTranscriptChars: 1000, perTurnCap: 3000, maxSummaryChunks: 50 });
    const chunks = buildTranscriptChunks(db, "s1", c);
    expect(chunks.length).toBeGreaterThan(1);

    const all = chunks.join("\n");
    expect(all).toContain("turn0");   // head — absent from buildTranscript()
    expect(all).toContain("turn39");  // tail
    // Contrast with the legacy single-window build, which loses the head.
    expect(buildTranscript(db, "s1", c)).not.toContain("turn0 ");
  });

  it("hard-caps fan-out at maxSummaryChunks and keeps both endpoints", () => {
    seedTurns(60, 400);
    const chunks = buildTranscriptChunks(
      db,
      "s1",
      cfg({ maxTranscriptChars: 500, maxSummaryChunks: 4 })
    );
    // Token burn is bounded by config, not by session length.
    expect(chunks).toHaveLength(4);
    expect(chunks[0]).toContain("turn0");
    expect(chunks[chunks.length - 1]).toContain("turn59");
  });

  it("never splits a single turn across chunks", () => {
    seedTurns(4, 900);
    const chunks = buildTranscriptChunks(
      db,
      "s1",
      cfg({ maxTranscriptChars: 100, perTurnCap: 3000, maxSummaryChunks: 50 })
    );
    // Each turn is larger than the chunk limit, so each becomes its own chunk
    // rather than being cut mid-turn.
    expect(chunks).toHaveLength(4);
    for (const c of chunks) expect(c.startsWith("user: turn")).toBe(true);
  });

  it("returns no chunks for an unknown session", () => {
    expect(buildTranscriptChunks(db, "nope", DEFAULT_CONFIG)).toEqual([]);
  });

  it("maxSummaryChunks:1 returns one real chunk, not undefined", () => {
    // The even-sampling divisor is (max - 1), so max===1 divided by zero and
    // produced a NaN index — [undefined] — which would have been sent to the
    // summarizer as the literal string "undefined".
    seedTurns(30, 400);
    const chunks = buildTranscriptChunks(
      db,
      "s1",
      cfg({ maxTranscriptChars: 500, maxSummaryChunks: 1 })
    );
    expect(chunks).toHaveLength(1);
    expect(typeof chunks[0]).toBe("string");
    expect(chunks[0]).toContain("turn");
    // Falls back to the tail, matching buildTranscript's single-window semantics.
    expect(chunks[0]).toContain("turn29");
  });
});

describe("map/reduce prompts", () => {
  it("map prompt asks for prose and states which part it is", () => {
    const p = chunkSummarizerPrompt("user: hello", 2, 5);
    expect(p).toContain("PART 3 OF 5");
    expect(p).toContain("no JSON");
    expect(p).toContain("user: hello");
  });

  it("reduce prompt asks for the JSON shape over the whole arc", () => {
    const p = reducerPrompt(["did A", "did B"]);
    expect(p).toContain('"open_threads"');
    expect(p).toContain("WHOLE session arc");
    expect(p).toContain("PART 1:");
    expect(p).toContain("PART 2:");
  });
});
