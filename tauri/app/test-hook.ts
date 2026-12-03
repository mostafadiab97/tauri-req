// Core-side test hook (registered only when REQOCHET_TEST is set): temporary folders, git, files, dialog answers.
import { join } from 'pathe'
import { execFile, gitStats, gitTotals } from './shims/child_process'
import { mkdtemp, writeFile } from './shims/fs-promises'
import { tmpdir } from './shims/small'
import { dialog, handlers } from './shims/electron'
import { batchStats } from './shims/batch'
import { coreJson } from './shims/core'
import { tripStats } from './shims/core'

export function registerTestHook(): void {
  const open: string[] = []
  const save: string[] = []
  let message = 0
  dialog.showOpenDialog = async () => (open.length ? { canceled: false, filePaths: [open.shift() as string] } : { canceled: true, filePaths: [] })
  dialog.showSaveDialog = async () => (save.length ? { canceled: false, filePath: save.shift() as string } : { canceled: true })
  dialog.showMessageBox = async () => ({ response: message, checkboxChecked: false })
  handlers.set('__test', async (_e, op, ...args) => {
    switch (op) {
      case 'batchStats':
        return { ...batchStats, git: { ...gitStats }, trips: { ...tripStats } }
      case 'gitTotals':
        return { ...gitTotals }
      case 'gitStarts': {
        // n × "git --version", one after another: the cost of starting one Git process from the core
        const t0 = performance.now()
        for (let i = 0; i < Number(args[0]); i++) await new Promise((resolve, reject) => execFile('git', ['--version'], {}, (err) => (err ? reject(err) : resolve(null))))
        return (performance.now() - t0) / Number(args[0])
      }
      case 'tmp':
        return mkdtemp(join(tmpdir(), `rq-${String(args[0])}-`))
      case 'git':
        return new Promise((resolve, reject) =>
          execFile('git', args[1] as string[], { cwd: args[0] as string, env: (globalThis as unknown as { process: { env: Record<string, string> } }).process.env }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
        )
      case 'removeOutside':
        // straight to Rust, past the shims' memory — as if Explorer deleted it
        return coreJson('rm', { path: args[0] as string, recursive: true, force: true })
      case 'write':
        return writeFile(args[0] as string, args[1] as string)
      case 'answer': {
        const a = args[0] as { open?: string[]; save?: string[]; message?: number }
        if (a.open) open.splice(0, open.length, ...a.open)
        if (a.save) save.splice(0, save.length, ...a.save)
        if (a.message !== undefined) message = a.message
        return null
      }
    }
    throw new Error(`unknown test op ${String(op)}`)
  })
}
