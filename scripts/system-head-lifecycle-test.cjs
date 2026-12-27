/**
 * Lifecycle regression for canonical Zen system heads (dsh-zenith-mode 1.6.2).
 *
 * Unlike smoke.cjs, this mounts the real installed DSH services: the real
 * SessionStore/Session, the real SystemPrompt registry and projections, the
 * real JSONL-zstd persistence backend, and finally the installed format
 * validator on reload. It reproduces the two callers:
 *
 *   - a resumed Zen session with a stale `pwsh` head, which must be replaced
 *     inside turn 2's open step, with DSH's own systemUpdates() adding nothing;
 *   - a brand-new Zen session, whose first head is still written by DSH itself.
 *
 * The test uses only synthetic text and a fresh temporary directory. It never
 * opens a user session log.
 *
 * Run with the installed Electron runtime:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/system-head-lifecycle-test.cjs
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INSTALL = process.env.DSH_INSTALL_DIR
  || path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh')
const DSH = path.join(INSTALL, 'node_modules', '@deepseek-ai')
// Optional override lets maintainers point this regression at another checkout
// of the plugin (for example the pre-fix revision) without editing the test.
const PLUGIN = path.resolve(process.env.DSH_ZEN_PLUGIN_ENTRY || path.join(__dirname, '..', 'index.js'))
const OLD_PERSONA = '我处于极简模式。\n我没有上下文。\npwsh使用命令，tools查找工具。'
const NEW_PERSONA = '我处于极简模式。\n我没有上下文。\nbash持久终端；tools查找工具。'
const SECTION = 'zen:lifecycle-test-persona'
const MODEL_SELECTION = Object.freeze({ provider: 'test-provider', model: 'test-model' })

const { Context } = require(path.join(DSH, 'cordis'))
const { createMessage, createUserMessage } = require(path.join(DSH, 'dsh-llm'))

async function boot(root) {
  const ctx = new Context()
  const fibers = []
  async function mount(mod, config) {
    const fiber = ctx.plugin(mod.default ?? mod, config)
    fibers.push(fiber)
    await fiber.await()
    return fiber
  }
  await mount(require(path.join(DSH, 'dsh-session-data-persisted')))
  await mount(require(path.join(DSH, 'dsh-session-projection')))
  await mount(require(path.join(DSH, 'dsh-session-store')))
  await mount(require(path.join(DSH, 'dsh-system-prompt')), {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: '',
    personaSuffix: '',
  })
  await mount(require(path.join(DSH, 'dsh-session-persistence-jsonl')), { root, compression: 'zstd' })
  return { ctx, fibers }
}

async function dispose(booted, detaches = []) {
  for (const detach of detaches) {
    try { detach() } catch { /* already closed by a failed assertion's cleanup */ }
  }
  for (const fiber of booted.fibers.reverse()) {
    try { await fiber.dispose?.() } catch { /* report the primary assertion instead */ }
  }
}

function createSession(ctx, id, root) {
  const data = ctx.sessionData.create(id, { cwd: root })
  return data.then((created) => {
    const session = ctx.sessions.prepare(created, { mode: 'create' })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    return { session, detach }
  })
}

function user(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function systemMessage(text) {
  return createMessage({
    role: 'system',
    content: [{ type: 'text', text }],
    source: {
      kind: 'system-prompt',
      sections: [{ name: SECTION, order: 0, state: 'active', contentIndex: 0 }],
      reset: true,
      complete: true,
    },
  })
}

function eventsOf(session) {
  return session.snapshotEvents()
}

function assertCanonicalHead(event, turn, step, replacedSeq) {
  assert.equal(event.type, 'system/message')
  assert.equal(event.data.turn, turn)
  assert.equal(event.data.step, step)
  assert.equal(event.data.message.content.length, 1)
  assert.equal(event.data.message.content[0].text, NEW_PERSONA)
  const source = event.data.message.source
  assert.equal(source.kind, 'system-prompt')
  assert.equal(source.reset, true)
  assert.equal(source.complete, true)
  assert.deepEqual(source.sections, [{ name: SECTION, order: 0, state: 'active', contentIndex: 0 }])
  assert.deepEqual(event.surfaceOp, { op: 'replace', startSeq: replacedSeq, endSeq: replacedSeq })
  assert.deepEqual(event.sourceEventSeqs, [replacedSeq])
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-system-head-lifecycle-'))
  const root = path.join(tmp, 'sessions')
  fs.mkdirSync(root)
  let first
  let second
  const detaches = []
  const plugin = await import(pathToFileURL(PLUGIN).href)
  try {
    first = await boot(root)
    const { ctx } = first
    const sp = ctx.get('systemPrompt')
    sp.section({ name: SECTION, order: 0, text: NEW_PERSONA, complete: true })
    const pluginFiber = ctx.plugin(plugin, {
      truncate: true,
      pinned: [],
      psBash: { enabled: false },
      memoryPath: '.zen/sessions/{{session_id}}/memory.md',
    })
    first.fibers.push(pluginFiber)
    await pluginFiber.await()

    const signal = new AbortController().signal

    // ── A. Resumed session with the old pwsh persona in its protected head ──
    const oldId = 'session-11111111-1111-4111-8111-111111111111'
    const old = await createSession(ctx, oldId, root)
    detaches.push(old.detach)
    const { session: oldSession } = old
    oldSession.append('turn/start', { turn: 1 })
    oldSession.append('step/start', { turn: 1, step: 1 })
    oldSession.append('system/message', { turn: 1, step: 1, message: systemMessage(OLD_PERSONA) }, { surfaceOp: 'append' })
    oldSession.append('user/message', user('old question one'), { surfaceOp: 'append' })
    oldSession.append('user/message', user('old question two'), { surfaceOp: 'append' })
    oldSession.append('step/end', { turn: 1, step: 1 })
    oldSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const oldHeadSeq = 2
    const oldAgent = { session: oldSession, runtimeContext: { project: () => undefined } }

    // Turn 2: the loop assembles before the waterfall and opens the step only
    // after pre-step has returned.
    oldSession.append('turn/start', { turn: 2 })
    const assembly2 = await sp.assemble({ agent: oldAgent, session: oldSession, scope: oldAgent, modelSelection: MODEL_SELECTION, signal })
    assert.deepEqual(assembly2.sections.map((section) => section.name), [SECTION], 'the real assembly has exactly the Zen persona')
    const seqBeforePreStep = oldSession.seq
    const decision = await ctx.waterfall(
      'agent/pre-step',
      { agent: oldAgent, messages: [], turn: 2, step: 1, signal, modelSelection: MODEL_SELECTION },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(decision.kind, 'enter')
    const afterPreStep = eventsOf(oldSession).slice(seqBeforePreStep)
    assert.equal(afterPreStep.some((event) => event.type === 'system/message'), false, 'pre-step must not write a step-owned system/message before step/start')
    assert.equal(afterPreStep.some((event) => event.type === 'compaction/prune'), true, 'the existing pre-step history collapse still runs')
    assert.equal(oldSession.surface.nodes[0], oldHeadSeq, 'the stale head is untouched until the step is open')

    oldSession.append('step/start', { turn: 2, step: 1 })
    const stepStartSeq = oldSession.seq - 1
    const seqBeforeRequest = oldSession.seq
    const config = await ctx.waterfall(
      'agent/request',
      { agent: oldAgent, turn: 2, step: 1, signal },
      async () => ({ ...MODEL_SELECTION, sentinel: 'pass-through' }),
    )
    assert.equal(config.sentinel, 'pass-through', 'the request waterfall result is returned unchanged')
    const afterRequest = eventsOf(oldSession).slice(seqBeforeRequest)
    assert.equal(afterRequest.length, 1, 'normalization commits exactly one event')
    const canonical = afterRequest[0]
    assert.ok(canonical.seq > stepStartSeq, 'the canonical head is written after step/start')
    assertCanonicalHead(canonical, 2, 1, oldHeadSeq)
    assert.equal(oldSession.surface.nodes[0], canonical.seq)
    assert.equal(oldSession.surface.nodes.filter((seq) => oldSession.eventAt(seq)?.type === 'system/message').length, 1, 'only one system node remains on the surface')
    assert.equal(assembly2.systemUpdates(false).length, 0, 'DSH sees the canonical admission and appends no ghost update')
    oldSession.append('user/message', user('new question'), { surfaceOp: 'append' })
    oldSession.append('step/end', { turn: 2, step: 1 })
    oldSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    // Turn 3: the canonical head is stable and is not rewritten again.
    oldSession.append('turn/start', { turn: 3 })
    const assembly3 = await sp.assemble({ agent: oldAgent, session: oldSession, scope: oldAgent, modelSelection: MODEL_SELECTION, signal })
    await ctx.waterfall('agent/pre-step', { agent: oldAgent, messages: [], turn: 3, step: 1, signal, modelSelection: MODEL_SELECTION }, async () => ({ kind: 'enter', messages: [] }))
    oldSession.append('step/start', { turn: 3, step: 1 })
    const seqBeforeStableRequest = oldSession.seq
    await ctx.waterfall('agent/request', { agent: oldAgent, turn: 3, step: 1, signal }, async () => ({ ...MODEL_SELECTION }))
    assert.equal(oldSession.seq, seqBeforeStableRequest, 'a canonical head is not rewritten on the next turn')
    assert.equal(assembly3.systemUpdates(false).length, 0)
    oldSession.append('user/message', user('third question'), { surfaceOp: 'append' })
    oldSession.append('step/end', { turn: 3, step: 1 })
    oldSession.append('turn/end', { turn: 3, reason: { kind: 'completed' } })
    assert.equal((await ctx.sessions.flush(oldSession)), true)
    const oldEvents = eventsOf(oldSession)
    assert.equal(oldEvents.filter((event) => event.type === 'system/message').length, 2, 'the append-only log keeps the old head plus one canonical replacement')
    assert.equal(oldEvents[oldHeadSeq].type, 'system/message', 'the old history is not deleted')
    assert.equal(oldEvents[oldHeadSeq].data.message.content[0].text, OLD_PERSONA)
    console.log('ok - stale head: pre-step only collapses; agent/request replaces it inside the open step; DSH adds no update; next turn is a no-op')

    // ── B. Brand-new session: DSH still owns the first system/message ────────
    const newId = 'session-22222222-2222-4222-8222-222222222222'
    const fresh = await createSession(ctx, newId, root)
    detaches.push(fresh.detach)
    const { session: newSession } = fresh
    const newAgent = { session: newSession, runtimeContext: { project: () => undefined } }
    newSession.append('turn/start', { turn: 1 })
    const freshAssembly = await sp.assemble({ agent: newAgent, session: newSession, scope: newAgent, modelSelection: MODEL_SELECTION, signal })
    const freshPreSeq = newSession.seq
    await ctx.waterfall('agent/pre-step', { agent: newAgent, messages: [], turn: 1, step: 1, signal, modelSelection: MODEL_SELECTION }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(eventsOf(newSession).slice(freshPreSeq).some((event) => event.type === 'system/message'), false)
    newSession.append('step/start', { turn: 1, step: 1 })
    const freshStepStart = newSession.seq - 1
    const freshReqSeq = newSession.seq
    await ctx.waterfall('agent/request', { agent: newAgent, turn: 1, step: 1, signal }, async () => ({ ...MODEL_SELECTION }))
    assert.equal(newSession.seq, freshReqSeq, 'Zen does not reserve a head for an empty session itself')
    const initialUpdates = freshAssembly.systemUpdates(false)
    assert.equal(initialUpdates.length, 1, 'DSH writes the first head through its own admission path')
    for (const { message, intent } of initialUpdates) newSession.append('system/message', { turn: 1, step: 1, message }, intent)
    const initial = eventsOf(newSession).at(-1)
    assert.equal(initial.type, 'system/message')
    assert.ok(initial.seq > freshStepStart)
    assert.equal(initial.surfaceOp, 'append')
    assert.equal(initial.data.message.content[0].text, NEW_PERSONA)
    newSession.append('user/message', user('hello'), { surfaceOp: 'append' })
    newSession.append('step/end', { turn: 1, step: 1 })
    newSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    assert.equal(await ctx.sessions.flush(newSession), true)
    console.log('ok - fresh session: DSH writes the initial head after step/start; Zen leaves it canonical')

    // ── C. Reload both persisted logs through a fresh real DSH service graph ─
    const expectedCounts = new Map([[oldId, oldSession.seq], [newId, newSession.seq]])
    await dispose(first, detaches.splice(0))
    first = undefined
    second = await boot(root)
    for (const id of [oldId, newId]) {
      const stored = await second.ctx.sessionData.open(id, { mode: 'read' })
      const events = stored.snapshotEvents()
      assert.equal(events.length, expectedCounts.get(id), `${id}: every durable event survived the reload`)
      assert.equal(events[0].type, 'turn/start')
      assert.equal(events.at(-1).type, 'turn/end')
      if (id === oldId) {
        const canonical = events.find((event) => event.type === 'system/message' && event.data.turn === 2)
        assertCanonicalHead(canonical, 2, 1, oldHeadSeq)
        assert.equal(events.filter((event) => event.type === 'system/message').length, 2)
      } else {
        assert.equal(events.filter((event) => event.type === 'system/message').length, 1)
        assert.equal(events.find((event) => event.type === 'system/message').surfaceOp, 'append')
      }
    }
    console.log('ok - persisted JSONL-zstd logs reopened and passed DSH validation through a fresh service graph')
    console.log('SYSTEM HEAD LIFECYCLE OK')
  } finally {
    if (first !== undefined) await dispose(first, detaches.splice(0))
    if (second !== undefined) await dispose(second)
    await new Promise((resolve) => setTimeout(resolve, 50))
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* temp cleanup is best effort */ }
  }
}

run().catch((error) => {
  console.error('SYSTEM HEAD LIFECYCLE FAILED:', error)
  process.exitCode = 1
})
