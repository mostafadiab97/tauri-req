// Re-opening a project in a new start (what the owner times as "re-opening the sandbox"): the app opens the project
// twice, each time in a fresh start with the same settings folder; the second opening is the one that counts.
//   node tauri/e2e/reopen.mjs tauri|electron <project folder> [label]
// Tauri: REQOCHET_TAURI_EXE; Electron: the repository root, built (npm run build).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [engine, repo, label = engine] = process.argv.slice(2)
const userData = mkdtempSync(join(tmpdir(), `rq-reopen-${engine}-`))
const times = []
const edits = []
for (const n of [1, 2]) {
  const out = join(userData, `probe-${n}.json`)
  const script = engine === 'electron' ? join(here, 'calls-electron.mjs') : join(here, 'calls-run.mjs')
  const args = engine === 'electron' ? [script, join(here, '..', '..'), out] : [script, out]
  spawnSync(process.execPath, args, { stdio: 'ignore', timeout: 240_000, env: { ...process.env, REQOCHET_PROBE_REPO: repo, REQOCHET_USER_DATA: userData, GITHUB_ACTIONS: '' } })
  try {
    const results = JSON.parse(readFileSync(out, 'utf8')).results
    times.push(results.find((r) => r.name === 'openRepository')?.ms ?? null)
    edits.push(['getItem', 'saveItem'].map((k) => results.find((r) => r.name === k)?.ms ?? null).join(' + '))
  } catch {
    times.push(null)
    edits.push(null)
  }
}
// which index the app used (Tauri logs it at start)
let mode = ''
try {
  mode = (readFileSync(join(userData, 'logs', 'reqochet.log'), 'utf8').match(/Index: [^\r\n]*/g) ?? []).pop() ?? ''
} catch {
  // no log: the mode stays unknown
}
const edit = `one item opened + saved ${edits[1]} ms`
console.log(`${label}: first opening ${times[0]} ms, re-opening ${times[1]} ms, ${edit} ${mode}`)
if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Re-open sandbox (${label})::first opening ${times[0]} ms, re-opening in a new start ${times[1]} ms; ${edit}. ${mode}`)
