# Changelog

## 1.2.8

- **fix(cli):** `--dest` now recovers the full path even when the caller forgot to quote it. A filesystem path is the one CLI value a dropped shell quote silently corrupts: unquoted, the shell splits `C:\OneDrive - My Company\nous` into several argv tokens *before Node ever sees them*, and the plain argument reader used everywhere else takes only the first token — silently writing the backup to the wrong place with no error. `%OneDrive%` resolves to a space-containing path on real machines (`OneDrive - <Company>, Inc`), so this was not hypothetical. `--dest` now rejoins every token up to the next recognized flag, so it recovers the intended path whether or not the caller quoted it. `argVal`/`argValRest` extracted to `src/lib/cli-args.ts` so the rejoin logic is directly unit-testable rather than only reachable through full CLI dispatch.

## 1.2.7

Two queue-management bugs found by inspecting a real pending queue: 7 proposals for 3 memories, and no way to reject any of them.

- **fix(selfbuild):** staging now REPLACES a pending proposal for the same `(kind, target)` instead of appending another. `addProposal` pushed blindly, so the review's per-round condense proposal for a still-over-cap memory accrued one duplicate every round — observed as **7 proposals for 3 memories**, each staged from the unchanged original size (`22132`, `9576`, `11733`), and each announced as NEW. Growth was unbounded for as long as a memory stayed over cap or an apply kept failing. Newest wins, since a later proposal is the better-informed one, and the superseded id is dropped from the surfacing ledger so that can't grow either.
- **feat(maintain):** `nous_maintain action:"dismiss" id:"…"` rejects a staged proposal without applying it, for **any** kind (memory, skill, rules). There was previously no way to reject one at all — `scan`/`list`/`apply` only — so a superseded or wrong proposal was stuck in the queue permanently unless the user hand-edited `pending.json`.
- **feat(cli):** `--proposals` lists the queue and `--dismiss <id|all>` drains it, so the queue is manageable from a script, and from a session whose MCP server predates the build that added the tool action.

## 1.2.6

Memory stops asking permission; skills keep asking. Plus backups, because the store lives somewhere nothing backs up.

- **feat(review):** `review.approvalGate` now defaults **false**, and is wired into the background path for the first time — it was previously read only by the legacy nudge hook, so in default `mode:"background"` the setting did nothing and proposals were always staged. Memory writes (new memories and condenses) now apply immediately. The evidence for this: staged condense proposals sat unapplied while the memories they would fix kept overflowing their cap, and for several versions the staged payload could not even be applied. A gate whose failure mode is invisible isn't safety. Auto-applied writes still go through `nous_save`, so caps, notation, dedup and the security scan all still hold, and `nous_save` copies the previous version into `.backups/` first — every auto-applied write is reversible.
- **Skills remain gated** (`skills.approvalGate`, default true). Not caution-as-reflex: hermes-agent can write skills directly because it refuses to touch pinned, user-owned, hub-installed or bundled skills, and that ownership model is what makes direct writes safe. Nous reserves exactly two names and has no ownership tracking, so direct skill writes without that guard is the genuinely risky combination — a skill steers behavior every time it loads. The principle: match Hermes's frictionlessness where Nous has the same guardrails (backups, caps, validation), keep the gate where Nous lacks one Hermes relies on.
- **feat(backup):** new `/nous:backup` command and `backup.*` config. The store lives under `~/.claude`, which nothing backs up by default, so a reinstall, a profile reset, or a lost machine takes months of accumulated memory with it. Destinations support `~`, `%VAR%` and `$VAR`, so a synced folder is portable (`"%OneDrive%/Backups/nous"`). Each run writes a timestamped folder with **two deliberately redundant layers**: `memories.json` (restorable via `nous_import`) and plain `.md` copies including `MEMORY.md`/`MEMORY_ARCHIVE.md`, readable with nothing but a text editor — so a restore never depends on the plugin still working or the export format being stable. `RULES.md` is always included; `nous.db` only when `includeSessions` is on, since it reaches tens of MB and grows every session.
- **feat(backup):** automatic backups from the SessionEnd hook, gated by `minIntervalHours` (default 12) so a short session doesn't rewrite a synced folder and burn upload bandwidth. Runs *before* summarization, so a slow summarizer can't cost you the backup. Retention keeps the newest `keep` (default 14); pruning failures never fail an otherwise-good backup. A missing destination is reported rather than silently guessed — a silent failure defeats the point of a backup.
- **refactor:** memory-proposal apply logic extracted so `nous_maintain action:"apply"` and the auto-apply path are the same code, and can't drift.

Deliberately not built: an MCP-resource layer to browse memories by `@`-mention. Memories are already plain `.md` files with a readable index, `/nous:find`, and `nous_load` — a resource layer would be a nicer front door to things already reachable. For a plugin, Claude Code *is* the UI.

## 1.2.5

Routing correction and an applicability bug, both found reviewing 1.2.4 before installing it.

- **fix(review):** a CROSS-TASK preference about how Claude communicates — output length, verbosity, tone, formatting, amount of preamble — must NOT become a skill. A skill loads only for its own class of task, so a global rule placed there applies inconsistently and is absent exactly when it is needed. These now route to the always-loaded **profile** (`type:"usr" name:"user"`), with the current profile body supplied to the reviewer so an update MERGES instead of clobbering the rest of it. A preference specific to one repo is flagged in `note` with a recommendation to put it in that project's `CLAUDE.md`, rather than being encoded as a global rule. Skills keep what they are actually for: how to carry out a class of task — workflow, step order, pitfalls, commands.
- **fix(stage):** memory proposals from the background review were staged with a RAW body string, but `nous_maintain apply` JSON-parses the payload into a `nous_save` spec — so **every** review-proposed memory failed at apply time with "payload is not valid JSON" and could only be discarded. Staging now builds the spec from `name`/`type`/`description`, passes an already-valid JSON payload through untouched (the condense path), and rejects with a reason anything that could not be applied. Latent since the background review was introduced; only unhit because the condense path built its JSON by hand.

## 1.2.4

Closes the self-building half of procedural memory. `nous_skill` could already author, validate, version and roll back skills — but **nothing ever decided to author one**. The background review emitted only `kind:"memory"`, so skills happened solely when the user asked, and `~/.claude/skills` stayed empty in practice. Design informed by reading Nous Research's `hermes-agent` (`agent/background_review.py`).

- **feat(review):** the background review now proposes SKILLS as well as memories, in the **same** Haiku call — no extra LLM cost. It receives the list of already-authored skills so it can PATCH an existing one rather than adding a narrow new entry per session.
- **Signal-based, not frequency-based.** Waiting for a workflow to recur means the second occurrence goes wrong exactly like the first. A proposal fires when: the user corrected style/tone/format/verbosity/approach (frustration is a first-class skill signal, not merely a memory one), the user corrected the order of steps, a non-trivial technique or debugging path emerged, or an existing skill proved wrong. This mirrors hermes-agent, which has no repeat counter anywhere.
- **Memory vs skill split made explicit:** memory records who the user is and the current state; a skill records how to do a CLASS of task for this user. A style correction belongs in the skill that governs the task, or the next session repeats it.
- **Class-level naming enforced in the prompt:** never a ticket number, error string, file name, or `fix-x-today` artifact. If a name only makes sense for one session it is wrong — patch instead.
- **Guardrails against self-inflicted constraints** (the half that matters as much as the signals): never skill-ify environment failures, negative claims about tools ("X is broken" gets cited as a refusal months after the fix), errors that resolved on retry, one-off task narratives, or approaches that never actually worked.
- **fix(stage):** `--stage-proposals` accepted `kind:"skill"` but staged it unapplicably — bare name as the target and `sha("")` as the drift guard, so `applyProposal` would reject it at apply time. Skill proposals now resolve the real `SKILL.md` path, hash the CURRENT file content, and are validated (frontmatter + kebab-case + reserved names) at STAGING time, so a malformed proposal is rejected with a reason instead of sitting in the queue forever.
- **feat(cli):** `--skill-index` returns authored skills with descriptions as JSON.
- **rules:** `RULES.default.md` gains the correction-is-a-skill-signal rule, class-level naming, and the do-not-capture list.

Divergence from hermes-agent, deliberately: Hermes writes skills straight to the store from its review fork. Nous keeps its **approval gate** — proposals are staged and surfaced, never auto-written. A skill steers behavior every time it loads, so it warrants a human yes.

Not yet implemented (follow-ups): support files (`references/`, `templates/`, `scripts/`) under a skill — `nous_skill` writes only `SKILL.md` today; skill ownership/protection tracking (Hermes refuses to edit user-authored, pinned, or hub-installed skills); and curator-scale overlap consolidation.

## 1.2.3

Fixes from operating Nous on a real 390-memory / 72-session store. Every fix here is LLM-free at runtime except the summarizer change, which is explicitly designed to leave the common case at today's cost.

**Fixes**

- **fix(curate):** no `usr`-type memory is auto-archived, not just the file at `userMemory.filename`. The exemption was filename-only, so a real profile saved as `user_profile.md` — it missed the reserved `user`/`profile` name, so it never got the canonical filename — was archived out of the index and silently stopped being injected. The failure is self-reinforcing: an archived profile is never loaded, so its access count stays 0, so it stays archived.
- **fix(save):** warn when a `usr`-type memory is named profile-ish (`user-profile`, `my profile`) but misses the exact reserved name. It saves as an ordinary project memory that is never injected at session start, and previously nothing signalled that.
- **fix(index):** enforce a BYTE budget (`indexMaxBytes`, default 12000) alongside the entry count. A 243-entry index sat legally under `indexMaxLines: 400` yet still exceeded the injection budget and was silently truncated at load, hiding most of the index with no signal. Overflow rotates into `MEMORY_ARCHIVE.md` (coldest-first — see the next entry); when the index's own prose is over budget, `nous_save` warns rather than deleting the user's headings. `indexMaxEntryChars` (default 200) clips over-long descriptions, which are what push an index over budget (409-char lines observed).
- **feat(index):** `MEMORY_ARCHIVE.md` becomes a real cold tier beside `MEMORY.md`, driven by access data instead of line position. All rotation triggers now select **coldest-first** (lowest access count, then least recently updated); previously the *topmost* line was evicted, which reflects insertion order — so a heavily-used memory written months ago was evicted ahead of an untouched one added yesterday. New `indexArchiveAfterDays` (90) moves entries untouched past that age to the cold tier even when the index is within budget, so the injected index reflects current work; `indexArchiveMinAccess` (3) spares anything still being loaded regardless of age. Each archived line records the data that justified it (`<!-- rotated: …; used: N; updated: … -->`). The entry being written is never rotated, and a dangling line whose memory file is gone sorts coldest so it goes first. Index lines themselves stay metadata-free — `MEMORY.md` is injected every session, so the access data is read from each memory's frontmatter on demand (a few small file reads, zero tokens) and recorded only in the archive, where bytes are free.
- **fix(curate):** archiving a memory MOVED its index pointer to `MEMORY_ARCHIVE.md` instead of deleting the line. Previously the line was removed outright, so an archived memory lost its pointer entirely and the only way back was remembering it existed.
- **fix(preturn):** loose (OR) fallback required only a ONE-term match, which surfaced unrelated sessions as "loose match" reminders. Loose hits must now cover `preturn.minTermCoverage` of the prompt's salient terms (default 0.5, floored at 2 and **capped at 4** — a pure fraction would demand 6 matches on a 12-term prompt, which no real session clears, silently killing recall on long prompts). The fallback stays ON: strict AND over ~12 terms misses whenever one content word is absent, so strict-only would leave pre-turn recall almost always empty.
- **fix(summarize):** long sessions were summarized from the TAIL only — `buildTranscript` kept the last `maxTranscriptChars`, so a 1365-turn session's summary described its final few turns and nothing else, and feeding a hard truncation to the summarizer is what produced unparseable replies. Sessions are now split into whole-turn chunks covering the full arc, mapped to compact prose per chunk, then reduced to the structured summary. **Cost:** a session that fits one chunk still takes exactly one Haiku call (unchanged); fan-out only occurs when there is genuinely more session than one chunk and is hard-capped by `capture.maxSummaryChunks` (default 6), sampling chunks evenly with both endpoints kept. Token burn is bounded by config, not session length.
- **perf(summarize):** `capture.maxTranscriptChars` raised 60000 → 120000 (~30k tokens, still a small fraction of Haiku's context). The old value was conservative enough that even a mid-size 217-turn session split into 4 chunks, paying per-call overhead plus a reduce step for no reason. Measured at the new default: 21 turns → 1 chunk, 217 → 2, 1196/1365 → 6 (the cap). Fewer, larger calls over the same transcript.
- **fix(summarize):** `capture.parseRetries` (default 1) retries a non-parsing summarizer reply before writing the `[summarization failed]` placeholder. One malformed response used to mark a session permanently failed.
- **fix(selfbuild):** staged proposals were announced ONLY in the SessionStart block, so anything the background review staged mid-session stayed invisible until the next session — a staged condense could sit unapplied indefinitely while the over-cap memory it would fix kept growing. New proposals are now surfaced once via the existing `UserPromptSubmit` hook (no extra process spawn, two small JSON reads, silent when nothing is new).
- **fix(selfbuild):** the pending block named the wrong tool. A `memory` proposal is applied with `nous_maintain action:"apply"`, not `nous_rules`/`nous_skill`; each line now names the tool that actually applies that kind.

**Onboarding**

- **feat(init):** new `/nous:init` command. Installing Nous after months of Claude Code use left an EMPTY memory system beside a large conversation history — no user profile (so the always-injected slot stayed empty), no memories, no `$` entity shortcodes, and an unindexed cold tier — and nothing told the user any of that. `/nous:import` only ever covered the cold-tier half. `init` walks the whole setup, drafting the profile and seed memories *from evidence in the user's own history* rather than inventing them, with every write approval-gated. Safe to re-run: it only offers what is still missing.
- **feat(cli):** `--onboard-state` reports what an install still needs as JSON (`profile`, `cold-tier-index`, `cold-tier-summaries`, `seed-memories`, `registry`, `adopt-existing-memories`). LLM-free, and deliberately read-only — it does not create the memory dir it inspects. `adopt-existing-memories` detects memory files carrying no Nous metadata (typically Claude Code's own auto-memory, which Nous co-exists with) so they are adopted rather than duplicated.
- **feat(session-start):** a one-line FIRST RUN notice naming what is missing and pointing at `/nous:init`, shown only while the store is actually empty so it disappears on its own and never nags an established install.

**Found by an adversarial review of the above (all fixed here)**

- **fix(index):** a duplicated link in the index (corruption, or a lost race between concurrent writes) was un-rotatable forever — rotation candidates were keyed by filename, so only the last-seen line could ever be evicted. Every line pointing at a rotated filename now moves together.
- **perf(index):** a save that is within budget did up to ~400 synchronous frontmatter reads at 200 indexed entries — the age sweep ran on every write, and the byte-budget queue was built eagerly before checking whether the index was even over budget. Age tiering moved to the curation scan (which already reads each memory once per session), the byte queue is built only when actually over budget, and reads are memoized within a call. A within-budget save now does **zero** frontmatter reads.
- **fix(summarize):** `maxSummaryChunks: 1` divided by zero in the even-sampling index math (`max - 1`), yielding a NaN index and a single `undefined` chunk — reachable via `--summarize-prompt <sid> --chunk 0`, which would have sent the summarizer the literal string `"undefined"`. Now falls back to the tail chunk.
- **perf(preturn):** `m.content` was added to the SELECT for both the strict and loose queries, loading up to 60 full message rows on every prompt — synchronously, via `node:sqlite`, for data only the loose-fallback coverage filter reads. `messages.content` is uncapped at insert, so one pasted file could be hundreds of KB. Content is now fetched only on the fallback path and truncated to 4000 chars in SQL.
- **fix(index):** a line restored from the archive with its `<!-- rotated: … -->` stamp still attached stacked a second stamp on the next rotation, and `ENTRY_REGEX`'s greedy description group read the stamps as description text. Existing stamps are now stripped before a new one is written.
- **docs(selfbuild):** the surfaced ledger is global per-user, so two concurrent sessions can both announce the same proposal. Documented as a benign, self-correcting duplicate notice (`pending.json` is never touched, so nothing is lost) rather than papered over.

**Config**

- New: `indexMaxBytes`, `indexMaxEntryChars`, `indexArchiveAfterDays`, `indexArchiveMinAccess`, `preturn.minTermCoverage`, `preturn.excludeProjects`, `capture.maxSummaryChunks`, `capture.parseRetries`.
- `preturn.excludeProjects` (default `[]`) keeps sessions run from inside a plugin/tooling checkout out of pre-turn recall — they are *about* the tooling, not your work, and they crowd out real hits. They stay searchable via `nous_search`.

## 1.2.1

- **feat(preturn):** `preturn.looseFallback` (default true) — set `false` to suppress OR-fallback "loose match" reminders and inject only strict all-terms matches. Single-term prompts now run as a strict query instead of always being marked loose.
- **polish(commands):** command files renamed to drop the redundant `nous-` prefix. Claude Code namespaces plugin commands as `/<plugin>:<file>`, so `/nous:nous-help` becomes `/nous:help` (same for status/find/remember/forget/rules/skill/import/export). Docs updated.

## 1.2.0

Bug/gap fixes and Hermes-inspired features from a comparative audit against hermes-agent's memory subsystem.

**Fixes**

- **fix(import):** `nous_import` now preserves full lifecycle metadata (`created`/`updated`/`accessCount`/`links`/`state`), writes the CURRENT header format (previously reconstructed the legacy `T:/D:` header and dropped metadata), security-scans content, dedups by content hash, updates MEMORY.md, routes the user profile to the global dir, and honors a new `project` filter. Unsafe filenames are rejected.
- **fix(retention):** the `retention.*` config was defined but entirely unimplemented — `nous.db` grew unboundedly. Now implemented: interval-gated `VACUUM` (SessionEnd, `--retention`) and optional pruning that reduces old, already-summarized sessions to one searchable summary(+keywords) row. Unsummarized sessions are never pruned. Prune remains OFF by default.
- **fix(indexer):** per-turn indexing read the whole transcript twice per turn (O(session²) over a long session). Now reads only bytes appended since `last_offset`, and the Stop hook takes its review-cadence turn count from the indexer's `turns=` output instead of re-parsing the transcript.
- **fix(config):** removed dead keys (`review.rulesInterval`, `maintain.*`); wired previously-ignored `ladder.bookend` and `userMemory.alwaysLoad`.
- **fix(io):** all memory/state file writes are atomic (temp + rename) — MCP server, Stop-hook indexer, and detached review worker can no longer tear each other's writes.
- **polish(rename):** internals renamed Recall→Nous (`NousConfig` with `RecallConfig` alias, `NOUS_NOTATION.md` cheatsheet with automatic rename of an existing `RECALL_NOTATION.md`, spec file, docs, test fixtures). Legacy read-compat (`metadata.recall.*`, `~/.claude/recall` migration) unchanged.

**Features**

- **feat(preturn):** pre-turn recall injection — on every user prompt, an LLM-free FTS+RRF pass over past sessions injects up to `preturn.maxSessions` one-line reminders with session citations. Converts episodic recall from pull-only ("remembers if it thinks to search") to push ("reminded by default"). New `preturn.*` config; UserPromptSubmit hook consolidated into `user-prompt.mjs`.
- **feat(search):** hot-tier `nous_search` is now ranked retrieval (was: unranked substring scan) — query-term relevance (name > description > body) fused via RRF with recency and `accessCount`; archived memories demoted, not hidden; mtime-cached file reads.
- **feat(summarize):** the session summarizer also emits 5-10 semantic keywords (synonyms/topics not verbatim in the transcript), stored in `sessions.keywords` and FTS-indexed via a hidden `meta` row — paraphrase queries now hit. Summaries themselves became searchable as a side effect.
- **feat(save):** Hermes-style anti-thrash — after 3 over-cap failures on the same memory in one session, the error becomes terminal guidance instead of a retry loop. `batch` saves are all-or-nothing (every spec validated before anything is written). Near-duplicate detection (token-overlap Jaccard ≥0.7) warns on save. Overwriting a file that no longer parses as a Nous memory warns and backs up first (external-drift guard).
- **feat(boot):** SessionStart hook consolidated from ~5 node spawns to one `--boot` CLI call.

## 1.1.5

- **fix(parser):** accept long-form `type:` aliases (`project`→`proj`, `feedback`→`fb`, `reference`→`ref`, `user`→`usr`), case/whitespace-tolerant. Claude Code's native auto-memory writes long-form types; previously such co-owned memory files silently failed to parse and went **invisible** to Nous (didn't load, didn't index, broke links pointing at them). Now they canonicalize on read.

## 1.1.4

- **polish(maintain):** `nous_maintain scan` appends the filename to entries whose memory name collides (e.g. two memories sharing a `humanName`), so duplicates are distinguishable at a glance.

## 1.1.3

- **fix(save/maintain):** `nous_save` accepts an exact `file` override, and `nous_maintain apply` passes the condense proposal's source filename through it. Previously apply re-derived the filename from the memory name, so condensing a memory whose stored filename doesn't match derivation — or that shares a `humanName` with another memory — could write to the **wrong file** (clobbering a different memory, leaving the over-cap one untouched). The filename-collision guard still blocks overwriting a differently-named memory's file.

## 1.1.2

- **fix(save):** `nous_save` now backs up the prior memory body to `<memoryDir>/.backups/` before any overwrite (rotated). Previously overwrites — especially an autonomous condense via `nous_maintain apply` — were a silent, irreversible loss of hand-written content, the exact anti-guardrail the design exists to prevent.

## 1.1.1

- **fix(maintain):** the background auto-condense only stages a condensed memory if the result actually **fits the cap** (with one stricter retry). Previously it staged any size reduction, so a condense that was still over-cap produced a proposal `nous_maintain apply` couldn't apply (nous_save rejects over-cap).

## 1.1.0

Size-triggered self-maintenance + fixes from live v1 testing.

- **`nous_maintain` + auto-condense** — the background review now detects over/near-cap memories, condenses them via headless Haiku, and stages approval-gated `nous_maintain apply` proposals (never silent rewrites). New `nous_maintain` tool (`scan`/`list`/`apply`), `src/lib/maintain.ts`, and `--over-cap` CLI.
- **fix(summarize):** `writeSummary` validates the session id — an unknown/truncated id now writes nothing (no stray daily digest) instead of reporting a false success.
- **fix(daily):** digest idempotence keys on the full session id, not the 8-char short id (prefix-collision safe).
- **fix(skill):** `nous_skill` create/apply ensure the skills root exists before path-hardening — previously refused with ENOENT on a machine that had never created a personal skill.

## 1.0.0

**Rename Recall → Nous** and a full total-recall revamp (Hermes-audited against the real NousResearch/hermes-agent engine).

- **Renamed** the whole plugin: package `nous-mcp`, MCP server `nous`, tools `nous_*`, commands `/nous-*`, agent `nous-worker`, skill `nous`, data dir `~/.claude/nous`, config `nous.config.jsonc`, header key `metadata.nous.*`. Legacy `metadata.recall.*` + `T:`/`D:` headers still parse. **Non-destructive auto-migration** copies memory/state/config from `~/.claude/recall` on first run.
- **Cold tier on SQLite (`node:sqlite`, zero new deps)** — every session captured into a local FTS5 index. Standalone FTS5 (not external-content), two-tier migration (column reconcile + version gate), FTS5 capability probe + corrupt-FTS rebuild, WAL with network-FS fallback. Node ≥22.5 for the DB; brute-scan fallback otherwise.
- **Recall ladder** — `nous_search scope:"sessions"` runs BM25 + recency reciprocal-rank-fusion, hides subagent/tool sources and demotes cron, and returns the top hit's **goal + resolution bookends** and an anchored window in one call. Scroll/read more via `session_id`/`around`/`full`. FTS query sanitizer auto-quotes dotted/hyphenated identifiers. Answers cite session + date; low-confidence hits suggest Haiku query expansion.
- **Capture pipeline** — `Stop` hook incrementally indexes each turn (LLM-free); `SessionEnd` summarizes via headless Haiku into the DB + per-date **daily digests** (`memory/days/*.md`, today+yesterday injected at session start). Summarizer snaps to turn boundaries and writes a placeholder on failure.
- **Secret redaction at capture** (`redact.ts`) — keys/tokens/JWT/PEM/assignments/connection-strings stripped before anything reaches FTS or injection; stable salted markers preserve dedup. No blind entropy matching (keeps git SHAs/paths).
- **Background review** — a detached Haiku pass every N turns **stages** memory/skill proposals to a pending queue (approval gate preserved); surfaced at next session start. Durable turn counter (JSONL-derived). Legacy in-context `nudge` mode still available.
- **Self-building** — `nous_rules` (editable RULES.md) and `nous_skill` (author procedural skills to `~/.claude/skills`). Both approval-gated with propose→apply→rollback, drift guard, path/symlink hardening, frontmatter validation, and versioned backups (rotation that actually deletes). Core `nous` skill is read-only.
- **Self-maintaining memory** — `nous_save` batch mode (add+replace+remove) for consolidation; low-risk upkeep auto-applies, content + user.md edits are staged for approval.
- **`nous_forget`** — right-to-forget purge across DB + FTS with a tombstone so re-indexing can't resurrect it.
- New commands: `/nous-find`, `/nous-status`, `/nous-remember`, `/nous-forget`, `/nous-rules`, `/nous-skill`, `/nous-import`, `/nous-export`. New config sections: `capture`, `ladder`, `daily`, `rules`, `skills`, `maintain`, `retention`, plus `review.mode`/`rulesInterval`.

## 0.7.0

Follow-ups to the v0.6 Hermes-style memory work.

- **Resurrection-on-access** — `nous_load` now revives a `stale`/`archived` memory back to `active`, and re-adds an archived one to `MEMORY.md`. Memories you actually use no longer stay buried by the curator.
- **`nous_check` lifecycle + caps reports** — new `lifecycle` check (active/stale/archived counts + names) and `caps` check (over-cap memories with usage, plus a ≥90% near-cap warning). Both included in `all`.
- **Global, user-scoped `user.md`** — the always-loaded profile now lives once at `~/.claude/recall/memory/` and is shared across every project, not per-project. `nous_save` of a `usr` "user"/"profile" routes there (and skips the project index); search/load/check see it via a `global` pseudo-project.
- **Active mid-session review ("nudge")** — a `UserPromptSubmit` hook counts user turns per project and, every `review.everyNTurns` (default 10), injects a `<NOUS_REVIEW>` prompt so the agent delegates a memory review to the Haiku `nous-worker`. Approval-gated by default (`review.approvalGate`) — it proposes a diff and waits for confirmation before writing.
- **Scoped auto-scan** — the SessionStart curation scan now mutates only the **current project**, never other projects' memories silently. The always-loaded `user.md` is exempt from lifecycle archiving.

## 0.6.0

Hermes-style memory mechanisms, layered on Nous's compression notation.

- **Hard caps + overflow-consolidate loop** — per-type character caps on the memory body (`caps.*`). A `nous_save` over the cap returns a `Cap exceeded` error and writes nothing; the model must consolidate, split, or remove and retry in the same turn. No auto-truncation. Successful saves report usage (`[MEMORY[proj] 67% — 1474/2200]`).
- **Always-loaded, capped `user.md`** — a `usr`-type memory named `user`/`profile` is injected into context at session start (the Hermes USER.md), with its own tight cap.
- **Cold tier** — `nous_search` gains `scope:"sessions"`, a dependency-free full-text search over Claude Code's own session transcripts (`~/.claude/projects/<hash>/*.jsonl`).
- **Auto-curation scan** — on SessionStart, low-risk lifecycle transitions (`active → stale → archived`) are applied automatically; over-cap and duplicate memories are escalated in a scan report. Archived memories leave `MEMORY.md` but remain searchable.
- **Memory lifecycle state** — `active | stale | archived`, stored under `metadata.recall.state` (absent = active).
- **Injection defense** — content is scanned on write (invisible/control/bidi unicode hard-rejected; role-impersonation and override phrasing warn) and delimiter-fenced on load, since memories are injected into the system prompt.
- New config sections: `caps`, `security`, `scan`, `review`, `userMemory`. See `nous.config.reference.md`. Every piece can be disabled.
