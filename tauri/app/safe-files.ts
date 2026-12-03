// reqochet's safe-files module for the Tauri preview: the same API and rules as src/modules/safe-files/index.ts,
// but writeFileAtomic is ONE call to Rust (src-tauri/src/fsops.rs → atomic_write: create the folder, write
// `<file>.<random>.tmp`, rename it over the target with the same retries, keep the temporary file and name it if the
// final rename fails). Electron makes these steps inside one process; here each step was a trip to Rust, and saving
// waited for three of them. Built in place of the original by vite.config.mts; everything else is unchanged.
import { mkdir, rename, retryInMissingFolder, rm, writeFile } from './shims/fs-promises'
import { batched, b64 } from './shims/batch'
import { forget } from './shims/statcache'
import { norm, speedOn } from './shims/env'
import { randomBytes } from './shims/small'
import { dirname } from 'pathe'

/** Error codes Windows returns while another program briefly holds a file. */
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES', 'EAGAIN', 'ENOTEMPTY'])
/** Waits between attempts (ms): about 1.5 s in total before giving up. */
const BACKOFF = [10, 20, 40, 80, 150, 250, 400, 600]

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export const isTransient = (e: unknown): boolean => TRANSIENT.has(String((e as { code?: string })?.code))

/** Runs `fn`, retrying with a short back-off while the error looks like a temporary Windows lock. */
export async function withRetry<T>(fn: () => Promise<T>, waits: readonly number[] = BACKOFF): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      const wait = waits[attempt]
      if (wait === undefined || !isTransient(e)) throw e
      await sleep(wait)
    }
  }
}

export interface AtomicWriteOptions {
  /** Create the parent folder if needed. */
  mkdir?: boolean
  /** For tests: the retry waits. */
  waits?: readonly number[]
}

const enc = new TextEncoder()

/** Writes `content` to `file` atomically (see the original); one trip to Rust. */
export async function writeFileAtomic(file: string, content: string | Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  if (!speedOn()) return writeFileAtomicInSteps(file, content, options)
  const path = norm(String(file))
  forget(path)
  const bytes = typeof content === 'string' ? enc.encode(content) : content
  await retryInMissingFolder(path, () => batched<void>({ op: 'atomic_write', path, data: b64(bytes), mkdir: !!options.mkdir, waits: [...(options.waits ?? BACKOFF)] }))
}

/** The original's steps, one trip each (only for before/after measurements: REQOCHET_SPEED=off). */
async function writeFileAtomicInSteps(file: string, content: string | Uint8Array, options: AtomicWriteOptions): Promise<void> {
  if (options.mkdir) await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, content)
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {})
    throw e
  }
  try {
    await withRetry(() => rename(tmp, file), options.waits)
  } catch (e) {
    const err = new Error(`${(e as Error).message} — the new content was kept in ${tmp}`) as Error & { code?: string }
    err.code = (e as { code?: string }).code
    throw err
  }
}

/** Deletes a file (no error if it does not exist), retried while Windows holds a lock. */
export const removeFile = (file: string, waits?: readonly number[]): Promise<void> => withRetry(() => rm(file, { force: true }), waits)

/** Renames a file, retried while Windows holds a lock. */
export const renameFile = (from: string, to: string, waits?: readonly number[]): Promise<void> => withRetry(() => rename(from, to), waits)
