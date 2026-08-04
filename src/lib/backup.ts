import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { NousConfig } from "./config.js";
import type { MemoryDirEntry } from "./memory-dir.js";
import { stateDir } from "./selfbuild.js";
import { writeFileAtomic } from "./atomic.js";

// Backup to a user-chosen destination — a local folder, a synced OneDrive /
// Dropbox / iCloud path, an external drive.
//
// The memory store lives under ~/.claude, which nothing backs up by default: a
// reinstall, a profile reset, or a lost machine takes months of accumulated
// memory with it. Two layers are written so a restore never depends on the
// plugin still working: memories.json (restorable with nous_import) AND a plain
// copy of the .md files, which are readable with nothing but a text editor.

const BACKUP_PREFIX = "nous-";

export interface BackupReport {
  dest: string;
  memories: number;
  files: number;
  bytes: number;
  includedSessions: boolean;
  pruned: string[];
  skipped?: string; // set when the run was intentionally a no-op
}

// Expand ~ and %VAR% / $VAR so a config can name a synced folder portably —
// e.g. "%OneDrive%/Backups/nous" or "~/Dropbox/nous".
export function expandDest(dest: string): string {
  let d = (dest || "").trim();
  if (!d) return "";
  d = d.replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? "");
  d = d.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_, v) => process.env[v] ?? "");
  if (d.startsWith("~")) d = path.join(os.homedir(), d.slice(1).replace(/^[\\/]/, ""));
  return path.normalize(d);
}

function stamp(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function lastRunPath(): string {
  return path.join(stateDir(), "backup-last.json");
}

export function lastBackupAt(): number {
  try {
    return JSON.parse(fs.readFileSync(lastRunPath(), "utf8")).at ?? 0;
  } catch {
    return 0;
  }
}

function recordRun(now: number): void {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    writeFileAtomic(lastRunPath(), JSON.stringify({ at: now }));
  } catch {
    /* best effort */
  }
}

// Interval gate so an automatic backup doesn't rewrite a synced folder on every
// short session — which would churn OneDrive and burn upload bandwidth.
export function backupDue(config: NousConfig, now: number = Date.now()): boolean {
  if (!config.backup.enabled || !expandDest(config.backup.dest)) return false;
  const hours = config.backup.minIntervalHours;
  if (hours <= 0) return true;
  return now - lastBackupAt() >= hours * 3600 * 1000;
}

function copyMemoryFiles(src: string, dst: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(src);
  } catch {
    return { files, bytes };
  }
  fs.mkdirSync(dst, { recursive: true });
  for (const f of entries) {
    if (!f.endsWith(".md") && !f.endsWith(".json")) continue;
    const from = path.join(src, f);
    try {
      if (!fs.statSync(from).isFile()) continue;
      fs.copyFileSync(from, path.join(dst, f));
      files++;
      bytes += fs.statSync(from).size;
    } catch {
      /* skip unreadable file */
    }
  }
  return { files, bytes };
}

export interface BackupOptions {
  destOverride?: string;
  now?: number;
  // Writes memories.json; injected so the backup reuses the export tool rather
  // than reimplementing serialization.
  writeExport: (outputPath: string) => number;
  dbPath?: string;
  rulesPath?: string;
}

export function runBackup(
  memoryDirs: MemoryDirEntry[],
  config: NousConfig,
  opts: BackupOptions
): BackupReport {
  const now = opts.now ?? Date.now();
  const dest = expandDest(opts.destOverride || config.backup.dest);
  const report: BackupReport = {
    dest,
    memories: 0,
    files: 0,
    bytes: 0,
    includedSessions: false,
    pruned: [],
  };
  if (!dest) {
    // Never invent a location. Where backups land is the user's decision — a
    // guessed path could write their memory store somewhere they didn't intend
    // (a synced folder, a repo, a shared drive).
    report.skipped =
      "no destination — ask the user where to write backups, then pass --dest <path> or set backup.dest";
    return report;
  }

  const root = path.join(dest, BACKUP_PREFIX + stamp(now));
  fs.mkdirSync(root, { recursive: true });

  // Layer 1 — the portable, restorable export.
  try {
    report.memories = opts.writeExport(path.join(root, "memories.json"));
  } catch (e) {
    report.skipped = `export failed: ${(e as Error).message}`;
    return report;
  }

  // Layer 2 — raw .md copies, per project, readable without the plugin.
  for (const { projectHash, memoryDir } of memoryDirs) {
    const r = copyMemoryFiles(memoryDir, path.join(root, "files", projectHash));
    report.files += r.files;
    report.bytes += r.bytes;
  }

  if (opts.rulesPath && fs.existsSync(opts.rulesPath)) {
    try {
      fs.copyFileSync(opts.rulesPath, path.join(root, "RULES.md"));
      report.files++;
    } catch {
      /* best effort */
    }
  }

  // The cold-tier DB is opt-in: it reaches tens of MB and grows every session,
  // so copying it into a synced folder on a schedule is a real bandwidth cost.
  if (config.backup.includeSessions && opts.dbPath && fs.existsSync(opts.dbPath)) {
    try {
      fs.copyFileSync(opts.dbPath, path.join(root, "nous.db"));
      report.bytes += fs.statSync(opts.dbPath).size;
      report.files++;
      report.includedSessions = true;
    } catch {
      /* best effort — memories still backed up */
    }
  }

  // Prune oldest, keeping the newest `keep`. Names are timestamp-sortable.
  if (config.backup.keep > 0) {
    try {
      const existing = fs
        .readdirSync(dest, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith(BACKUP_PREFIX))
        .map((d) => d.name)
        .sort();
      const excess = existing.slice(0, Math.max(0, existing.length - config.backup.keep));
      for (const name of excess) {
        fs.rmSync(path.join(dest, name), { recursive: true, force: true });
        report.pruned.push(name);
      }
    } catch {
      /* pruning is best-effort — never fail a good backup over cleanup */
    }
  }

  recordRun(now);
  return report;
}

export function formatBackup(r: BackupReport): string {
  if (r.skipped) return `Nous backup skipped: ${r.skipped}`;
  const mb = (r.bytes / 1024 / 1024).toFixed(2);
  const bits = [
    `Nous backup -> ${r.dest}`,
    `  memories.json: ${r.memories} memories`,
    `  raw files: ${r.files} (${mb} MB)${r.includedSessions ? " incl. nous.db" : ""}`,
  ];
  if (r.pruned.length) bits.push(`  pruned ${r.pruned.length} old backup(s)`);
  return bits.join("\n");
}
