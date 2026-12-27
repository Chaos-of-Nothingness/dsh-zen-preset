/**
 * Regression tests for the bundled PortableGit runtime and real Git Bash.
 * Run with: node scripts/portablegit-test.mjs
 * Set DSH_ZEN_TEST_COLD=1 to also exercise a first copy into a temporary cache.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  PORTABLE_GIT_ARCHIVE_SHA256,
  PORTABLE_GIT_DISPLAY_VERSION,
  PORTABLE_GIT_VERSION,
  PORTABLE_GIT_VENDOR_RUNTIME,
  PortableGitError,
  ensurePortableGit,
  portableGitCacheRoot,
  portableGitCacheStatus,
  probePortableGit,
} from '../portable-git.js'

const scratch = mkdtempSync(path.join(os.tmpdir(), 'zen-gitbash-test-'))
const fixture = path.join(scratch, 'work')
mkdirSync(path.join(fixture, 'search', 'node_modules'), { recursive: true })
mkdirSync(path.join(fixture, 'search', 'src'), { recursive: true })
mkdirSync(path.join(fixture, 'sub dir'), { recursive: true })
writeFileSync(path.join(fixture, 'search', 'node_modules', 'hit.txt'), 'TODO dependency\n')
writeFileSync(path.join(fixture, 'search', 'src', 'a.txt'), 'TODO source\n')
writeFileSync(path.join(fixture, 'data.csv'), 'id,name,score\n1,alice,90\n2,bob,75\n3,carol,88\n')
writeFileSync(path.join(fixture, '中文 文件.txt'), '你好 🙂\n')
writeFileSync(path.join(fixture, 'with space.txt'), 'space\n')

const results = []
const bashPath = existsSync(path.join(portableGitCacheRoot(), 'portablegit-2.56.1.2-x64', 'bin', 'bash.exe'))
  ? path.join(portableGitCacheRoot(), 'portablegit-2.56.1.2-x64', 'bin', 'bash.exe')
  : undefined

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

function isolatedEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^path$/i.test(key) || /^(GIT_EXEC_PATH|GIT_CONFIG_SYSTEM|GIT_CONFIG_GLOBAL|GIT_TEMPLATE_DIR|EXEPATH|MSYSTEM|MSYSTEM_PREFIX|MSYSTEM_CARCH|MINGW_PREFIX|MINGW_CHOST)$/i.test(key)) delete env[key]
  }
  env.Path = `${process.env.SystemRoot || 'C:\\Windows'}\\System32;${process.env.SystemRoot || 'C:\\Windows'}`
  env.MSYSTEM = 'MINGW64'
  return env
}

function runBash(script, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bashPath, ['--noprofile', '--norc', '-c', script], {
      cwd: options.cwd ?? fixture,
      env: { ...isolatedEnv(), ...(options.env ?? {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdoutChunks = []
    const stderrChunks = []
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* gone */ }
      finish(reject, new Error(`bash timed out after ${options.timeoutMs ?? 15_000} ms\nstdout: ${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr: ${Buffer.concat(stderrChunks).toString('utf8')}`))
    }, options.timeoutMs ?? 15_000)
    child.stdout.on('data', (chunk) => { stdoutChunks.push(chunk) })
    child.stderr.on('data', (chunk) => { stderrChunks.push(chunk) })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code, signal) => {
      const rawStdout = Buffer.concat(stdoutChunks)
      const rawStderr = Buffer.concat(stderrChunks)
      finish(resolve, { code, signal, stdout: rawStdout.toString('utf8'), stderr: rawStderr.toString('utf8'), rawStdout, rawStderr })
    })
  })
}

function out(result) {
  return result.stdout.replaceAll('\r\n', '\n').replace(/\n$/, '')
}

let runtime
try {
  await check('runtime cache is ready and points inside the per-user cache', async () => {
    runtime = await ensurePortableGit()
    assert.equal(runtime.version, PORTABLE_GIT_VERSION)
    assert.equal(runtime.archiveSha256, PORTABLE_GIT_ARCHIVE_SHA256)
    assert.equal(runtime.cacheHit, true)
    assert.ok(runtime.bashPath.startsWith(path.join(os.homedir(), 'AppData', 'Local', 'dsh-zen-preset', 'portablegit')))
    assert.ok(existsSync(runtime.bashPath))
    assert.ok(existsSync(PORTABLE_GIT_VENDOR_RUNTIME))
    return runtime.root
  })

  await check('cache status reports a complete initialized runtime', async () => {
    const status = portableGitCacheStatus()
    assert.equal(status.ready, true)
    assert.ok(status.files > 9000, `only ${status.files} files`)
    assert.ok(status.bytes > 400_000_000, `only ${status.bytes} bytes`)
    return `${status.files} files, ${Math.round(status.bytes / 1e6)} MB`
  })

  await check('probe uses bundled Git and bundled Bash only', async () => {
    const text = await probePortableGit(runtime.root)
    assert.match(text, /^BASH=5\.3\./m)
    assert.ok(text.includes(`GIT=git version ${PORTABLE_GIT_DISPLAY_VERSION}`))
    const execLine = text.split(/\r?\n/).find((line) => line.startsWith('EXEC='))
    assert.ok(execLine.includes(runtime.root.replaceAll('\\', '/')), execLine)
    assert.ok(text.includes('TMP='))
    return text.split(/\r?\n/).slice(0, 3).join(' | ')
  })

  await check('an invalid vendor source is rejected without copying', async () => {
    await assert.rejects(
      ensurePortableGit({ cacheRoot: path.join(scratch, 'empty-cache'), sourceRoot: path.join(scratch, 'no-runtime') }),
      (error) => error instanceof PortableGitError && error.code === 'PORTABLEGIT_VENDOR_INVALID',
    )
  })

  if (process.env.DSH_ZEN_TEST_COLD === '1') {
    await check('cold copy builds a second cache and the next call hits it', async () => {
      const cacheRoot = path.join(scratch, 'cold-cache')
      const first = await ensurePortableGit({ cacheRoot })
      assert.equal(first.cacheHit, false)
      assert.ok(first.elapsedMs > 0)
      const second = await ensurePortableGit({ cacheRoot })
      assert.equal(second.cacheHit, true)
      assert.equal(portableGitCacheStatus(cacheRoot).ready, true)
      const probe = await probePortableGit(first.root)
      assert.ok(probe.includes(`GIT=git version ${PORTABLE_GIT_DISPLAY_VERSION}`))
      return `cold=${first.elapsedMs}ms, files=${portableGitCacheStatus(cacheRoot).files}`
    })
  }

  const functional = [
    ['Bash version is real GNU Bash 5.3', 'printf "%s\\n" "$BASH_VERSION"; bash --version | head -n1', /^5\.3\.\d+\(1\)-release\nGNU bash, version 5\.3\./, 0],
    ['select accepts a choice from stdin', "select x in alpha beta; do echo PICK=$x; break; done <<< '2'", 'PICK=beta', 0],
    ['coproc runs and returns its output', "coproc C { printf 'hello\\n'; }; read -r line <&\"${C[0]}\"; wait \"$C_PID\"; echo COPROC=$line", 'COPROC=hello', 0],
    ['EXIT trap runs', "trap 'echo TRAP_EXIT' EXIT; echo BODY", 'BODY\nTRAP_EXIT', 0],
    ['USR1 trap runs', "trap 'echo GOT_USR1' USR1; kill -USR1 $$; echo AFTER", 'GOT_USR1\nAFTER', 0],
    ['NAME=value pipe stage does not hang on endless producer', 'yes | FOO=1 head -n1; echo rc=$?', 'y\nrc=0', 0],
    ['background job can be waited for', 'sleep 0.05 & p=$!; wait "$p"; echo JOB=$?', 'JOB=0', 0],
    ['arrays, quoting and Unicode', "arr=(one 'two words' 三); for x in \"${arr[@]}\"; do printf '<%s>\\n' \"$x\"; done", '<one>\n<two words>\n<三>', 0],
    ['awk, sort and wc pipeline', "awk -F, 'NR>1{print $2, $3}' data.csv | sort -k2,2nr | head -n2 | wc -l", '2', 0],
    ['sed in-place edit', "printf 'alpha\\nbeta\\n' > edit.txt; sed -i 's/beta/BETA/' edit.txt; cat edit.txt; rm -f edit.txt", 'alpha\nBETA', 0],
    ['command substitution strips trailing newlines only', "x=$(printf 'a\\n\\n'); printf '<%s>' \"$x\"", '<a>', 0],
    ['glob handles spaces and Unicode names', 'printf "%s\\n" *.txt | LC_ALL=C sort', 'with space.txt\n中文 文件.txt', 0],
    ['set -euo pipefail stops on pipeline failure', 'set -euo pipefail; false | true; echo unreachable', '', 1],
    ['non-zero exit and stderr stay separate', "printf 'out\\n'; printf 'err\\n' >&2; exit 7", 'out', 7],
    ['timeout returns GNU status 124', 'timeout 0.2s sleep 5; echo status=$?', 'status=124', 0],
    ['git resolves to the bundled runtime', 'command -v git; git --version', /^\/ucrt64\/bin\/git\ngit version 2\.56\.1\.windows\.2$/, 0],
    ['jq is not bundled by Git for Windows', 'command -v jq >/dev/null; echo status=$?', 'status=1', 0],
  ]

  for (const [name, script, expected, status] of functional) {
    await check(name, async () => {
      const result = await runBash(script)
      assert.equal(result.code, status, `stderr: ${result.stderr}`)
      const actual = out(result)
      if (expected instanceof RegExp) assert.match(actual, expected)
      else assert.equal(actual, expected)
      return `exit ${result.code}`
    })
  }

  await check('grep -r includes node_modules like GNU grep', async () => {
    const result = await runBash("grep -r TODO search | LC_ALL=C sort")
    assert.equal(result.code, 0)
    assert.equal(out(result), 'search/node_modules/hit.txt:TODO dependency\nsearch/src/a.txt:TODO source')
  })

  await check('CRLF bytes survive printf, cat, cp and head', async () => {
    const result = await runBash("printf 'a\\r\\nb\\r\\n' > crlf.txt; cp crlf.txt crlf.copy; head -c 6 crlf.copy")
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'a\r\nb\r\n')
    const expected = [97, 13, 10, 98, 13, 10]
    assert.deepEqual([...readFileSync(path.join(fixture, 'crlf.txt'))], expected)
    assert.deepEqual([...readFileSync(path.join(fixture, 'crlf.copy'))], expected)
  })

  await check('MSYS sed text mode strips CR (recorded platform difference)', async () => {
    const result = await runBash("sed 's/b/B/' crlf.txt > crlf.sed; sed -i 's/a/A/' crlf.sed")
    assert.equal(result.code, 0)
    // Unlike native GNU sed on Linux, Git for Windows' MSYS sed opens text
    // files without O_BINARY and turns CRLF into LF. This is real Git Bash
    // behaviour, not an adapter artefact; keep it visible in the regression.
    assert.deepEqual([...readFileSync(path.join(fixture, 'crlf.sed'))], [65, 10, 66, 10])
  })

  await check('binary bytes survive printf, cat, cp and head', async () => {
    const result = await runBash("printf '\\000\\001\\377\\376\\r\\n' > raw.bin; cp raw.bin raw.copy; head -c 6 raw.bin; cat raw.copy > raw.cat")
    assert.equal(result.code, 0)
    const expected = [0, 1, 255, 254, 13, 10]
    assert.deepEqual([...result.rawStdout], expected)
    assert.deepEqual([...readFileSync(path.join(fixture, 'raw.bin'))], expected)
    assert.deepEqual([...readFileSync(path.join(fixture, 'raw.copy'))], expected)
    assert.deepEqual([...readFileSync(path.join(fixture, 'raw.cat'))], expected)
  })

  await check('starts in the supplied working directory', async () => {
    const dir = path.join(fixture, 'sub dir')
    const result = await runBash('pwd -W', { cwd: dir })
    assert.equal(result.code, 0)
    assert.equal(out(result).toLowerCase(), dir.replaceAll('\\', '/').toLowerCase())
  })

  await check('explicit child environment reaches a clean Bash', async () => {
    const result = await runBash('printf "<%s>" "$DSH_ZEN_GITBASH_TEST_VALUE"', { env: { DSH_ZEN_GITBASH_TEST_VALUE: 'present' } })
    assert.equal(result.code, 0)
    assert.equal(out(result), '<present>')
  })
} finally {
  const failed = results.filter((entry) => !entry.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  try {
    const target = path.resolve(fixture)
    if (target.startsWith(path.resolve(scratch)) && target !== path.resolve(scratch)) rmSync(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 })
  } catch { /* temp cleanup is best effort */ }
  if (failed.length > 0) process.exitCode = 1
}
