---
description: Back up the memory store to a folder you choose (local, OneDrive, external drive) and set up automatic backups.
---

Back up Nous to a destination the user picks, and offer to make it automatic.

The store lives under `~/.claude`, which nothing backs up by default — a reinstall, a profile reset, or a lost machine takes months of accumulated memory with it. Note this is separate from `/nous:export`, which writes a single JSON file wherever you point it; this command manages a rotating, timestamped set of backups at a fixed destination.

1. Invoke the `nous` skill.

2. **The destination is the USER's choice. Never pick one for them.**
   - If they passed a path with the command (`/nous:backup D:\Backups\nous`), use exactly that.
   - Otherwise, if `backup.dest` is already configured, use it and say which path you're using, so they can redirect it.
   - Otherwise **ASK, and WAIT for their answer.** Do not choose a destination, do not default to one, and do not run the backup until they have named a path. This is their data and their disk — where it gets written is not your call.
   - Only if they ask for suggestions, offer examples: a synced folder gets the store off the machine (`%OneDrive%\Backups\nous` on Windows; `~/Dropbox/nous` or `~/Library/Mobile Documents/com~apple~CloudDocs/nous` on macOS), and an external drive or plain local folder is equally fine if they'd rather not use cloud sync. Present these as options to pick from, never as a decision you've made. Mention that `~`, `%VAR%` and `$VAR` are expanded, so a portable form like `%OneDrive%/...` survives a machine change better than a hardcoded absolute path.
   - Echo the resolved absolute path back before writing, so a typo or a wrong drive is caught before files land there.

3. Run it:
   `node "$CLAUDE_PLUGIN_ROOT/dist/index.js" --backup --dest "<path>"`
   Always quote `<path>` — but even if a quote is dropped somewhere, `--dest` rejoins every token up to the next flag, so a path containing spaces (a OneDrive folder shared with a company name, for instance) still resolves correctly rather than silently truncating.
   Report what landed: memory count, file count, size, and anything pruned.

   Each run writes `<dest>/nous-YYYY-MM-DD_HHMMSS/` containing:
   - `memories.json` — the portable export, restorable with `nous_import`
   - `files/<project>/` — plain `.md` copies, readable with nothing but a text editor
   - `RULES.md`, and `nous.db` only when `backup.includeSessions` is on

   Two layers on purpose: the JSON restores cleanly, and the raw files survive even if the plugin is gone or the export format changes.

4. Offer to make it automatic — and only write the config if they say yes. Enabling a recurring write to a folder (especially a synced one) is the user's decision, not a sensible default you apply on their behalf. Write these to `~/.claude/nous/nous.config.jsonc` (create it if absent, and preserve any existing keys), substituting the path THEY chose:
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
