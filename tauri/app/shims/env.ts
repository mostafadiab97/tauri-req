// Start-up for the core (a Web Worker): what Node gave reqochet's core for free (process, Buffer, paths, SQLite) is set up
// here once, before any reqochet module is loaded (they read process.platform when they load).
import { claimKey, coreJson } from './core'
import { onMessage, windowCommand } from '../transport'
import { Buffer } from 'buffer'
import sqliteInit from '@sqlite.org/sqlite-wasm'

export interface Info {
  name: string
  version: string
  platform: string
  arch: string
  packaged: boolean
  pid: number
  env: Record<string, string>
  args: string[]
  paths: Record<string, string>
  test_out: string | null
  test: string | null
}

export let info: Info
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export let sqlite3: any
/** The index's file storage (SQLite's OPFS pool, in this web view's own data folder), or null: in memory only. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export let indexPool: any = null
export let indexPoolError = ''

/** Windows paths are kept with forward slashes inside the core (pathe); Windows accepts both. */
/** The speed work of Dec 2026 (persistent index, folder listings with status, known folders, one-call atomic write);
 * off only for before/after measurements (REQOCHET_SPEED=off). */
export const speedOn = (): boolean => info?.env.REQOCHET_SPEED !== 'off'

export const norm = (p: string): string => (info?.platform === 'win32' ? p.replace(/\\/g, '/') : p)

type Listener = (payload: { id: number; event: string; name: string | null }) => void
export const watchListeners = new Map<number, Listener>()

export async function initEnv(): Promise<void> {
  await claimKey()
  info = await coreJson<Info>('info')
  for (const k of Object.keys(info.paths)) info.paths[k] = norm(info.paths[k] as string)
  const g = globalThis as Record<string, unknown>
  g.global = globalThis
  g.Buffer = Buffer
  // setImmediate on a message channel: timers in a hidden web view are slowed down (JSZip runs every step on it)
  const tasks = new Map<number, () => void>()
  let nextTask = 1
  const channel = new MessageChannel()
  channel.port1.onmessage = (e: MessageEvent<number>) => {
    const run = tasks.get(e.data)
    tasks.delete(e.data)
    run?.()
  }
  g.setImmediate = (fn: (...a: unknown[]) => void, ...args: unknown[]) => {
    const id = nextTask++
    tasks.set(id, () => fn(...args))
    channel.port2.postMessage(id)
    return id
  }
  g.clearImmediate = (id: number) => void tasks.delete(id)
  // Node's timers have unref()/ref(); a Number object keeps clearTimeout(id) working
  const timer = (id: number): number => Object.assign(new Number(id), { unref() { return this }, ref() { return this }, hasRef: () => true }) as unknown as number
  const st = globalThis.setTimeout.bind(globalThis)
  const si = globalThis.setInterval.bind(globalThis)
  g.setTimeout = (fn: TimerHandler, ms?: number, ...a: unknown[]) => timer(st(fn, ms, ...a) as unknown as number)
  g.setInterval = (fn: TimerHandler, ms?: number, ...a: unknown[]) => timer(si(fn, ms, ...a) as unknown as number)
  const chrome = /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1] ?? ''
  const noop = (): unknown => g.process
  g.process = {
    platform: info.platform,
    arch: info.arch,
    env: { ...info.env },
    argv: info.args,
    pid: info.pid,
    execPath: info.paths.exe,
    resourcesPath: info.paths.resources,
    versions: { node: '', electron: '', chrome, tauri: '2' },
    cwd: () => info.paths.home,
    getSystemVersion: () => (/Windows NT ([\d.]+)/.exec(navigator.userAgent)?.[1] ?? ''),
    nextTick: (fn: (...a: unknown[]) => void, ...args: unknown[]) => queueMicrotask(() => fn(...args)),
    on: noop,
    once: noop,
    off: noop,
    emitWarning: () => {},
    exit: (code = 0) => void windowCommand('app_exit', { code })
  }
  sqlite3 = await (sqliteInit as unknown as (o: object) => Promise<unknown>)({ print: () => {}, printErr: () => {} })
  onMessage('fswatch', (m) => {
    const p = m.payload as Parameters<Listener>[0]
    watchListeners.get(p.id)?.(p)
  })
  // the index as a real database file that keeps itself up to date (like Electron's), not a copy in memory that is
  // saved only when a project is closed — quitting the app never did that, so every start rebuilt the whole index
  // tests only: REQOCHET_SPEED=off measures the preview as it was before the speed work (build 3)
  if (info.env.REQOCHET_SPEED === 'off') return
  try {
    indexPool = await sqlite3.installOpfsSAHPoolVfs({ name: 'reqochet-index', directory: '.reqochet-index', initialCapacity: 12 })
    await indexPool.reserveMinimumCapacity(12)
  } catch (e) {
    indexPool = null
    indexPoolError = String((e as Error)?.message ?? e)
  }
}
