// What src/main/index.ts does in Electron, for Tauri (in the core's Web Worker): paths, services, the call handlers (src/main/ipc.ts, unchanged),
// updates. Window handling is Rust's (src-tauri/src/lib.rs).
import { onMessage, post } from './transport'
import { join } from 'pathe'
import { createServices, type Paths } from '../../src/main/composition'
import { registerIpc } from '../../src/main/ipc'
import { removeStalePdfFolders } from '../../src/main/pdf'
import { Channels } from '../../src/shared/api'
import { startWindowMode, windowIcon } from '../../src/main/windowIcon'
import { BrowserWindow, handlers, listeners, mainSender, refreshSystemDark } from './shims/electron'
import { info, indexPool, indexPoolError } from './shims/env'

const paths: Paths = {
  configDir: join(info.paths.resources as string, 'config'),
  resourceDir: join(info.paths.resources as string, 'resources'),
  logDir: info.paths.logs as string,
  userDir: info.paths.userData as string,
  packaged: info.packaged
}

void removeStalePdfFolders()
const services = createServices(paths, info.version)
const { log } = services
;(globalThis as Record<string, unknown>).__rqLog = log
log.info(`${info.name} ${info.version} starting — ${info.platform} ${info.arch}, Tauri, ${navigator.userAgent}, packaged=${info.packaged}`)
log.info(`Config folder: ${paths.configDir}`)
log.info(indexPool ? 'Index: database files in the web view storage (kept up to date)' : `Index: in memory (file storage not available: ${indexPoolError})`)
addEventListener('error', (e) => log.error('Unexpected error in core', e.error))
addEventListener('unhandledrejection', (e) => log.error('Unhandled promise rejection in core', e.reason))

registerIpc(services, paths)

// title bar and window icon for the remembered Light/Dark mode (src/main/index.ts does this before the window opens)
await refreshSystemDark()
startWindowMode()
BrowserWindow.getAllWindows()[0]?.setIcon(windowIcon())

const event = { sender: mainSender }
interface Rpc {
  id: number
  channel: string
  args: unknown[]
}
const reply = (msg: Record<string, unknown>): void => post({ type: 'rpc-reply', ...msg })
const handleRpc = async ({ id, channel, args }: Rpc): Promise<void> => {
  const handler = handlers.get(channel)
  const trace = info.test === 'calls'
  if (trace) log.info(`Calls test: ${channel}${channel === '__test' ? ` ${JSON.stringify(args).slice(0, 200)}` : ''}`)
  if (!handler) {
    for (const l of listeners.get(channel) ?? []) l(event, ...args)
    return
  }
  try {
    const value = await handler(event, ...args)
    if (trace) log.info(`Calls test: ${channel} answered`)
    reply({ id, ok: true, value: value === undefined ? null : value })
  } catch (e) {
    // the same text Electron puts on an error that crosses the bridge (the screens strip this prefix)
    const msg = `Error invoking remote method '${channel}': ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`
    reply({ id, ok: false, error: msg })
  }
}
onMessage('rpc', (m) => void handleRpc(m as unknown as Rpc))
post({ type: 'core-ready' })

services.updater.start((status) => {
  log.info(`Update status: ${JSON.stringify(status)}`)
  mainSender.send(Channels.updateStatusChanged, status)
})

// test hooks (only with REQOCHET_TEST set): the calls test's helper; the e2e harness answers dialogs through
// window.__electron (as it did through Electron's main process)
if (info.test) {
  ;(globalThis as Record<string, unknown>).__electron = await import('./shims/electron')
  if (info.test === 'calls' || info.test === 'data' || info.test === 'probe') (await import('./test-hook')).registerTestHook()
}
if (info.test === 'update') void import('./update-test').then((m) => m.runUpdateTest(services, log))
