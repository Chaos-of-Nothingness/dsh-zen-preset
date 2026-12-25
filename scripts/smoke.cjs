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
const path = require('node:path')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')
const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))

/** Row ids whose tool rejects a blank description, plus the field it reads. */
const NON_EMPTY_DESCRIPTION_ROWS = ['shell-pwsh', 'shell-bash']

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

  // The `tools` tool is a plain definition object, so the only installed
  // package this plugin imports is dsh-llm. If that stops resolving, the
  // collapse throws on every turn — worth catching here.
  req.resolve('@deepseek-ai/dsh-llm')
  console.log('module resolution: dsh-llm reachable')

  const plugin = req(path.join(ROOT, 'index.js'))
  console.log('name:', plugin.name)
  console.log('inject:', JSON.stringify(plugin.inject))
  console.log('apply:', typeof plugin.apply)

  const registered = []
  const variables = []
  const listeners = new Map()

  const toolsRegistry = {
    register(definition) {
      registered.push(definition.name)
      return () => {}
    },
    getAll: () => [],
    get: () => undefined,
    restrict: () => () => {},
  }

  const ctx = {
    logger: { warn: (...a) => console.log('  [warn]', ...a), error: (...a) => console.log('  [error]', ...a) },
    get(name) {
      if (name === 'tools') return toolsRegistry
      if (name === 'systemPrompt') {
        return { variable: (key) => { variables.push(key); return () => {} } }
      }
      return undefined
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    effect() {
      return () => {}
    },
  }

  await plugin.apply(ctx, { memoryPath: '.zen/memory.md', truncate: true, pinned: [] })

  console.log('tools registered:', registered)
  console.log('prompt variables:', variables)
  console.log('listeners:', [...listeners.keys()])

  if (!registered.includes('tools')) throw new Error('the tools tool was not registered')
  if (!variables.includes('zen_memory_path')) throw new Error('the memory variable was not registered')
  if (!listeners.has('agent/pre-step')) throw new Error('the collapse listener was not registered')
  console.log('SMOKE OK')
}

main().catch((error) => {
  console.error('SMOKE FAILED:', error)
  process.exitCode = 1
})
