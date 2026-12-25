/**
 * Rebuild the exact request a zen session sends, from the real sources.
 *
 * The two tool schemas come from `defineTool` itself, not from a hand copy, so
 * this preview cannot drift from what the plugin actually registers. The system
 * prompt comes from the patch, with the memory variable resolved the way the
 * plugin resolves it.
 *
 * Run with the dsh Electron binary:
 *   ELECTRON_RUN_AS_NODE=1 <DeepSeek Harness.exe> scripts/preview-request.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const INSTALL = process.env.DSH_INSTALL_DIR
const ROOT = path.resolve(__dirname, '..')
const req = createRequire(path.join(INSTALL, 'package.json'))
const { defineTool } = req('@deepseek-ai/dsh-tools')

// ── system prompt: read the patch, resolve the variable ──────────────────

const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
const personaMatch = /prefix: \|\n((?:                .*\n)+?)(?=\s+complete:)/.exec(patch)
if (personaMatch === null) throw new Error('could not read the persona prefix from cordis.patch.yml')
const persona = personaMatch[1].split('\n').map((line) => line.trim()).filter(Boolean).join('\n')

const memoryPath = /memoryPath: (\S+)/.exec(patch)?.[1] ?? '.zen/memory.md'
const cwd = process.cwd()
const system = persona.replaceAll('{{zen_memory_path}}', path.join(cwd, memoryPath))

// ── the two tools, built the way index.js builds them ────────────────────

const noop = { schema: { type: 'string' }, render: () => [] }

const pwsh = defineTool({
  name: 'pwsh',
  description: '',
  parameters: { command: { type: 'string', required: true } },
  output: noop,
  execute: async () => '',
})

const tools = defineTool({
  name: 'tools',
  description: 'query is for search; names is for load and unload.',
  parameters: {
    mode: { type: 'string', required: true, enum: ['search', 'load', 'unload'] },
    query: { type: 'string' },
    names: { type: 'array', items: { type: 'string' } },
  },
  output: noop,
  execute: async () => '',
})

const wire = (tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })

const request = {
  model: 'deepseek-flash',
  stream: true,
  thinking: { type: 'enabled' },
  output_config: { effort: 'high' },
  max_tokens: 8192,
  system,
  messages: [{ role: 'user', content: [{ type: 'text', text: '<用户在这一回合说的话>' }] }],
  tools: [wire(pwsh), wire(tools)],
}

// ── report, using the token meter's own heuristic (characters / 4) ───────

const tokens = (value) => Math.ceil(JSON.stringify(value, null, 0).length / 4)

const rows = [
  ['system（persona 渲染后）', tokens(system)],
  ['tools[0] pwsh', tokens(request.tools[0])],
  ['tools[1] tools', tokens(request.tools[1])],
  ['messages（一条 user）', tokens(request.messages[0])],
]

const out = path.join(ROOT, '..', 'deliverables', 'zen-request-preview.json')
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, JSON.stringify(request, null, 2))

console.log('=== system ===')
console.log(system)
console.log()
console.log('=== 各部分 token 估算（字符/4，与 token-meter 同口径）===')
let total = 0
for (const [label, count] of rows) {
  total += count
  console.log(`${label.padEnd(26)} ${String(count).padStart(5)}`)
}
console.log('-'.repeat(33))
console.log(`${'固定底座合计'.padEnd(26)} ${String(total).padStart(5)}`)
console.log()
console.log('preview:', out)
