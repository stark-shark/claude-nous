---
description: Back up the memory store to a folder you choose (local, OneDrive, external drive) and set up automatic backups.
---

Back up Nous to a destination the user picks, and offer to make it automatic.

The store lives under `~/.claude`, which nothing backs up by default — a reinstall, a profile reset, or a lost machine takes months of accumulated memory with it. Note this is separate from `/nous:export`, which writes a single JSON file wherever you point it; this command manages a rotating, timestamped set of backups at a fixed destination.

1. Invoke the `nous` skill.

2. Work out the destination.
   - If the user named one, use it.
   - If `backup.dest` is already configured, use that and say so.
   - Otherwise ask. A synced folder is the useful answer, because it gets the store off the machine — on Windows, `%OneDrive%\Backups\nous`; on macOS, `~/Library/Mobile Documents/com~apple~CloudDocs/nous` or `~/Dropbox/nous`. An external drive or a plain local folder is fine if they prefer no cloud. `~`, `%VAR%` and `$VAR` are all expanded, so prefer the portable form (`%OneDrive%/...`) over a hardcoded absolute path.

3. Run it:
   `node "$CLAUDE_PLUGIN_ROOT/dist/index.js" --backup --dest "<path>"`
   Report what landed: memory count, file count, size, and anything pruned.

   Each run writes `<dest>/nous-YYYY-MM-DD_HHMMSS/` containing:
   - `memories.json` — the portable export, restorable with `nous_import`
   - `files/<project>/` — plain `.md` copies, readable with nothing but a text editor
   - `RULES.md`, and `nous.db` only when `backup.includeSessions` is on

   Two layers on purpose: the JSON restores cleanly, and the raw files survive even if the plugin is gone or the export format changes.

4. Offer to make it automatic. Write these to `~/.claude/nous/nous.config.jsonc` (create it if absent, and preserve any existing keys):
   ```jsonc
   {
     "backup": {
       "enabled": true,
       "dest": "%OneDrive%/Backups/nous",
       "onSessionEnd": true,
       "minIntervalHours": 12,
       "keep": 14,
       "includeSessions": false
     }
   }
   ```
   Once enabled, the SessionEnd hook runs a backup when `minIntervalHours` has elapsed. It is silent when nothing is owed, so it costs nothing on a short session.

5. Mention `includeSessions` only if it fits their situation. It adds `nous.db` — the cold tier, which reaches tens of MB and grows every session. Worth it on a local disk or external drive; think twice before putting it on a metered or bandwidth-limited sync.

6. To restore later: `nous_import` with the path to a backup's `memories.json`. It never overwrites existing files, so restoring into a populated store is additive.

Never write a backup into a git working tree the user might commit — memories can contain tokens and internal detail. If the destination they name looks like a repo, say so and suggest somewhere else.
