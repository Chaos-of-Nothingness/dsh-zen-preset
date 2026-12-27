/**
 * Reproducible latency comparison for the Windows Zen ps-bash adapter.
 *
 *   node scripts/psbash-bench.mjs
 *
 * Set PSBASH_BENCH_RESULT_PATH to also save the raw samples as JSON.
 * Git Bash is optional; without it only the adapter is measured.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PsBashSession } from '../ps-bash.js'

const GIT_BASH = process.env.PSBASH_GIT_BASH || 'C:\\Throne\\Tools\\Git\\bin\\bash.exe'
const root = mkdtempSync(path.join(tmpdir(), 'zen-psbash-bench-'))
const fixture = path.join(root, 'fixture')
mkdirSync(fixture, { recursive: true })
writeFileSync(path.join(fixture, 'c.md'), '# Title\nline 2\nline 3\n')
writeFileSync(path.join(fixture, 'd.md'), 'alpha\nbeta\ngamma\n')
writeFileSync(path.join(fixture, 'with space.md'), 'space\n')
writeFileSync(path.join(fixture, 'data.csv'), 'id,name,score\n1,alice,90\n2,bob,75\n3,carol,88\n')
writeFileSync(path.join(fixture, 'data.json'), '{"name":"alice","age":30,"tags":["a","b"],"nested":{"x":1}}\n')

const tasks = [
  { id: 'echo', command: 'echo ok' },
  { id: 'wc', command: 'seq 1 3 | wc -l' },
  { id: 'ls_sort', command: 'ls -1 *.md | sort' },
  { id: 'awk', command: "awk -F, 'NR>1{print $2}' data.csv | sort" },
  { id: 'grep', command: "grep -n 'line' c.md" },
  { id: 'sed', command: "sed 's/alpha/ALPHA/' d.md" },
  { id: 'node', command: "node -e 'console.log(1+2)'" },
]
const jqTask = { id: 'jq', command: "jq -r '.tags | join(\",\")' data.json" }
const summarize = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
  return { n: sorted.length, min: +sorted[0].toFixed(2), median: +((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2).toFixed(2), p95: +pick(0.95).toFixed(2), max: +sorted.at(-1).toFixed(2) }
}
const hasGitBash = existsSync(GIT_BASH)
const report = { generatedAt: new Date().toISOString(), cwd: fixture, node: process.version, gitBash: hasGitBash ? GIT_BASH : null, cold: [], warm: {}, notes: [] }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  for (let i = 0; i < 5; i += 1) {
    const session = new PsBashSession({ cwd: fixture, timeoutMs: 10000 })
    const t = performance.now()
    const r = await session.run('echo ready')
    const wall = performance.now() - t
    if (r.exitCode !== 0 || r.output !== 'ready') throw new Error(`cold sample failed: ${JSON.stringify(r)}`)
    report.cold.push({ wallMs: +wall.toFixed(2), serverMs: +r.elapsedMs.toFixed(2), pid: r.pid })
    await session.dispose()
    await sleep(150)
  }
  report.coldSummary = summarize(report.cold.map((v) => v.wallMs))

  const session = new PsBashSession({ cwd: fixture, timeoutMs: 10000 })
  try {
    for (const task of [...tasks, jqTask]) {
      for (let i = 0; i < 5; i += 1) await session.run(task.command)
      const rows = []
      for (let i = 0; i < 25; i += 1) {
        const t = performance.now()
        const r = await session.run(task.command)
        const wall = performance.now() - t
        if (r.exitCode !== 0) throw new Error(`${task.id} failed: ${JSON.stringify(r)}`)
        rows.push({ wall, server: r.elapsedMs, output: r.output })
      }
      const psOut = rows[0].output
      report.warm[task.id] = { psbash: { wall: summarize(rows.map((v) => v.wall)), server: summarize(rows.map((v) => v.server)), sampleOutput: psOut }, samples: rows.map((v) => ({ wall: +v.wall.toFixed(3), server: +v.server.toFixed(3) })) }
      if (hasGitBash && tasks.includes(task)) {
        const check = spawnSync(GIT_BASH, ['--noprofile', '--norc', '-c', task.command], { cwd: fixture, encoding: 'utf8', timeout: 10000, windowsHide: true })
        const gitOut = (check.stdout ?? '').replace(/\r\n/g, '\n').trimEnd()
        const same = check.status === 0 && gitOut === psOut
        if (!same) report.notes.push(`output differs for ${task.id}: ps-bash=${JSON.stringify(psOut)}, Git Bash=${JSON.stringify(gitOut)}, git status=${check.status}`)
        for (let i = 0; i < 3; i += 1) spawnSync(GIT_BASH, ['--noprofile', '--norc', '-c', task.command], { cwd: fixture, encoding: 'utf8', timeout: 10000, windowsHide: true })
        const gitTimes = []
        for (let i = 0; i < 25; i += 1) {
          const t = performance.now()
          const r = spawnSync(GIT_BASH, ['--noprofile', '--norc', '-c', task.command], { cwd: fixture, encoding: 'utf8', timeout: 10000, windowsHide: true })
          const wall = performance.now() - t
          if (r.status !== 0) throw new Error(`Git Bash ${task.id} failed: ${r.stderr}`)
          gitTimes.push(wall)
        }
        report.warm[task.id].gitBash = summarize(gitTimes)
        report.warm[task.id].outputsEqual = same
      }
      console.log(`${task.id.padEnd(8)} adapter wall median=${String(report.warm[task.id].psbash.wall.median).padStart(6)}ms p95=${String(report.warm[task.id].psbash.wall.p95).padStart(6)}ms` + (report.warm[task.id].gitBash ? ` | Git Bash median=${report.warm[task.id].gitBash.median}ms p95=${report.warm[task.id].gitBash.p95}ms outputsEqual=${report.warm[task.id].outputsEqual}` : ''))
    }
  } finally {
    await session.dispose()
  }
  console.log('cold first-call wall ms:', JSON.stringify(report.coldSummary), report.cold.map((v) => v.wallMs))
  if (report.notes.length > 0) console.log('NOTES:', report.notes)
  if (process.env.PSBASH_BENCH_RESULT_PATH) writeFileSync(process.env.PSBASH_BENCH_RESULT_PATH, JSON.stringify(report, null, 2))
} finally {
  rmSync(root, { recursive: true, force: true })
}
