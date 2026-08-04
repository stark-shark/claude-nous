import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { parseHeader } from "./parser.js";

export const ARCHIVE_FILENAME = "MEMORY_ARCHIVE.md";

// Access data for one indexed memory, read from its own frontmatter. The index
// line itself deliberately carries no metadata — MEMORY.md is injected at every
// session start, so every byte spent there is a byte of context, and the same
// facts already live in the memory file. Overflow decisions read them on demand
// (a handful of small file reads, zero tokens) and record them in the ARCHIVE,
// which is never injected and where bytes are free.
export interface EntryMeta {
  filename: string;
  accessCount: number;
  updated: string; // ISO date, "" when unknown
  ageDays: number | null; // null when `updated` is missing/unparseable
}

export function readEntryMeta(
  memoryDir: string,
  filename: string,
  now: number = Date.now()
): EntryMeta {
  const empty: EntryMeta = { filename, accessCount: 0, updated: "", ageDays: null };
  let header: ReturnType<typeof parseHeader>;
  try {
    header = parseHeader(fs.readFileSync(path.join(memoryDir, filename), "utf-8"));
  } catch {
    return empty; // a dangling index line sorts as coldest — it should rotate first
  }
  if (!header) return empty;
  const updated = header.updated ?? "";
  const t = updated ? new Date(updated).getTime() : NaN;
  return {
    filename,
    accessCount: header.accessCount ?? 0,
    updated,
    ageDays: Number.isNaN(t) ? null : (now - t) / (24 * 60 * 60 * 1000),
  };
}

// Coldest-first ordering: least-used, then least-recently-updated. Rotating by
// line POSITION (the previous behavior) only approximated this — position
// reflects insertion order, so a heavily-used memory written long ago was
// evicted ahead of an untouched one added yesterday.
export function coldestFirst(metas: EntryMeta[]): EntryMeta[] {
  return [...metas].sort((a, b) => {
    if (a.accessCount !== b.accessCount) return a.accessCount - b.accessCount;
    const aAge = a.ageDays ?? Number.POSITIVE_INFINITY;
    const bAge = b.ageDays ?? Number.POSITIVE_INFINITY;
    return bAge - aAge; // older (larger age) first
  });
}

const META_SUFFIX_REGEX = /\s*<!--\s*(?:rotated|backfilled)[^>]*-->\s*$/;

// Drop an existing rotation stamp before writing a new one. A line restored from
// the archive with its comment still attached would otherwise accumulate a
// second stamp on the next rotation, and ENTRY_REGEX's greedy description group
// would read the stamps as part of the description.
export function stripMetaSuffix(line: string): string {
  return line.replace(META_SUFFIX_REGEX, "");
}

function metaSuffix(m: EntryMeta, reason: string): string {
  const last = m.updated || "unknown";
  return `  <!-- rotated: ${reason}; used: ${m.accessCount}; updated: ${last} -->`;
}

export interface IndexEntry {
  name: string;
  filename: string;
  description: string;
}

const ENTRY_REGEX = /^-\s+\[(.+?)\]\((.+?)\)\s*[—-]\s*(.+)$/;

export function readIndex(indexPath: string): IndexEntry[] {
  if (!fs.existsSync(indexPath)) return [];

  const content = fs.readFileSync(indexPath, "utf-8");
  const entries: IndexEntry[] = [];

  for (const line of content.split("\n")) {
    const match = line.trim().match(ENTRY_REGEX);
    if (match) {
      entries.push({
        name: match[1],
        filename: match[2],
        description: match[3].trim(),
      });
    }
  }

  return entries;
}

// Collapse runs of blank lines to a single blank and drop trailing blanks so
// padding never counts against the entry budget or accumulates from removals.
function collapseBlankRuns(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" && (out.length === 0 || out[out.length - 1].trim() === "")) {
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
  return out;
}

// Overflow entries are appended here instead of being deleted, so they stay
// searchable and can be restored by pasting the line back into the index.
function appendToArchive(archivePath: string, entryLines: string[]): void {
  let existing: string[];
  if (fs.existsSync(archivePath)) {
    existing = collapseBlankRuns(fs.readFileSync(archivePath, "utf-8").split("\n"));
  } else {
    existing = [
      "# Memory Index Archive",
      "",
      "The cold tier of the memory index. Entries land here when the index exceeds",
      "its budget (indexMaxLines / indexMaxBytes) or when a memory goes untouched",
      "past indexArchiveAfterDays — coldest first, by access count then age.",
      "",
      "This file is NOT injected at session start, so it costs no context. Memory",
      "files themselves are untouched and stay searchable via nous_search; move a",
      "line back into the index to re-surface it (drop the trailing HTML comment).",
      "",
    ];
  }

  // Dedupe: an entry re-archived after a restore replaces its old archive line
  for (const line of entryLines) {
    const m = line.trim().match(ENTRY_REGEX);
    if (m) {
      existing = existing.filter((l) => !l.includes(`(${m[2]})`));
    }
  }

  writeFileAtomic(archivePath, [...existing, ...entryLines].join("\n") + "\n");
}

export interface IndexBudget {
  maxBytes?: number;      // 0/undefined = unlimited
  maxEntryChars?: number; // 0/undefined = unlimited; caps a single description
  now?: number;           // injectable clock for tests
}

// Trim one description to the per-entry budget. Long one-liners are the main
// reason the index blows its byte budget, and truncating one entry is far less
// destructive than rotating a whole entry out of the index.
export function clipDescription(description: string, maxEntryChars?: number): string {
  const one = (description || "").replace(/\s+/g, " ").trim();
  if (!maxEntryChars || maxEntryChars <= 0 || one.length <= maxEntryChars) return one;
  return one.slice(0, Math.max(1, maxEntryChars - 1)).trimEnd() + "…";
}

export function upsertIndexEntry(
  indexPath: string,
  filename: string,
  name: string,
  description: string,
  maxEntries: number,
  budget: IndexBudget = {}
): { archived: number; bytes: number; overBudget: boolean } {
  let lines: string[] = [];

  if (fs.existsSync(indexPath)) {
    lines = fs.readFileSync(indexPath, "utf-8").split("\n");
  } else {
    lines = ["# Memory Index", ""];
  }

  const newEntry = `- [${name}](${filename}) — ${clipDescription(description, budget.maxEntryChars)}`;

  // Find and replace existing entry for this filename
  let found = false;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(`(${filename})`)) {
      lines[i] = newEntry;
      found = true;
      break;
    }
  }

  if (!found) {
    lines.push(newEntry);
  }

  lines = collapseBlankRuns(lines);

  const memoryDir = path.dirname(indexPath);
  const archivePath = path.join(memoryDir, ARCHIVE_FILENAME);
  const now = budget.now ?? Date.now();
  let archived = 0;

  // Indexed lines other than the one being written right now. The current entry
  // is never a rotation candidate: it is the most recently touched thing in the
  // index by definition.
  //
  // Returns EVERY matching line, not one per filename: a corrupted or
  // concurrently-written index can hold two lines pointing at the same file, and
  // keying by filename left the duplicate un-rotatable forever.
  const candidateLines = (): Array<{ i: number; file: string }> => {
    const out: Array<{ i: number; file: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].trim().match(ENTRY_REGEX);
      if (m && m[2] !== filename) out.push({ i, file: m[2] });
    }
    return out;
  };

  // Frontmatter reads are memoized for the life of this call: the count and byte
  // passes would otherwise re-read the same files, doubling the disk cost of a
  // single save.
  const metaCache = new Map<string, EntryMeta>();
  const metaFor = (file: string): EntryMeta => {
    let m = metaCache.get(file);
    if (!m) {
      m = readEntryMeta(memoryDir, file, now);
      metaCache.set(file, m);
    }
    return m;
  };

  const uniqueCandidates = (): EntryMeta[] => {
    const seen = new Set<string>();
    const out: EntryMeta[] = [];
    for (const { file } of candidateLines()) {
      if (seen.has(file)) continue;
      seen.add(file);
      out.push(metaFor(file));
    }
    return out;
  };

  // Move a specific set of entries to the cold tier, annotated with the access
  // data that justified it. All lines for a given filename go together.
  const archiveEntries = (metas: EntryMeta[], reason: string): void => {
    const targets = new Set(metas.map((m) => m.filename));
    const drop = candidateLines().filter((c) => targets.has(c.file));
    if (drop.length === 0) return;
    const dropIdx = new Set(drop.map((c) => c.i));
    const archivedLines = drop
      .sort((a, b) => a.i - b.i)
      .map((c) => stripMetaSuffix(lines[c.i]) + metaSuffix(metaFor(c.file), reason));
    lines = collapseBlankRuns(lines.filter((_, i) => !dropIdx.has(i)));
    archived += archivedLines.length;
    appendToArchive(archivePath, archivedLines);
  };

  const countEntries = (): number =>
    lines.reduce((n, l) => (ENTRY_REGEX.test(l.trim()) ? n + 1 : n), 0);

  // Enforce the budget by ENTRY count, not raw lines — headers, section titles,
  // and blanks are free. Coldest-first IS the right selection rule here.
  //
  // Age-based tiering deliberately does NOT live here: it would force a
  // frontmatter sweep of every indexed entry on every single save, while the
  // curation scan already reads each memory exactly once per session and is the
  // natural place for an age rule (see applyIndexAgeTiering / curate.ts).
  const overflow = countEntries() - maxEntries;
  if (overflow > 0) {
    archiveEntries(
      coldestFirst(uniqueCandidates()).slice(0, overflow),
      `over indexMaxLines (${maxEntries})`
    );
  }

  // Then enforce the BYTE budget — the constraint that actually decides whether
  // the index survives injection intact. Entry count can be comfortably legal
  // while the byte size is not, which is exactly how an index gets silently
  // truncated at load. Rotate oldest-by-position entries until it fits, keeping
  // the newest ones (most likely to matter) and never touching non-entry lines.
  const maxBytes = budget.maxBytes ?? 0;
  const sizeNow = (): number => Buffer.byteLength(lines.join("\n") + "\n", "utf8");
  // Only pay for the frontmatter sweep when the index is ACTUALLY over budget —
  // the common save is under it, and building the queue eagerly meant a full
  // sweep of every indexed entry on every write for nothing.
  if (maxBytes > 0 && sizeNow() > maxBytes) {
    // Coldest-first here too, one entry at a time until it fits.
    let queue = coldestFirst(uniqueCandidates());
    while (sizeNow() > maxBytes) {
      const next = queue.shift();
      if (!next) break; // only the current entry + prose left — nothing to remove
      archiveEntries([next], `over indexMaxBytes (${maxBytes})`);
      // Re-derive: line positions shifted after the removal.
      const live = new Set(candidateLines().map((c) => c.file));
      queue = queue.filter((m) => live.has(m.filename));
    }
  }

  const out = lines.join("\n") + "\n";
  const bytes = Buffer.byteLength(out, "utf8");
  writeFileAtomic(indexPath, out);
  // overBudget can still be true when the non-entry prose alone exceeds the
  // budget; the caller surfaces that rather than deleting the user's headings.
  return { archived, bytes, overBudget: maxBytes > 0 && bytes > maxBytes };
}

// Move one entry from the index to the cold tier, preserving the line. Used when
// the curation scan archives a memory: that previously DELETED the index line, so
// an archived memory lost its pointer entirely and the only way back was to
// remember it existed. Now it lands in MEMORY_ARCHIVE.md with the access data.
export function archiveIndexEntry(
  indexPath: string,
  filename: string,
  reason: string,
  now: number = Date.now()
): boolean {
  if (!fs.existsSync(indexPath)) return false;
  const lines = fs.readFileSync(indexPath, "utf-8").split("\n");
  const i = lines.findIndex((l) => {
    const m = l.trim().match(ENTRY_REGEX);
    return m !== null && m[2] === filename;
  });
  if (i === -1) return false;

  const memoryDir = path.dirname(indexPath);
  const meta = readEntryMeta(memoryDir, filename, now);
  appendToArchive(path.join(memoryDir, ARCHIVE_FILENAME), [lines[i] + metaSuffix(meta, reason)]);
  writeFileAtomic(
    indexPath,
    collapseBlankRuns(lines.filter((_, j) => j !== i)).join("\n") + "\n"
  );
  return true;
}

export function removeIndexEntry(
  indexPath: string,
  filename: string
): void {
  if (!fs.existsSync(indexPath)) return;

  const lines = fs.readFileSync(indexPath, "utf-8").split("\n");
  const filtered = collapseBlankRuns(
    lines.filter((line: string) => !line.includes(`(${filename})`))
  );
  writeFileAtomic(indexPath, filtered.join("\n") + "\n");
}
