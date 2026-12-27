/**
 * Process-isolated ps-bash runtime for Zen mode on Windows.
 *
 * One PowerShell worker is started per agent on first use. The vendored PsBash
 * module is imported only in that worker, so its 100+ AllScope Bash aliases
 * never reach the model's persistent PowerShell session. Commands are sent as
 * base64-wrapped JSON frames over stdio; there is no shared terminal or PTY.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_SERVER = path.join(HERE, 'ps-bash-worker.ps1')
export const VENDORED_PSBASH_MODULE = path.join(HERE, 'vendor', 'PsBash', '0.15.15', 'PsBash.psd1')
const IS_WINDOWS = process.platform === 'win32'
const FRAME_CLIP = '<response clipped><NOTE>Output was truncated to keep the tool result bounded.</NOTE>'
const STDERR_TAIL = 16_000
const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_MAX_OUTPUT_CHARS = 16_000
const STARTUP_TIMEOUT_MS = 20_000

export class PsBashError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PsBashError'
    this.code = code
  }
}

function abortError(reason) {
  const error = new Error('bash call aborted')
  error.name = 'AbortError'
  if (reason !== undefined) error.cause = reason
  return error
}

function tail(text, limit) {
  return text.length <= limit ? text : text.slice(-limit)
}

/**
 * One warm PowerShell process with PsBash loaded inside it. Calls are
 * serialized. Any timeout/abort/crash retires the worker; the next call
 * transparently starts a clean one.
 */
export class PsBashSession {
  constructor(options = {}) {
    this.modulePath = options.modulePath ?? VENDORED_PSBASH_MODULE
    this.serverPath = options.serverPath ?? DEFAULT_SERVER
    this.pwshPath = options.pwshPath ?? (process.env.PSBASH_PWSH || 'pwsh')
    this.cwd = options.cwd ?? process.cwd()
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS
    this.env = options.env ?? process.env
    this.spawn = options.spawn ?? spawn
    this.disposed = false
    this.child = null
    this.ready = false
    this.startPromise = null
    this.startInfo = null
    this.pending = null
    this.queue = Promise.resolve()
    this.nextId = 1
    this.stderrTail = ''
    this.stray = ''
    this.stats = { starts: 0, commands: 0, timeouts: 0, crashes: 0 }
  }

  get pid() {
    return this.child?.pid ?? null
  }

  async _ensureReady() {
    if (this.disposed) throw new PsBashError('PSBASH_DISPOSED', 'this ps-bash session has been disposed')
    if (this.ready && this.child !== null) return this.startInfo
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this._start()
    try {
      return await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  _start() {
    if (!existsSync(this.modulePath)) {
      return Promise.reject(new PsBashError('PSBASH_MODULE_MISSING', `PsBash module was not found: ${this.modulePath}`))
    }
    const token = randomBytes(12).toString('hex')
    const prefix = `@@DSH_PSBASH_${token}@@`
    this.stats.starts += 1
    this.stderrTail = ''
    this.stray = ''
    const args = [
      '-NoLogo', '-NoProfile', '-NonInteractive',
      '-File', this.serverPath,
      '-ModulePath', this.modulePath,
      '-Token', token,
      '-MaxOutputChars', String(this.maxOutputChars),
    ]
    let child
    try {
      child = this.spawn(this.pwshPath, args, {
        cwd: this.cwd,
        env: this.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      return Promise.reject(new PsBashError('PSBASH_SPAWN_FAILED', `could not start PowerShell for ps-bash: ${String(error?.message ?? error)}`, { cause: error }))
    }
    this.child = child
    this.ready = false
    this.stderrTail = ''
    return new Promise((resolve, reject) => {
      let settled = false
      let buffer = ''
      const failStart = (error) => {
        if (settled) return
        settled = true
        clearTimeout(startTimer)
        if (this.child === child) {
          this.child = null
          this.ready = false
        }
        this._terminate(child)
        reject(error)
      }
      const startTimer = setTimeout(() => {
        failStart(new PsBashError('PSBASH_START_TIMEOUT', `ps-bash worker did not become ready within ${this.startupTimeoutMs} ms${this.stderrSuffix()}`))
      }, this.startupTimeoutMs)
      startTimer.unref?.()

      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        this.stderrTail = tail(this.stderrTail + chunk, STDERR_TAIL)
      })
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith(prefix)) {
            this.stray = tail(this.stray + line + '\n', 4000)
            continue
          }
          let frame
          try {
            frame = JSON.parse(Buffer.from(line.slice(prefix.length), 'base64').toString('utf8'))
          } catch (error) {
            if (!settled) failStart(new PsBashError('PSBASH_BAD_FRAME', `ps-bash worker emitted an undecodable frame: ${String(error?.message ?? error)}`))
            continue
          }
          if (!settled) {
            if (frame.type === 'ready') {
              settled = true
              clearTimeout(startTimer)
              if (this.child !== child) return
              this.ready = true
              this.startInfo = { pid: frame.pid, pwsh: frame.pwsh }
              resolve(this.startInfo)
            } else if (frame.type === 'fatal') {
              failStart(new PsBashError('PSBASH_START_FAILED', `${frame.message || 'ps-bash worker failed to start'}${frame.detail ? `\n${frame.detail}` : ''}${this.stderrSuffix()}`))
            }
          } else {
            this._handleFrame(frame, child)
          }
        }
        if (buffer.length > 8_000_000) {
          failStart(new PsBashError('PSBASH_PROTOCOL_OVERFLOW', 'ps-bash worker emitted an oversized frame'))
        }
      })
      const onGone = (code, signal) => {
        if (this.child === child) {
          this.child = null
          this.ready = false
        }
        const detail = `ps-bash worker exited (code ${code ?? 'unknown'}, signal ${signal ?? 'none'})${this.stderrSuffix()}`
        if (!settled) failStart(new PsBashError('PSBASH_START_FAILED', detail))
        if (this.pending !== null && this.pending.child === child) {
          this._settlePending(new PsBashError('PSBASH_EXITED', detail))
        }
      }
      child.on('error', (error) => {
        if (!settled) failStart(new PsBashError('PSBASH_SPAWN_FAILED', `could not start PowerShell for ps-bash: ${String(error?.message ?? error)}`, { cause: error }))
        else if (this.pending !== null && this.pending.child === child) {
          this._settlePending(new PsBashError('PSBASH_CHILD_ERROR', String(error?.message ?? error), { cause: error }))
        }
      })
      child.on('exit', onGone)
      child.stdin.on('error', () => { /* reported through exit/error */ })
    })
  }

  stderrSuffix() {
    const detail = this.stderrTail.trim()
    return detail ? `\nworker stderr:\n${tail(detail, 2000)}` : ''
  }

  _handleFrame(frame, child) {
    if (frame.type !== 'response') return
    const pending = this.pending
    if (pending === null || pending.child !== child || pending.id !== String(frame.id)) return
    if (frame.ok === false) {
      this._settlePending(new PsBashError('PSBASH_WORKER_ERROR', String(frame.failure || frame.fatal || 'ps-bash worker failed')))
      return
    }
    this._settlePending(null, frame)
  }

  _settlePending(error, frame) {
    const pending = this.pending
    if (pending === null) return
    this.pending = null
    clearTimeout(pending.timer)
    pending.signal?.removeEventListener('abort', pending.onAbort)
    if (error !== null) pending.reject(error)
    else pending.resolve(frame)
  }

  _terminate(child) {
    if (this.child === child) {
      this.child = null
      this.ready = false
    }
    if (!child || child.exitCode !== null || child.pid === undefined) return
    try { child.stdin.end() } catch { /* already gone */ }
    if (IS_WINDOWS) {
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
      } catch { /* fall through to direct kill */ }
    }
    try { child.kill() } catch { /* already gone */ }
  }

  _retire(child, error) {
    if (this.child === child) {
      this.child = null
      this.ready = false
    }
    this._terminate(child)
    if (this.pending !== null && this.pending.child === child) this._settlePending(error)
  }

  /**
   * Execute one Bash command. Never rejects for a non-zero command status:
   * inspect result.exitCode. Only worker failures/timeouts/aborts reject.
   * @param {string} command - Bash source.
   * @param {{signal?: AbortSignal, cwd?: string, timeoutMs?: number}} [options]
   */
  run(command, options = {}) {
    if (typeof command !== 'string') return Promise.reject(new TypeError('bash command must be a string'))
    const task = () => this._runOne(command, options)
    const result = this.queue.then(task, task)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  async _runOne(command, options) {
    const signal = options.signal
    if (signal?.aborted) throw abortError(signal.reason)
    const startInfo = await this._ensureReady()
    if (signal?.aborted) throw abortError(signal.reason)
    const child = this.child
    if (child === null || !this.ready) throw new PsBashError('PSBASH_NOT_READY', 'ps-bash worker is not available')
    const id = String(this.nextId)
    this.nextId += 1
    const cwd = options.cwd ?? this.cwd
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const request = { action: 'run', id, command, cwd }
    const wire = Buffer.from(JSON.stringify(request), 'utf8').toString('base64')

    return await new Promise((resolve, reject) => {
      let finished = false
      const finish = (error, frame) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.pending?.id === id) this.pending = null
        if (error !== null) {
          reject(error)
          return
        }
        resolve(this._buildResult(frame))
      }
      const onAbort = () => {
        const error = abortError(signal.reason)
        this._terminate(child)
        finish(error, null)
      }
      const timer = setTimeout(() => {
        const error = new PsBashError('PSBASH_TIMEOUT', `bash command timed out after ${Math.round(timeoutMs / 1000)} seconds; the Bash worker was reset and the next call starts fresh`)
        this.stats.timeouts += 1
        this._terminate(child)
        finish(error, null)
      }, timeoutMs)
      timer.unref?.()
      this.pending = {
        id,
        child,
        signal,
        timer,
        onAbort,
        resolve: (frame) => finish(null, frame),
        reject: (error) => finish(error, null),
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      try {
        child.stdin.write(wire + '\n')
      } catch (error) {
        const wrapped = new PsBashError('PSBASH_WRITE_FAILED', `could not send command to ps-bash worker: ${String(error?.message ?? error)}`, { cause: error })
        this._retire(child, wrapped)
      }
    })
  }

  _buildResult(frame) {
    this.stats.commands += 1
    let text = String(frame.output ?? '')
    const truncated = Boolean(frame.truncated)
    if (truncated) text += `${text.length > 0 ? '\n' : ''}${FRAME_CLIP}`
    const exitCode = Number(frame.exitCode ?? 0)
    if (exitCode !== 0) text += `${text.length > 0 ? '\n' : ''}[exit code: ${exitCode}]`
    return {
      output: String(frame.output ?? ''),
      stdout: String(frame.stdout ?? ''),
      stderr: String(frame.stderr ?? ''),
      exitCode,
      truncated,
      elapsedMs: Number(frame.elapsedMs ?? 0),
      text,
      pid: this.child?.pid ?? null,
    }
  }

  async dispose() {
    this.disposed = true
    const child = this.child
    this.child = null
    this.ready = false
    if (child !== null) this._terminate(child)
    if (this.pending !== null) this._settlePending(new PsBashError('PSBASH_DISPOSED', 'this ps-bash session has been disposed'))
  }
}

/**
 * One session per owning agent. WeakMap means a disposed agent is collectable;
 * live is retained only so plugin teardown can synchronously kill every worker.
 */
export class PsBashPool {
  constructor(options = {}) {
    this.options = options
    this.byOwner = new WeakMap()
    this.live = new Set()
  }

  sessionFor(owner, overrides = {}) {
    let session = this.byOwner.get(owner)
    if (session === undefined) {
      session = new PsBashSession({ ...this.options, ...overrides })
      this.byOwner.set(owner, session)
      this.live.add(session)
    }
    return session
  }

  run(owner, command, options = {}) {
    return this.sessionFor(owner, options.sessionOptions).run(command, options)
  }

  async disposeOwner(owner) {
    const session = this.byOwner.get(owner)
    if (session === undefined) return
    this.byOwner.delete(owner)
    this.live.delete(session)
    await session.dispose()
  }

  async disposeAll() {
    const sessions = [...this.live]
    this.live.clear()
    await Promise.allSettled(sessions.map((session) => session.dispose()))
  }
}
