// How Electron's core reads a project's item files, and cheaper variants, timed in plain Node on the same folder.
//   node tauri/e2e/lessons/fs-bench.mjs <requirements folder of a project> [label]
// A = today (fileStore.ts): list names, lstat each file; then per changed file lstat + readFile (64 at a time)
// B = A without the second lstat (size and kind taken from the listing)
// C = only the listing's lstat — what re-opening costs when nothing changed
// D = readFile only (a lower bound: as if the listing carried the file status, as Rust's directory listing does)
// Run it with UV_THREADPOOL_SIZE=16 in the environment for the thread-pool variant.
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

const [root, label = 'Node'] = process.argv.slice(2)
const mapLimit = async (xs, n, fn) => {
  const out = new Array(xs.length)
  let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < xs.length) {
      const k = i++
      out[k] = await fn(xs[k])
    }
  }))
  return out
}
const listNames = async () => {
  const files = []
  for (const d of ['', ...(await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name)]) {
    for (const n of await readdir(d ? join(root, d) : root)) if (n.endsWith('.md')) files.push(join(root, d, n))
  }
  return files
}
const variants = {
  A: async () => {
    const files = await listNames()
    const infos = await mapLimit(files, 64, async (p) => ({ p, s: await lstat(p) }))
    await mapLimit(infos, 64, async ({ p }) => {
      await lstat(p)
      return readFile(p, 'utf8')
    })
    return files.length
  },
  B: async () => {
    const files = await listNames()
    const infos = await mapLimit(files, 64, async (p) => ({ p, s: await lstat(p) }))
    await mapLimit(infos, 64, async ({ p }) => readFile(p, 'utf8'))
    return files.length
  },
  C: async () => {
    const files = await listNames()
    await mapLimit(files, 64, (p) => lstat(p))
    return files.length
  },
  D: async () => {
    const files = await listNames()
    await mapLimit(files, 64, (p) => readFile(p, 'utf8'))
    return files.length
  }
}
const pool = process.env.UV_THREADPOOL_SIZE ?? '4'
const lines = []
for (const round of [1, 2]) {
  for (const [k, fn] of Object.entries(variants)) {
    const t0 = performance.now()
    const n = await fn()
    lines.push(`${k}${round} ${Math.round(performance.now() - t0)} ms (${n} files)`)
  }
}
const text = `${label}, thread pool ${pool}: ${lines.join(' · ')}`
console.log(text)
if (process.env.GITHUB_ACTIONS) console.log(`::notice title=File reading (${label}, pool ${pool})::${text}`)
