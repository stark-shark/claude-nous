---
description: First-run setup — turn a fresh Nous install into a working memory system from your existing Claude Code history.
---

Set up Nous for someone who has been using Claude Code for a while and only just installed it. A fresh install has an EMPTY memory system sitting next to a large conversation history: no user profile, no memories, no entity shortcodes, and an unindexed cold tier. This command closes that gap.

Everything here is approval-gated. Nothing about the user's identity, preferences, or project facts gets written without them seeing it first.

1. Invoke the `nous` skill.

2. Read the current state — do NOT guess at it:
   `node "$CLAUDE_PLUGIN_ROOT/dist/index.js" --onboard-state`
   It returns JSON with a `needs` array. Only do the steps `needs` asks for, and say which ones you're skipping because they're already done. Note `profile.exists` is global (shared across every project), so a user set up in another project only needs the project-scoped steps here.

3. **Cold tier** (`needs` contains `cold-tier-index` or `cold-tier-summaries`) — run `/nous:import`, or its steps directly. Indexing is LLM-free and fast; summarizing costs a Haiku call per session, so state the session count first and let the user choose all / recent-only / skip. Search works without summaries — summaries only add the per-date digests.

4. **User profile** (`needs` contains `profile`) — the highest-value step: `user.md` is injected at the start of EVERY session in every project, and without it Nous has no idea who it is working with.
   - Draft it from evidence, not invention. Search the cold tier (`nous_search scope:"sessions"`) for the user's stack, role, recurring projects, and stated preferences about how they want you to work.
   - Show the draft and ask for corrections BEFORE saving. Getting this wrong is worse than leaving it empty, because it is injected everywhere.
   - Save with `nous_save` `type:"usr"`, `name:"user"` — the name must be exactly `user` (or `profile`). Any other name silently becomes an ordinary project memory that is never injected.
   - Keep it to durable identity, preferences and working style. Project facts belong in `proj` memories. Cap is 1375 chars.

5. **Entity shortcodes** (`needs` contains `registry`) — Nous notation leans on `$` shortcodes and a fresh install has none. Propose a starter set from the most frequent real entities in the user's history (apps, repos, services, environments), then add them with `nous_registry`. Ask before adding; a wrong shortcode propagates into every memory written afterwards.

6. **Seed memories** (`needs` contains `seed-memories`) — a memory system with nothing in it is useless on day one. Mine recent sessions for what is genuinely durable:
   - corrections the user gave you (`fb`), architecture/tooling decisions and their reasons (`proj`), and stable facts like access patterns or environment layout (`ref`).
   - Delegate the drafting to the `nous-worker` subagent (Haiku) in one batch — it is mechanical compression work.
   - Present them as a list of one-line diffs and save only what the user approves. Be strict: a wrong memory is worse than a missing one, because it is injected as fact later. Do not save trivia, one-off command output, or anything already obvious from the repo.

7. **Adopt existing memories** (`needs` contains `adopt-existing-memories`) — these are memory files with no Nous metadata, usually from Claude Code's own auto-memory. Nous co-exists with it (its fields nest under `metadata.nous`), so do NOT rewrite or duplicate them. Report the count and offer to bring them under Nous management by re-saving them with a proper type + description.

8. **Optional config** — mention only what's relevant:
   - If the user develops plugins or tooling, `preturn.excludeProjects` keeps sessions run from inside those checkouts out of pre-turn recall (they are about the tooling, not the work). Example: `["claude-nous"]`.
   - If their index is large, `indexMaxBytes` / `indexArchiveAfterDays` control the hot/cold split.

9. Close with a short summary: what was created, what was skipped and why, and the one-liner that Nous now runs on its own — capture on every session, pre-turn recall on every prompt, and a background review that stages memory proposals for approval.

Re-running this is safe: it re-reads `--onboard-state` and only offers what is still missing.
