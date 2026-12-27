import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PsBashError, PsBashPool, PsBashSession, VENDORED_PSBASH_MODULE } from '../ps-bash.js'
import { createPsBashTool } from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const modulePath = VENDORED_PSBASH_MODULE
const rootScratch = mkdtempSync(path.join(tmpdir(), 'zen-psbash-test-'))
const scratch = path.join(rootScratch, 'work')
const fixture = path.join(rootScratch, 'fixture')
const results = []
const seenPids = new Set()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function check(name, fn) {
  const started = performance.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Math.round((performance.now() - started) * 10) / 10, detail: detail ?? '' })
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    results.push({ name, ok: false, error: error.stack ?? String(error) })
    console.log(`FAIL ${name}: ${error.stack ?? error}`)
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

async function gone(pid, ms = 4000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (!alive(pid)) return true
    await sleep(50)
  }
  return !alive(pid)
}

function rememberPid(session) {
  if (session.pid) seenPids.add(session.pid)
}

async function warmSession(extra = {}) {
  const session = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 5000, env: { ...process.env, PSBASH_ADAPTER_PARENT: 'inherited-通过' }, ...extra })
  const first = await session.run('echo ready')
  rememberPid(session)
  assert.equal(first.output, 'ready')
  return session
}

mkdirSync(path.join(fixture, 'sub'), { recursive: true })
mkdirSync(scratch, { recursive: true })
writeFileSync(path.join(fixture, 'c.md'), '# Title\nline 2\nline 3\n')
writeFileSync(path.join(fixture, 'd.md'), 'alpha\nbeta\ngamma\n')
writeFileSync(path.join(fixture, 'with space.md'), 'space\n')
writeFileSync(path.join(fixture, 'data.csv'), 'id,name,score\n1,alice,90\n2,bob,75\n3,carol,88\n')
writeFileSync(path.join(fixture, 'data.json'), '{"name":"alice","age":30,"tags":["a","b"],"nested":{"x":1}}\n')
writeFileSync(path.join(scratch, 'sample.txt'), 'alpha\r\nbeta\r\n')
writeFileSync(path.join(scratch, '中文 名字.txt'), '你好\n')

let session
try {
  await check('cold first call starts one worker and returns ready', async () => {
    const t = performance.now()
    session = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 5000, env: { ...process.env, PSBASH_ADAPTER_PARENT: 'inherited-通过' } })
    const r = await session.run('echo ready; seq 1 3 | wc -l')
    rememberPid(session)
    const wall = performance.now() - t
    assert.equal(r.exitCode, 0)
    assert.equal(r.output, 'ready\n3')
    assert.equal(r.stderr, '')
    assert.ok(session.pid > 0)
    assert.notEqual(session.pid, process.pid)
    return `pid=${session.pid}, wall=${Math.round(wall)}ms, server=${Math.round(r.elapsedMs)}ms`
  })

  const functional = [
    ['newlines and printf', 'printf "a\\nb\\n"', 'a\nb', 0],
    ['no trailing newline', 'printf "no-newline"', 'no-newline', 0],
    ['unicode and emoji', 'echo "中文 文件 café 🙂"', '中文 文件 café 🙂', 0],
    ['heredoc multiline transport', "cat <<'EOF'\n第一行\nhello world\nEOF", '第一行\nhello world', 0],
    ['quotes and special characters', String.raw`printf '%s\n' 'a"b' 'c\d' '$HOME' '\tliteral'`, 'a"b\nc\\d\n$HOME\n\\tliteral', 0],
    ['pwd gives text, forward slashes', 'pwd', fixture.replaceAll('\\', '/'), 0],
    ['awk via pipe', "awk -F, 'NR>1{print $2, $3}' data.csv", 'alice 90\nbob 75\ncarol 88', 0],
    ['jq scalars', "jq -r '.name, .nested.x' data.json", 'alice\n1', 0],
    ['jq array', "jq -r '.tags | join(\",\")' data.json", 'a,b', 0],
    ['grep recursive and sort', "grep -rn 'line' c.md d.md | sort", 'c.md:2:line 2\nc.md:3:line 3', 0],
    ['for loop, glob, unicode names', "for f in *.md; do echo \"[$f]\"; done", '[c.md]\n[d.md]\n[with space.md]', 0],
    ['process substitution', 'diff <(echo a) <(echo a) && echo same', 'same', 0],
    ['node child with Unicode stdout', `node -e 'console.log(JSON.stringify({sum:1+2,text:"中文"}))'`, '{"sum":3,"text":"中文"}', 0],
    ['git child', 'git --version', /^git version /, 0],
    ['parent env inherited', 'printf "%s" "$PSBASH_ADAPTER_PARENT"', 'inherited-通过', 0],
    ['non-zero exit from last command', 'exit 5', '', 5],
    ['false returns status 1', 'false', '', 1],
    ['pipeline failure under pipefail', 'set -euo pipefail; false | true; echo unreachable', '', 1],
    ['unknown command is 127', 'nonexistent_psbash_cmd_xyz', /command not found/, 127],
    ['grep no match status 1, empty output', 'echo x | grep y', '', 1],
    ['stderr and exit status are modeled', 'echo out-line; echo err-line >&2; exit 7', 'out-line\nerr-line', 7],
    ['mixed stream order preserved', 'echo out1; echo err1 >&2; echo out2; exit 3', 'out1\nerr1\nout2', 3],
    ['cd works inside one command', 'cd sub && pwd', fixture.replaceAll('\\', '/') + '/sub', 0],
  ]
  for (const [name, command, expected, exitCode] of functional) {
    await check(name, async () => {
      const pidBefore = session.pid
      const t = performance.now()
      const r = await session.run(command)
      const wall = performance.now() - t
      assert.equal(r.exitCode, exitCode, `exit code; output=${JSON.stringify(r.output)} stderr=${JSON.stringify(r.stderr)}`)
      if (expected instanceof RegExp) assert.match(r.output, expected)
      else assert.equal(r.output, expected)
      assert.equal(session.pid, pidBefore, 'ordinary command keeps the same warm worker')
      return `${r.elapsedMs.toFixed(1)}ms (wall ${wall.toFixed(1)}ms)`
    })
  }

  await check('native stderr is separated from stdout', async () => {
    const r = await session.run('node -e \'console.error("native-stderr"); console.log("native-stdout")\'')
    assert.equal(r.exitCode, 0)
    assert.equal(r.stdout, 'native-stdout')
    assert.equal(r.stderr, 'native-stderr')
    assert.match(r.output, /native-stdout/)
    assert.match(r.output, /native-stderr/)
    assert.ok(r.stderr.length > 0)
    return ''
  })

  await check('cwd resets after cd; shell export does not leak', async () => {
    const a = await session.run('export PSBASH_ADAPTER_TEST=leaked; echo "$PSBASH_ADAPTER_TEST"')
    assert.equal(a.output, 'leaked')
    const b = await session.run('pwd; echo "x${PSBASH_ADAPTER_TEST}x"')
    assert.equal(b.output, `${fixture.replaceAll('\\', '/')}\nxx`)
    return ''
  })

  await check('stdout redirect writes text file; Unicode filename intact', async () => {
    const r = await session.run('printf "你好\\nworld\\n" > out.txt; cat "中文 名字.txt"; cat out.txt', { cwd: scratch })
    assert.equal(r.exitCode, 0)
    assert.equal(r.output, '你好\n你好\nworld')
    const bytes = readFileSync(path.join(scratch, 'out.txt'))
    assert.equal(bytes.toString('utf8'), '你好\nworld\n')
    assert.ok(existsSync(path.join(scratch, '中文 名字.txt')))
    return `out.txt bytes=${JSON.stringify([...bytes])}`
  })

  await check('CRLF redirection byte fidelity is measured (known risk)', async () => {
    const r = await session.run('cat sample.txt > roundtrip.txt', { cwd: scratch })
    assert.equal(r.exitCode, 0)
    const before = readFileSync(path.join(scratch, 'sample.txt'))
    const after = readFileSync(path.join(scratch, 'roundtrip.txt'))
    return `input=${JSON.stringify([...before])} output=${JSON.stringify([...after])} identical=${before.equals(after)}`
  })

  await check('binary data through stdout is measured (known risk)', async () => {
    const r = await session.run('printf "\\000\\001\\002abc" | wc -c', { cwd: scratch })
    assert.equal(r.exitCode, 0)
    assert.equal(r.output, '6')
    return 'NUL-containing pipeline worked for byte count only'
  })

  await check('parallel calls are serialized and share one warm worker', async () => {
    const pid = session.pid
    const t = performance.now()
    const first = session.run('sleep 0.25; echo A')
    const second = session.run('echo B')
    const [a, b] = await Promise.all([first, second])
    const wall = performance.now() - t
    assert.equal(a.output, 'A')
    assert.equal(b.output, 'B')
    assert.equal(session.pid, pid)
    assert.ok(wall >= 240, `expected serialization, wall=${wall}`)
    return `wall=${Math.round(wall)}ms, same pid=${pid}`
  })

  await check('timeout kills worker, next call starts clean worker', async () => {
    const s = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 1200 })
    try {
      await s.run('echo first')
      const p1 = s.pid
      rememberPid(s)
      const t = performance.now()
      await assert.rejects(s.run('sleep 30'), (e) => e instanceof PsBashError && e.code === 'PSBASH_TIMEOUT')
      const elapsed = performance.now() - t
      assert.ok(elapsed < 5000, `timeout took ${elapsed}`)
      assert.equal(s.pid, null)
      assert.ok(await gone(p1), 'timed-out worker process should be gone')
      const r = await s.run('echo recovered')
      rememberPid(s)
      assert.equal(r.output, 'recovered')
      assert.notEqual(s.pid, p1)
      assert.equal(s.stats.starts, 2)
      assert.equal(s.stats.timeouts, 1)
      return `timeout in ${Math.round(elapsed)}ms, pids ${p1}→${s.pid}`
    } finally { await s.dispose() }
  })

  await check('known pipeline hang is recoverable via timeout', async () => {
    const s = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 1200 })
    try {
      await s.run('echo start')
      const p1 = s.pid
      rememberPid(s)
      await assert.rejects(s.run('yes | FOO=1 head -n 1'), (e) => e.code === 'PSBASH_TIMEOUT')
      assert.ok(await gone(p1))
      const r = await s.run('echo after-hang')
      rememberPid(s)
      assert.equal(r.output, 'after-hang')
      return `previous hang still reproduced; recovered with new pid ${s.pid}`
    } finally { await s.dispose() }
  })

  await check('timeout kills spawned external process tree', async () => {
    const s = new PsBashSession({ modulePath, cwd: scratch, timeoutMs: 2200 })
    try {
      await s.run('echo warm')
      const p1 = s.pid
      rememberPid(s)
      const pidFile = path.join(scratch, 'child.pid')
      rmSync(pidFile, { force: true })
      await assert.rejects(s.run(`node -e 'const fs=require("fs");fs.writeFileSync("child.pid",String(process.pid));setTimeout(()=>{},60000)'`), (e) => e.code === 'PSBASH_TIMEOUT')
      const childPid = Number(readFileSync(pidFile, 'utf8'))
      assert.ok(childPid > 0)
      assert.ok(await gone(p1), 'worker should be stopped')
      assert.ok(await gone(childPid), 'external node child should also be stopped')
      const r = await s.run('echo tree-recovered')
      rememberPid(s)
      assert.equal(r.output, 'tree-recovered')
      return `killed worker ${p1} and child ${childPid}; restarted pid ${s.pid}`
    } finally { await s.dispose() }
  })

  await check('AbortSignal retires worker and next call recovers', async () => {
    const s = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 10000 })
    try {
      await s.run('echo warm')
      const p1 = s.pid
      rememberPid(s)
      const controller = new AbortController()
      const pending = s.run('sleep 30', { signal: controller.signal })
      setTimeout(() => controller.abort(), 250)
      await assert.rejects(pending, (e) => e.name === 'AbortError')
      assert.ok(await gone(p1))
      const r = await s.run('echo after-abort')
      rememberPid(s)
      assert.equal(r.output, 'after-abort')
      assert.notEqual(s.pid, p1)
      return `aborted; pids ${p1}→${s.pid}`
    } finally { await s.dispose() }
  })

  await check('unexpected worker death is recovered automatically', async () => {
    const s = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 5000 })
    try {
      await s.run('echo warm')
      const p1 = s.pid
      rememberPid(s)
      process.kill(p1)
      for (let i = 0; i < 40 && s.pid !== null; i += 1) await sleep(50)
      assert.equal(s.pid, null)
      const r = await s.run('echo after-crash')
      rememberPid(s)
      assert.equal(r.output, 'after-crash')
      assert.notEqual(s.pid, p1)
      return `pids ${p1}→${s.pid} after external kill`
    } finally { await s.dispose() }
  })

  await check('bounded output truncates, adds marker, keeps worker usable', async () => {
    const s = new PsBashSession({ modulePath, cwd: fixture, timeoutMs: 5000, maxOutputChars: 256 })
    try {
      const r = await s.run('seq 1 1000')
      rememberPid(s)
      assert.equal(r.exitCode, 0)
      assert.equal(r.truncated, true)
      assert.ok(r.output.length <= 256, `length ${r.output.length}`)
      assert.match(r.text, /<response clipped><NOTE>/)
      const next = await s.run('echo still-warm')
      assert.equal(next.output, 'still-warm')
      assert.equal(s.pid, r.pid)
      return `output chars=${r.output.length}, marker appended, next call same pid`
    } finally { await s.dispose() }
  })

  await check('pool: separate owners get separate workers; dispose cleans up', async () => {
    const pool = new PsBashPool({ modulePath, cwd: fixture, timeoutMs: 5000 })
    try {
      const a = {}
      const b = {}
      const [ra, rb] = await Promise.all([pool.run(a, 'echo A; sleep 0.1'), pool.run(b, 'echo B')])
      assert.equal(ra.output, 'A')
      assert.equal(rb.output, 'B')
      const sa = pool.sessionFor(a)
      const sb = pool.sessionFor(b)
      rememberPid(sa); rememberPid(sb)
      const [pa, pb] = [sa.pid, sb.pid]
      assert.notEqual(pa, pb)
      await pool.disposeOwner(a)
      assert.ok(await gone(pa), 'disposed owner worker stops')
      assert.ok(alive(pb), 'other owner worker stays alive')
      const rb2 = await pool.run(b, 'echo B2')
      assert.equal(rb2.output, 'B2')
      assert.equal(sb.pid, pb)
      await pool.disposeAll()
      assert.ok(await gone(pb), 'disposeAll stops remaining workers')
      return `pids ${pa}, ${pb}`
    } finally { await pool.disposeAll() }
  })

  await check('warm latency sample: 60 calls', async () => {
    const samples = []
    const commands = ['echo ok', 'pwd', 'seq 1 3 | wc -l', "jq -r '.name' data.json", 'printf "%s" "中文"']
    let previousPid = session.pid
    for (let i = 0; i < 60; i += 1) {
      const t = performance.now()
      const r = await session.run(commands[i % commands.length])
      const wall = performance.now() - t
      assert.equal(r.exitCode, 0)
      assert.equal(session.pid, previousPid)
      samples.push({ wall, server: r.elapsedMs })
    }
    const sorted = samples.map((v) => v.wall).sort((a, b) => a - b)
    const percentile = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
    const detail = { n: sorted.length, min: +sorted[0].toFixed(2), median: +((sorted[29] + sorted[30]) / 2).toFixed(2), p95: +percentile(95).toFixed(2), max: +sorted.at(-1).toFixed(2), serverMedian: +samples.map((v) => v.server).sort((a, b) => a - b)[30].toFixed(2) }
    if (process.env.PSBASH_TEST_WARM_PATH) writeFileSync(process.env.PSBASH_TEST_WARM_PATH, JSON.stringify({ samples, summary: detail }, null, 2))
    return JSON.stringify(detail)
  })

  await check('tool glue resolves cwd, returns text string, and propagates non-zero status', async () => {
    const pool = new PsBashPool({ timeoutMs: 5000 })
    try {
      let ensuredOwner
      let ensuredSignal
      const tool = createPsBashTool(pool, {
        workingDirectory: { async ensure(owner, signal) { ensuredOwner = owner; ensuredSignal = signal; return fixture } },
      })
      assert.equal(tool.name, 'bash')
      assert.equal(tool.description, '.')
      assert.deepEqual(tool.parameters, { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] })
      assert.equal(tool.isConcurrencySafe(), false)
      const owner = {}
      const controller = new AbortController()
      const text = await tool.execute({ command: 'pwd' }, { agent: owner, signal: controller.signal })
      assert.equal(typeof text, 'string')
      assert.equal(text, fixture.replaceAll('\\', '/'))
      assert.equal(ensuredOwner, owner)
      assert.equal(ensuredSignal, controller.signal)
      const failed = await tool.execute({ command: 'echo oops >&2; exit 7' }, { agent: owner, signal: controller.signal })
      assert.equal(typeof failed, 'string')
      assert.match(failed, /oops/)
      assert.match(failed, /\[exit code: 7\]$/)
      await assert.rejects(tool.execute({ command: '   ' }, { agent: owner }), /non-empty string/)
      await assert.rejects(tool.execute({ command: 'echo x' }, {}), /no owning agent/)
      return `tool output is string; exit preserved; pid=${pool.sessionFor(owner).pid}`
    } finally { await pool.disposeAll() }
  })

  await check('all workers created by the suite are gone after disposal', async () => {
    if (session) await session.dispose()
    assert.ok(session.pid === null)
    for (const pid of seenPids) assert.ok(await gone(pid), `pid ${pid} still alive`)
    return `checked ${seenPids.size} worker pids`
  })
} finally {
  if (session) await session.dispose().catch(() => {})
  rmSync(rootScratch, { recursive: true, force: true })
}

const failed = results.filter((r) => !r.ok)
if (process.env.PSBASH_TEST_RESULT_PATH) writeFileSync(process.env.PSBASH_TEST_RESULT_PATH, JSON.stringify({ date: new Date().toISOString(), passed: results.length - failed.length, failed: failed.length, results, workerPids: [...seenPids] }, null, 2))
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exitCode = failed.length > 0 ? 1 : 0
