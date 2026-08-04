#!/usr/bin/env node
// SessionEnd hook — final index of the session, then (capture.summarize=="auto")
// summarize it with headless Haiku and write the result to the DB + daily digest.
// Best-effort and non-blocking-ish: on any failure it writes a placeholder so the
// session isn't stuck "unsummarized" forever.

import { readEvent, resolveCwd, loadConfig, runNous, runClaude } from "./lib.mjs";

const evt = readEvent();
const cwd = resolveCwd(evt);
const cfg = loadConfig();

if (cfg.capture.enabled === false) process.exit(0);

const transcript = typeof evt.transcript_path === "string" ? evt.transcript_path : "";
const sessionId =
  typeof evt.session_id === "string" && evt.session_id
    ? evt.session_id
    : transcript
      ? transcript.split(/[\\/]/).pop().replace(/\.jsonl$/, "")
      : "";

// 1. Final incremental index, then interval-gated DB maintenance (VACUUM /
// optional prune). Both cheap no-ops when nothing to do.
if (transcript) runNous(["--index-file", transcript], undefined, cwd, 10000);
runNous(["--retention"], undefined, cwd, 60000);

// 1b. Interval-gated backup to the user's chosen destination. A silent no-op
// unless backup.enabled, a dest is set, onSessionEnd is on, and
// minIntervalHours has elapsed — so this doesn't rewrite a synced folder after
// every short session. Runs BEFORE summarization, which is the slow part, so a
// summarizer timeout can't cost you the backup.
runNous(["--backup-if-due"], undefined, cwd, 120000);
if (!sessionId || cfg.capture.summarize !== "auto") process.exit(0);

// 2. Only summarize sessions with enough substance.
const pendingRaw = runNous(["--pending"], undefined, cwd, 8000);
let pending = [];
try {
  pending = JSON.parse(pendingRaw || "[]");
} catch {
  pending = [];
}
if (!pending.includes(sessionId)) process.exit(0); // too short / already done

// 3. Summarize. A session that fits one chunk takes the single-call path — the
// common case, and exactly as cheap as it has always been. Long sessions are
// mapped per chunk then reduced, because taking only the tail described the END
// of a 1365-turn session and nothing else, and over-truncation was what made the
// summarizer emit unparseable replies.
const chunkCount = Number((runNous(["--summarize-chunks", sessionId], undefined, cwd, 8000) || "1").trim()) || 1;

// A JSON reply that doesn't parse gets one retry before the placeholder: a
// single malformed response used to permanently mark the session failed.
function writeWithRetry(finalPrompt) {
  const attempts = 1 + Math.max(0, cfg.capture.parseRetries ?? 1);
  for (let a = 0; a < attempts; a++) {
    const out = runClaude(finalPrompt, cfg.capture.haikuModel);
    if (!out) continue;
    const res = runNous(["--summarize", sessionId], out, cwd, 8000) || "";
    if (!res.includes("parse failed")) return true;
  }
  // Every attempt failed — record the placeholder so it isn't stuck pending.
  runNous(["--summarize", sessionId], "PARSE_FAIL", cwd, 8000);
  return false;
}

if (chunkCount <= 1) {
  const prompt = runNous(["--summarize-prompt", sessionId], undefined, cwd, 8000);
  if (!prompt) process.exit(0);
  writeWithRetry(prompt);
} else {
  // Map: one compact prose summary per chunk (cheap — prose, not JSON).
  const partials = [];
  for (let i = 0; i < chunkCount; i++) {
    const cp = runNous(["--summarize-prompt", sessionId, "--chunk", String(i)], undefined, cwd, 8000);
    if (!cp) continue;
    const part = runClaude(cp, cfg.capture.haikuModel);
    if (part && part.trim()) partials.push(part.trim());
  }
  if (partials.length === 0) {
    runNous(["--summarize", sessionId], "PARSE_FAIL", cwd, 8000);
    process.exit(0);
  }
  // Reduce: fold the partials into the one structured summary.
  const reducePrompt = runNous(["--reduce-prompt"], partials.join("\n---\n"), cwd, 8000);
  if (!reducePrompt) {
    runNous(["--summarize", sessionId], "PARSE_FAIL", cwd, 8000);
    process.exit(0);
  }
  writeWithRetry(reducePrompt);
}

process.exit(0);
