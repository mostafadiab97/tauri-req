// node:sqlite (DatabaseSync) for reqochet's index, on the official SQLite WebAssembly build (with FTS5): the same SQL
// runs unchanged. The index is only a cache. It is a database file in the web view's own storage (OPFS, one file per
// project, named like Electron's cache file) that SQLite keeps up to date itself, with the same large page cache as
// reqochet-dev 1.0.3. A new index is built in memory and copied into that storage in one piece. Where that storage is
// missing, it falls back to memory: loaded from its file at open and saved back after changes.
import { sqlite3, norm, indexPool, speedOn } from './env'
import { coreSyncBytes } from './core'
import { writeFile, mkdir, rename } from './fs-promises'
import { dirname } from 'pathe'

type Value = string | number | bigint | null | Uint8Array
type Row = Record<string, Value>

const conv = (v: unknown): Value => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : (v as Value))

class StatementSync {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private s: any
  constructor(
    private owner: DatabaseSync,
    sql: string
  ) {
    this.s = owner.guard(() => owner.db.prepare(sql))
  }
  private bind(params: unknown[]): void {
    this.s.reset(true)
    if (params.length === 0) return
    const first = params[0]
    if (params.length === 1 && first && typeof first === 'object' && !(first instanceof Uint8Array)) {
      // named parameters: Node accepts bare names; the SQL uses $name, :name or @name
      const named: Record<string, Value> = {}
      for (const [k, v] of Object.entries(first)) {
        if (/^[$:@]/.test(k)) named[k] = conv(v)
        else for (const p of ['$', ':', '@']) if (this.s.getParamIndex(p + k)) named[p + k] = conv(v)
      }
      this.s.bind(named)
    } else this.s.bind(params.map(conv))
  }
  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    this.owner.guard(() => {
      this.bind(params)
      this.s.step()
      this.s.reset()
    })
    this.owner.changed()
    const db = this.owner.db
    return { changes: db.changes(), lastInsertRowid: Number(sqlite3.capi.sqlite3_last_insert_rowid(db.pointer)) }
  }
  get(...params: unknown[]): Row | undefined {
    return this.owner.guard(() => {
      this.bind(params)
      const row = this.s.step() ? (this.s.get({}) as Row) : undefined
      this.s.reset()
      return row
    })
  }
  all(...params: unknown[]): Row[] {
    return this.owner.guard(() => {
      this.bind(params)
      const rows: Row[] = []
      while (this.s.step()) rows.push(this.s.get({}) as Row)
      this.s.reset()
      return rows
    })
  }
  *iterate(...params: unknown[]): Generator<Row> {
    this.bind(params)
    try {
      while (this.s.step()) yield this.s.get({}) as Row
    } finally {
      this.s.reset()
    }
  }
}

export class DatabaseSync {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any
  dirty = false
  private file: string | null
  private stmts: StatementSync[] = []
  isOpen = true
  private persistent = false
  private poolName = ''
  /** Built in memory this time; copied into the pool under this name (empty: not built in memory for the pool). */
  private poolTarget = ''
  /** Runs a database step; a damaged file (SQLite says so) is closed and deleted, so the next start rebuilds it. */
  guard<T>(step: () => T): T {
    try {
      return step()
    } catch (e) {
      const m = String((e as Error)?.message ?? e)
      if (this.persistent && /SQLITE_(CORRUPT|NOTADB)|malformed|not a database/i.test(m)) {
        ;(globalThis as { __rqLog?: { error(m: string): void } }).__rqLog?.error(`Index file damaged (${m}); it is deleted and rebuilt at the next start`)
        try {
          this.db.close()
        } catch {
          // already unusable
        }
        indexPool.unlink(this.poolName)
        this.isOpen = false
      }
      throw e
    }
  }
  constructor(file: string) {
    this.file = file === ':memory:' ? null : norm(file)
    if (this.file && indexPool && !(indexPool.getFileNames() as string[]).includes(poolNameOf(this.file))) {
      // No index yet: build it in memory (writing it page by page into the file storage made the first opening about
      // 2.5× slower) and copy it into the file storage in one piece, 2 s after the last change and at close. The next
      // start opens that file and keeps it up to date in place.
      this.poolTarget = poolNameOf(this.file)
      this.db = new sqlite3.oo1.DB(':memory:')
      return
    }
    if (this.file && indexPool) {
      // <cache folder>/<sha1 of the project>.sqlite → one database in the pool under the same relative name
      this.poolName = poolNameOf(this.file)
      this.db = new indexPool.OpfsSAHPoolDb(this.poolName)
      this.persistent = true
      void keepPoolRoom()
      // It is a cache: changes need not be forced to disk at every commit (Electron's index: WAL + NORMAL). The rollback
      // journal stays, so a crashed app leaves a consistent file; a damaged file (power loss) is deleted and rebuilt.
      this.guard(() => this.db.exec('PRAGMA cache_size = -131072; PRAGMA temp_store = MEMORY; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = OFF;'))
      return
    }
    this.db = new sqlite3.oo1.DB(':memory:')
    if (this.file) {
      try {
        const bytes = coreSyncBytes(this.file)
        if (bytes && bytes.length) {
          const capi = sqlite3.capi
          const p = sqlite3.wasm.allocFromTypedArray(bytes)
          const rc = capi.sqlite3_deserialize(this.db.pointer, 'main', p, bytes.length, bytes.length, capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE)
          if (rc !== 0) throw new Error(`deserialize ${rc}`)
        }
      } catch {
        // no index yet (or unreadable): start empty — reqochet fills it from the files
      }
    }
  }
  exec(sql: string): void {
    // WAL needs shared memory, which neither the file pool nor memory has; the pool's journal and sync settings are
    // set at open (above); synchronous means nothing in memory
    this.guard(() => this.db.exec(sql.replace(/PRAGMA\s+(journal_mode|synchronous)\s*=\s*\w+;?/gi, '')))
    this.changed()
  }
  /** In memory: save a copy 2 s after the last change (the app may be quit at any moment; it is only a cache). */
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  changed(): void {
    this.dirty = true
    if (this.persistent || !this.file || !speedOn()) return
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => this.saveCopy(), 2000)
  }
  private saveCopy(): void {
    this.saveTimer = null
    if (!this.isOpen || !this.file || !this.dirty) return
    let bytes: Uint8Array
    try {
      bytes = sqlite3.capi.sqlite3_js_db_export(this.db.pointer) as Uint8Array
    } catch {
      return
    }
    this.dirty = false
    if (this.poolTarget) {
      this.toPool(bytes)
      return
    }
    const file = this.file
    // atomic: a half-written copy must never be loaded as the index
    void mkdir(dirname(file), { recursive: true })
      .then(() => writeFile(`${file}.tmp`, bytes))
      .then(() => rename(`${file}.tmp`, file))
      .catch(() => {
        this.dirty = true
      })
  }
  /** Into the pool: the old copy goes first, and the pool names the new one only once it is fully written — a crash in
   *  between leaves no index (rebuilt at the next start), never a half-written one. */
  private toPool(bytes: Uint8Array): void {
    void Promise.resolve()
      .then(() => {
        if ((indexPool.getFileNames() as string[]).includes(this.poolTarget)) indexPool.unlink(this.poolTarget)
        return indexPool.importDb(this.poolTarget, bytes)
      })
      .catch((e: unknown) => {
        this.dirty = true
        ;(globalThis as { __rqLog?: { error(m: string): void } }).__rqLog?.error(`Index copy into the file storage failed: ${String(e)}`)
      })
  }
  prepare(sql: string): StatementSync {
    const s = new StatementSync(this, sql)
    this.stmts.push(s)
    return s
  }
  close(): void {
    if (!this.isOpen) return
    this.isOpen = false
    if (this.persistent) {
      this.db.close()
      return
    }
    if (this.saveTimer) clearTimeout(this.saveTimer)
    let bytes: Uint8Array | null = null
    if (this.file && this.dirty) {
      try {
        bytes = sqlite3.capi.sqlite3_js_db_export(this.db.pointer) as Uint8Array
      } catch {
        bytes = null
      }
    }
    this.db.close()
    if (bytes && this.poolTarget) this.toPool(bytes)
    else if (bytes && this.file) {
      const file = this.file
      void mkdir(dirname(file), { recursive: true })
        .then(() => writeFile(`${file}.tmp`, bytes as Uint8Array))
        .then(() => rename(`${file}.tmp`, file))
        .catch(() => {})
    }
  }
}

/** The pool name of an index file: its path below the cache folder ("/<hash>.sqlite", "/versions/<hash>.sqlite"). */
export function poolNameOf(file: string): string {
  const p = norm(file)
  const i = p.lastIndexOf('/cache/')
  return i >= 0 ? p.slice(i + '/cache'.length) : `/${p.split('/').pop()}`
}

/** Index files deleted through the app (old-version indexes, a full cache reset) go from the pool too. */
export function forgetIndexFiles(path: string): void {
  if (!indexPool) return
  const p = norm(path)
  if (!p.includes('/cache')) return
  const name = poolNameOf(p.endsWith('/cache') ? `${p}/` : p).replace(/\/$/, '')
  for (const f of indexPool.getFileNames() as string[]) if (f === name || f.startsWith(`${name}/`) || name === '') indexPool.unlink(f)
}

/** Keeps free places in the pool (it has a fixed number; old-version indexes take some for a while). */
async function keepPoolRoom(): Promise<void> {
  const used = indexPool.getFileCount() as number
  if (indexPool.getCapacity() - used < 6) await indexPool.reserveMinimumCapacity(used + 12)
}

export default { DatabaseSync }
