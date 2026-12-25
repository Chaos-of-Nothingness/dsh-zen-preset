/**
 * Unit test for the persistent-pwsh first-character shield.
 *
 * Covers: the pad only touches pwsh wrapper / startup-preamble sends; the
 * isolated terminals service gets wrapped once; the backend's session factory
 * (which writes the startup preamble itself) is wrapped too; disposing the
 * scope restores the prototype method.
 *
 * Run: node scripts/shield-smoke.mjs
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

const WRAPPER = "Write-Output '__DSH_PERSISTENT_PWSH_START_0b7c__'; $LASTEXITCODE = $null; try { Invoke-Expression \"echo hi\"; $__ok = $? } catch { $__ok = $false }; Write-Output ('__DSH_PERSISTENT_PWSH_END_0b7c__' + $__s)"
const STARTUP = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); function prompt { }'

// ---- shieldTerminalRequest ----
{
  const signal = new AbortController().signal
  const wrapper = { text: WRAPPER, submit: true, signal }
  const padded = plugin.shieldTerminalRequest(wrapper)
  assert.notEqual(padded, wrapper, 'wrapper request is copied')
  assert.equal(padded.text, ' ' + WRAPPER)
  assert.equal(padded.submit, true)
  assert.equal(padded.signal, signal)
  assert.equal(wrapper.text, WRAPPER, 'input request is not mutated')

  assert.equal(plugin.shieldTerminalRequest({ text: STARTUP, submit: true }).text, ' ' + STARTUP)

  for (const text of ['echo hi', '', 'Write-Output hello', "Write-Output '__DSH_PERSISTENT_PWSH_STARTX'"]) {
    const request = { text, submit: true }
    assert.equal(plugin.shieldTerminalRequest(request), request, `untouched: ${JSON.stringify(text)}`)
  }
  assert.equal(plugin.shieldTerminalRequest(null), null)
  assert.equal(plugin.shieldTerminalRequest({ submit: true }).text, undefined)
}

// ---- installTerminalShield on a fake isolated terminals service ----
{
  const calls = []
  function TerminalService() {}
  TerminalService.prototype.startSend = function startSend(owner, id, request) {
    calls.push(request)
    return { done: Promise.resolve(), owner, id }
  }
  const raw = new TerminalService()
  raw.backends = new Map()
  const session = { sent: [], startSend(request) { this.sent.push(request); return { done: Promise.resolve() } } }
  raw.backends.set('shell', { createSession(terminal, config) { return session } })

  let cleanup
  const scope = {
    logger: { warn: (...a) => { throw new Error('unexpected warning: ' + a.join(' ')) } },
    get(name) { return name === 'terminals' ? raw : undefined },
    effect(callback) { cleanup = callback(); return () => {} },
  }
  assert.equal(plugin.installTerminalShield(scope), true)
  assert.equal(Object.hasOwn(raw, 'startSend'), true)
  assert.equal(plugin.installTerminalShield(scope), true, 'idempotent')

  raw.startSend('owner', 'pty-1', { text: WRAPPER, submit: true })
  raw.startSend('owner', 'pty-1', { text: 'echo hi', submit: true })
  raw.startSend('owner', 'pty-1', { text: '', submit: false })
  assert.equal(calls.length, 3)
  assert.equal(calls[0].text, ' ' + WRAPPER, 'wrapper gets exactly one pad')
  assert.equal(calls[0].submit, true)
  assert.equal(calls[1].text, 'echo hi', 'ordinary command untouched')
  assert.equal(calls[2].text, '')

  // Startup preamble goes through the backend's own session object.
  const backend = raw.backends.get('shell')
  const created = backend.createSession('terminal-handle', {})
  assert.equal(created, session)
  created.startSend({ text: STARTUP, submit: true })
  created.startSend({ text: 'Get-ChildItem', submit: true })
  assert.equal(session.sent[0].text, ' ' + STARTUP, 'startup preamble gets the pad')
  assert.equal(session.sent[1].text, 'Get-ChildItem', 'session sends after startup untouched')
  // A second session from the wrapped factory is padded as well.
  const again = backend.createSession('t', {})
  assert.equal(again, session)
  const before = session.sent.length
  session.startSend({ text: STARTUP, submit: true })
  assert.equal(session.sent[before].text, ' ' + STARTUP)

  assert.equal(typeof cleanup, 'function')
  cleanup()
  assert.equal(Object.hasOwn(raw, 'startSend'), false, 'prototype method restored')
  assert.equal(typeof raw.startSend, 'function')
  calls.length = 0
  raw.startSend('owner', 'pty-1', { text: WRAPPER, submit: true })
  assert.equal(calls[0].text, WRAPPER, 'after dispose the original behaviour is back')
}

// ---- apply() with terminalShield: true installs via ctx.inject and nothing else ----
{
  let injected
  const fakeCtx = {
    logger: { warn() {}, error() {} },
    get() { throw new Error('the shield row must not read any other service') },
    on() { throw new Error('the shield row must not register listeners') },
    effect() { throw new Error('the shield row must not register effects directly') },
    inject(deps, callback) { injected = { deps, callback } },
  }
  await plugin.apply(fakeCtx, { terminalShield: true })
  assert.deepEqual(injected.deps, ['terminals'])

  const calls = []
  const raw = { startSend(owner, id, request) { calls.push(request) } }
  let cleanup
  const scope = {
    logger: { warn() {} },
    get: (name) => (name === 'terminals' ? raw : undefined),
    effect: (callback) => { cleanup = callback(); return () => {} },
  }
  injected.callback(scope)
  raw.startSend('o', 'id', { text: WRAPPER, submit: true })
  assert.equal(calls[0].text, ' ' + WRAPPER)
  cleanup()
  assert.equal(Object.hasOwn(raw, 'startSend'), false)
}

console.log('SHIELD SMOKE OK')
