// Release self-test in both apps, step by step, with the Git processes each started (for the lessons write-up).
//   node tauri/e2e/lessons-report.mjs <calls-tauri.json> <calls-electron.json>
import { readFileSync } from 'node:fs'

const [tf, ef] = process.argv.slice(2)
const load = (f) => {
  try {
    return JSON.parse(readFileSync(f, 'utf8')).lessons ?? null
  } catch {
    return null
  }
}
const t = load(tf)
const e = load(ef)
if (!t && e) {
  // only one app measured: print its release self-test
  const total = e.releaseSteps.reduce((a, [, ms]) => a + ms, 0)
  const line = `${process.env.REQOCHET_LABEL ?? 'Electron'}: release self-test ${total} ms; Git ${e.releaseGit?.processes} processes, ${e.releaseGit?.ms} ms; one start ${e.gitStartMs} ms | ${e.releaseSteps.map(([n, ms]) => `${n}: ${ms}`).join(' | ')}`
  console.log(line)
  if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Lessons (one app)::${line}`)
  process.exit(0)
}
if (!t || !e) {
  console.log(`No lessons data (Tauri ${!!t}, Electron ${!!e})`)
  process.exit(0)
}
const other = process.env.REQOCHET_LABEL ?? 'Electron'
const sum = (l) => l.releaseSteps.reduce((a, [, ms]) => a + ms, 0)
const lines = [
  `Release self-test: Tauri ${sum(t)} ms, ${other} ${sum(e)} ms`,
  `Git processes in it: Tauri ${t.releaseGit?.processes} taking ${t.releaseGit?.ms} ms in all; ${other} ${e.releaseGit?.processes} taking ${e.releaseGit?.ms} ms`,
  `One "git --version" from the core: Tauri ${t.gitStartMs} ms, ${other} ${e.gitStartMs} ms`
]
const em = new Map(e.releaseSteps)
const steps = t.releaseSteps.map(([name, ms]) => `${name}: ${ms} vs ${em.get(name) ?? '?'} ms`)
console.log([...lines, ...steps].join('\n'))
if (process.env.GITHUB_ACTIONS) {
  for (const l of lines) console.log(`::notice title=Lessons (Tauri vs ${other})::${l}`)
  console.log(`::notice title=Lessons — steps (Tauri vs ${other})::${steps.join(' | ')}`)
}
