// Only image thumbnails are in the automatic quota. They are content-addressed derivatives of durable files,
// can be regenerated, and are never modified after their atomic write. Other cache/ entries can be consumed by
// active plugin/browser/community sessions or provide offline fallback data, so they are deliberately excluded.
import { lstatSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { cacheDir } from "./config.ts";

export const DEFAULT_CACHE_MAX_SIZE_MIB = 512;
export const MAX_CACHE_MAX_SIZE_MIB = 65_536;
const THUMB_NAME = /^[a-f0-9]{40}\.(?:jpg|png|orig)$/i;
export interface CacheUsage { bytes: number; files: number }
export interface CacheBudgetResult { usage: CacheUsage; deleted: CacheUsage }

/** `0` disables automatic eviction. Invalid values use the default rather than accidentally disabling it. */
export function normalizeCacheMaxSizeMiB(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_CACHE_MAX_SIZE_MIB
    ? value
    : DEFAULT_CACHE_MAX_SIZE_MIB;
}

interface Candidate { path: string; bytes: number; mtimeMs: number }
function safeManagedDirectories(home: string): { root: string; thumbs: string } | null {
  try {
    const realHome = realpathSync(home);
    const root = cacheDir(home);
    const thumbs = join(root, "thumbs");
    const rootStat = lstatSync(root);
    const thumbsStat = lstatSync(thumbs);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || realpathSync(root) !== join(realHome, "cache")) return null;
    if (!thumbsStat.isDirectory() || thumbsStat.isSymbolicLink() || realpathSync(thumbs) !== join(realHome, "cache", "thumbs")) return null;
    return { root, thumbs };
  } catch { return null; }
}
function regularFile(path: string, expectedRealPath: string): { bytes: number; mtimeMs: number } | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(path) !== expectedRealPath) return null;
    return { bytes: stat.size, mtimeMs: stat.mtimeMs };
  } catch { return null; }
}

function candidates(home: string): Candidate[] {
  const dirs = safeManagedDirectories(home);
  if (!dirs) return [];
  const { thumbs } = dirs;
  const realThumbs = join(realpathSync(home), "cache", "thumbs");
  const found: Candidate[] = [];
  for (const item of readdirSync(thumbs, { withFileTypes: true })) {
    if (!item.isFile() || !THUMB_NAME.test(item.name)) continue;
    const path = join(thumbs, item.name);
    const stat = regularFile(path, join(realThumbs, item.name));
    if (stat) found.push({ path, ...stat });
  }
  return found;
}

function totals(files: Candidate[]): CacheUsage {
  return files.reduce((result, file) => ({ bytes: result.bytes + file.bytes, files: result.files + 1 }), { bytes: 0, files: 0 });
}

/** Usage stats count only explicit Hob-owned disposable thumbnail derivatives. */
export function readManagedCache(home: string): CacheUsage { return totals(candidates(home)); }

function unlinkCandidate(home: string, candidate: Candidate): boolean {
  const dirs = safeManagedDirectories(home);
  if (!dirs) return false;
  const { thumbs } = dirs;
  // Recheck every managed directory and leaf immediately before unlink. unlink does not follow a leaf symlink.
  const name = basename(candidate.path);
  const rel = relative(thumbs, candidate.path);
  if (!rel || rel.includes(sep) || rel === ".." || !THUMB_NAME.test(name)) return false;
  const current = regularFile(candidate.path, join(realpathSync(home), "cache", "thumbs", name));
  if (!current || current.bytes !== candidate.bytes || current.mtimeMs !== candidate.mtimeMs) return false;
  try { rmSync(candidate.path); return true; } catch { return false; }
}

/** Evicts oldest managed files first, leaving 5% headroom to avoid repeated sweeps on the next write. */
export function enforceCacheBudget(home: string, limitMiB: unknown): CacheBudgetResult {
  const limit = normalizeCacheMaxSizeMiB(limitMiB);
  const files = candidates(home);
  const before = totals(files);
  if (limit === 0 || before.bytes <= limit * 1024 * 1024) return { usage: before, deleted: { bytes: 0, files: 0 } };
  const targetBytes = Math.floor(limit * 1024 * 1024 * 0.95);
  let current = before.bytes;
  const deleted: CacheUsage = { bytes: 0, files: 0 };
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  for (const file of files) {
    if (current <= targetBytes) break;
    if (!unlinkCandidate(home, file)) continue;
    current -= file.bytes;
    deleted.bytes += file.bytes;
    deleted.files += 1;
  }
  return { usage: readManagedCache(home), deleted };
}

/** Manual clear is restricted to exactly the same safe whitelist; unrelated cache/state stays untouched. */
export function clearManagedCache(home: string): CacheBudgetResult {
  const files = candidates(home);
  const deleted: CacheUsage = { bytes: 0, files: 0 };
  for (const file of files) {
    if (!unlinkCandidate(home, file)) continue;
    deleted.bytes += file.bytes;
    deleted.files += 1;
  }
  return { usage: readManagedCache(home), deleted };
}
