/**
 * Per-session memory isolation regression for dsh-zenith-mode 1.6.0.
 *
 * Exercises the real plugin apply() against real temporary workspace files.
 * No DSH conversation data is read or written: sessions are small objects with
 * the same `id` shape the installed DSH passes to systemPrompt variables and
 * agent lifecycle hooks.
 *
 * Run with the DSH Electron runtime:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/memory-session-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
const MARKER = '暂无记忆'
const DEFAULT_TEMPLATE = '.zen/sessions/{{session_id}}/memory.md'

async function mount({ memoryPath, truncate = false } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-memory-test-'))
  const callbacks = new Map()
  const listeners = new Map()
  const warnings = []
  const cwdOf = new WeakMap()

  const ctx = {
    logger: {
      info() {},
      warn: (...args) => warnings.push(args.map(String).join(' ')),
      error: (...args) => warnings.push(args.map(String).join(' ')),
    },
    get(name) {
      if (name === 'workingDirectory') return { get: (session) => cwdOf.get(session) }
      if (name === 'systemPrompt') return { variable: (key, callback) => callbacks.set(key, callback) }
      if (name === 'tools') return { register: () => () => {} }
      return undefined
    },
    on(event, handler) {
      let handlers = listeners.get(event)
      if (handlers === undefined) listeners.set(event, handlers = [])
      handlers.push(handler)
      return () => {}
    },
    effect(callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }

  await plugin.apply(ctx, {
    ...(memoryPath === undefined ? {} : { memoryPath }),
    truncate,
    pinned: [],
    psBash: { enabled: false, timeoutMs: 300000, maxOutputChars: 16000 },
  })
  assert.equal(warnings.length, 0, `unexpected warnings during apply: ${warnings.join(' | ')}`)

  const emit = async (event, ...args) => {
    let result
    for (const handler of listeners.get(event) ?? []) result = await handler(...args)
    return result
  }
  const session = (id, cwd = temp) => {
    const value = id === undefined ? {} : { id }
    cwdOf.set(value, cwd)
    return value
  }
  const announce = (value) => emit('agent/created', { agent: { session: value } })
  const setCwd = (value, cwd) => cwdOf.set(value, cwd)
  const absolute = (value) => callbacks.get('zen_memory_path')({ session: value })
  const relative = (value) => callbacks.get('zen_memory_file')({ session: value })

  return { temp, warnings, emit, session, announce, setCwd, absolute, relative, cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) }
}

const checks = []
async function check(name, fn) {
  const harnesses = []
  const make = async (options) => {
    const harness = await mount(options)
    harnesses.push(harness)
    return harness
  }
  try {
    await fn(make)
    checks.push(name)
    console.log(`ok - ${name}`)
  } finally {
    for (const harness of harnesses) harness.cleanup()
  }
}

await check('two sessions in one workspace get distinct files, contents, and relative variables', async (make) => {
  const h = await make()
  const legacy = path.join(h.temp, '.zen', 'memory.md')
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, 'LEGACY SHARED MEMORY')
  const a = h.session('session-11111111-1111-4111-8111-111111111111')
  const b = h.session('session-22222222-2222-4222-8222-222222222222')
  await h.announce(a)
  await h.announce(b)
  const aFile = path.join(h.temp, '.zen', 'sessions', a.id, 'memory.md')
  const bFile = path.join(h.temp, '.zen', 'sessions', b.id, 'memory.md')
  assert.equal(h.absolute(a), aFile)
  assert.equal(h.absolute(b), bFile)
  assert.notEqual(h.absolute(a), h.absolute(b))
  assert.equal(h.relative(a), `.zen/sessions/${a.id}/memory.md`)
  assert.equal(h.relative(b), `.zen/sessions/${b.id}/memory.md`)
  assert.equal(fs.readFileSync(aFile, 'utf8'), MARKER)
  assert.equal(fs.readFileSync(bFile, 'utf8'), MARKER)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'LEGACY SHARED MEMORY', 'legacy shared file must not be modified')

  fs.writeFileSync(aFile, 'only session A knows this')
  fs.writeFileSync(bFile, 'only session B knows this')
  assert.equal(fs.readFileSync(aFile, 'utf8'), 'only session A knows this')
  assert.equal(fs.readFileSync(bFile, 'utf8'), 'only session B knows this')
  assert.notEqual(fs.readFileSync(aFile, 'utf8'), fs.readFileSync(bFile, 'utf8'))
  assert.ok(!fs.readFileSync(aFile, 'utf8').includes('LEGACY'), 'new session file is not seeded from legacy shared memory')
  assert.ok(!fs.readFileSync(bFile, 'utf8').includes('LEGACY'), 'second new session file is not seeded from legacy shared memory')
})

await check('same session id keeps its file and content when restored as a new object', async (make) => {
  const h = await make()
  const id = 'session-33333333-3333-4333-8333-333333333333'
  const original = h.session(id)
  await h.announce(original)
  const file = h.absolute(original)
  fs.writeFileSync(file, 'memory that must survive resume')
  const restored = h.session(id)
  await h.announce(restored)
  assert.equal(h.absolute(restored), file)
  assert.equal(h.absolute(restored), h.absolute(original))
  assert.equal(fs.readFileSync(file, 'utf8'), 'memory that must survive resume', 'existing memory must never be overwritten')
})

await check('a third session stays fresh even after two sessions wrote private memory', async (make) => {
  const h = await make()
  const a = h.session('session-aaaa')
  const b = h.session('session-bbbb')
  const c = h.session('session-cccc')
  await h.announce(a)
  await h.announce(b)
  fs.writeFileSync(h.absolute(a), 'A secret')
  fs.writeFileSync(h.absolute(b), 'B secret')
  await h.announce(c)
  assert.notEqual(h.absolute(c), h.absolute(a))
  assert.notEqual(h.absolute(c), h.absolute(b))
  assert.equal(fs.readFileSync(h.absolute(c), 'utf8'), MARKER)
})

await check('without a working directory nothing is created; first pre-step after cwd is known creates only this session file', async (make) => {
  const h = await make()
  const session = h.session('session-delayed', null)
  await h.announce(session)
  assert.equal(h.relative(session), '.zen/sessions/session-delayed/memory.md')
  assert.equal(h.absolute(session), '.zen/sessions/session-delayed/memory.md')
  assert.equal(fs.existsSync(path.join(h.temp, '.zen', 'sessions')), false, 'no file before cwd is known')

  h.setCwd(session, h.temp)
  const agent = { session, runtimeContext: { project: () => undefined } }
  const decision = await h.emit('agent/pre-step', { agent, turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(decision.kind, 'enter')
  const file = path.join(h.temp, '.zen', 'sessions', 'session-delayed', 'memory.md')
  assert.equal(h.absolute(session), file)
  assert.equal(fs.readFileSync(file, 'utf8'), MARKER)
  assert.equal(h.warnings.length, 0, `unexpected warnings: ${h.warnings.join(' | ')}`)
})

await check('unusual session ids are encoded as one safe component and cannot escape the memory tree', async (make) => {
  const h = await make()
  const ids = ['../escape', '..\\escape', 'C:\\temp\\evil', '..', 'a/b', 'a:b', 'Session-Upper', 'trailing.', 'con', 'NUL', 'session-normal_1']
  const paths = new Set()
  for (const id of ids) {
    const value = h.session(id)
    const rel = h.relative(value)
    const abs = h.absolute(value)
    if (id === 'session-normal_1') {
      assert.equal(rel, `.zen/sessions/${id}/memory.md`)
      assert.equal(abs, path.join(h.temp, '.zen', 'sessions', id, 'memory.md'))
    } else {
      assert.match(rel, /^\.zen\/sessions\/encoded-[0-9a-f]+\/memory\.md$/, `${id} must encode to a safe lowercase hex component`)
      assert.ok(abs.startsWith(path.join(h.temp, '.zen', 'sessions') + path.sep), `${id} must stay under the memory tree`)
    }
    assert.equal(path.dirname(abs).split(path.sep).length, path.join(h.temp, '.zen', 'sessions', 'x').split(path.sep).length, 'encoded id is exactly one directory component')
    paths.add(abs)
    await h.announce(value)
    assert.equal(fs.readFileSync(abs, 'utf8'), MARKER)
  }
  assert.equal(paths.size, ids.length, 'different ids never collide')
  assert.equal(fs.existsSync(path.join(h.temp, '.zen', 'escape')), false)
  assert.equal(fs.existsSync(path.join(path.dirname(h.temp), 'escape')), false)
  assert.equal(h.warnings.length, 0, `unexpected warnings: ${h.warnings.join(' | ')}`)
})

await check('missing or empty session id creates no shared fallback file', async (make) => {
  const h = await make()
  for (const value of [h.session(undefined), h.session('')]) {
    assert.equal(h.relative(value), DEFAULT_TEMPLATE)
    assert.equal(h.absolute(value), DEFAULT_TEMPLATE)
    await h.announce(value)
  }
  assert.equal(fs.existsSync(path.join(h.temp, '.zen')), false, 'no file without an identity')
  assert.equal(h.warnings.length, 0)
})

await check('legacy memoryPath config without the token is still made per-session automatically', async (make) => {
  const h = await make({ memoryPath: '.zen/memory.md' })
  const legacy = path.join(h.temp, '.zen', 'memory.md')
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, 'old shared data')
  const a = h.session('session-legacy-a')
  const b = h.session('session-legacy-b')
  await h.announce(a)
  await h.announce(b)
  assert.equal(h.relative(a), '.zen/memory.session-legacy-a.md')
  assert.equal(h.relative(b), '.zen/memory.session-legacy-b.md')
  assert.notEqual(h.absolute(a), h.absolute(b))
  assert.equal(fs.readFileSync(h.absolute(a), 'utf8'), MARKER)
  assert.equal(fs.readFileSync(h.absolute(b), 'utf8'), MARKER)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'old shared data', 'legacy file is left untouched')
  fs.writeFileSync(h.absolute(a), 'A only')
  assert.equal(fs.readFileSync(h.absolute(b), 'utf8'), MARKER)
})

await check('a custom template can choose its own per-session layout', async (make) => {
  const h = await make({ memoryPath: 'notes/{{ session_id }}/brain.md' })
  const a = h.session('session-custom-a')
  const b = h.session('session-custom-b')
  await h.announce(a)
  await h.announce(b)
  assert.equal(h.relative(a), 'notes/session-custom-a/brain.md')
  assert.equal(h.relative(b), 'notes/session-custom-b/brain.md')
  assert.equal(h.absolute(a), path.join(h.temp, 'notes', 'session-custom-a', 'brain.md'))
  assert.equal(h.absolute(b), path.join(h.temp, 'notes', 'session-custom-b', 'brain.md'))
  assert.equal(fs.readFileSync(h.absolute(a), 'utf8'), MARKER)
  assert.equal(fs.readFileSync(h.absolute(b), 'utf8'), MARKER)
  assert.equal(h.relative(h.session('session-x', null)), 'notes/session-x/brain.md')
})

console.log(`MEMORY SESSION OK (${checks.length} checks)`)
