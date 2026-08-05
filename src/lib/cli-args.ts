// Every recognized CLI flag, so argValRest knows where a rejoined value ends.
export const KNOWN_FLAGS = new Set([
  "--backup", "--backup-if-due", "--boot", "--chunk", "--db-stats", "--dest",
  "--dismiss", "--index", "--index-file", "--migrate", "--onboard-state",
  "--over-cap", "--pending", "--pending-notice", "--preturn", "--proposals",
  "--reduce-prompt", "--retention", "--scan", "--seed-rules",
  "--session-context", "--skill-index", "--stage-proposals", "--summarize",
  "--summarize-chunks", "--summarize-prompt",
]);

export function argVal(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

// Like argVal, but rejoins EVERY remaining token up to the next recognized flag
// (or end of argv) with spaces, instead of taking only the first token.
//
// A filesystem path is the one value shape a forgotten shell quote silently
// corrupts: unquoted, the shell splits "C:\OneDrive - My Company\nous" into
// several argv entries BEFORE Node ever sees them, and plain argVal would
// silently take just "C:\OneDrive" — writing the backup to the wrong place
// with no error at all. --dest is always the trailing argument in every real
// invocation of this CLI, so rejoining the rest of argv recovers the intended
// path whether or not the caller quoted it.
export function argValRest(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i < 0 || i + 1 >= argv.length) return undefined;
  const rest: string[] = [];
  for (let j = i + 1; j < argv.length; j++) {
    if (KNOWN_FLAGS.has(argv[j])) break;
    rest.push(argv[j]);
  }
  return rest.length ? rest.join(" ") : undefined;
}
