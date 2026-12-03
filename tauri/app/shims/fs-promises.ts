// node:fs/promises for reqochet's core, answered by the Rust commands in src-tauri/src/fsops.rs.
import { coreBytes, coreJson, coreWrite } from './core'
import { Buffer } from 'buffer'
import { Dirent, Stats, dec, enc, encodingOf, type Kind } from './fsbase'
import { norm, info, speedOn } from './env'
import { batched, b64, fromB64 } from './batch'
import { forget, knownDir, recall, remember, rememberDir } from './statcache'
import { forgetIndexFiles } from './sqlite'

/** Bulk calls on (default) or off (REQOCHET_FS_BATCH=0, to measure the difference). */
const useBatch = (): boolean => info.env.REQOCHET_FS_BATCH !== '0'

const NAMES: Record<string, string> = { fs_mkdir: 'mkdir', fs_readdir: 'readdir', fs_stat: 'stat', fs_rename: 'rename', fs_rm: 'rm', fs_rmdir: 'rmdir', fs_copy: 'copy', fs_cp: 'cp', fs_mkdtemp: 'mkdtemp' }
/** One call on the core's channel; `from`/`prefix` become the channel's `path`. */
const call = async <T>(cmd: string, args: Record<string, unknown>, path?: string): Promise<T> => {
  const { from, prefix, ...rest } = args
  return coreJson<T>(NAMES[cmd] ?? cmd, { ...rest, path: rest.path ?? from ?? prefix }, path)
}

export async function readFile(path: string, opts?: unknown): Promise<string | Buffer> {
  const data = useBatch()
    ? new Uint8Array(fromB64(await batched<string>({ op: 'read', path: norm(String(path)) })))
    : await coreBytes('read', null, { path: norm(String(path)) }, path)
  const encoding = encodingOf(opts)
  return encoding ? dec.decode(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

export async function writeFile(path: string, data: string | Uint8Array, opts?: unknown): Promise<void> {
  const flag = (typeof opts === 'object' && opts && (opts as { flag?: string }).flag) || 'w'
  const bytes = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  forget(norm(String(path)))
  if (useBatch()) return retryInMissingFolder(path, () => batched<void>({ op: 'write', path: norm(String(path)), data: b64(bytes), flag }))
  await coreWrite(norm(String(path)), bytes, flag)
}

export async function appendFile(path: string, data: string | Uint8Array): Promise<void> {
  return writeFile(path, data, { flag: 'a' })
}

export async function mkdir(path: string, opts?: { recursive?: boolean } | number): Promise<string | undefined> {
  const recursive = typeof opts === 'object' && !!opts?.recursive
  const p = norm(String(path))
  if (recursive && useBatch() && speedOn() && knownDir(p)) return undefined // exists (see statcache.ts); Node answers undefined then
  forget(p)
  const r = useBatch() ? await batched<string | null>({ op: 'mkdir', path: p, recursive }) : await call<string | null>('fs_mkdir', { path: p, recursive }, path)
  if (recursive && speedOn()) rememberDir(p)
  return r ?? undefined
}

/** A write into a folder that was gone although known: create it (what the skipped mkdir did) and try once more. */
export async function retryInMissingFolder<T>(path: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } catch (e) {
    const folder = norm(String(path)).replace(/\/[^/]*$/, '')
    if ((e as { code?: string }).code !== 'ENOENT' || !knownDir(folder)) throw e
    forget(folder)
    await mkdir(folder, { recursive: true })
    return write()
  }
}

export async function readdir(path: string, opts?: { withFileTypes?: boolean } | string): Promise<string[] | Dirent[]> {
  let list: { name: string; kind: Kind }[]
  if (useBatch() && speedOn()) {
    const withStats = await batched<{ name: string; kind: Kind; size: number; mtimeMs: number }[]>({ op: 'readdir_stat', path: norm(String(path)) })
    remember(norm(String(path)), withStats)
    list = withStats
  } else if (useBatch()) list = await batched<{ name: string; kind: Kind }[]>({ op: 'readdir', path: norm(String(path)) })
  else list = await call<{ name: string; kind: Kind }[]>('fs_readdir', { path: norm(String(path)) }, path)
  if (typeof opts === 'object' && opts?.withFileTypes) return list.map((e) => new Dirent(e.name, e.kind, String(path)))
  return list.map((e) => e.name)
}

const statOf = async (path: string, link: boolean): Promise<Stats> => {
  const known = useBatch() ? recall(norm(String(path)), !link) : null
  if (known) return new Stats(known.size, known.mtimeMs, known.kind)
  const s = useBatch()
    ? await batched<{ size: number; mtimeMs: number; kind: Kind }>({ op: link ? 'lstat' : 'stat', path: norm(String(path)) })
    : await call<{ size: number; mtimeMs: number; kind: Kind }>('fs_stat', { path: norm(String(path)), link }, path)
  return new Stats(s.size, s.mtimeMs, s.kind)
}
export const stat = (path: string): Promise<Stats> => statOf(path, false)
export const lstat = (path: string): Promise<Stats> => statOf(path, true)

export async function access(path: string): Promise<void> {
  await statOf(path, false)
}

export const rename = (from: string, to: string): Promise<void> => {
  forget(norm(String(from)))
  forget(norm(String(to)))
  return useBatch()
    ? batched({ op: 'rename', path: norm(String(from)), to: norm(String(to)) })
    : call('fs_rename', { from: norm(String(from)), to: norm(String(to)) }, from)
}

export const rm = (path: string, opts?: { recursive?: boolean; force?: boolean }): Promise<void> => {
  forget(norm(String(path)))
  forgetIndexFiles(String(path))
  return useBatch()
    ? batched({ op: 'rm', path: norm(String(path)), recursive: !!opts?.recursive, force: !!opts?.force })
    : call('fs_rm', { path: norm(String(path)), recursive: !!opts?.recursive, force: !!opts?.force }, path)
}

export const unlink = (path: string): Promise<void> => (forget(norm(String(path))), forgetIndexFiles(String(path)), call('fs_rm', { path: norm(String(path)), recursive: false, force: false }, path))

export const rmdir = (path: string): Promise<void> => (forget(norm(String(path))), call('fs_rmdir', { path: norm(String(path)) }, path))

/** mode 1 = COPYFILE_EXCL (fail when the target exists). */
export const copyFile = (from: string, to: string, mode = 0): Promise<void> =>
  (forget(norm(String(to))), call('fs_copy', { from: norm(String(from)), to: norm(String(to)), exclusive: (mode & 1) === 1 }, from))

export const cp = (from: string, to: string, opts?: { force?: boolean }): Promise<void> =>
  (forget(norm(String(to))), call('fs_cp', { from: norm(String(from)), to: norm(String(to)), force: opts?.force !== false }, from))

export const mkdtemp = async (prefix: string): Promise<string> => norm(await call<string>('fs_mkdtemp', { prefix: norm(String(prefix)) }, prefix))

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2 }

export default { readFile, writeFile, appendFile, mkdir, readdir, stat, lstat, access, rename, rm, unlink, rmdir, copyFile, cp, mkdtemp, constants }
