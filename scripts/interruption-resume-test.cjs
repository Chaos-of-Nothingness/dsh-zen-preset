/**
 * Unexpected-interruption recovery regression for dsh-zenith-mode.
 *
 * Zen normally forgets every earlier turn at the next turn's pre-step. That is
 * only safe when the previous turn COMPLETED: a model interrupted by an HTTP
 * error, cancellation, crash, token ceiling or blocked step may not have saved
 * its work to the memory file yet. Its working surface must survive until a
 * later turn completes; only the next turn after that success may collapse it.
 *
 * Runs the real plugin against real DSH SessionStore/Session, SystemPrompt and
 * JSONL-zstd persistence. All text is synthetic. No user session is opened.
 *
 * Run with the installed Electron runtime:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/interruption-resume-test.cjs
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const INSTALL = process.env.DSH_INSTALL_DIR
  || path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh')
const DSH = path.join(INSTALL, 'node_modules', '@deepseek-ai')
const PLUGIN = path.resolve(process.env.DSH_ZEN_PLUGIN_ENTRY || path.join(__dirname, '..', 'index.js'))
const PERSONA = '我处于极简模式。\n我没有上下文。\nbash持久终端；tools查找工具。'
const SECTION = 'zen:interruption-test-persona'
const MODEL_SELECTION = Object.freeze({ provider: 'test-provider', model: 'test-model' })

const { Context } = require(path.join(DSH, 'cordis'))
const { createMessage, createUserMessage } = require(path.join(DSH, 'dsh-llm'))

const FAILURES = [
  ['error-502', { kind: 'error', error: { message: 'synthetic upstream 502', code: 'SERVER', status: 502, providerRetryAfterMs: 60000 } }],
  ['aborted', { kind: 'aborted', reason: { kind: 'user' } }],
  ['interrupted-crash', { kind: 'interrupted' }],
  ['max-tokens', { kind: 'max-tokens' }],
  ['blocked', { kind: 'blocked' }],
]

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
    includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '', personaSuffix: '',
  })
  await mount(require(path.join(DSH, 'dsh-session-persistence-jsonl')), { root, compression: 'zstd' })
  return { ctx, fibers }
}

async function dispose(booted, detaches = []) {
  for (const detach of detaches) {
    try { detach() } catch { /* cleanup after an assertion failure */ }
  }
  for (const fiber of booted.fibers.reverse()) {
    try { await fiber.dispose?.() } catch { /* preserve the primary failure */ }
  }
}

async function createSession(ctx, id, root) {
  const data = await ctx.sessionData.create(id, { cwd: root })
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return { session, detach }
}

function user(text) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function eventsOf(session) {
  return session.snapshotEvents()
}

function visibleUserTexts(session) {
  const texts = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    for (const block of event.data.content ?? []) if (block.type === 'text') texts.push(block.text)
  }
  return texts
}

async function scenario(ctx, sp, root, id, failureReason, extraFailure = false) {
  const signal = new AbortController().signal
  const { session, detach } = await createSession(ctx, id, root)
  const agent = { session, runtimeContext: { project: () => undefined } }
  const preStep = (turn) => ctx.waterfall(
    'agent/pre-step',
    { agent, messages: [], turn, step: 1, signal, modelSelection: MODEL_SELECTION },
    async () => ({ kind: 'enter', messages: [] }),
  )
  const request = (turn) => ctx.waterfall(
    'agent/request',
    { agent, turn, step: 1, signal },
    async () => ({ ...MODEL_SELECTION }),
  )
  const assemble = () => sp.assemble({ agent, session, scope: agent, modelSelection: MODEL_SELECTION, signal })

  // Turn 1: a normal completed turn. Two surface messages make the next
  // completed-boundary collapse observable.
  session.append('turn/start', { turn: 1 })
  const assembly1 = await assemble()
  await preStep(1)
  session.append('step/start', { turn: 1, step: 1 })
  await request(1)
  for (const { message, intent } of assembly1.systemUpdates(false)) session.append('system/message', { turn: 1, step: 1, message }, intent)
  session.append('user/message', user('completed task'), { surfaceOp: 'append' })
  session.append('user/message', user('completed task detail'), { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const headSeq = session.surface.nodes[0]

  const unfinished = []
  let turn = 2
  const failures = extraFailure ? [failureReason, failureReason] : [failureReason]
  for (const [failureIndex, reason] of failures.entries()) {
    session.append('turn/start', { turn })
    const assembly = await assemble()
    const beforePreStep = session.seq
    await preStep(turn)
    const added = eventsOf(session).slice(beforePreStep)
    if (failureIndex === 0) {
      assert.equal(added.some((event) => event.type === 'compaction/prune'), true, 'the earlier completed turn is still collapsed normally')
    } else {
      assert.equal(added.some((event) => event.type === 'compaction/prune'), false, 'a second failure must not collapse the first failed attempt either')
    }
    session.append('step/start', { turn, step: 1 })
    const beforeRequest = session.seq
    await request(turn)
    assert.equal(session.seq, beforeRequest, 'the canonical head needs no rewrite')
    assert.equal(assembly.systemUpdates(false).length, 0)
    const work = `unfinished task ${failureIndex + 1}`
    const progress = `tool progress ${failureIndex + 1} before interruption`
    session.append('user/message', user(work), { surfaceOp: 'append' })
    session.append('user/message', user(progress), { surfaceOp: 'append' })
    unfinished.push(work, progress)
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason })
    turn += 1
  }

  // Next attempt: retain the unfinished surface verbatim. The original task
  // and every recorded progress item are visible together with the retry.
  session.append('turn/start', { turn })
  const recoveryAssembly = await assemble()
  const surfaceBeforeRecovery = [...session.surface.nodes]
  const beforeRecovery = session.seq
  const recoveryDecision = await preStep(turn)
  assert.equal(recoveryDecision.kind, 'enter')
  assert.equal(eventsOf(session).slice(beforeRecovery).some((event) => event.type === 'compaction/prune'), false, 'pre-step must not collapse an interrupted turn before a successful continuation')
  assert.deepEqual([...session.surface.nodes], surfaceBeforeRecovery, 'the recovery turn keeps the exact unfinished surface')
  const visible = visibleUserTexts(session)
  for (const text of unfinished) assert.ok(visible.includes(text), `the recovery request must still contain: ${text}`)
  assert.equal(session.surface.nodes[0], headSeq)
  session.append('step/start', { turn, step: 1 })
  const beforeRecoveryRequest = session.seq
  await request(turn)
  assert.equal(session.seq, beforeRecoveryRequest)
  assert.equal(recoveryAssembly.systemUpdates(false).length, 0)
  session.append('user/message', user('continue from the recorded progress'), { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  turn += 1

  // A successful continuation closes the recovery window. The next ordinary
  // turn may forget everything after the protected system head again.
  session.append('turn/start', { turn })
  const beforeForget = session.seq
  await preStep(turn)
  const forgetEvents = eventsOf(session).slice(beforeForget)
  assert.equal(forgetEvents.some((event) => event.type === 'compaction/prune'), true, 'the turn after a successful continuation performs the usual collapse')
  assert.equal(session.surface.nodes.length, 2, 'only the system head and Zen empty replacement remain after successful recovery')
  assert.equal(session.surface.nodes[0], headSeq)
  const replacement = session.eventAt(session.surface.nodes[1])
  assert.equal(replacement.type, 'user/message')
  assert.deepEqual(replacement.data.content, [])
  const prune = forgetEvents.find((event) => event.type === 'compaction/prune')
  for (const text of unfinished) {
    const seq = eventsOf(session).find((event) => event.type === 'user/message' && event.data.content?.some((block) => block.text === text)).seq
    assert.ok(prune.data.shadowedSeqs.includes(seq), `post-recovery collapse must include interrupted work ${seq}`)
  }
  session.append('step/start', { turn, step: 1 })
  await request(turn)
  session.append('user/message', user('fresh task after recovery'), { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })

  assert.equal(await ctx.sessions.flush(session), true)
  const count = session.seq
  detach()
  return { id, count, unfinished, finalTurn: turn }
}

async function run() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-interruption-resume-'))
  const root = path.join(tmp, 'sessions')
  fs.mkdirSync(root)
  const plugin = await import(pathToFileURL(PLUGIN).href)
  let first
  let second
  const detaches = []
  try {
    first = await boot(root)
    const { ctx } = first
    const sp = ctx.get('systemPrompt')
    sp.section({ name: SECTION, order: 0, text: PERSONA, complete: true })
    const pluginFiber = ctx.plugin(plugin, {
      truncate: true, pinned: [], psBash: { enabled: false }, memoryPath: '.zen/sessions/{{session_id}}/memory.md',
    })
    first.fibers.push(pluginFiber)
    await pluginFiber.await()

    const expected = new Map()
    for (const [index, [label, reason]] of FAILURES.entries()) {
      const id = `session-${String(index + 1).padStart(8, '0')}-1111-4111-8111-111111111111`
      const result = await scenario(ctx, sp, root, id, reason)
      expected.set(id, result)
      console.log(`ok - ${label}: unfinished context retained until a completed recovery turn, then collapsed normally`)
    }

    // Error twice in a row (the actual 502 case may be retried and fail again).
    const againId = 'session-00000099-2222-4222-8222-222222222222'
    expected.set(againId, await scenario(ctx, sp, root, againId, FAILURES[0][1], true))
    console.log('ok - repeated 502: every failed attempt remains available to the next retry, then the completed recovery collapses normally')

    await dispose(first, detaches.splice(0))
    first = undefined
    second = await boot(root)
    for (const [id, result] of expected) {
      const stored = await second.ctx.sessionData.open(id, { mode: 'read' })
      const events = stored.snapshotEvents()
      assert.equal(events.length, result.count, `${id}: all durable events survived reload`)
      assert.equal(events.at(-1).type, 'turn/end')
      assert.equal(events.at(-1).data.reason.kind, 'completed')
    }
    console.log('ok - all interrupted/recovered logs reopened through real DSH persistence and validation')
    console.log('INTERRUPTION RESUME OK')
  } finally {
    if (first !== undefined) await dispose(first, detaches.splice(0))
    if (second !== undefined) await dispose(second)
    await new Promise((resolve) => setTimeout(resolve, 50))
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

run().catch((error) => {
  console.error('INTERRUPTION RESUME FAILED:', error)
  process.exitCode = 1
})
