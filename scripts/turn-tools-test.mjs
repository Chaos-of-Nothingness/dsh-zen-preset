/**
 * Turn-scoped tool loading regression (introduced in dsh-zenith-mode 1.5.0).
 *
 * Uses DSH's real NativeToolRegistry and ToolStep.capture, with a small
 * in-memory tool service that mirrors per-agent setRoot() selection. The fake
 * session publishes session/event synchronously, like DSH's SessionStore.
 *
 * Run with the DSH Electron runtime so the plugin can resolve @deepseek-ai/*:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/turn-tools-test.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { ToolStep } = req('@deepseek-ai/dsh-tools/pipeline')
assert.equal(typeof ToolStep?.capture, 'function', 'the installed DSH must expose the real ToolStep.capture')
const plugin = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

const BASE = ['bash', 'tools']
const OPTIONAL = ['read', 'web_search', 'write']

function definition(name) {
  const description = {
    read: 'Read a UTF-8 text file and return numbered content.',
    write: 'Write a UTF-8 text file.',
    web_search: 'Search the web for current information.',
  }[name] ?? `${name} test tool.`
  return {
    name,
    description,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    isConcurrencySafe: () => false,
    execute: async () => `${name} ran`,
  }
}

/** Mount the real plugin over a per-agent-root-capable fake tools service. */
async function mount({ pinned = [] } = {}) {
  const handlers = new Map()
  const warnings = []
  const roots = new WeakMap()
  // bash is registered by the shell row; the plugin itself registers `tools`.
  const all = [...BASE.filter((name) => name !== 'tools'), ...OPTIONAL].map(definition)

  const find = (name) => all.find((entry) => entry.name === name)

  const service = {
    register(tool) {
      if (find(tool.name) !== undefined) throw new Error(`duplicate fake tool ${tool.name}`)
      all.push(tool)
      return () => {
        const index = all.indexOf(tool)
        if (index >= 0) all.splice(index, 1)
      }
    },
    get(name, scope) {
      const root = roots.get(scope)
      return root === undefined ? find(name) : root.get(name, scope)
    },
    getAll(scope) {
      const root = roots.get(scope)
      return root === undefined ? [...all] : root.getAll(scope)
    },
  }

  // The real ToolsService returns a service proxy scoped to agent.ctx. Its
  // setRoot(view) includes the live registrations and keys the root by agent.
  const registrations = { get: find, getAll: () => [...all] }
  const scoped = (agent) => ({
    register: service.register.bind(service),
    getAll: (scope = agent) => service.getAll(scope),
    get: (name, scope = agent) => service.get(name, scope),
    setRoot(view) {
      if (roots.has(agent)) throw new Error('Only one root tool registry may be installed in each scope')
      const removeInclusion = view.include(registrations)
      roots.set(agent, view)
      let live = true
      return () => {
        if (!live) return
        live = false
        removeInclusion()
        if (roots.get(agent) === view) roots.delete(agent)
      }
    },
  })

  const ctx = {
    logger: {
      info() {},
      warn: (...args) => warnings.push(args.map(String).join(' ')),
      error: (...args) => warnings.push(args.map(String).join(' ')),
    },
    on(event, handler) {
      let list = handlers.get(event)
      if (list === undefined) handlers.set(event, list = [])
      list.push(handler)
      return () => {
        const index = list.indexOf(handler)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(callback) {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      return name === 'tools' ? service : undefined
    },
  }

  const emit = (event, ...args) => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
  }

  await plugin.apply(ctx, {
    memoryPath: '.zen/sessions/{{session_id}}/memory.md',
    truncate: true,
    pinned,
    psBash: { enabled: false, timeoutMs: 300000, maxOutputChars: 16000 },
  })

  const tools = find('tools')
  assert.equal(tools?.name, 'tools', 'the plugin registered its tools tool')
  assert.deepEqual(warnings, [], `unexpected plugin warnings: ${warnings.join(' | ')}`)

  const createAgent = (id) => {
    const events = []
    const session = {
      id,
      events,
      surface: { nodes: [] },
      eventAt: (seq) => events[seq - 1],
      append(type, data) {
        const event = { type, seq: events.length + 1, data }
        events.push(event)
        emit('session/event', session, event) // DSH SessionStore publishes synchronously after commit.
        return event
      },
    }
    const agent = { session }
    agent.ctx = { get: (name) => (name === 'tools' ? scoped(agent) : undefined) }
    emit('agent/created', { agent, source: 'fresh' })
    emit('agent/status', { agent, status: 'running' })
    return agent
  }

  const step = (agent) => ToolStep.capture(service, agent)
  const names = (agent) => step(agent).declarations.map((entry) => entry.name).sort()
  const declared = (captured) => captured.declarations.map((entry) => entry.name).sort()
  const call = (agent, args) => tools.execute(args, { agent })
  const lookup = (agent, name) => service.get(name, agent)

  return { createAgent, step, names, declared, call, lookup, emit }
}

const checks = []
const check = async (name, fn) => {
  await fn()
  checks.push(name)
  console.log(`ok - ${name}`)
}

await check('new turn exposes only bash + tools; search still sees the full pool', async () => {
  const { createAgent, names, call, lookup } = await mount()
  const agent = createAgent('s1')
  assert.deepEqual(names(agent), BASE)
  assert.equal(lookup(agent, 'read'), undefined)
  assert.equal(lookup(agent, 'write'), undefined)
  const listing = await call(agent, { mode: 'search' })
  for (const name of OPTIONAL) assert.match(listing, new RegExp(`- ${name} \\[not loaded\\]`), `${name} is searchable but not loaded`)
})

await check('load applies from the next captured step, never retroactively to the current one', async () => {
  const { createAgent, step, declared, names, call, lookup } = await mount()
  const agent = createAgent('s1')
  const first = step(agent)
  assert.deepEqual(declared(first), BASE)
  const loaded = await call(agent, { mode: 'load', names: ['read', 'web_search'] })
  assert.equal(loaded, 'Loaded: read, web_search. This turn only; callable from your next step onward.')
  assert.deepEqual(declared(first), BASE, 'the already-captured current step is immutable')
  assert.deepEqual(names(agent), ['bash', 'read', 'tools', 'web_search'])
  assert.equal(lookup(agent, 'read')?.name, 'read')
  assert.equal(lookup(agent, 'write'), undefined)
  const search = await call(agent, { mode: 'search', query: 'read' })
  assert.match(search, /- read \[loaded\]/)
  assert.match(await call(agent, { mode: 'search', query: 'write' }), /- write \[not loaded\]/)
})

await check('unload hides from the next step; non-boundary events do not reset loaded tools', async () => {
  const { createAgent, step, declared, names, call, lookup } = await mount()
  const agent = createAgent('s1')
  await call(agent, { mode: 'load', names: ['read', 'web_search'] })
  agent.session.append('step/start', { turn: 1, step: 2 })
  assert.deepEqual(names(agent), ['bash', 'read', 'tools', 'web_search'], 'step/start keeps this turn\'s loaded set')
  const captured = step(agent)
  const unloaded = await call(agent, { mode: 'unload', names: ['web_search'] })
  assert.equal(unloaded, 'Unloaded: web_search.')
  assert.deepEqual(declared(captured), ['bash', 'read', 'tools', 'web_search'], 'unload also waits for the next step')
  assert.deepEqual(names(agent), ['bash', 'read', 'tools'])
  assert.equal(lookup(agent, 'web_search'), undefined)
  assert.equal(lookup(agent, 'read')?.name, 'read')
  assert.equal(await call(agent, { mode: 'load', names: ['read'] }), 'Already loaded: read.')
  assert.equal(await call(agent, { mode: 'unload', names: ['web_search'] }), 'Not loaded: web_search.')
})

await check('a queued next turn resets even when the driver never returns to idle', async () => {
  const { createAgent, names, call, lookup } = await mount()
  const agent = createAgent('s1')
  await call(agent, { mode: 'load', names: ['read', 'web_search'] })
  assert.deepEqual(names(agent), ['bash', 'read', 'tools', 'web_search'])
  agent.session.append('turn/start', { turn: 2 }) // No agent/status in between.
  assert.deepEqual(names(agent), BASE, 'the very first capture of turn 2 is already reset')
  assert.equal(lookup(agent, 'read'), undefined)
  assert.equal(lookup(agent, 'web_search'), undefined)
  const search = await call(agent, { mode: 'search', query: 'read' })
  assert.match(search, /- read \[not loaded\]/)
  const reloaded = await call(agent, { mode: 'load', names: ['read'] })
  assert.equal(reloaded, 'Loaded: read. This turn only; callable from your next step onward.')
  assert.deepEqual(names(agent), ['bash', 'read', 'tools'])
})

await check('normal turn end and an error/aborted turn both leave no loaded tools for the next turn', async () => {
  const { createAgent, names, call, emit } = await mount()
  const agent = createAgent('s1')
  await call(agent, { mode: 'load', names: ['read'] })
  agent.session.append('step/end', { turn: 1, step: 2 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('agent/status', { agent, status: 'idle' })
  emit('agent/status', { agent, status: 'running' }) // Entering running from idle also clears stale names.
  assert.deepEqual(names(agent), BASE)
  agent.session.append('turn/start', { turn: 2 })
  await call(agent, { mode: 'load', names: ['write'] })
  assert.deepEqual(names(agent), ['bash', 'tools', 'write'])
  // Simulate an errored/aborted turn that never reached turn/start for a new turn yet.
  agent.session.append('turn/end', { turn: 2, reason: { kind: 'aborted' } })
  emit('agent/status', { agent, status: 'idle' })
  emit('agent/status', { agent, status: 'running' })
  assert.deepEqual(names(agent), BASE, 'a status transition clears an aborted turn\'s leftovers')
  agent.session.append('turn/start', { turn: 3 })
  assert.deepEqual(names(agent), BASE)
})

await check('loaded sets are isolated per agent and per session', async () => {
  const { createAgent, names, call, lookup } = await mount()
  const a = createAgent('s-a')
  const b = createAgent('s-b')
  await call(a, { mode: 'load', names: ['read'] })
  await call(b, { mode: 'load', names: ['write'] })
  assert.deepEqual(names(a), ['bash', 'read', 'tools'])
  assert.deepEqual(names(b), ['bash', 'tools', 'write'])
  assert.equal(lookup(a, 'write'), undefined)
  assert.equal(lookup(b, 'read'), undefined)
  b.session.append('turn/start', { turn: 2 })
  assert.deepEqual(names(b), BASE)
  assert.deepEqual(names(a), ['bash', 'read', 'tools'], 'another session\'s turn boundary must not clear A')
  a.session.append('turn/start', { turn: 2 })
  assert.deepEqual(names(a), BASE)
})

await check('pinned tools stay visible across turns, are not offered by search, and cannot be unloaded', async () => {
  const { createAgent, names, call, lookup } = await mount({ pinned: ['read'] })
  const agent = createAgent('s1')
  assert.deepEqual(names(agent), ['bash', 'read', 'tools'])
  assert.equal(lookup(agent, 'read')?.name, 'read')
  const listing = await call(agent, { mode: 'search' })
  assert.doesNotMatch(listing, /- read /, 'pinned tools are not offered by search')
  assert.match(listing, /- write \[not loaded\]/)
  await call(agent, { mode: 'load', names: ['write'] })
  assert.deepEqual(names(agent), ['bash', 'read', 'tools', 'write'])
  agent.session.append('turn/start', { turn: 2 })
  assert.deepEqual(names(agent), ['bash', 'read', 'tools'], 'pinned read survives; loaded write does not')
  await assert.rejects(() => call(agent, { mode: 'unload', names: ['read'] }), /unknown tool "read"/)
  assert.deepEqual(names(agent), ['bash', 'read', 'tools'])
})

await check('disposed agents are removed from turn tracking without affecting live agents', async () => {
  const { createAgent, names, call, emit } = await mount()
  const a = createAgent('s-a')
  const b = createAgent('s-b')
  await call(a, { mode: 'load', names: ['read'] })
  await call(b, { mode: 'load', names: ['write'] })
  emit('agent/disposed', { agent: b })
  b.session.append('turn/start', { turn: 2 }) // Must not throw or clear A.
  assert.deepEqual(names(a), ['bash', 'read', 'tools'])
})

console.log(`TURN TOOLS OK (${checks.length} checks)`)
