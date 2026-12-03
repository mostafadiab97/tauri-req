// Re-sync in one Rust call per folder: when the core lists a folder, Rust returns every entry's size, change time and
// kind with the listing (readdir_stat), and the core's status checks of those files right after are answered from
// here instead of one trip each. Entries live 1 s at most and are dropped on every write, rename or removal through
// the app and on every folder-watch event — so a stale answer is no likelier than the race between listing and
// checking that exists anyway.
import type { Kind } from './fsbase'

interface Entry {
  size: number
  mtimeMs: number
  kind: Kind
  at: number
}

const TTL_MS = 1000
const cache = new Map<string, Entry>()
export const statCacheStats = { hits: 0, filled: 0 }

const clean = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')

export function remember(dir: string, entries: { name: string; kind: Kind; size: number; mtimeMs: number }[]): void {
  const now = Date.now()
  const base = clean(dir)
  for (const e of entries) cache.set(`${base}/${e.name}`, { size: e.size, mtimeMs: e.mtimeMs, kind: e.kind, at: now })
  statCacheStats.filled += entries.length
}

/** A fresh entry for this path, or null. `follow` (stat, not lstat): links are never answered from here. */
export function recall(path: string, follow: boolean): Entry | null {
  const e = cache.get(clean(path))
  if (!e) return null
  if (Date.now() - e.at > TTL_MS || (follow && e.kind === 'symlink')) {
    cache.delete(clean(path))
    return null
  }
  statCacheStats.hits++
  return e
}

/** Drops a path and everything under it (writes, renames, removals, folder-watch events). */
export function forget(path: string): void {
  const p = clean(path)
  cache.delete(p)
  dirs.delete(p)
  const prefix = `${p}/`
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k)
  for (const k of dirs) if (k.startsWith(prefix)) dirs.delete(k)
}

export const forgetAll = (): void => {
  cache.clear()
  dirs.clear()
}

// Folders created or confirmed by mkdir(recursive) in this session: the core asks for the item's folder before every
// save; a known folder is answered without a trip. Dropped like the entries above. If a write still finds the folder
// gone (removed outside the app before the watch noticed), writeFile/writeFileAtomic create it and try once more —
// what the skipped mkdir would have done.
const dirs = new Set<string>()
export const knownDir = (path: string): boolean => dirs.has(clean(path))
export const rememberDir = (path: string): void => void dirs.add(clean(path))
