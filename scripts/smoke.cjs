/**
 * Load the plugin against a minimal fake context, and check the composition for
 * the two failures that are otherwise invisible.
 *
 * The preset row is hidden from the mode picker whenever it reports `broken`,
 * and `broken` covers both a throwing `apply` and a row waiting for a service.
 * A broken preset produces no message anywhere in the UI, so the only way to
 * notice is to check for it before it ships.
 *
 * The two checks below are the ones that actually bit:
 *
 *  1. A `description: ''` on a persistent-shell row. The Config schema accepts
 *     an empty string, but `apply` rejects it, so the row fails at mount and the
 *     whole preset disappears from the picker.
 *  2. A bare `import('@deepseek-ai/…')` from this ESM plugin. `require` is not
 *     defined in an ES module, so resolution silently degraded to the bare name
 *     and the import failed — again taking the preset with it.
 *
 * Run with the dsh Electron binary:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/smoke.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')
const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))

/** Row ids whose official tool apply rejects a blank description. */
const NON_EMPTY_DESCRIPTION_ROWS = ['shell-bash', 'shell-gitbash']

/**
 * Every `description:` written for a row that requires a non-empty one.
 * @returns the offending `rowId=value` entries.
 */
function blankDescriptions() {
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  const lines = patch.split('\n')
  const bad = []
  let currentRow
  for (const line of lines) {
    const row = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line)
    if (row !== null) currentRow = row[1]
    const desc = /^\s*description:\s*(.*?)\s*$/.exec(line)
    if (desc === null) continue
    if (!NON_EMPTY_DESCRIPTION_ROWS.includes(currentRow)) continue
    const value = desc[1].replace(/^['"]|['"]$/g, '')
    if (value.length === 0) bad.push(`${currentRow}=<empty>`)
  }
  return bad
}

async function main() {
  const blank = blankDescriptions()
  if (blank.length > 0) {
    throw new Error(`a persistent-shell row has a blank description, which makes its apply throw and hides the preset: ${blank.join(', ')}`)
  }
  console.log('descriptions: non-empty')

  // 1.3.0 defaults to Bash only. These strings must not be active rows in the
  // preset any more; the dormant shield helpers may remain exported for old
  // unit tests, but the preset no longer mounts them.
  const patchText = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  for (const forbidden of ['@deepseek-ai/dsh-tool-pwsh-persistent', 'terminal-pwsh', 'shell-pwsh', 'terminalShield: true', 'pwsh用于']) {
    if (patchText.includes(forbidden)) throw new Error(`1.3 Bash-only preset still contains ${forbidden}`)
  }
  if (!patchText.includes('bash持久终端；tools查找工具。')) throw new Error('lean Bash persona was not found in cordis.patch.yml')
  if (!patchText.includes('name: Zen模式')) throw new Error('the preset display name is not Zen模式')
  if (patchText.includes("name: 'dsh-zen-preset'") || patchText.includes("name: 'zenith-mode'")) throw new Error('the preset still references an old plugin package name')
  if (!patchText.includes("name: 'dsh-zenith-mode'")) throw new Error('the preset rows do not reference dsh-zenith-mode')
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  if (manifest.name !== 'dsh-zenith-mode') throw new Error(`unexpected package name: ${manifest.name}`)
  console.log('preset: Bash only, Zen模式 label, package dsh-zenith-mode')

  // The `tools` tool is a plain definition object, so the only installed
  // package this plugin imports is dsh-llm. If that stops resolving, the
  // collapse throws on every turn — worth catching here.
  req.resolve('@deepseek-ai/dsh-llm')
  console.log('module resolution: dsh-llm reachable')

  const plugin = req(path.join(ROOT, 'index.js'))
  console.log('name:', plugin.name)
  if (plugin.name !== 'zenith-mode') throw new Error(`unexpected plugin name: ${plugin.name}`)
  console.log('inject:', JSON.stringify(plugin.inject))
  console.log('apply:', typeof plugin.apply)

  const registered = []
  const variables = []
  const listeners = new Map()
  const effectDisposers = []

  const toolsRegistry = {
    register(definition) {
      registered.push(definition.name)
      return () => {}
    },
    getAll: () => [],
    get: () => undefined,
    restrict: () => () => {},
  }

  const assembledSystem = {
    sections: [{
      name: 'deployment:persona-prefix',
      order: 0,
      text: '我处于极简模式。\n我没有上下文。\nbash持久终端；tools查找工具。',
      complete: true,
    }],
    variables: {},
    contexts: [],
    tools: [],
  }
  const systemPromptStub = {
    variable: (key) => { variables.push(key); return () => {} },
    assemble: async () => assembledSystem,
  }

  const ctx = {
    logger: { warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [error]', ...a) },
    get(name) {
      if (name === 'tools') return toolsRegistry
      if (name === 'systemPrompt') return systemPromptStub
      return undefined
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') effectDisposers.push(disposer)
      return () => {}
    },
  }

  await plugin.apply(ctx, {
    memoryPath: '.zen/sessions/{{session_id}}/memory.md',
    truncate: true,
    pinned: [],
    psBash: { enabled: false, timeoutMs: 300000, maxOutputChars: 16000 },
  })

  console.log('tools registered:', registered)
  console.log('prompt variables:', variables)
  console.log('listeners:', [...listeners.keys()])

  if (!registered.includes('tools')) throw new Error('the tools tool was not registered')
  if (registered.includes('bash')) throw new Error('the dormant ps-bash fallback registered a duplicate bash tool')
  if (!variables.includes('zen_memory_path')) throw new Error('the memory variable was not registered')
  if (!listeners.has('agent/pre-step')) throw new Error('the collapse listener was not registered')
  if (!listeners.has('agent/request')) throw new Error('the step-safe system-head listener was not registered')

  // 1.3.1: DSH's runtime-context snapshot and approval-policy switch notice are
  // user-role injections, not system-prompt sections. Zen drops the empty
  // "runtime context: none" reminder and the approval switch notice, but keeps
  // nonempty runtime snapshots (for example Timeline maintenance checkpoints).
  const clearedNotice = {
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    content: [{ type: 'text', text: 'Current runtime context: none.' }],
  }
  const runtimeSnapshot = {
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'timeline:maintenance', text: 'checkpoint' }] },
    content: [{ type: 'text', text: 'checkpoint' }],
  }
  const originalProject = (sections) => sections.length === 0 ? clearedNotice : runtimeSnapshot
  const runtimeContext = { project: originalProject }
  const actualUser = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'real user input' }] }
  const approvalNotice = { role: 'user', source: { kind: 'user-approval' }, content: [{ type: 'text', text: 'policy changed' }] }
  const fakeAgent = { runtimeContext, session: { surface: { nodes: [] } } }
  let nextMessages
  const preStep = listeners.get('agent/pre-step')
  const decision = await preStep({ agent: fakeAgent, turn: 1, step: 1 }, async () => {
    nextMessages = [approvalNotice, actualUser, clearedNotice, runtimeSnapshot]
    return { kind: 'enter', messages: nextMessages }
  })
  if (runtimeContext.project([]) !== undefined) throw new Error('empty runtime-context reminder was not filtered')
  if (runtimeContext.project([{ name: 'timeline:maintenance', text: 'checkpoint' }]) !== runtimeSnapshot) {
    throw new Error('nonempty runtime-context snapshot was incorrectly filtered')
  }
  if (decision.kind !== 'enter') throw new Error(`pre-step unexpectedly returned ${decision.kind}`)
  if (decision.messages.length !== 2 || decision.messages[0] !== actualUser || decision.messages[1] !== runtimeSnapshot) {
    throw new Error(`pre-step did not drop only the two intended notices: ${JSON.stringify(decision.messages)}`)
  }
  if (nextMessages.length !== 4) throw new Error('pre-step mutated the downstream message array')
  const second = await preStep({ agent: fakeAgent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [actualUser] }))
  if (second.messages.length !== 1 || runtimeContext.project([]) !== undefined) throw new Error('runtime-context filtering is not idempotent')
  for (const dispose of effectDisposers) dispose()
  if (runtimeContext.project !== originalProject) throw new Error('runtime-context projection was not restored when the plugin unloaded')
  console.log('system notices: empty runtime-context reminder and user-approval notice dropped; real user and nonempty snapshot kept')

  // 1.6.2: an old resumed session has its old persona in the protected system
  // head; DSH appends the new prompt as another system message. Both would be
  // sent by the OpenAI-compatible adapter. DSH only opens the step after
  // pre-step returns, so pre-step may collapse history but must not write a
  // system/message. The canonical head is replaced from agent/request instead,
  // then later turns are no-ops.
  const promptEvents = new Map()
  const promptNodes = []
  let promptSeq = 1
  const promptSession = {
    surface: { nodes: promptNodes },
    eventAt(seq) { return promptEvents.get(seq) },
    append(type, data, meta = {}) {
      const seq = ++promptSeq
      const event = { type, seq, data, ...meta }
      promptEvents.set(seq, event)
      if (meta.surfaceOp === 'append') promptNodes.push(seq)
      else if (meta.surfaceOp?.op === 'replace') {
        const start = promptNodes.indexOf(meta.surfaceOp.startSeq)
        const end = promptNodes.indexOf(meta.surfaceOp.endSeq)
        if (start < 0 || end < start) throw new Error('fake session: replacement range is not on the surface')
        promptNodes.splice(start, end - start + 1, seq)
      }
      return event
    },
    deriveEventMessage(event) { return event.data?.message },
  }
  const oldPrompt = '我处于极简模式。\n我没有上下文。\npwsh使用命令，tools查找工具。'
  const expectedPrompt = '我处于极简模式。\n我没有上下文。\nbash持久终端；tools查找工具。'
  promptEvents.set(1, {
    type: 'system/message',
    seq: 1,
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: oldPrompt }],
        source: { kind: 'system-prompt', sections: [{ name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 0 }], reset: true, complete: true },
      },
    },
  })
  promptEvents.set(2, {
    type: 'system/message',
    seq: 2,
    data: {
      message: {
        role: 'system',
        content: [{ type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' }, { type: 'text', text: expectedPrompt }],
        source: { kind: 'system-prompt', sections: [{ name: 'deployment:persona-prefix', order: 0, state: 'active', contentIndex: 1 }], reset: true, complete: true },
      },
    },
  })
  promptEvents.set(3, { type: 'user/message', seq: 3, data: { role: 'user', content: [{ type: 'text', text: 'old user turn' }], source: { kind: 'user' } } })
  promptNodes.push(1, 2, 3)
  promptSeq = 3
  const promptAgent = { session: promptSession, runtimeContext: { project: () => undefined } }
  const request = listeners.get('agent/request')
  const rewritten = await preStep({ agent: promptAgent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [actualUser] }))
  if (rewritten.kind !== 'enter') throw new Error(`pre-step unexpectedly returned ${rewritten.kind}`)
  if (promptNodes[0] !== 1) throw new Error('pre-step rewrote the system head before DSH opened the step')
  if ([...promptEvents.values()].some((event) => event.type === 'system/message' && event.seq > 2)) {
    throw new Error('pre-step appended a step-owned system/message')
  }
  if (!promptNodes.includes(promptSeq)) throw new Error('pre-step did not keep the collapse replacement on the surface')
  const beforeRequest = promptSeq
  const wrongStep = await request({ agent: promptAgent, turn: 1, step: 2, signal: new AbortController().signal }, async () => ({ sentinel: 'wrong-step' }))
  if (wrongStep.sentinel !== 'wrong-step' || promptSeq !== beforeRequest || promptNodes[0] !== 1) {
    throw new Error('agent/request rewrote a step that did not come from this turn\'s pre-step')
  }
  const config = await request({ agent: promptAgent, turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ sentinel: 'pass-through' }))
  if (config.sentinel !== 'pass-through') throw new Error('agent/request did not return the downstream config')
  const surfaceSystemNodes = promptNodes.filter((seq) => promptEvents.get(seq)?.type === 'system/message')
  if (promptNodes[0] === 1 || surfaceSystemNodes.length !== 1) throw new Error('old system head was not rewritten at request admission or the appended update was not collapsed')
  const cleanHead = promptEvents.get(promptNodes[0])
  if (cleanHead.type !== 'system/message') throw new Error('rewritten head is not a system/message')
  if (cleanHead.data.message.content.length !== 1 || cleanHead.data.message.content[0].text !== expectedPrompt) {
    throw new Error(`system head is not the clean current persona: ${JSON.stringify(cleanHead.data.message.content)}`)
  }
  const cleanSource = cleanHead.data.message.source
  if (cleanSource.reset !== true || cleanSource.complete !== true || cleanSource.sections?.length !== 1 || cleanSource.sections[0].contentIndex !== 0) {
    throw new Error(`rewritten system admission is not canonical: ${JSON.stringify(cleanSource)}`)
  }
  if (cleanHead.sourceEventSeqs?.length !== 1 || cleanHead.sourceEventSeqs[0] !== 1 || cleanHead.surfaceOp?.op !== 'replace') {
    throw new Error('rewritten head did not replace exactly the old head')
  }
  const stableSeq = promptSeq
  await preStep({ agent: promptAgent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [actualUser] }))
  await request({ agent: promptAgent, turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ sentinel: 'second-turn' }))
  if (promptSeq !== stableSeq) throw new Error('canonical system head was rewritten again on the next turn')
  console.log('system head: pre-step only collapses; agent/request replaces stale pwsh persona with clean bash persona inside the open step; next turn is a no-op')

  if (process.platform === 'win32') {
    let backend
    const runtimeScope = {
      terminals: { registerBackend(value) { backend = value; return () => {} } },
      logger: { info: (...a) => console.log('  [info]', ...a) },
    }
    await plugin.apply({ inject(dependencies, callback) { callback(runtimeScope) } }, { gitBashRuntime: true })
    if (backend?.type !== 'zen-git-bash') throw new Error('the bundled Git Bash backend was not registered')
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')
    const cachePrefix = path.join(localAppData, 'dsh-zen-preset', 'portablegit') + path.sep
    if (!backend.config?.shellPath?.startsWith(cachePrefix)) throw new Error(`backend shellPath is not in the per-user PortableGit cache: ${backend.config?.shellPath}`)
    if (backend.config.shellPath.includes(`${path.sep}node_modules${path.sep}`) || backend.config.shellPath.includes(`${path.sep}vendor${path.sep}`)) throw new Error('backend still points into the plugin install instead of the per-user cache')
    if (!backend.config?.shellPath?.endsWith('bin\\bash.exe')) throw new Error('backend does not point at bin\\bash.exe')
    console.log('bundled Git Bash backend:', backend.type, backend.config.shellPath)

    // Exercise the real installed dsh-tool-bash-persistent through the
    // leanBashTool branch. It must register exactly one bash tool, leave the
    // tools registry restored, and expose no prose on its command parameter.
    let registeredBash
    const bashTools = {
      register(definition) {
        if (registeredBash !== undefined) throw new Error('lean bash branch registered more than one tool')
        registeredBash = definition
        return () => {}
      },
    }
    const originalRegister = bashTools.register
    const bashScope = {
      tools: bashTools,
      get(name) { return name === 'tools' ? bashTools : undefined },
      terminals: {},
      workingDirectory: {},
      effect() { return () => {} },
      logger: { info() {}, warn() {}, error() {} },
    }
    await plugin.apply({ inject(_dependencies, callback) { callback(bashScope) } }, {
      leanBashTool: true,
      backendType: 'zen-git-bash',
      timeoutMs: 300000,
      maxOutputChars: 16000,
      description: '.',
    })
    if (registeredBash?.name !== 'bash') throw new Error('lean bash branch did not register bash')
    const expected = '{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}'
    if (JSON.stringify(registeredBash.parameters) !== expected) throw new Error(`bash schema is not minimal: ${JSON.stringify(registeredBash.parameters)}`)
    if (registeredBash.description !== '.') throw new Error(`unexpected tool description: ${JSON.stringify(registeredBash.description)}`)
    if (bashTools.register !== originalRegister) throw new Error('lean bash registration did not restore tools.register')
    console.log('lean bash schema:', JSON.stringify(registeredBash.parameters))
  }
  console.log('SMOKE OK')
}

main().catch((error) => {
  console.error('SMOKE FAILED:', error)
  process.exitCode = 1
})
