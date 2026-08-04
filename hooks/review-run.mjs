#!/usr/bin/env node
// Detached background-review worker (spawned by the Stop hook on interval).
// Reads the recent transcript + save-rules, asks headless Haiku for durable
// memory AND skill proposals as JSON, and STAGES them to the pending queue (never
// writes directly — the approval gate is preserved; SessionStart surfaces them).
// Fully best-effort: if the claude CLI is unavailable, it silently does nothing.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadConfig, runClaude, runNous } from "./lib.mjs";

const transcript = process.argv[2];
if (!transcript) process.exit(0);

const cfg = loadConfig();

// Recent transcript tail (bounded).
let tail = "";
try {
  const lines = readFileSync(transcript, "utf8").split("\n").filter(Boolean);
  const recent = lines.slice(-40);
  const parts = [];
  for (const l of recent) {
    try {
      const o = JSON.parse(l);
      if (o.type !== "user" && o.type !== "assistant") continue;
      const c = o.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b?.text || "").join(" ") : "";
      if (text) parts.push(`${o.type}: ${text.slice(0, 1200)}`);
    } catch {
      /* skip */
    }
  }
  tail = parts.join("\n\n").slice(-12000);
} catch {
  process.exit(0);
}
if (!tail) process.exit(0);

let rules = "";
try {
  rules = readFileSync(join(homedir(), ".claude", "nous", "RULES.md"), "utf8");
} catch {
  /* no rules */
}

// Authored skills, so the review can PATCH an existing one instead of adding a
// narrow new entry for every session.
let skills = [];
try {
  skills = JSON.parse(runNous(["--skill-index"], undefined, process.cwd(), 6000) || "[]");
} catch {
  skills = [];
}
const skillList = skills.length
  ? skills.map((s) => `- ${s.name} — ${s.description}`).join("\n")
  : "(none authored yet)";

// ONE call proposes both memories and skills. Memory captures WHO THE USER IS
// and the current state of things; a skill captures HOW TO DO THIS CLASS OF
// TASK for this user. A style/workflow correction belongs in the skill that
// governs the task, not only in memory — otherwise the next session repeats it.
//
// Deliberately signal-based rather than frequency-based: waiting for a workflow
// to recur means the second occurrence goes wrong the same way the first did.
// The guardrails below matter as much as the signals — a bad skill is worse
// than a bad memory, because a memory is inert text while a skill steers
// behavior every time it loads.
const prompt =
  "You review a stretch of a Claude Code session and propose durable updates.\n\n" +
  "Reply with ONLY a JSON array (no prose, no fence). Two item shapes:\n" +
  '{"kind":"memory","note":"<one-line diff e.g. + proj \'x\' : ...>","payload":"<memory body in compressed notation>"}\n' +
  '{"kind":"skill","name":"<kebab-case-class-level-name>","note":"<one-line: create|patch + why>","payload":"<COMPLETE SKILL.md incl. --- frontmatter with name + description --->"}\n' +
  "At most 3 memory items and at most 2 skill items. If nothing durable emerged, reply []. Never invent facts.\n\n" +
  "MEMORY = who the user is, durable preferences, current project state.\n" +
  "SKILL = how to do a CLASS of task for this user. A skill proposal must be a complete SKILL.md:\n" +
  "  ---\\nname: <kebab-case>\\ndescription: <one sentence, <=1024 chars>\\n---\\n" +
  "  then a body with the procedure: when to use it, the steps, and known pitfalls.\n\n" +
  "Propose a SKILL when any of these fired:\n" +
  "  - The user corrected your style, tone, format, verbosity, or approach. Frustration " +
  "('stop doing X', 'don't format like that', 'just give me the answer') is a FIRST-CLASS skill signal, " +
  "not merely a memory signal — embed the lesson so the next session starts already fixed.\n" +
  "  - The user corrected your workflow or the order of steps. Encode it as an explicit step or a pitfall.\n" +
  "  - A non-trivial technique, fix, workaround, or debugging path emerged that a future session would repeat.\n" +
  "  - An existing skill below turned out wrong, incomplete, or outdated — patch it.\n\n" +
  "Prefer the EARLIEST option that fits:\n" +
  "  1. PATCH an existing skill listed below (reuse its exact name; payload = the full updated SKILL.md). " +
  "Add a step, a pitfall, or broaden when-to-use.\n" +
  "  2. CREATE a new skill only when no existing one covers the class.\n\n" +
  "Naming: the name must describe a CLASS of work, not today's task. Never a ticket number, error string, " +
  "file name, or 'fix-x' / 'debug-y-today' artifact. If the name only makes sense for this one session, it is " +
  "wrong — patch an existing skill instead.\n\n" +
  "Do NOT propose a skill for any of these — they harden into constraints that bite later:\n" +
  "  - Environment-dependent failures: missing binaries, 'command not found', unconfigured credentials, " +
  "uninstalled packages. The user fixes those; they are not durable rules.\n" +
  "  - Negative claims about tools ('X is broken', 'Y does not work'). These get cited as refusals for months " +
  "after the real problem was fixed.\n" +
  "  - Transient errors that resolved during the session. If a retry worked, the lesson is the retry, not the failure.\n" +
  "  - One-off task narratives ('summarize this doc') — not a class of work.\n" +
  "  - Unresolved failures. If nothing actually worked, do NOT write the attempts up as a recommended approach; " +
  "that presents untested dead ends as guidance a future session will trust.\n\n" +
  `EXISTING SKILLS (patch these by exact name where they fit):\n${skillList}\n\n` +
  (rules ? `SAVE RULES:\n${rules}\n\n` : "") +
  `RECENT TRANSCRIPT:\n${tail}`;

const out = runClaude(prompt, cfg.capture.haikuModel);
if (out) {
  // Pipe the model's JSON to the staging CLI (writes to the pending queue).
  runNous(["--stage-proposals"], out, process.cwd(), 8000);
}

// Phase 2 — size-triggered self-maintenance: condense over-cap memories and
// stage them as approval-gated memory proposals (never silently rewritten).
try {
  const rawOver = runNous(["--over-cap"], undefined, process.cwd(), 8000);
  const over = rawOver ? JSON.parse(rawOver) : [];
  const proposals = [];
  for (const m of over.slice(0, 3)) {
    let body = (runClaude(m.prompt, cfg.capture.haikuModel) || "").trim();
    // If the first pass is still over cap, retry once, harder. Only a result
    // that actually FITS is worth staging — an over-cap "condense" can't be
    // applied (nous_save rejects it), so staging it would be useless.
    if (body && body.length > m.cap) {
      const retry =
        m.prompt +
        `\n\nYour previous attempt was ${body.length} chars — STILL over the ${m.cap} limit. ` +
        `Cut more aggressively: merge lines, drop the least-important details, keep only load-bearing identifiers. Get UNDER ${m.cap}.`;
      const second = (runClaude(retry, cfg.capture.haikuModel) || "").trim();
      if (second && second.length < body.length) body = second;
    }
    if (!body || body.length >= m.used || body.length > m.cap) continue; // must be a real reduction AND fit the cap
    proposals.push({
      kind: "memory",
      target: m.name,
      note: `condense ${m.name} ${m.used}->${body.length} (cap ${m.cap})`,
      payload: JSON.stringify({
        name: m.name,
        type: m.type,
        description: m.description,
        content: body,
        memoryDir: m.memoryDir,
        file: m.file, // exact source filename — apply must not re-derive it
      }),
    });
  }
  if (proposals.length) {
    runNous(["--stage-proposals"], JSON.stringify(proposals), process.cwd(), 8000);
  }
} catch {
  /* maintenance is best-effort */
}

process.exit(0);
