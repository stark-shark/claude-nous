import * as fs from "node:fs";
import * as path from "node:path";
import type { MemoryType } from "../lib/symbols.js";
import type { NousConfig } from "../lib/config.js";
import { serializeHeader, parseHeader, stripHeader, type MemoryHeader } from "../lib/parser.js";
import { validateNotation } from "../lib/validator.js";
import { findDuplicate, findNearDuplicate } from "../lib/dedup.js";
import { loadRegistry, findUnknownEntities } from "../lib/registry.js";
import { upsertIndexEntry, ARCHIVE_FILENAME } from "../lib/index-manager.js";
import { ensureBidirectionalLinks } from "../lib/links.js";
import { ensureDecoderFile } from "../lib/decoder-file.js";
import { capFor, measureCap, usageLine, overflowError } from "../lib/caps.js";
import { scanContent } from "../lib/threat.js";
import { backupFile } from "../lib/selfbuild.js";
import { writeFileAtomic } from "../lib/atomic.js";

export interface SaveInput {
  name: string;
  type: MemoryType;
  description: string;
  content: string;
  links?: string[];
  project?: string;
  // Exact target filename override (basename only). Used when updating an
  // EXISTING memory whose stored filename may not match what name->filename
  // derivation would produce (e.g. legacy/duplicate-named files). Prevents a
  // rewrite from silently landing in a different/new file.
  file?: string;
}

export interface SaveResult {
  text: string;
  isError?: boolean;
  warnings: string[];
  filename: string;
}

export interface SaveOptions {
  // Validate everything (security, cap, notation, dup, collision) but write
  // nothing. Used by batch saves to guarantee all-or-nothing semantics.
  dryRun?: boolean;
}

// Anti-thrash (Hermes memory_tool #42405): after this many over-cap failures
// for the SAME memory within one server process (≈ one session), stop offering
// the consolidate-retry loop and tell the model to move on.
const MAX_OVERCAP_FAILURES = 3;
const overCapFailures = new Map<string, number>();

function nameToFilename(name: string, type: MemoryType): string {
  const prefix =
    type === "fb" ? "feedback" :
    type === "proj" ? "project" :
    type === "ref" ? "reference" :
    "user";

  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");

  return `${prefix}_${slug}.md`;
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

export function handleSave(
  input: SaveInput,
  memoryDir: string,
  config: NousConfig,
  opts: SaveOptions = {}
): SaveResult {
  const warnings: string[] = [];
  // Reserve the canonical user.md for the usr-type "user"/"profile" memory so it
  // gets the special always-loaded slot + its own cap.
  const slug = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  const isUserFile = input.type === "usr" && (slug === "user" || slug === "profile");
  // The reserved-name match is exact, which is a silent footgun: a usr memory
  // named "user-profile" / "my profile" becomes an ordinary project memory that
  // is NEVER injected at session start, with nothing to signal it. A real
  // profile sat unloaded this way. Say so at save time.
  if (input.type === "usr" && !isUserFile && /(^|_)(user|profile)(_|$)/.test(slug)) {
    warnings.push(
      `Named '${input.name}' — only the exact name 'user' or 'profile' routes to the ` +
        `always-loaded ${config.userMemory.filename} profile. This saved as an ordinary ` +
        `project memory and will NOT be injected at session start. Re-save as 'user' if ` +
        `you meant the canonical profile.`
    );
  }
  // Honor an exact filename override for updates (sanitized to a bare basename
  // ending in .md — no path separators / traversal), else derive from the name.
  const safeOverride =
    input.file && /^[A-Za-z0-9._-]+\.md$/.test(input.file) && !input.file.includes("..")
      ? input.file
      : undefined;
  const filename = isUserFile
    ? config.userMemory.filename
    : safeOverride ?? nameToFilename(input.name, input.type);
  // The user profile is scoped to the USER (global), not the project.
  const targetDir = isUserFile && config.userMemory.dir ? config.userMemory.dir : memoryDir;
  if (targetDir !== memoryDir) fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, filename);

  // Security: scan content before it touches disk / the system prompt.
  if (config.security.scanOnWrite) {
    const scan = scanContent(input.content);
    if (scan.hasHard && config.security.rejectInvisible) {
      return {
        text:
          `Rejected — content failed security scan:\n` +
          scan.threats
            .filter((t) => t.severity === "hard")
            .map((t) => `  ✖ ${t.detail}`)
            .join("\n") +
          `\n\nNothing was written. Remove the flagged characters and retry.`,
        isError: true,
        warnings: [],
        filename,
      };
    }
    for (const t of scan.threats.filter((t) => t.severity === "soft")) {
      warnings.push(`security: ${t.detail}`);
    }
  }

  // Hermes-style hard cap on the notation body — force consolidation, never auto-truncate.
  {
    const cap = capFor(input.type, filename, config);
    const usage = measureCap(input.content.length, cap);
    if (!usage.unlimited && usage.over > 0) {
      // Anti-thrash: repeated over-cap retries on the same memory burn the turn.
      // After MAX_OVERCAP_FAILURES, return terminal guidance instead of the
      // consolidate-retry loop.
      const failures = (overCapFailures.get(filePath) ?? 0) + 1;
      overCapFailures.set(filePath, failures);
      if (failures > MAX_OVERCAP_FAILURES) {
        return {
          text:
            `Cap exceeded for '${input.name}' — ${failures} failed attempts this session. STOP retrying this save. ` +
            `Save only the single most important new fact (well under ${usage.cap} chars), or defer with nous_maintain scan, and return to the user's task.`,
          isError: true,
          warnings: [],
          filename,
        };
      }
      let existingBody: string | null = null;
      if (fs.existsSync(filePath)) {
        try {
          existingBody = stripHeader(fs.readFileSync(filePath, "utf-8"));
        } catch {
          existingBody = null;
        }
      }
      return {
        text: overflowError(input.name, input.type, usage, existingBody),
        isError: true,
        warnings: [],
        filename,
      };
    }
  }

  // Validate notation
  if (config.notationEnforcement !== "off") {
    const validation = validateNotation(input.content, input.type);

    if (config.notationEnforcement === "strict" && !validation.valid) {
      return {
        text: `Notation validation failed:\n${validation.errors.join("\n")}\n\nCompress using the Nous symbol grammar before saving.`,
        isError: true,
        warnings: [],
        filename,
      };
    }

    if (!validation.valid) {
      warnings.push(...validation.errors.map((e) => `Error: ${e}`));
    }
    warnings.push(...validation.warnings);
  }

  // Check for duplicates
  const existingFiles = new Map<string, string>();
  for (const f of fs.readdirSync(memoryDir)) {
    if (f.endsWith(".md") && f !== "MEMORY.md" && f !== "REGISTRY.md" && f !== filename) {
      try {
        const content = fs.readFileSync(path.join(memoryDir, f), "utf-8");
        const body = stripHeader(content);
        existingFiles.set(f, body);
      } catch (err) {
        warnings.push(`Skipped unreadable file ${f}: ${(err as Error).message}`);
      }
    }
  }

  const duplicate = findDuplicate(input.content, existingFiles);
  if (duplicate) {
    return {
      text: `Duplicate of '${duplicate}' — update the existing memory instead.`,
      isError: true,
      warnings: [],
      filename,
    };
  }

  // Near-duplicate (token overlap): same fact reworded shouldn't fork into a
  // second memory. Warn — the save still happens (the model may know better).
  const nearDup = findNearDuplicate(input.content, existingFiles);
  if (nearDup) {
    warnings.push(
      `near-duplicate of '${nearDup.filename}' (${Math.round(nearDup.similarity * 100)}% token overlap) — consider consolidating into that memory instead`
    );
  }

  // Check registry
  const registryPath = path.join(memoryDir, config.registryFile);
  const registry = loadRegistry(registryPath);
  const unknownEntities = findUnknownEntities(input.content, registry);
  if (unknownEntities.length > 0) {
    warnings.push(
      `Unknown entities (not in ${config.registryFile}): ${unknownEntities.join(", ")}`
    );
  }

  // Build header
  const isUpdate = fs.existsSync(filePath);
  let header: MemoryHeader;

  if (isUpdate) {
    const existing = fs.readFileSync(filePath, "utf-8");
    const existingHeader = parseHeader(existing);

    // External-drift guard (Hermes memory_tool #26045): memory files are
    // co-owned with Claude Code's native auto-memory and hand edits. If the
    // on-disk file no longer parses as a Nous memory, say so — the pre-write
    // backup below is then the only copy of whatever was there.
    if (!existingHeader) {
      warnings.push(
        `existing ${filename} was not in Nous format (external edit?) — prior content backed up to .backups before overwrite`
      );
    }

    // Detect slug collision: same filename but different logical memory name
    if (
      existingHeader &&
      existingHeader.name.toLowerCase() !== input.name.toLowerCase()
    ) {
      return {
        text: `Filename collision: '${input.name}' slugs to '${filename}', which is already used by '${existingHeader.name}'. Rename one of the memories to avoid overwriting.`,
        isError: true,
        warnings: [],
        filename,
      };
    }

    header = {
      type: input.type,
      name: input.name,
      description: input.description,
      created: existingHeader?.created,
      accessCount: existingHeader?.accessCount ?? 0,
      links: input.links ?? existingHeader?.links,
    };
  } else {
    header = {
      type: input.type,
      name: input.name,
      description: input.description,
      accessCount: 0,
      links: input.links,
    };
  }

  if (config.headerFields.dates) {
    if (!header.created) header.created = todayStr();
    header.updated = todayStr();
  }

  // Dry run (batch phase 1): everything validated, nothing written.
  if (opts.dryRun) {
    return {
      text: `OK (dry run): '${input.name}' (${input.type}) → ${filename}`,
      warnings,
      filename,
    };
  }

  // Write file. Back up the prior version first on any overwrite so a rewrite
  // (esp. an autonomous condense via nous_maintain) is never a silent, permanent
  // loss of hand-written content — the anti-Hermes-self-rewrite guardrail.
  const fileContent = `${serializeHeader(header)}\n${input.content}\n`;
  if (isUpdate) {
    try {
      const prior = fs.readFileSync(filePath, "utf-8");
      if (prior !== fileContent) {
        // Co-located per-project backups (ignored by the scan, which only reads
        // top-level .md files) — restore by copying a .bak body back.
        backupFile(filePath, path.join(memoryDir, ".backups"), config.rules.maxBackups);
      }
    } catch {
      /* best effort — never block a save on backup failure */
    }
  }
  writeFileAtomic(filePath, fileContent);
  overCapFailures.delete(filePath); // successful save clears the thrash counter

  // Refresh decoder cheatsheet alongside memories — survives plugin uninstall.
  ensureDecoderFile(memoryDir);

  // Update index (skip the user profile — it lives globally and is always injected)
  if (config.maintainIndex && !isUserFile) {
    const indexPath = path.join(memoryDir, config.indexFile);
    const { archived, bytes, overBudget } = upsertIndexEntry(
      indexPath,
      filename,
      input.name,
      input.description,
      config.indexMaxLines,
      {
        maxBytes: config.indexMaxBytes,
        maxEntryChars: config.indexMaxEntryChars,
      }
    );
    if (archived > 0) {
      warnings.push(
        `${config.indexFile} exceeded its budget (indexMaxLines ${config.indexMaxLines} entries / indexMaxBytes ${config.indexMaxBytes}B); moved ${archived} oldest entr${archived === 1 ? "y" : "ies"} to ${ARCHIVE_FILENAME}. Memory files themselves are untouched — restore an entry by moving its line back, or raise the limits in nous.config.jsonc.`
      );
    }
    // A budget that can't be met by rotation means the index's own prose is too
    // big. Say it loudly: the alternative is silent truncation at load, where
    // most of the index stops reaching the model with no signal at all.
    if (overBudget) {
      warnings.push(
        `⚠ ${config.indexFile} is ${bytes}B, over indexMaxBytes (${config.indexMaxBytes}B), and rotation can't fix it — the non-entry prose (headings/notes) is itself over budget. It will likely be TRUNCATED when injected at session start, silently hiding part of your index. Trim the prose or raise indexMaxBytes.`
      );
    }
  }

  // Maintain bidirectional links (best-effort; a failure here doesn't invalidate the save)
  if (config.headerFields.links && !isUserFile && header.links && header.links.length > 0) {
    try {
      const { crossProject } = ensureBidirectionalLinks(
        filename.replace(".md", ""),
        header.links,
        memoryDir
      );
      if (crossProject.length > 0) {
        warnings.push(
          `Cross-project links (${crossProject.join(", ")}) are not auto-reversed. Add the reverse link manually in the target project if desired.`
        );
      }
    } catch (err) {
      warnings.push(
        `Bidirectional link update failed: ${(err as Error).message}. The memory was saved, but some target links may not point back. Run nous_check --links to verify.`
      );
    }
  }

  const action = isUpdate ? "Updated" : "Saved";
  let text = `${action} memory: '${input.name}' (${input.type}) → ${filename}`;
  const usage = usageLine(
    input.type,
    filename,
    measureCap(input.content.length, capFor(input.type, filename, config)),
    config
  );
  if (usage) text += `  [${usage}]`;
  if (warnings.length > 0) {
    text += `\n\nWarnings:\n${warnings.map((w) => `  ⚠ ${w}`).join("\n")}`;
  }

  return { text, warnings, filename };
}
