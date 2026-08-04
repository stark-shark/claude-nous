# Nous Configuration Reference

## Settings

### maintainIndex
- **Type:** boolean
- **Default:** true
- **Description:** When true, nous_save updates MEMORY.md index after every write. Disable if you rely solely on nous_search and don't want the index file.

### indexFile
- **Type:** string
- **Default:** "MEMORY.md"
- **Description:** Name of the index file in each project's memory directory.

### indexMaxLines
- **Type:** number
- **Default:** 200
- **Description:** Maximum number of index ENTRIES (`- [name](file) — desc` lines). Headers, section titles, and blank lines are not counted. When exceeded, the oldest (topmost) entries are moved to `MEMORY_ARCHIVE.md` in the same directory — never deleted. Restore an entry by moving its line back to the index.

### indexMaxBytes
- **Type:** number
- **Default:** 12000 (0 = unlimited)
- **Description:** Maximum SIZE of the index file in bytes. The index is injected at session start, so bytes — not entry count — decide whether it survives injection intact. An index can sit comfortably under `indexMaxLines` and still exceed the injection budget, in which case it is silently truncated at load and most of it stops reaching the model with no signal at all. Overflow rotates the oldest entries into `MEMORY_ARCHIVE.md`, exactly like entry-count overflow. If the index's own non-entry prose (headings, notes) exceeds the budget, rotation cannot fix it and `nous_save` warns instead of deleting your headings.

### indexMaxEntryChars
- **Type:** number
- **Default:** 200 (0 = unlimited)
- **Description:** Maximum length of a single index entry's description; longer ones are truncated with an ellipsis. Over-long one-liners are the main thing that pushes an index over `indexMaxBytes`, and clipping one description is far less destructive than rotating a whole entry out of the index.

### indexArchiveAfterDays
- **Type:** number
- **Default:** 90 (0 = disabled)
- **Description:** Age-based index tiering. A memory untouched for longer than this — and whose access count is below `indexArchiveMinAccess` — has its index pointer moved to `MEMORY_ARCHIVE.md` even when the index is comfortably within budget, keeping the injected index a picture of **current** work. The memory file itself is NOT modified and its lifecycle state is unchanged; only the pointer moves. Age comes from the memory's own `metadata.nous.updated`; the index line carries no metadata, because `MEMORY.md` is injected every session and the facts already live in the memory file. Evaluated by the **curation scan** (SessionStart), not on every save — the scan already reads each memory exactly once, whereas doing it per-save would force a frontmatter sweep of the whole index on every write. `usr`-type memories are never index-tiered.

### indexArchiveMinAccess
- **Type:** number
- **Default:** 3
- **Description:** An entry loaded at least this many times is never age-tiered. Repeated use is the strongest signal a memory still matters regardless of when it was written — a reference loaded 31 times should not be archived for being a year old.

### Rotation order

The budget triggers (`indexMaxLines`, `indexMaxBytes`) select **coldest-first**: lowest access count, then least recently updated. Rotation was previously by line *position*, which only approximated recency — position reflects insertion order, so a heavily-used old memory was evicted ahead of an untouched one added yesterday. `indexArchiveAfterDays` instead archives *exactly* the entries that are past the age threshold, since "the coldest N" could evict a fresh entry that merely ranks cold.

Guarantees: the entry being written is never rotated (it is the most recently touched thing in the index by definition); a dangling index line whose memory file is gone sorts as coldest so it rotates out first; and every line pointing at a rotated filename is moved, so a duplicated link cannot survive rotation. A save that is within budget performs no frontmatter reads at all — the sweep is paid for only when a limit is actually exceeded.

Each archived line is annotated with the access data that justified it, e.g. `<!-- rotated: untouched > 90d; used: 0; updated: 2025-01-01 -->`. Drop that comment when moving a line back into the index; if you forget, a later rotation replaces the stamp rather than stacking a second one.

### registryFile
- **Type:** string
- **Default:** "REGISTRY.md"
- **Description:** Name of the entity registry file in each project's memory directory.

### notationEnforcement
- **Type:** "strict" | "warn" | "off"
- **Default:** "warn"
- **Values:**
  - `strict` — Rejects saves that don't pass Nous notation validation. Returns error with specific failures.
  - `warn` — Saves the memory but returns warnings about notation issues.
  - `off` — No validation. Raw passthrough.

### headerFields.dates
- **Type:** boolean
- **Default:** true
- **Description:** Auto-populate C: (created) and U: (updated) fields in memory headers on save.

### headerFields.accessCount
- **Type:** boolean
- **Default:** true
- **Description:** Increment A: (access count) field in memory headers on nous_load.

### headerFields.links
- **Type:** boolean
- **Default:** true
- **Description:** Maintain bidirectional L: (links) references. When memory A links to B, automatically add A to B's L: field.

### healthChecks.staleDays
- **Type:** number
- **Default:** 30
- **Description:** Number of days since U: (last updated) before a memory is flagged as stale by nous_check.

### healthChecks.staleMinAccess
- **Type:** number
- **Default:** 2
- **Description:** Memories with A: (access count) below this threshold AND older than staleDays are flagged as stale.

### healthChecks.compressionTolerancePct
- **Type:** number
- **Default:** 10
- **Description:** Allowed percentage above target compression ratio before nous_check flags a memory as verbose.

## Hermes-style mechanics (v0.6)

### caps
- **Type:** object — `{ fb, proj, ref, usr, user }`, each a number (characters; 0 = unlimited)
- **Default:** `{ fb: 1200, proj: 2200, ref: 2200, usr: 1375, user: 1375 }`
- **Description:** Hard cap on each memory's notation body. A `nous_save` over the cap returns a `Cap exceeded` error and writes **nothing** — the model must consolidate, split, or remove content and retry in the same turn. Nous never auto-truncates. Because the body is already compressed notation, a cap holds far more knowledge than the same cap of raw prose. `user` is the cap for the special `user.md` profile; the others are by memory type.

### security.scanOnWrite
- **Type:** boolean
- **Default:** true
- **Description:** Scan content before save. Invisible/control/bidi unicode is hard-rejected (see `rejectInvisible`); role-impersonation and instruction-override phrasing produce warnings but still save.

### security.scanOnLoad
- **Type:** boolean
- **Default:** true
- **Description:** On `nous_load`, scan the content and wrap it in `<<NOUS …>>` delimiter fences so a memory cannot impersonate system/agent framing (Hermes' "Brainworm" defense). A warning banner is prepended if the memory trips any rule.

### security.rejectInvisible
- **Type:** boolean
- **Default:** true
- **Description:** When true, a write containing invisible/control unicode is rejected outright. Set false to downgrade it to a warning.

### scan.enabled
- **Type:** boolean
- **Default:** true
- **Description:** Master switch for the auto-apply curation scan that runs on SessionStart (via the plugin hook → `node dist/index.js --scan`).

### scan.autoArchiveStale
- **Type:** boolean
- **Default:** true
- **Description:** When true, the scan writes lifecycle transitions automatically: `active → stale` (older than `healthChecks.staleDays`, access below `staleMinAccess`) and `stale → archived` (older than `staleDays + archiveAfterStaleDays`). Archived memories are removed from MEMORY.md (leave hot context) but remain searchable. Over-cap and duplicate memories are escalated in the scan report, never auto-modified.

### scan.archiveAfterStaleDays
- **Type:** number
- **Default:** 30
- **Description:** Extra days past the stale threshold before a memory is archived.

### scan (scope)
The auto-apply scan only mutates the **current project** (the cwd the session was launched in) — it never silently changes other projects' memories. **Every `usr`-type memory is exempt from lifecycle archiving**, not just the one at `userMemory.filename`: the exemption used to be filename-only, which archived a real profile saved as `user_profile.md` (it missed the reserved `user`/`profile` name, so it never got the canonical filename). That failure is self-reinforcing — an archived profile leaves the index, so it is never loaded, so its access count stays 0, so it stays archived. Identity memory is durable by nature and is exempt by type.

### review.enabled
- **Type:** boolean
- **Default:** true
- **Description:** Master switch for the active mid-session review nudge (a `UserPromptSubmit` hook). When on, every `everyNTurns` user turns a `<NOUS_REVIEW>` block is injected so the agent delegates a memory review to the nous-worker subagent.

### review.everyNTurns
- **Type:** number
- **Default:** 10
- **Description:** Number of user turns between review nudges (per project). Hermes uses ~10.

### review.approvalGate
- **Type:** boolean
- **Default:** true
- **Description:** When true, the review proposes memories as one-line diffs and the user confirms before anything is written. Set false to let the review save directly (higher risk of recording a wrong fact — keep it on until you trust it).

### userMemory.filename
- **Type:** string
- **Default:** "user.md"
- **Description:** The reserved file a `usr`-type memory named `user` or `profile` is written to. This file is the always-loaded user profile, stored globally at `~/.claude/nous/memory/`.

### userMemory.alwaysLoad
- **Type:** boolean
- **Default:** true
- **Description:** When true, the SessionStart hook injects `user.md`'s body (fenced) into context at the start of every session — the Hermes USER.md behavior. The profile is scoped to the USER (global), shared across all projects.

## Pre-turn recall + capture (v1.2.3)

> Note: the `ladder`, `daily`, `rules`, `skills` and `retention` groups are not
> yet documented here — see `src/lib/config.ts`, which carries the rationale for
> every default inline.

### preturn.looseFallback
- **Type:** boolean
- **Default:** true
- **Description:** When the strict all-terms (AND) query finds nothing, retry with OR (any term). Kept on because strict AND over ~12 salient terms misses whenever a single content word is absent from history, which would leave pre-turn recall almost always empty. The noise this used to produce came from OR accepting a **one-term** match — that is bounded by `preturn.minTermCoverage` rather than by disabling the fallback.

### preturn.minTermCoverage
- **Type:** number (0..1)
- **Default:** 0.5 (0 = accept any OR match, the pre-v1.2.3 behavior)
- **Description:** Minimum fraction of the prompt's salient terms a loose hit must actually contain, floored at 2 terms and capped at 4. The cap matters: a pure fraction would demand 6 matches on a 12-term prompt, which no genuinely related session would clear, so long prompts would silently lose recall. Four distinct term matches is strong evidence of relevance at any prompt length.

### preturn.excludeProjects
- **Type:** string[]
- **Default:** [] (nothing excluded)
- **Description:** Case-insensitive substring patterns matched against a session's project hash. Matching sessions are never injected as pre-turn reminders, though they stay fully searchable via `nous_search`. Use it to keep sessions run from inside a plugin/tooling checkout out of recall: those sessions are *about* the tooling rather than about your work, and they crowd out real hits. Example: `["rpm-plugi", "claude-nous"]`.

### capture.maxTranscriptChars
- **Type:** number
- **Default:** 120000 (~30k tokens)
- **Description:** Cap on the summarizer input **per chunk**. Sessions larger than this are split into whole-turn chunks rather than truncated to the tail. Raised from 60000 in 1.2.3: the old value was so conservative relative to Haiku's context that even a mid-size 217-turn session split into 4 chunks, paying per-call overhead and a reduce step for no reason. Measured chunk counts at the new default: 21 turns → 1, 217 turns → 2, 1196/1365 turns → 6 (the `maxSummaryChunks` ceiling).

### capture.maxSummaryChunks
- **Type:** number
- **Default:** 6
- **Description:** Hard cap on summarizer fan-out for one session. A session that fits in a single chunk takes the single-call path, so the common case costs exactly one Haiku call — the same as before chunking existed. Longer sessions are mapped per chunk then reduced into one summary; when a session needs more chunks than this cap, chunks are sampled evenly (always keeping the first and last) so the summary still spans the whole session. Token burn is therefore bounded by config, not by session length.

### capture.parseRetries
- **Type:** number
- **Default:** 1
- **Description:** Extra attempts when the summarizer's reply doesn't parse as JSON, before falling back to the `[summarization failed]` placeholder. A single malformed response used to mark a session permanently failed.

## Auto-apply and backup (v1.2.6)

### review.approvalGate
- **Type:** boolean
- **Default:** false
- **Description:** Require user confirmation before the background review writes **memory**. Defaults OFF: a gate nobody acts on produces nothing — staged condense proposals sat unapplied while the memories they would fix kept overflowing their cap, and for several versions the staged payload could not even be applied. Memory is safe to write directly: it is inert text, it still passes `nous_save`'s cap/notation/security validation, and `nous_save` copies the previous version into `.backups/` first, so every auto-applied write is reversible. **This governs memory only** — skills keep their own gate (`skills.approvalGate`, default ON), because a skill steers behavior every time it loads and Nous has no ownership model to stop the agent overwriting a skill you wrote by hand. Set to `true` to review every memory write.

### backup.enabled
- **Type:** boolean
- **Default:** false
- **Description:** Master switch for backups. Requires `backup.dest`; with no destination the backup is a no-op that reports the missing setting rather than guessing a location.

### backup.dest
- **Type:** string
- **Default:** `""`
- **Description:** Where backups are written. `~`, `%VAR%`, and `$VAR` are expanded, so prefer the portable form over a hardcoded absolute path — for example `"%OneDrive%/Backups/nous"` on Windows, or `"~/Dropbox/nous"`. A synced folder is the useful choice because the store otherwise lives only under `~/.claude`, which nothing backs up by default. Avoid a git working tree: memories can contain tokens and internal detail.

### backup.onSessionEnd
- **Type:** boolean
- **Default:** true
- **Description:** Run a backup from the SessionEnd hook, subject to `minIntervalHours`. Runs before summarization so a slow summarizer can't cost you the backup.

### backup.minIntervalHours
- **Type:** number
- **Default:** 12 (0 = every session)
- **Description:** Minimum time between automatic backups. Stops a short session from rewriting a synced folder and burning upload bandwidth.

### backup.keep
- **Type:** number
- **Default:** 14 (0 = keep all)
- **Description:** Timestamped backups to retain; the oldest beyond this are removed. Names are timestamp-sortable (`nous-YYYY-MM-DD_HHMMSS`), and pruning never fails a good backup — cleanup errors are swallowed.

### backup.includeSessions
- **Type:** boolean
- **Default:** false
- **Description:** Also copy `nous.db`, the cold-tier session index. Opt-in because it reaches tens of MB and grows every session, so putting it on a scheduled sync is a real bandwidth cost. Memories, the profile, the index, and `RULES.md` are always included regardless.

### What a backup contains

Each run writes `<dest>/nous-YYYY-MM-DD_HHMMSS/` with two layers, deliberately redundant so a restore never depends on the plugin still working:

- `memories.json` — the portable export, restorable with `nous_import` (which never overwrites existing files, so restoring into a populated store is additive)
- `files/<project-hash>/` — plain `.md` copies including `MEMORY.md` and `MEMORY_ARCHIVE.md`, readable with nothing but a text editor
- `RULES.md`, plus `nous.db` when `includeSessions` is on
