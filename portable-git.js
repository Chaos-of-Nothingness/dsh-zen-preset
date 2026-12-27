/**
 * Bundled, pinned Git for Windows runtime for Zen mode on Windows.
 *
 * The plugin carries the official x64 PortableGit 2.56.1.2 tree (already
 * initialized by Git's own post-install step). Nothing is installed globally.
 * On first use the tree is copied with Node's filesystem API into a per-user
 * cache outside the plugin/workspace, probed with no installed Git on PATH,
 * and published atomically. Later calls reuse that verified cache.
 *
 * Why copy instead of executing in place? The plugin may be developed through
 * a junction into a workspace that carries DSH's Windows sandbox ACL. MSYS
 * programs cannot write their temporary files under that inherited deny ACE;
 * a normal per-user cache inherits ordinary permissions and works. Keeping
 * the runtime out of node_modules also keeps upgrades independent of a live
 * shell's executables.
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const VENDOR_DIR = path.join(HERE, 'vendor', 'portablegit')
const VENDOR_RUNTIME = path.join(VENDOR_DIR, 'runtime')

export const PORTABLE_GIT_VERSION = '2.56.1.2'
export const PORTABLE_GIT_DISPLAY_VERSION = '2.56.1.windows.2'
export const PORTABLE_GIT_RELEASE = 'v2.56.1.windows.2'
export const PORTABLE_GIT_ARCHIVE_NAME = 'PortableGit-2.56.1.2-64-bit.7z.exe'
export const PORTABLE_GIT_ARCHIVE_SHA256 = '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391'
export const PORTABLE_GIT_VENDOR_RUNTIME = VENDOR_RUNTIME

const RUNTIME_ID = `portablegit-${PORTABLE_GIT_VERSION}-x64`
const RUNTIME_MARKER = '.dsh-portablegit.json'
const RUNTIME_SCHEMA = 1
const OUTPUT_TAIL = 16_000

export class PortableGitError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PortableGitError'
    this.code = code
  }
}

function tail(text, limit = OUTPUT_TAIL) {
  return text.length <= limit ? text : text.slice(-limit)
}

function runProcess(file, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(file, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* already gone */ }
      finish(reject, new PortableGitError('PORTABLEGIT_TIMEOUT', `${path.basename(file)} did not finish within ${timeoutMs} ms\n${tail(stdout + stderr)}`))
    }, timeoutMs)
    timer.unref?.()
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout = tail(stdout + chunk) })
    child.stderr.on('data', (chunk) => { stderr = tail(stderr + chunk) })
    child.on('error', (error) => finish(reject, new PortableGitError('PORTABLEGIT_SPAWN_FAILED', `could not start ${file}: ${String(error?.message ?? error)}`, { cause: error })))
    child.on('close', (code, signal) => finish(resolve, { code, signal, stdout, stderr }))
  })
}

/** Environment that cannot accidentally select an installed Git or MSYS runtime. */
function isolatedEnvironment() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^path$/i.test(key) || /^(GIT_EXEC_PATH|GIT_CONFIG_SYSTEM|GIT_CONFIG_GLOBAL|GIT_TEMPLATE_DIR|EXEPATH|MSYSTEM|MSYSTEM_PREFIX|MSYSTEM_CARCH|MINGW_PREFIX|MINGW_CHOST)$/i.test(key)) {
      delete env[key]
    }
  }
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  env.Path = `${systemRoot}\\System32;${systemRoot}`
  env.MSYSTEM = 'MINGW64'
  return env
}

function readMarker(root) {
  try {
    const marker = JSON.parse(readFileSync(path.join(root, RUNTIME_MARKER), 'utf8'))
    if (marker?.schema !== RUNTIME_SCHEMA
      || marker.version !== PORTABLE_GIT_VERSION
      || marker.archiveSha256 !== PORTABLE_GIT_ARCHIVE_SHA256
      || marker.architecture !== 'x64') return null
    return marker
  } catch {
    return null
  }
}

function runtimeIsReady(root) {
  const marker = readMarker(root)
  if (marker === null) return null
  const required = [
    'bin/bash.exe',
    'usr/bin/bash.exe',
    'usr/bin/grep.exe',
    'usr/bin/sed.exe',
    'usr/bin/awk.exe',
    'usr/bin/find.exe',
    'usr/bin/tar.exe',
    'cmd/git.exe',
    'ucrt64/bin/git.exe',
    'etc/profile',
    'ucrt64/libexec/git-core/dlls-copied',
  ]
  if (existsSync(path.join(root, 'post-install.bat')) || existsSync(path.join(root, 'etc', 'post-install'))) return null
  if (!required.every((relative) => existsSync(path.join(root, relative)))) return null
  return marker
}

function infoFor(root, cacheHit, extra = {}) {
  return {
    root,
    bashPath: path.join(root, 'bin', 'bash.exe'),
    gitPath: path.join(root, 'cmd', 'git.exe'),
    version: PORTABLE_GIT_VERSION,
    archiveSha256: PORTABLE_GIT_ARCHIVE_SHA256,
    cacheHit,
    ...extra,
  }
}

/** Per-user cache, deliberately outside the workspace and the plugin directory. */
export function portableGitCacheRoot(env = process.env) {
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(local, 'dsh-zen-preset', 'portablegit')
}

/** Probe a runtime with no installed Git visible on PATH. */
export async function probePortableGit(root, options = {}) {
  const bashPath = path.join(root, 'bin', 'bash.exe')
  if (!existsSync(bashPath)) {
    throw new PortableGitError('PORTABLEGIT_PROBE_FAILED', `bundled Git Bash entry point is missing: ${bashPath}`)
  }
  const result = await runProcess(bashPath, [
    '--noprofile', '--norc', '-c',
    'printf "BASH=%s\\n" "$BASH_VERSION"; printf "GIT=%s\\n" "$(git --version)"; printf "EXEC=%s\\n" "$(git --exec-path)"; printf "TMP=%s\\n" "$(cd /tmp && pwd -W)"; printf probe > "${TMPDIR:-/tmp}/dsh-zen-portable-probe-$$" && rm -f "${TMPDIR:-/tmp}/dsh-zen-portable-probe-$$" || exit 31',
  ], { cwd: options.cwd ?? root, env: isolatedEnvironment(), timeoutMs: options.timeoutMs ?? 30_000 })
  const output = result.stdout.trim()
  if (result.code !== 0 || !output.includes(`GIT=git version ${PORTABLE_GIT_DISPLAY_VERSION}`)) {
    throw new PortableGitError('PORTABLEGIT_PROBE_FAILED', `bundled Git Bash probe failed (exit ${result.code ?? result.signal ?? 'unknown'})\n${tail(result.stdout + result.stderr)}`)
  }
  return output
}

/**
 * Ensure the bundled PortableGit runtime exists in the per-user cache and
 * return its entry points.
 * @param {{cacheRoot?: string, sourceRoot?: string, signal?: AbortSignal}} [options]
 */
export async function ensurePortableGit(options = {}) {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new PortableGitError('PORTABLEGIT_UNSUPPORTED', 'the bundled PortableGit runtime supports Windows x64 only')
  }
  if (options.signal?.aborted) throw options.signal.reason ?? new PortableGitError('PORTABLEGIT_ABORTED', 'PortableGit setup was aborted')

  const cacheBase = options.cacheRoot ?? process.env.DSH_ZEN_GITBASH_CACHE ?? portableGitCacheRoot()
  const root = path.join(cacheBase, RUNTIME_ID)
  const cached = runtimeIsReady(root)
  if (cached !== null) return infoFor(root, true, { installedAt: cached.installedAt })

  const sourceRoot = options.sourceRoot ?? VENDOR_RUNTIME
  if (runtimeIsReady(sourceRoot) === null) {
    throw new PortableGitError('PORTABLEGIT_VENDOR_INVALID', `bundled PortableGit runtime is missing or incomplete: ${sourceRoot}`)
  }
  if (options.signal?.aborted) throw options.signal.reason ?? new PortableGitError('PORTABLEGIT_ABORTED', 'PortableGit setup was aborted')

  mkdirSync(cacheBase, { recursive: true })
  const staging = path.join(cacheBase, `.staging-${RUNTIME_ID}-${process.pid}-${randomBytes(4).toString('hex')}`)
  const started = Date.now()
  try {
    // Node copies into a normal cache directory, so the extracted tree gets
    // ordinary inherited permissions regardless of where the plugin lives.
    await cp(sourceRoot, staging, { recursive: true, force: true, errorOnExist: false, dereference: false, verbatimSymlinks: true })
    if (options.signal?.aborted) throw options.signal.reason ?? new PortableGitError('PORTABLEGIT_ABORTED', 'PortableGit setup was aborted')
    const probe = await probePortableGit(staging)
    const marker = {
      schema: RUNTIME_SCHEMA,
      version: PORTABLE_GIT_VERSION,
      release: PORTABLE_GIT_RELEASE,
      architecture: 'x64',
      archiveSha256: PORTABLE_GIT_ARCHIVE_SHA256,
      installedAt: new Date().toISOString(),
      probe: probe.split(/\r?\n/).slice(0, 4),
    }
    writeFileSync(path.join(staging, RUNTIME_MARKER), `${JSON.stringify(marker, null, 2)}\n`)
    if (runtimeIsReady(staging) === null) {
      throw new PortableGitError('PORTABLEGIT_VALIDATION_FAILED', 'PortableGit copy finished but required bundled files are missing')
    }

    try {
      renameSync(staging, root)
    } catch (error) {
      // Another process may have published the same verified cache first.
      if (runtimeIsReady(root) !== null) {
        rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
        return infoFor(root, true)
      }
      // A corrupt or partial final directory is ours to replace, inside the
      // cache path computed above. Never remove anything outside it.
      if (existsSync(root)) rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
      try {
        renameSync(staging, root)
      } catch (retryError) {
        if (runtimeIsReady(root) !== null) {
          rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
          return infoFor(root, true)
        }
        throw retryError
      }
    }
    return infoFor(root, false, { installedAt: marker.installedAt, elapsedMs: Date.now() - started })
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }) } catch { /* best effort */ }
    if (error instanceof PortableGitError) throw error
    throw new PortableGitError('PORTABLEGIT_SETUP_FAILED', `could not prepare bundled PortableGit: ${String(error?.message ?? error)}`, { cause: error })
  }
}

/** Small cache inspection helper used by diagnostics and tests. */
export function portableGitCacheStatus(cacheRoot = portableGitCacheRoot()) {
  const root = path.join(cacheRoot, RUNTIME_ID)
  const marker = runtimeIsReady(root)
  if (marker === null) return { ready: false, root, version: PORTABLE_GIT_VERSION }
  let bytes = 0
  let files = 0
  const walk = (dir) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(target)
      else if (entry.isFile()) {
        files += 1
        try { bytes += statSync(target).size } catch { /* racing cache cleanup */ }
      }
    }
  }
  walk(root)
  return { ready: true, root, version: PORTABLE_GIT_VERSION, installedAt: marker.installedAt, files, bytes }
}
