/**
 * Integration check of the shield against the real Cordis runtime shipped with DSH:
 * a sibling row inside an isolated `terminals` scope must see the same service
 * instance the persistent-pwsh tool uses, and calls through Cordis' traceable
 * proxy must reach our pad.
 *
 * Run with the DSH Electron binary (it can import modules inside app.asar):
 *   ELECTRON_RUN_AS_NODE=1 DSH_INSTALL_DIR=<...>/@deepseek-ai/dsh <DeepSeek Harness.exe> scripts/cordis-shield-check.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installDir = process.env.DSH_INSTALL_DIR
const req = createRequire(path.join(installDir, 'package.json'))
const cordis = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href)
const { Context, Service } = cordis
const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

const WRAPPER = "Write-Output '__DSH_PERSISTENT_PWSH_START_abc__'; try { Invoke-Expression \"echo hi\" } catch {}; Write-Output ('__DSH_PERSISTENT_PWSH_END_abc__' + 0)"

class FakeTerminals extends Service {
  constructor(ctx) {
    super(ctx, 'terminals')
    this.backends = new Map()
    this.received = []
  }
  startSend(owner, id, request) {
    this.received.push({ owner, id, request })
    return { done: Promise.resolve() }
  }
}

const root = new Context()
const isolated = root.isolate('terminals')
// What the loader does for `isolate: {terminals: true}` on the persistent-shell group:
// the group context carries its own label, its child rows (the pty row, the tool row,
// and our shield row) inherit that label through the prototype chain.
const group = isolated.isolate('terminals')
const service = new FakeTerminals(group)
// sibling row context inside the group
const sibling = group.extend({})
assert.equal(typeof sibling.get('terminals').startSend, 'function')

// Cordis returns a traceable proxy; the shield must patch the raw service behind it.
const viaProxy = sibling.get('terminals')
assert.notEqual(viaProxy, service, 'cordis should hand out a traceable proxy for a Service')
const installed = plugin.installTerminalShield(sibling)
assert.equal(installed, true)

// The tool calls `ctx.terminals.startSend(...)` through its own proxy of the same service.
sibling.get('terminals').startSend('owner-1', 'pty-1', { text: WRAPPER, submit: true })
sibling.get('terminals').startSend('owner-1', 'pty-1', { text: 'echo plain', submit: true })
assert.equal(service.received.length, 2, 'raw service received the calls')
assert.equal(service.received[0].request.text, ' ' + WRAPPER, 'wrapper send is padded through the real Cordis proxy')
assert.equal(service.received[0].request.submit, true)
assert.equal(service.received[1].request.text, 'echo plain', 'other sends untouched')

// A context outside the isolated group does not see this service at all.
let outer
try { outer = root.get('terminals') } catch { outer = undefined }
assert.equal(outer, undefined, 'isolation holds: the outer scope has no terminals service')

console.log('CORDIS SHIELD CHECK OK')
process.exit(0)
