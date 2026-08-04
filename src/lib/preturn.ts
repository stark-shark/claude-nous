import { type Db } from "./db.js";
import type { NousConfig } from "./config.js";
import { sanitizeFtsQuery } from "./fts-query.js";
import { reciprocalRankFusion } from "./rank.js";

// Pre-turn recall injection — the push half of the recall ladder.
//
// Both Nous and Hermes are otherwise pull-only for episodic memory: the model
// must *decide* to search, so recall quality is bounded by tool-use judgment.
// This runs LLM-free on every UserPromptSubmit: salient prompt terms → FTS +
// RRF over past sessions → 2-3 one-line reminders injected as context. The
// model is reminded by default and can pull detail with nous_search.
//
// Cost: one CLI spawn + a few SQLite queries per prompt (milliseconds, zero
// tokens spent on retrieval).

const STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "not", "you", "your", "can", "could", "should", "would", "will", "shall",
  "was", "were", "are", "been", "being", "but", "they", "them", "their",
  "then", "than", "there", "here", "what", "when", "where", "which", "who",
  "how", "why", "all", "any", "each", "into", "onto", "out", "our", "ours",
  "its", "it's", "also", "just", "only", "very", "more", "most", "some",
  "such", "make", "made", "take", "look", "let", "lets", "let's", "please",
  "want", "need", "like", "get", "got", "use", "used", "using", "does", "did",
  "don't", "doesn't", "didn't", "now", "new", "one", "two", "way", "about",
  "after", "before", "between", "over", "under", "again", "still", "back",
]);

// Salient search terms from a prompt: identifiers and content words, deduped,
// order-preserving. Keeps $shortcodes and dotted/slashed identifiers intact
// (sanitizeFtsQuery auto-quotes those downstream).
export function extractTerms(prompt: string, max = 12): string[] {
  const raw = prompt.toLowerCase().split(/[^a-z0-9$._/-]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let t of raw) {
    t = t.replace(/^[._/-]+|[._/-]+$/g, "");
    if (t.length < 3 || t.length > 40) continue;
    if (STOPWORDS.has(t) || /^\d+$/.test(t)) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

const HIDDEN_SOURCES = new Set(["subagent", "tool"]);
const DEMOTED_SOURCES = new Set(["cron"]);

interface PreturnHit {
  mid: number;
  sid: string;
  project: string;
  ts: string;
  snip: string;
  rank: number;
  source: string;
  summary: string | null;
  ended: string | null;
  content: string | null;
}

// How many of the prompt's salient terms actually appear in a hit's own text.
// Substring matching mirrors FTS prefix behavior closely enough here and costs
// nothing — it runs over at most the ~60 candidate rows already in memory.
export function termCoverage(text: string, terms: string[]): number {
  const hay = (text || "").toLowerCase();
  let n = 0;
  for (const t of terms) if (t && hay.includes(t)) n++;
  return n;
}

// Long prompts carry a lot of incidental vocabulary, so a pure fraction scales
// the requirement past what any genuinely related session would share (a
// 12-term prompt would demand 6 matches at 0.5). Cap the requirement: 4 distinct
// term matches is strong evidence of relevance regardless of prompt length.
export const MAX_COVERAGE_FLOOR = 4;

// Minimum distinct terms a loose (OR) hit must contain to be worth injecting.
export function coverageFloor(termCount: number, minTermCoverage: number): number {
  if (!minTermCoverage || minTermCoverage <= 0) return 0;
  const scaled = Math.max(2, Math.ceil(termCount * minTermCoverage));
  return Math.min(termCount, scaled, MAX_COVERAGE_FLOOR);
}

function clip(s: string, max: number): string {
  const one = (s || "").replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

// Case-insensitive substring match of a session's project hash against the
// configured exclude patterns.
export function isExcludedProject(project: string, patterns: string[]): boolean {
  if (!patterns || patterns.length === 0) return false;
  const p = (project || "").toLowerCase();
  return patterns.some((pat) => {
    const needle = (pat || "").trim().toLowerCase();
    return needle.length > 0 && p.includes(needle);
  });
}

// Coverage checking only needs enough text to spot the salient terms, and
// messages.content is uncapped at insert (a pasted file or tool dump can be
// hundreds of KB). node:sqlite is synchronous and this runs on every prompt, so
// the column is both OPTIONAL and truncated in SQL rather than in JS.
const COVERAGE_CONTENT_CHARS = 4000;

function queryHits(
  db: Db,
  match: string,
  excludeSession: string,
  excludeProjects: string[] = [],
  withContent = false
): PreturnHit[] {
  try {
    const rows = db.raw
      .prepare(
        "SELECT f.message_id AS mid, f.session_id AS sid, m.project AS project, m.ts AS ts, " +
          "snippet(messages_fts, 0, '', '', '…', 10) AS snip, bm25(messages_fts) AS rank, " +
          "COALESCE(s.source,'interactive') AS source, s.summary AS summary, s.ended AS ended, " +
          (withContent ? `substr(m.content,1,${COVERAGE_CONTENT_CHARS}) AS content ` : "'' AS content ") +
          "FROM messages_fts f JOIN messages m ON m.id = f.message_id " +
          "LEFT JOIN sessions s ON s.session_id = f.session_id " +
          "WHERE messages_fts MATCH ? ORDER BY rank LIMIT 60"
      )
      .all(match) as unknown as PreturnHit[];
    return rows.filter(
      (r) =>
        !HIDDEN_SOURCES.has(r.source) &&
        r.sid !== excludeSession &&
        !isExcludedProject(r.project, excludeProjects)
    );
  } catch {
    return [];
  }
}

// Build the injection block, or "" when there's nothing worth saying.
export function preturnRecall(
  db: Db,
  config: NousConfig,
  prompt: string,
  excludeSession = ""
): string {
  if (!db.ftsAvailable) return "";
  const terms = extractTerms(prompt);
  if (terms.length === 0) return "";

  // Precision first: implicit-AND over the salient terms (a single term IS the
  // strict query). Recall fallback: OR — gated by preturn.looseFallback for
  // users who find loose matches noisy.
  const excluded = config.preturn.excludeProjects ?? [];
  const strict = sanitizeFtsQuery(terms.join(" "));
  let hits: PreturnHit[] = strict ? queryHits(db, strict, excludeSession, excluded) : [];
  let fallback = false;
  if (hits.length === 0 && terms.length > 1 && config.preturn.looseFallback) {
    const orMatch = terms
      .map((t) => sanitizeFtsQuery(t))
      .filter(Boolean)
      .join(" OR ");
    if (!orMatch) return "";
    // Only this path reads `content`, so only this path pays to fetch it.
    hits = queryHits(db, orMatch, excludeSession, excluded, true);
    // Require real term overlap. Without this an OR over many terms matches on a
    // single common word, which is how unrelated sessions got injected.
    const floor = coverageFloor(terms.length, config.preturn.minTermCoverage);
    if (floor > 0) {
      hits = hits.filter(
        (h) => termCoverage(`${h.content ?? ""} ${h.summary ?? ""}`, terms) >= floor
      );
    }
    fallback = true;
  }
  if (hits.length === 0) return "";

  // Same fusion as the recall ladder: BM25 + recency, cron demoted.
  const fused = reciprocalRankFusion(
    hits,
    [
      (items) => [...items].sort((a, b) => a.rank - b.rank),
      (items) => [...items].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)),
    ],
    (h) => String(h.mid),
    config.ladder.rrfK
  );
  for (const f of fused) if (DEMOTED_SOURCES.has(f.item.source)) f.score *= 0.4;
  fused.sort((a, b) => b.score - a.score);

  // One line per SESSION (best hit wins), newest information first.
  const bySession = new Map<string, PreturnHit>();
  for (const f of fused) {
    if (!bySession.has(f.item.sid)) bySession.set(f.item.sid, f.item);
    if (bySession.size >= config.preturn.maxSessions) break;
  }
  if (bySession.size === 0) return "";

  const lines: string[] = [];
  for (const h of bySession.values()) {
    const date = (h.ended ?? h.ts ?? "").slice(0, 10) || "?";
    const gist = h.summary ? clip(h.summary, 140) : clip(h.snip, 140);
    lines.push(`- [${date}] ${h.project} — ${gist} (session ${h.sid.slice(0, 8)})`);
  }

  return (
    `**NOUS RECALL (auto${fallback ? ", loose match" : ""}):** past sessions that may be relevant to this prompt — ` +
    `ignore if not; pull detail with nous_search scope:"sessions" session_id:"<id>":\n` +
    lines.join("\n")
  );
}
