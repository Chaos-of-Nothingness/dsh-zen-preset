/**
 * dsh-zenith-mode — the Zenith mode (Zen模式) agent preset for DeepSeek Harness.
 * An agent preset that carries no cross-turn context.
 *
 * Copyright (C) 2026 Chaos-of-Nothingness
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Two pieces:
 *
 *  1. Per-turn collapse. `dsh-agent-loop` derives every model request from the
 *     session's message surface, so making the model forget is a matter of
 *     making that surface hold nothing. On the first `agent/pre-step` of a turn
 *     whose previous turn completed (or on a fresh session), the turn is
 *     already open and this turn's messages are not queued yet, so one
 *     `surfaceOp: replace` over the history (minus the protected system head)
 *     leaves exactly "system prompt + this turn". A previous turn that ended in
 *     error/abort/crash/token ceiling/blocked is deliberately NOT forgotten:
 *     the model may not have updated its memory yet, so its working surface is
 *     retained for the continuation attempt and collapsed only after a later
 *     turn completes. The append-only log is untouched either way: fork,
 *     resume, replay, and the human transcript keep everything.
 *
 *  2. A `tools` tool — one tool, one `mode` argument (`search`, `load`,
 *     `unload`) over every tool this preset mounts. Everything except the
 *     terminal and `tools` itself starts masked by a root registry that only
 *     admits `pinned` plus the loaded names; `load` lifts the mask for the
 *     named tools on the calling agent for the rest of that turn only. The
 *     loaded set is cleared at every turn boundary, before DSH captures the
 *     turn's first tool list, so each turn must `load` what it needs again.
 *     Within a turn `load` / `unload` still take effect from the next step.
 *     A `restrict()` layer cannot do this job because a tool registered into
 *     the agent's own scope is exempt from restrictions; see the `remask` note
 *     below.
 *
 * The memory file is not read into the prompt: `persona` runs with
 * `complete: true`, so exactly one system section survives, and it names the
 * file through `{{zen_memory_path}}`. Memory is scoped to one DSH session:
 * `memoryPath` is a workspace-relative template and its default resolves to
 * `.zen/sessions/<session-uuid>/memory.md` (the `session-` prefix of DSH's id
 * is removed from the directory key). The plugin creates that file together
 * with its directory the first time an agent of this mode is announced — a
 * fresh file holds the marker `暂无记忆` — so the pointer never has to point at
 * a missing path; the model reads and writes it with the terminal. A legacy
 * workspace-shared `.zen/memory.md` is left untouched and is never copied into
 * another session automatically. A prefixed 1.6.0 session directory
 * `.zen/sessions/session-<uuid>/` is renamed to the canonical unprefixed one
 * on first use, preserving its memory.
 */

import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PsBashPool } from './ps-bash.js'
import { ensurePortableGit } from './portable-git.js'

export const name = 'zenith-mode'

/**
 * Resolve a dsh package to an importable specifier.
 *
 * Two packages are reached this way: `@deepseek-ai/dsh-llm` (`createUserMessage`
 * is how the collapse appends its replacement message) and
 * `@deepseek-ai/dsh-tool-registry-native` (`NativeToolRegistry` backs the
 * filtered root registry the mask installs).
 *
 * `@deepseek-ai/*` packages live in the dsh installation, not beside this
 * plugin, so a bare dynamic import fails with ERR_MODULE_NOT_FOUND. On Windows
 * the resolved absolute path is rejected by the ESM loader unless it is a
 * `file://` URL, so both steps happen here.
 *
 * `createRequire` must come from `node:module` imported statically: this file
 * is an ES module, where `require` is not a defined global, so a call through
 * it would throw and the old fallback would silently return the bare name —
 * which is exactly the specifier that cannot be resolved.
 */
const moduleSpecifier = (name) => {
  const anchors = [
    process.env.DSH_INSTALL_DIR,
    path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
  ].filter((anchor) => typeof anchor === 'string' && anchor.length > 0)
  for (const anchor of anchors) {
    try {
      return pathToFileURL(createRequire(path.join(anchor, 'package.json')).resolve(name)).href
    } catch {
      /* try the next anchor */
    }
  }
  return name
}

let llmModule
const llm = () => (llmModule ??= import(moduleSpecifier('@deepseek-ai/dsh-llm')))
let promptModule
const promptApi = () => (promptModule ??= import(moduleSpecifier('@deepseek-ai/dsh-system-prompt')))

/**
 * No `inject`: a preset row that declares a service nothing provides sits
 * `pending`, and a pending row makes the whole preset report `broken`, which
 * hides it from the mode picker entirely. Everything below is reached through
 * `ctx.get(...)` and tolerated when absent.
 */
export const inject = []

const MODES = ['search', 'load', 'unload']
/**
 * Workspace-relative memory-file template. `{{session_id}}` is replaced by a
 * safe key derived from the DSH Session id (`session-` is stripped), so two
 * sessions in the same workspace never share a memory file. Config paths
 * without the token are treated as legacy templates and get `.<session-key>`
 * inserted before the extension.
 */
const DEFAULT_MEMORY_PATH = '.zen/sessions/{{session_id}}/memory.md'
const SESSION_ID_TOKEN = /\{\{\s*session_id\s*\}\}/g
const SESSION_PREFIX = 'session-'
const SAFE_SESSION_KEY = /^[a-z0-9][a-z0-9_-]*$/
const RESERVED_SESSION_KEY = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/
/** Content of a freshly created memory file: a marker, not an empty document. */
const EMPTY_MEMORY_NOTE = '暂无记忆'
/** How many ranked results a non-empty query shows (most relevant first). */
const SEARCH_LIMIT = 10
/** How many tools an empty-query browse-all lists before saying how many were left out. */
const LIST_LIMIT = 80
/** ps-bash worker defaults; overridable from the zenith-mode row's `psBash` config. */
const PSBASH_TIMEOUT_MS = 300_000
const PSBASH_MAX_OUTPUT_CHARS = 16_000

/**
 * Tools this mode always leaves visible: itself, and the shell that is the
 * whole point of the mode. A `pinned` config entry adds to this list; it never
 * replaces it, because masking the shell would leave the model with nothing.
 */
const ALWAYS_VISIBLE = new Set(['tools', 'bash'])

/** First description line, whitespace collapsed, capped. */
function summarize(description, limit = 88) {
  const [first = ''] = String(description ?? '').trim().split('\n', 1)
  const line = first.replaceAll(/\s+/g, ' ').trim()
  return line.length <= limit ? line : `${line.slice(0, limit - 1)}…`
}

// ── `tools search`: relevance ranking ──────────────────────────────────────
//
// A model searching the pool does not yet know what is in it, and it tends to
// describe a need in several words ("image picture read view screenshot") or in
// Chinese. An all-terms-must-match substring test answers that with "No tool
// matches". Ranking is more forgiving: every word votes, words that mean the
// same thing share a vote, rare words count more than common ones (idf), and
// tools that match several words rise to the top. Something is always returned
// when any word has any pull; the best matches come first.

/** Function words that carry no tool-selection signal; "tool"/"tools" would match nearly everything. */
const SEARCH_STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'at', 'by', 'with', 'from', 'as', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'i', 'me', 'my', 'we', 'our', 'you', 'your',
  'can', 'could', 'should', 'would', 'will', 'shall', 'do', 'does', 'did', 'have', 'has', 'had', 'not', 'no', 'but', 'if',
  'then', 'than', 'so', 'such', 'about', 'into', 'over', 'under', 'up', 'down', 'out', 'off', 'again', 'more', 'most',
  'some', 'any', 'all', 'one', 'two', 'via', 'per', 'when', 'where', 'which', 'who', 'whom', 'what', 'how', 'why', 'please',
  'need', 'want', 'let', 'lets', 'tool', 'tools', 'use', 'used', 'using', 'usage', 'able', 'something', 'anything',
])

/**
 * Words a user (or model) may say for the same tool need. Each group is one
 * concept; Chinese words in a group are how a Chinese query reaches an
 * English description. Kept deliberately small and general — tool-specific
 * names are matched directly and never need a synonym.
 */
const SEARCH_SYNONYM_GROUPS = [
  ['image', 'images', 'picture', 'pictures', 'pic', 'pics', 'photo', 'photos', 'screenshot', 'screenshots', 'screencap', 'snapshot', 'vision', 'visual', '看图', '读图', '图片', '图像', '截图', '截屏', '照片', '视觉'],
  ['read', 'reading', 'view', 'viewing', 'open', 'show', 'display', 'inspect', '读取', '查看', '打开', '读', '看'],
  ['search', 'find', 'finding', 'query', 'lookup', 'locate', 'explore', 'discover', '搜索', '查找', '搜', '找', '检索'],
  ['file', 'files', 'document', 'documents', 'doc', 'docs', '文件', '文档', '档案'],
  ['directory', 'directories', 'folder', 'folders', 'dir', 'ls', '目录', '文件夹', '列出'],
  ['edit', 'modify', 'change', 'replace', 'patch', 'update', 'write', 'create', 'delete', 'move', 'rename', '编辑', '修改', '改', '写入', '写', '删除', '替换', '新建'],
  ['terminal', 'shell', 'command', 'commands', 'cmd', 'console', 'pwsh', 'powershell', 'bash', 'pty', '终端', '命令', '命令行', '终端机'],
  ['session', 'sessions', 'conversation', 'conversations', 'chat', 'history', 'trace', 'transcript', 'event', 'events', '会话', '对话', '历史', '聊天', '记录'],
  ['web', 'webpage', 'page', 'url', 'http', 'https', 'fetch', 'internet', 'online', 'browse', 'browser', '网页', '网络', '联网', '抓取', '浏览'],
  ['memory', 'remember', 'recall', '记忆', '回忆', '记住'],
  ['task', 'tasks', 'todo', 'todos', 'plan', 'plans', 'goal', 'goals', 'checklist', '待办', '任务', '计划', '目标'],
  ['job', 'jobs', 'background', 'async', '后台', '作业'],
  ['schedule', 'scheduled', 'cron', 'reminder', 'timer', 'automation', '定时', '提醒', '自动化', '排程'],
  ['agent', 'agents', 'subagent', 'subagents', 'delegate', 'worker', '智能体', '代理', '子代理'],
  ['team', 'teammates', 'swarm', '协作', '团队'],
  ['skill', 'skills', '技能'],
  ['question', 'questions', 'ask', 'asking', 'confirm', 'confirmation', 'clarify', '提问', '询问', '确认', '问'],
  ['ui', 'render', 'card', 'widget', 'genui', 'interface', '界面', '卡片', '渲染'],
  ['workflow', 'workflows', '工作流'],
  ['worktree', 'git', 'branch', 'checkout', '分支', '工作树', '仓库'],
  ['code', 'program', 'typescript', 'script', '编程', '代码', '脚本'],
  ['time', 'date', '时间', '日期'],
  ['python', 'dependencies', 'dependency', 'packages', '依赖', '环境', '包'],
  ['signal', 'interrupt', 'cancel', 'stop', 'kill', 'terminate', '终止', '取消', '中断'],
  ['output', 'result', 'results', 'log', 'logs', '输出', '结果', '日志'],
  ['error', 'fail', 'failed', 'failure', 'bug', '错误', '失败', '报错'],
  ['test', 'tests', 'testing', '测试'],
]

/** word → all words meaning the same thing (including itself). */
const SEARCH_SYNONYMS = (() => {
  const index = new Map()
  for (const group of SEARCH_SYNONYM_GROUPS) {
    for (const word of group) {
      let set = index.get(word)
      if (set === undefined) index.set(word, (set = new Set()))
      for (const other of group) set.add(other)
    }
  }
  return index
})()

/** CJK ideographs are matched as substrings instead of being split on spaces. */
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/u

/** Lowercase string form used for every comparison. */
function normalizeForSearch(value) {
  return String(value ?? '').toLowerCase()
}

/** Alphanumeric runs of a string (underscores and punctuation split words). */
function asciiWords(text) {
  return normalizeForSearch(text).match(/[a-z0-9]+/g) ?? []
}

/**
 * True when Levenshtein(a, b) ≤ 1, also treating one adjacent transposition
 * ("serach" → "search") as a single slip.
 */
function withinOneEdit(left, right) {
  if (left === right) return true
  const m = left.length
  const n = right.length
  if (Math.abs(m - n) > 1) return false
  let i = 0
  while (i < m && i < n && left[i] === right[i]) i += 1
  if (i === m && i === n) return true
  if (m === n) {
    if (left.slice(i + 1) === right.slice(i + 1)) return true
    return i + 1 < m && left[i] === right[i + 1] && left[i + 1] === right[i] && left.slice(i + 2) === right.slice(i + 2)
  }
  return m > n ? left.slice(i + 1) === right.slice(i) : left.slice(i) === right.slice(i + 1)
}

/** Static, per-entry view of the searchable text. */
function searchFeatures(entry) {
  const nameLower = normalizeForSearch(entry.name)
  const descLower = normalizeForSearch(entry.description ?? '')
  const nameTokens = asciiWords(nameLower)
  const descTokens = asciiWords(descLower)
  return {
    nameLower,
    nameSpaced: nameLower.replace(/[_-]+/g, ' '),
    descLower,
    nameTokens,
    descTokens,
    nameTokenSet: new Set(nameTokens),
    descTokenSet: new Set(descTokens),
  }
}

/**
 * Weight of one candidate word against one tool. Name hits outweigh
 * description hits; whole-token hits outweigh prefixes, which outweigh raw
 * substrings; a single-character typo still gets partial credit.
 */
function termWeight(term, f) {
  if (term.length === 0) return 0
  if (f.nameTokenSet.has(term) || term === f.nameLower) return 12
  if (CJK_PATTERN.test(term)) {
    if (f.nameLower.includes(term)) return 9
    if (f.descLower.includes(term)) return 5
    return 0
  }
  if (term.length >= 3 && f.nameLower.includes(term)) return 7
  if (f.descTokenSet.has(term)) return 5
  for (const token of f.nameTokens) if (term.length >= 3 && token.startsWith(term)) return 6.5
  for (const token of f.descTokens) if (term.length >= 3 && token.startsWith(term)) return 3.5
  if (f.descLower.includes(term)) return term.length >= 4 ? 2.5 : 1.1
  if (term.length >= 4) {
    if (f.nameTokens.some((token) => withinOneEdit(term, token))) return 5.5
    if (f.descTokens.some((token) => withinOneEdit(term, token))) return 1.6
  }
  return 0
}

/**
 * Turn a free-form query into concepts, each a set of candidate words with a
 * weight factor (the word the user typed counts 1; a synonym 0.72; a CJK
 * word's English reach 0.8).
 * @param {string} query - raw query text.
 * @returns {{ label: string, candidates: { term: string, factor: number }[] }[]}
 */
function buildSearchConcepts(query) {
  const raw = normalizeForSearch(query).trim()
  if (raw === '') return []
  const chunks = raw.split(/[\s,，、。;；:：/\\|]+/u).filter(Boolean)
  const concepts = []
  for (const chunk of chunks) {
    if (CJK_PATTERN.test(chunk)) {
      const literal = [{ term: chunk, factor: 1 }]
      const chars = [...chunk]
      if (chars.length > 2) {
        for (let i = 0; i < chars.length - 1; i += 1) literal.push({ term: chars[i] + chars[i + 1], factor: 0.8 })
      }
      concepts.push({ label: chunk, candidates: literal })
      // Each Chinese word in the chunk that has a synonym group becomes its own
      // concept, so "读图" votes for both image and read and a tool that answers
      // both (read_image) outranks one that answers only one of them.
      for (const [word, set] of SEARCH_SYNONYMS) {
        if (!CJK_PATTERN.test(word) || !chunk.includes(word)) continue
        const expansions = [...set].filter((other) => !CJK_PATTERN.test(other))
        if (expansions.length > 0) {
          concepts.push({ label: `${word} → en`, candidates: expansions.map((term) => ({ term, factor: 0.8 })) })
        }
      }
      continue
    }
    const words = chunk.split(/[^a-z0-9]+/u).filter(Boolean)
    for (const word of words) {
      if (SEARCH_STOP_WORDS.has(word)) continue
      const candidates = [{ term: word, factor: 1 }]
      const set = SEARCH_SYNONYMS.get(word)
      if (set !== undefined) {
        for (const synonym of set) if (synonym !== word && !CJK_PATTERN.test(synonym)) candidates.push({ term: synonym, factor: 0.72 })
      }
      concepts.push({ label: word, candidates })
    }
  }
  return concepts
}

/**
 * Rank the offerable tools against a query (pure; exported for tests).
 * @param {{ name: string, description?: string }[]} entries - offerable tools.
 * @param {string} query - free-form text.
 * @returns {{ entry: object, score: number, matched: number }[]} best first; empty when the query has no usable word.
 */
export function rankTools(entries, query) {
  const concepts = buildSearchConcepts(query)
  if (concepts.length === 0 || entries.length === 0) return []
  const features = entries.map((entry) => searchFeatures(entry))
  // best raw weight per (entry, concept)
  const weights = features.map(() => new Array(concepts.length).fill(0))
  for (let j = 0; j < concepts.length; j += 1) {
    const concept = concepts[j]
    let df = 0
    for (let i = 0; i < features.length; i += 1) {
      let best = 0
      for (const candidate of concept.candidates) {
        const w = termWeight(candidate.term, features[i]) * candidate.factor
        if (w > best) best = w
      }
      weights[i][j] = best
      if (best > 0) df += 1
    }
    concept.idf = Math.log(1 + (features.length - df + 0.5) / (df + 0.5))
  }
  const phrase = normalizeForSearch(query).replace(/\s+/g, ' ').trim()
  const phraseUnder = phrase.replace(/\s+/g, '_')
  const scored = []
  for (let i = 0; i < features.length; i += 1) {
    let score = 0
    let matched = 0
    for (let j = 0; j < concepts.length; j += 1) {
      if (weights[i][j] > 0) {
        score += weights[i][j] * concepts[j].idf
        matched += 1
      }
    }
    if (matched === 0) continue
    if (concepts.length > 1) score *= 1 + 0.22 * (matched - 1)
    const f = features[i]
    if (phrase.length >= 3 && (f.nameLower.includes(phrase) || f.nameSpaced.includes(phrase) || f.descLower.includes(phrase))) score += 8
    if (f.nameLower === phrase || f.nameLower === phraseUnder) score += 40
    scored.push({ entry: entries[i], score, matched })
  }
  scored.sort((left, right) => right.score - left.score
    || left.entry.name.length - right.entry.name.length
    || (left.entry.name < right.entry.name ? -1 : left.entry.name > right.entry.name ? 1 : 0))
  return scored
}

// ── persistent-pwsh first-character shield ─────────────────────────────────
//
// On Windows the first character written into a freshly started pwsh ConPTY
// can be dropped. The persistent pwsh tool sends every command as one wrapper
// line whose first statement is `Write-Output '<start marker>'`; losing the
// leading `W` turns it into `rite-Output`, a CommandNotFound error. The rest
// of the wrapper (`Invoke-Expression "<command>"`, the end marker) still runs,
// so the tool completes normally and the error text is returned to the model
// as part of the command output — noise that costs tokens on every request of
// the turn and invites pointless retries.
//
// The fix is a one-character pad: when a send carries the pwsh wrapper (or
// pwsh's own startup preamble), prepend one harmless space. PowerShell ignores
// leading whitespace, so a send that arrives intact behaves exactly as before;
// a send that loses its first character loses the space instead of the `W`.
//
// The row that carries `terminalShield: true` sits inside the preset's
// `persistent-shell` group, because that group isolates `terminals`: only a
// row in the same scope sees the same TerminalSessionService instance the
// pwsh tool writes through.

/** Backend type registered inside the isolated persistent-shell group on Windows. */
const GIT_BASH_BACKEND_TYPE = 'zen-git-bash'
/** Wall-clock limit shared by the bundled Bash backend and its model-facing tool. */
const GIT_BASH_TIMEOUT_MS = 300_000

/** Config flag of the companion row mounted inside the persistent-shell group. */
const TERMINAL_SHIELD_FLAG = 'terminalShield'
/** Marks the wrapped service/session; shared across module instances via Symbol.for. */
const TERMINAL_SHIELD = Symbol.for('dsh-zenith-mode/terminal-shield')
/** Cordis' handle on the raw service behind its traceable proxy. */
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
/** First statement of the wrapper `@deepseek-ai/dsh-tool-pwsh-persistent` builds per command. */
const PWSH_WRAPPER_PREFIX = "Write-Output '__DSH_PERSISTENT_PWSH_START_"
/** First statement of the pwsh startup preamble `@deepseek-ai/dsh-terminal-bash` writes once per session. */
const PWSH_STARTUP_PREFIX = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]'

/**
 * Add the one-space pad to a pwsh send, leaving every other request untouched.
 * @param {object} request - TerminalSendRequest (`text`, `submit`, `signal`).
 * @returns {object} the original request, or a copy whose text has the pad.
 */
export function shieldTerminalRequest(request) {
  if (request === null || typeof request !== 'object') return request
  const text = request.text
  if (typeof text !== 'string' || text.length === 0) return request
  if (!text.startsWith(PWSH_WRAPPER_PREFIX) && !text.startsWith(PWSH_STARTUP_PREFIX)) return request
  return { ...request, text: ` ${text}` }
}

/**
 * Wrap the isolated terminals service so every pwsh wrapper send gets the pad.
 * Idempotent, and restores the prototype method when the owning scope disposes.
 * @param {object} scope - Cordis context that provides `terminals`.
 * @returns {boolean} whether the shield is installed.
 */
export function installTerminalShield(scope) {
  let service
  try {
    service = scope.get('terminals')
  } catch {
    service = undefined
  }
  if (service === undefined || service === null) return false
  // `scope.get` hands back a traceable proxy; own-property writes and identity
  // checks belong on the raw service object behind it.
  const raw = service[CORDIS_ORIGINAL] ?? service
  if (raw[TERMINAL_SHIELD] === true) return true
  const originalStartSend = raw.startSend
  if (typeof originalStartSend !== 'function') return false

  raw.startSend = function zenShieldedStartSend(owner, id, request) {
    return originalStartSend.call(raw, owner, id, shieldTerminalRequest(request))
  }

  // The pwsh startup preamble is written by the backend's own LocalPtySession
  // (not through terminals.startSend), so wrap the session factory as well.
  // Best effort: the service-level pad above already covers every model command,
  // which is where the reported `rite-Output` error came from.
  try {
    const backend = raw.backends?.get?.('shell')
    if (backend && typeof backend.createSession === 'function' && backend[TERMINAL_SHIELD] !== true) {
      const originalCreateSession = backend.createSession
      backend.createSession = function zenShieldedCreateSession(terminal, config) {
        const session = originalCreateSession.call(backend, terminal, config)
        try {
          if (session && typeof session.startSend === 'function' && session[TERMINAL_SHIELD] !== true) {
            const originalSessionSend = session.startSend
            session.startSend = function zenShieldedSessionSend(request) {
              return originalSessionSend.call(session, shieldTerminalRequest(request))
            }
            session[TERMINAL_SHIELD] = true
          }
        } catch {
          /* leave this session unshielded rather than fail the spawn */
        }
        return session
      }
      backend[TERMINAL_SHIELD] = true
    }
  } catch {
    /* optional startup coverage */
  }

  raw[TERMINAL_SHIELD] = true
  try {
    scope.effect(() => () => {
      try {
        if (raw.startSend === undefined || raw.startSend.name === 'zenShieldedStartSend') delete raw.startSend
        delete raw[TERMINAL_SHIELD]
      } catch {
        /* the service is being torn down with its scope anyway */
      }
    }, 'zenith-mode: terminal shield cleanup')
  } catch {
    /* cleanup is best effort */
  }
  return true
}

/**
 * Build the model-facing `bash` tool backed by a pool of ps-bash workers.
 *
 * The schema is deliberately as small as `pwsh`'s: the name says Bash, the
 * persona says which interpreter to choose, and there is only one argument.
 * `pool.run` resolves with the formatted tool text for both zero and non-zero
 * Bash exits; only timeout/abort/worker faults throw.
 */
export function createPsBashTool(pool, { workingDirectory, logger } = {}) {
  return {
    name: 'bash',
    description: '.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    isConcurrencySafe: () => false,
    presentCall: (args) => ({ card: 'terminal', title: String(args?.command ?? '') }),
    async execute(args, exec) {
      const command = args?.command
      if (typeof command !== 'string' || command.trim().length === 0) {
        throw new Error('bash: command must be a non-empty string')
      }
      const owner = exec?.agent
      if (owner === undefined) throw new Error('bash: this call has no owning agent')
      if (exec?.signal?.aborted) return ''
      let cwd
      try {
        if (typeof workingDirectory?.ensure === 'function') cwd = await workingDirectory.ensure(owner, exec.signal)
        else if (typeof workingDirectory?.get === 'function') cwd = workingDirectory.get(owner.session)
      } catch (error) {
        if (exec?.signal?.aborted) throw error
        logger?.warn?.('zenith-mode: could not resolve the bash working directory: %s', String(error))
        throw error
      }
      if (exec?.signal?.aborted) return ''
      const result = await pool.run(owner, command, {
        cwd: typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined,
        signal: exec?.signal,
      })
      return result.text
    },
  }
}

/**
 * Remove the installed persistent-Bash tool's prose from its single command
 * parameter. The structural schema stays: DSH projects `parameters` into the
 * provider's `input_schema`, the provider requires a schema object, and the
 * model still needs the argument name `command`. Only the description is
 * redundant with the tool's purpose and the persona.
 *
 * Runs on the fresh defineTool() result inside tools.register(), before the
 * registry stores or projects it. The original closure still validates the
 * same structural schema; a description is annotation only.
 * @param {object} tool - a tool definition being registered.
 * @returns {object} the same definition, with its Bash command description removed.
 */
export function minimizeBashToolSchema(tool) {
  if (tool?.name !== 'bash') return tool
  const command = tool.parameters?.properties?.command
  if (command !== null && typeof command === 'object' && Object.hasOwn(command, 'description')) {
    const { description: _omit, ...minimal } = command
    tool.parameters = {
      ...tool.parameters,
      properties: { ...tool.parameters.properties, command: minimal },
    }
  }
  return tool
}

/**
 * Register DSH's official persistent Bash tool through a one-shot register()
 * interceptor so its model-facing parameter schema has no prose. Every
 * behavior (owner queues, deadlines, reset, output projection) remains in the
 * installed package. The interceptor is restored before this function returns
 * and only changes a definition whose name is `bash`.
 * @param {object} scope - isolated scope providing tools/terminals/workingDirectory.
 * @param {object} toolBash - imported @deepseek-ai/dsh-tool-bash-persistent module.
 * @param {object} config - resolved official tool configuration.
 * @returns {object} the registered bash definition.
 */
export function installLeanBashTool(scope, toolBash, config) {
  const service = scope.get('tools') ?? scope.tools
  const raw = service?.[CORDIS_ORIGINAL] ?? service
  if (raw === undefined || raw === null || typeof raw.register !== 'function') {
    throw new Error('zenith-mode: tools service unavailable for the lean persistent Bash tool')
  }
  if (typeof toolBash?.apply !== 'function') {
    throw new Error('zenith-mode: installed DSH does not export the persistent Bash tool apply()')
  }
  const originalRegister = raw.register
  const hadOwnRegister = Object.hasOwn(raw, 'register')
  let registered
  const zenLeanBashRegister = function zenLeanBashRegister(tool) {
    try {
      if (tool?.name === 'bash') {
        registered = minimizeBashToolSchema(tool)
      }
      return originalRegister.call(raw, tool)
    } finally {
      // The official apply() registers exactly one tool synchronously. Restore
      // immediately so no other plugin or later registration can be affected.
      if (raw.register === zenLeanBashRegister) {
        if (hadOwnRegister) raw.register = originalRegister
        else delete raw.register
      }
    }
  }
  raw.register = zenLeanBashRegister
  try {
    toolBash.apply(scope, config)
  } finally {
    if (raw.register === zenLeanBashRegister) {
      if (hadOwnRegister) raw.register = originalRegister
      else delete raw.register
    }
  }
  if (registered === undefined) throw new Error('zenith-mode: official persistent Bash tool did not register a bash definition')
  return registered
}

export async function apply(ctx, config) {
  // Companion row inside the isolated `persistent-shell` group: prepare the
  // bundled PortableGit cache and register DSH's own persistent Bash backend
  // with the computed executable path. The tool row in the same group then
  // reaches this backend through the group's isolated `terminals` service.
  if (config?.gitBashRuntime === true) {
    const runtime = await ensurePortableGit()
    const terminalBash = await import(moduleSpecifier('@deepseek-ai/dsh-terminal-bash'))
    if (typeof terminalBash.apply !== 'function') {
      throw new Error('zenith-mode: installed DSH does not export the persistent Bash backend apply()')
    }
    ctx.inject(['terminals', 'sandboxPolicy', 'subprocess', 'workingDirectory'], (scope) => {
      // Calling the installed plugin's apply() directly bypasses Cordis' schema
      // defaulting, so spell out every field of dsh-terminal-bash's resolved
      // config (DSH 0.3.0-rc.4). Only the backend type, executable and timeout
      // differ from that package's own defaults.
      terminalBash.apply(scope, {
        backendType: GIT_BASH_BACKEND_TYPE,
        shellDialect: 'bash',
        shellPath: runtime.bashPath,
        shellArgs: ['--noprofile', '--norc', '-i'],
        rows: 40,
        cols: 160,
        scrollbackLines: 10_000,
        scrollbackMaxBytes: 4 * 1024 * 1024,
        maxReadBytes: 256 * 1024,
        pollIntervalMs: 50,
        exactProbeAfterMs: 150,
        idleSilenceMs: 3000,
        handoffGraceMs: 500,
        promptTailGraceMs: 0,
        timeoutMs: GIT_BASH_TIMEOUT_MS,
        disposeGraceMs: 3000,
      })
      scope.logger?.info?.('zenith-mode: bundled Git Bash backend ready (%s)', runtime.bashPath)
    })
    return
  }

  // The only initial shell tool on every platform. It is DSH's official
  // persistent Bash implementation, registered through a one-shot interceptor
  // that removes only the command parameter's prose. Config is spelled out
  // because calling the installed apply() directly bypasses Cordis defaults.
  if (config?.leanBashTool === true) {
    const toolBash = await import(moduleSpecifier('@deepseek-ai/dsh-tool-bash-persistent'))
    const backendType = typeof config.backendType === 'string' && config.backendType.trim().length > 0
      ? config.backendType
      : 'shell'
    const timeoutMs = Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : GIT_BASH_TIMEOUT_MS
    const maxOutputChars = Number.isSafeInteger(config.maxOutputChars) && config.maxOutputChars > 0 ? config.maxOutputChars : 16_000
    ctx.inject(['tools', 'terminals', 'workingDirectory'], (scope) => {
      installLeanBashTool(scope, toolBash, {
        backendType,
        timeoutMs,
        maxOutputChars,
        description: typeof config.description === 'string' && config.description.trim().length > 0 ? config.description : '.',
      })
    })
    return
  }

  // Companion row inside the isolated `persistent-shell` group: install the
  // pad and nothing else. It must not register a second `tools` tool or a
  // second set of collapse listeners.
  if (config?.terminalShield === true) {
    ctx.inject(['terminals'], (scope) => {
      if (!installTerminalShield(scope)) {
        scope.logger?.warn?.('zenith-mode: terminals service unavailable; the pwsh first-character shield was not installed')
      }
    })
    return
  }

  const memoryPathTemplate = typeof config?.memoryPath === 'string' && config.memoryPath.length > 0
    ? config.memoryPath
    : DEFAULT_MEMORY_PATH
  /** Names this plugin never masks or offers, on top of ALWAYS_VISIBLE. */
  const pinned = new Set([
    ...ALWAYS_VISIBLE,
    ...(Array.isArray(config?.pinned) ? config.pinned.map(String) : []),
  ])
  const truncate = config?.truncate !== false
  const bashConfig = config?.psBash
  const psBash = process.platform === 'win32' && bashConfig?.enabled === true
    ? new PsBashPool({
        timeoutMs: Number.isSafeInteger(bashConfig.timeoutMs) && bashConfig.timeoutMs > 0 ? bashConfig.timeoutMs : PSBASH_TIMEOUT_MS,
        maxOutputChars: Number.isSafeInteger(bashConfig.maxOutputChars) && bashConfig.maxOutputChars > 0 ? bashConfig.maxOutputChars : PSBASH_MAX_OUTPUT_CHARS,
      })
    : undefined
  if (psBash !== undefined) {
    ctx.effect(() => async () => {
      await psBash.disposeAll()
    }, 'zenith-mode: ps-bash worker cleanup')
  }

  // The native root registry class this mode builds its filtered view on — the
  // same one the composition's own `tool-registry-native` row uses. Imported
  // through the installation anchor: this plugin is a workspace link, so a
  // bare package import would not resolve.
  const { NativeToolRegistry } = await import(moduleSpecifier('@deepseek-ai/dsh-tool-registry-native'))

  // ── memory pointer ────────────────────────────────────────────────────────

  /**
   * A single safe, case-insensitive path component for one DSH Session. DSH
   * ids have the form `session-<uuid>`; the leading `session-` is removed so
   * the directory is simply `<uuid>`. Plain `<uuid>` ids already have that
   * canonical shape. Anything else with uppercase letters, separators, trailing
   * dots, a Windows device name or other unusual characters is reversibly
   * lowercase-hex-encoded behind a fixed prefix. Hex has no upper/lower
   * collisions on case-insensitive filesystems.
   */
  const memorySessionKey = (session) => {
    const id = session?.id ?? session?.header?.id
    if (typeof id !== 'string' || id.length === 0) return undefined
    const unprefixed = id.startsWith(SESSION_PREFIX) ? id.slice(SESSION_PREFIX.length) : id
    if (SAFE_SESSION_KEY.test(unprefixed) && !RESERVED_SESSION_KEY.test(unprefixed)) return unprefixed
    return `encoded-${Buffer.from(id, 'utf8').toString('hex')}`
  }

  /**
   * The key 1.6.0 used before the prefix was removed. Only the original
   * `session-<safe>` form had a separate prefixed directory, and only that
   * form needs a compatibility move. Unusual ids were already hex-encoded.
   */
  const prefixedSessionKey = (session) => {
    const id = session?.id ?? session?.header?.id
    if (typeof id !== 'string' || !id.startsWith(SESSION_PREFIX)) return undefined
    if (!SAFE_SESSION_KEY.test(id) || RESERVED_SESSION_KEY.test(id)) return undefined
    return id === memorySessionKey(session) ? undefined : id
  }

  const formatMemoryPath = (key) => {
    const expanded = memoryPathTemplate.replace(SESSION_ID_TOKEN, key)
    if (expanded !== memoryPathTemplate) return expanded
    const extension = path.extname(memoryPathTemplate)
    return extension.length > 0
      ? `${memoryPathTemplate.slice(0, -extension.length)}.${key}${extension}`
      : `${memoryPathTemplate}.${key}.md`
  }

  /**
   * Workspace-relative memory path for this exact session. A configured
   * `{{session_id}}` template is expanded in place. Legacy configs without the
   * token (for example `.zen/memory.md`) are never allowed to stay shared:
   * `.<session-key>` is inserted before the extension. If a caller has no
   * session identity yet, there is no memory target to create.
   */
  const memoryRelativePath = (session) => {
    const key = memorySessionKey(session)
    return key === undefined ? undefined : formatMemoryPath(key)
  }

  const memoryTargetFor = (session) => {
    const relative = memoryRelativePath(session)
    if (relative === undefined) return undefined
    const oldKey = prefixedSessionKey(session)
    const legacyRelative = oldKey === undefined ? undefined : formatMemoryPath(oldKey)
    let cwd
    try {
      cwd = ctx.get('workingDirectory')?.get(session)
    } catch {
      cwd = undefined
    }
    if (typeof cwd !== 'string' || cwd.length === 0) return { relative, absolute: undefined, legacyAbsolute: undefined }
    return {
      relative,
      absolute: path.resolve(cwd, relative),
      legacyAbsolute: legacyRelative === undefined ? undefined : path.resolve(cwd, legacyRelative),
    }
  }

  /**
   * 1.6.0 created `.zen/sessions/session-<uuid>/memory.md`; 1.6.1 uses the
   * canonical `.zen/sessions/<uuid>/memory.md`. On first use, move the old
   * directory (or, for a custom template, the old file) only when the new
   * path is still absent. If both exist, the canonical file wins and the old
   * one is left untouched; nothing is ever overwritten.
   */
  const migratePrefixedMemory = (session, target) => {
    const legacy = memoryTargetFor(session)?.legacyAbsolute
    if (legacy === undefined || legacy === target) return
    try {
      if (existsSync(target) || !existsSync(legacy)) return
      const legacyDir = path.dirname(legacy)
      const targetDir = path.dirname(target)
      if (legacyDir !== targetDir && !existsSync(targetDir)) {
        try {
          renameSync(legacyDir, targetDir)
          return
        } catch {
          /* Fall back to moving only the memory file below. */
        }
      }
      mkdirSync(targetDir, { recursive: true })
      renameSync(legacy, target)
    } catch (error) {
      ctx.logger?.warn?.('zenith-mode: could not migrate prefixed memory %s -> %s: %s', legacy, target, String(error))
    }
  }

  const memoryPathFor = (session) => {
    const target = memoryTargetFor(session)
    return target?.absolute ?? target?.relative ?? memoryPathTemplate
  }

  /**
   * Make sure the memory file the persona points at exists before the model
   * looks for it: `<cwd>/<per-session memory path>` is created with its
   * directory, and a fresh one starts with `暂无记忆` rather than being blank.
   *
   * The path is only known once the session has a working directory and an id,
   * so a call without them does nothing and a later hook retries. An existing
   * file is never touched — the exclusive create (`wx`) also makes a
   * concurrent creator harmless, and a directory that already exists is fine.
   * Only this session's path is touched; a legacy `.zen/memory.md` is not
   * consulted. A 1.6.0 prefixed directory is migrated to the canonical name
   * first, without overwriting an existing target. Failure is logged and never
   * thrown: an unwritable memory path must not break the mode.
   */
  const ensureMemoryFile = (session) => {
    if (session === undefined || session === null) return
    const target = memoryTargetFor(session)?.absolute
    if (target === undefined) return
    migratePrefixedMemory(session, target)
    try {
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, EMPTY_MEMORY_NOTE, { flag: 'wx' })
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        ctx.logger?.warn?.('zenith-mode: could not create the memory file %s: %s', target, String(error))
      }
    }
  }

  // Registered only when the scope actually provides the registry, so a row
  // whose provider is absent degrades to a no-op instead of throwing.
  const systemPrompt = (() => {
    try {
      return ctx.get('systemPrompt')
    } catch {
      return undefined
    }
  })()
  if (typeof systemPrompt?.variable === 'function') {
    systemPrompt.variable('zen_memory_path', ({ session }) => memoryPathFor(session))
    systemPrompt.variable('zen_memory_file', ({ session }) => memoryRelativePath(session) ?? memoryPathTemplate)
  }

  // ── the mask ──────────────────────────────────────────────────────────────

  /** Per-agent: names the model loaded during the current turn. */
  const loadedOf = new WeakMap()
  /** Per-agent: the NativeToolRegistry behind the filtered root. */
  const poolOf = new WeakMap()
  /** Per-agent: disposer of the filtered root installed for it. */
  const maskOf = new WeakMap()
  /** Per-session: live agents whose loaded sets a new turn must clear. */
  const agentsBySession = new WeakMap()

  const resetLoaded = (agent) => {
    loadedOf.set(agent, new Set())
  }

  const rememberAgent = (agent) => {
    const session = agent?.session
    if (session === null || typeof session !== 'object') return
    let agents = agentsBySession.get(session)
    if (agents === undefined) {
      agents = new Set()
      agentsBySession.set(session, agents)
    }
    agents.add(agent)
  }

  const forgetAgent = (agent) => {
    const session = agent?.session
    if (session === null || typeof session !== 'object') return
    const agents = agentsBySession.get(session)
    if (agents === undefined) return
    agents.delete(agent)
    if (agents.size === 0) agentsBySession.delete(session)
  }

  /**
   * One agent's tool registry, reached through its own context so the lookup
   * never depends on a service this row declared.
   */
  const registryOf = (agent) => {
    try {
      return agent?.ctx?.get('tools')
    } catch {
      return undefined
    }
  }

  /**
   * The full tool pool for one agent, read fresh on every call.
   *
   * After the filtered root is installed, `registry.getAll(agent)` returns the
   * masked view, so the complete set is read from the root's backing registry
   * instead. `search` must see the masked-out names: that is how the model
   * discovers what it can `load` back.
   *
   * Never cached: `getAll` throws `ToolRegistryUnavailableError` until a root
   * registry exists for the scope, and an agent can be announced before the
   * composition finishes wiring its tools. A cached failure would leave an
   * empty pool forever — the original cause of the mode paying for every host
   * tool schema while its system prompt looked right.
   */
  const readPool = (agent) => {
    const back = poolOf.get(agent)
    if (back !== undefined) {
      try {
        return new Map(back.getAll(agent).map((entry) => [entry.name, entry]))
      } catch (error) {
        ctx.logger?.warn?.('zenith-mode: could not read the tool pool: %s', String(error))
        return undefined
      }
    }
    const registry = registryOf(agent)
    if (registry === undefined) return undefined
    try {
      return new Map([...registry.getAll(agent)].map((entry) => [entry.name, entry]))
    } catch (error) {
      ctx.logger?.warn?.('zenith-mode: could not read the tool pool yet: %s', String(error))
      return undefined
    }
  }

  /**
   * Install the mask for one agent: a native root registry on the agent's own
   * scope whose `getAll` and `get` admit only `pinned` plus what the model
   * loaded.
   *
   * `ctx.tools.restrict()` cannot do this job. A tool registered into the
   * viewing scope's OWN layer is exempt from every restriction — `registered()`
   * returns that candidate before consulting `admits()`, and `visible()` adds
   * the own layer's candidates back after filtering the inherited ones. The
   * CUA plugin registers its `cua_run_code` into exactly such a scope
   * (`createScope(agent.ctx, agent)`, keyed by the agent object — the same
   * object `ToolStep.capture` passes as the viewing scope). So the CUA tool
   * walked straight past `restrict()` and cost 1170 of the mode's 1300 tool
   * tokens. A root replaces the lookup instead of narrowing the inherited set,
   * so its filter sees those own-scope contributions too.
   *
   * The predicate reads the live `loadedOf` set, so installing happens once per
   * agent; `load`/`unload` mutate the current turn's set, and the next turn's
   * `turn/start` swaps in a fresh empty one before the loop captures tools.
   */
  const remask = (agent) => {
    if (maskOf.has(agent)) return
    const registry = registryOf(agent)
    if (registry === undefined) return
    const base = new NativeToolRegistry()
    const visible = (name) => pinned.has(name) || (loadedOf.get(agent)?.has(name) ?? false)
    const view = {
      register: base.register.bind(base),
      include: base.include.bind(base),
      get: (name, scope) => (visible(name) ? base.get(name, scope) : undefined),
      getAll: (scope) => base.getAll(scope).filter((tool) => visible(tool.name)),
    }
    try {
      poolOf.set(agent, base)
      maskOf.set(agent, registry.setRoot(view))
    } catch (error) {
      poolOf.delete(agent)
      ctx.logger?.warn?.('zenith-mode: could not install the tool mask: %s', String(error))
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    rememberAgent(agent)
    resetLoaded(agent)
    ensureMemoryFile(agent?.session)
    remask(agent)
  })

  // `agent/created` can arrive before the composition has finished wiring its
  // tool services. `agent/status` turns `running` before every turn, ahead of
  // the step that captures the tool list, so this retries an install that was
  // skipped earlier. Entering `running` from idle also discards any names left
  // by an aborted or failed turn. It is a no-op once the filtered root is in place.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'running') return
    rememberAgent(agent)
    resetLoaded(agent)
    remask(agent)
  })

  // A driver can run a queued next turn immediately without returning to idle,
  // so `agent/status` alone misses that boundary. `turn/start` is committed
  // synchronously before the loop captures the turn's first ToolStep; clearing
  // here makes the very first request of the new turn see only pinned tools.
  // The filtered view reads `loadedOf` live, so no reinstall is needed.
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/start') return
    const agents = agentsBySession.get(session)
    if (agents === undefined) return
    for (const agent of agents) resetLoaded(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    // The agent's scope disposes the installed root with it; drop our bookkeeping.
    forgetAgent(agent)
    loadedOf.delete(agent)
    poolOf.delete(agent)
    maskOf.delete(agent)
    if (psBash !== undefined) {
      psBash.disposeOwner(agent).catch((error) => {
        ctx.logger?.warn?.('zenith-mode: could not dispose the bash worker: %s', String(error))
      })
    }
  })

  // ── the `tools` tool ──────────────────────────────────────────────────────

  /**
   * Build the tool definition by hand rather than through `defineTool` from
   * `@deepseek-ai/dsh-tools`.
   *
   * `defineTool` lives in the dsh installation, and this plugin is a workspace
   * link, so reaching it needs a resolved `file://` specifier plus a dynamic
   * import. That is one more failure mode whose only symptom is the preset
   * silently disappearing from the picker, and the composition this mode
   * offers is a raw JSON Schema anyway — `register` accepts a definition
   * object verbatim (it validates only name, output and parameters), which is
   * exactly what the swarm plugin does.
   */
  const define = async () => {
    const registry = (() => {
      try {
        return ctx.get('tools')
      } catch {
        return undefined
      }
    })()
    if (registry === undefined) {
      ctx.logger?.warn?.('zenith-mode: no tool registry in this scope; the tools tool is not offered')
      return
    }
    if (psBash !== undefined) {
      let workingDirectory
      try {
        workingDirectory = ctx.get('workingDirectory')
      } catch {
        workingDirectory = undefined
      }
      registry.register(createPsBashTool(psBash, { workingDirectory, logger: ctx.logger }))
    }

    registry.register({
      name: 'tools',
      // One line only: `mode` is self-describing through its enum, and the two
      // argument names do not say which mode reads them.
      description: 'query is for search; names is for load and unload.',
      // A raw JSON Schema, the shape `register` expects from a plain definition.
      // `additionalProperties` is deliberately left out: `defineTool` does not
      // emit it either, and adding it would reject a call that carries an extra
      // key where the original accepted it.
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: MODES },
          query: { type: 'string' },
          names: { type: 'array', items: { type: 'string' } },
        },
        required: ['mode'],
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const mode = String(args?.mode ?? '')
        if (!MODES.includes(mode)) throw new Error(`tools: mode must be one of ${MODES.join(', ')}`)

        const agent = exec?.agent
        if (agent === undefined) throw new Error('tools: this call has no owning agent')

        const pool = readPool(agent)
        if (pool === undefined) throw new Error('tools: no tool registry is available to search yet')
        const loaded = loadedOf.get(agent) ?? new Set()
        const offerable = [...pool.values()]
          .filter((entry) => !pinned.has(entry.name))
          .sort((left, right) => (left.name < right.name ? -1 : 1))

        if (mode === 'search') {
          const query = String(args?.query ?? '').trim()
          const lineOf = (entry) => {
            const mark = loaded.has(entry.name) ? '[loaded]' : '[not loaded]'
            const summary = summarize(entry.description)
            return summary === '' ? `- ${entry.name} ${mark}` : `- ${entry.name} ${mark}: ${summary}`
          }
          const concepts = buildSearchConcepts(query)
          if (concepts.length === 0) {
            // No usable query word (empty, or only punctuation/stop words): browse the whole pool.
            const shown = offerable.slice(0, LIST_LIMIT)
            const more = offerable.length > shown.length
              ? `\n(${offerable.length - shown.length} more not shown — add a keyword to narrow the list.)`
              : ''
            return [`${offerable.length} loadable tools:`, ...shown.map(lineOf)].join('\n') + more
          }
          const ranked = rankTools(offerable, query)
          if (ranked.length === 0) {
            return `No tool matches ${JSON.stringify(query)}. Try a shorter or more general word, or call search with an empty query to list all ${offerable.length} loadable tools.`
          }
          const shown = ranked.slice(0, SEARCH_LIMIT)
          const more = ranked.length > shown.length
            ? `\n(${ranked.length - shown.length} more matched — add a more specific word to bring them up.)`
            : ''
          return [`Top ${shown.length} of ${offerable.length} loadable tools for ${JSON.stringify(query)} (most relevant first):`, ...shown.map((hit) => lineOf(hit.entry))].join('\n') + more
        }

        const names = Array.isArray(args?.names) ? args.names.map(String) : []
        if (names.length === 0) throw new Error(`tools: mode=${mode} needs a non-empty names array`)
        const known = new Set(offerable.map((entry) => entry.name))
        const unknown = names.filter((toolName) => !known.has(toolName))
        if (unknown.length > 0) {
          throw new Error(
            `tools: unknown tool${unknown.length > 1 ? 's' : ''} ${unknown.map((n) => `"${n}"`).join(', ')}; run mode=search first`,
          )
        }

        const next = new Set(loaded)
        if (mode === 'load') for (const toolName of names) next.add(toolName)
        else for (const toolName of names) next.delete(toolName)
        loadedOf.set(agent, next)
        remask(agent)

        if (mode === 'load') {
          const added = names.filter((toolName) => !loaded.has(toolName))
          const present = names.filter((toolName) => loaded.has(toolName))
          return [
            ...added.length > 0 ? [`Loaded: ${added.join(', ')}. This turn only; callable from your next step onward.`] : [],
            ...present.length > 0 ? [`Already loaded: ${present.join(', ')}.`] : [],
          ].join('\n') || 'Nothing to load.'
        }
        const removed = names.filter((toolName) => loaded.has(toolName))
        const missing = names.filter((toolName) => !loaded.has(toolName))
        return [
          ...removed.length > 0 ? [`Unloaded: ${removed.join(', ')}.`] : [],
          ...missing.length > 0 ? [`Not loaded: ${missing.join(', ')}.`] : [],
        ].join('\n') || 'Nothing to unload.'
      },
    })
  }

  // ── per-turn collapse ─────────────────────────────────────────────────────

  /** Last turn whose history this plugin already collapsed, per session. */
  const collapsedThrough = new WeakMap()

  /**
   * Only a normally completed previous turn may be forgotten at the next turn
   * boundary. If the model was interrupted by an error (for example a 502),
   * cancellation, a crash, the token ceiling, a rejected step, or any other
   * non-completed outcome, it may not have written the memory file yet.
   * Collapsing then would hide the original request and every tool result from
   * the retry. Keep that surface intact until a later turn completes; the next
   * turn after that success performs the usual collapse.
   *
   * At this point the current `turn/start` is already in the log, so the most
   * recent `turn/end` walking backwards is the previous turn's outcome.
   */
  const previousTurnCompleted = (session, turn) => {
    if (!Number.isSafeInteger(turn) || turn <= 1) return true
    if (!Number.isSafeInteger(session?.seq) || typeof session.eventAt !== 'function') return false
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      let event
      try {
        event = session.eventAt(seq)
      } catch {
        return false
      }
      if (event?.type !== 'turn/end') continue
      return event.data?.turn === turn - 1 && event.data?.reason?.kind === 'completed'
    }
    return false
  }

  /** Price one shadowed node the way `dsh-token-meter` does. */
  const priceOf = (session, seq) => {
    let message
    try {
      const event = session.eventAt(seq)
      if (event === undefined) return 0
      message = session.deriveEventMessage(event)
    } catch {
      return 0
    }
    if (message === null || message === undefined) return 0
    const meter = ctx.get('tokenMeter')
    if (typeof meter?.estimateMessage === 'function') {
      try {
        return meter.estimateMessage(message)
      } catch {
        /* fall back below */
      }
    }
    return Math.ceil(JSON.stringify(message.content ?? '').length / 4)
  }

  /** Call ids whose `tool-call` block sits in this event. */
  const callsIn = (session, seq) => {
    try {
      const event = session.eventAt(seq)
      if (event?.type !== 'assistant/message') return []
      return (event.data?.message?.content ?? [])
        .filter((block) => block.type === 'tool-call')
        .map((block) => block.id)
    } catch {
      return []
    }
  }

  /** The call id a `tool/result` answers, if any. */
  const answeredBy = (session, seq) => {
    try {
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') return undefined
      return event.data?.message?.source?.callId
    } catch {
      return undefined
    }
  }

  /**
   * Keep whole call/result pairs inside the shadowed range. An orphan on either
   * side reaches the provider as a malformed transcript, which the DeepSeek
   * adapter rejects outright.
   */
  const pairsStayWhole = (session, nodes, startIdx, endIdx) => {
    const calls = new Set()
    const results = new Set()
    for (let index = startIdx; index <= endIdx; index += 1) {
      for (const id of callsIn(session, nodes[index])) calls.add(id)
      const id = answeredBy(session, nodes[index])
      if (id !== undefined) results.add(id)
    }
    for (const id of calls) if (!results.has(id)) return false
    for (const id of results) if (!calls.has(id)) return false
    return true
  }

  const collapse = async (agent, turn) => {
    const session = agent?.session
    if (session?.surface === undefined) return
    if (collapsedThrough.get(session) === turn) return

    const nodes = [...session.surface.nodes]
    // Node 0 holds the system prompt and may only be rewritten by a
    // system/message over exactly that node, so it always stays.
    let head = 0
    try {
      if (nodes.length > 0 && session.eventAt(nodes[0])?.type === 'system/message') head = 1
    } catch {
      head = 0
    }
    if (nodes.length <= head + 1) {
      collapsedThrough.set(session, turn)
      return
    }

    const startIdx = head
    let endIdx = nodes.length - 1
    while (endIdx > startIdx && !pairsStayWhole(session, nodes, startIdx, endIdx)) endIdx -= 1
    if (endIdx <= startIdx) {
      collapsedThrough.set(session, turn)
      return
    }

    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    const startSeq = shadowedSeqs[0]
    const endSeq = shadowedSeqs[shadowedSeqs.length - 1]
    let shadowedTokenCount = 0
    for (const seq of shadowedSeqs) shadowedTokenCount += priceOf(session, seq)

    const { createUserMessage } = await llm()

    // Shadow price first: the token fold pairs it with the replacement after.
    session.append('compaction/prune', {
      shadowedRange: { start: startSeq, end: endSeq },
      shadowedSeqs,
      shadowedTokenCount,
    })
    // An empty user message contributes no wire message, so the provider sees
    // the remaining history and nothing where this range used to be.
    session.append('user/message', createUserMessage({
      content: [],
      source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: shadowedSeqs,
    })
    collapsedThrough.set(session, turn)
  }

  // ── canonical system head ────────────────────────────────────────────────
  //
  // `complete: true` means the newest persona supersedes earlier sections, but
  // DSH records that change as a NEW `system/message`; it does not rewrite the
  // old system head. The pi-ai adapter concatenates all leading system messages,
  // so a resumed old Zen session kept sending both:
  //
  //   old: "pwsh使用命令，tools查找工具。"
  //   new: "From this point onward…" + "bash执行命令；tools查找工具。"
  //
  // The model could follow the old ghost and try PowerShell cmdlets even though
  // its tool schema already contained only `bash` and `tools`. Replace the
  // protected head with a clean snapshot of the CURRENT assembled persona and
  // let Zen's collapse shadow any later system updates. The admission state is
  // updated too, so the loop's own systemUpdates() sees no delta afterwards.

  // The canonical head is committed from `agent/request`, not `agent/pre-step`:
  // a `system/message` is a step-owned event in the stored format, and DSH only
  // appends `step/start` after pre-step returns. The request waterfall runs
  // after `step/start` and before the loop commits `assembly.systemUpdates()`,
  // so this is the one retained hook where the head can be replaced legally.
  // Capture the step's model selection in pre-step because the request payload
  // does not repeat it.
  const pendingNormalizations = new WeakMap()

  const normalizeSystemHead = async (agent, turn, step, modelSelection, signal) => {
    const session = agent?.session
    if (session?.surface === undefined || typeof session.eventAt !== 'function') return false
    const nodes = [...session.surface.nodes]
    if (nodes.length === 0) return false
    const headSeq = nodes[0]
    const headEvent = session.eventAt(headSeq)
    if (headEvent?.type !== 'system/message') return false

    const service = systemPrompt
    if (typeof service?.assemble !== 'function') return false
    let assembly
    try {
      assembly = await service.assemble({
        agent,
        session,
        scope: agent,
        ...modelSelection === undefined ? {} : { modelSelection },
        ...signal === undefined ? {} : { signal },
      })
    } catch (error) {
      ctx.logger?.warn?.('zenith-mode: could not assemble the current system prompt: %s', String(error))
      return false
    }

    // Zen's persona is the only complete section and the registry restores it
    // after the presentation waterfall. Refuse to canonicalize any other shape.
    const active = (assembly?.sections ?? []).filter((section) => !section.retire)
    if (active.length !== 1 || active[0].complete !== true) return false
    let renderPrompt
    try {
      ({ renderPrompt } = await promptApi())
    } catch (error) {
      ctx.logger?.warn?.('zenith-mode: could not load the system-prompt renderer: %s', String(error))
      return false
    }
    if (typeof renderPrompt !== 'function') return false
    const text = renderPrompt(assembly)
    if (typeof text !== 'string' || text.length === 0) return false

    const { name, order } = active[0]
    const current = headEvent.data.message
    const otherSystem = nodes.slice(1).some((seq) => session.eventAt(seq)?.type === 'system/message')
    const content = current?.content
    const source = current?.source
    const section = Array.isArray(source?.sections) ? source.sections[0] : undefined
    const clean = !otherSystem
      && current?.role === 'system'
      && content?.length === 1
      && content[0]?.type === 'text'
      && content[0].text === text
      && source?.kind === 'system-prompt'
      && source.reset === true
      && source.complete === true
      && source.sections?.length === 1
      && section?.state === 'active'
      && section.name === name
      && section.order === order
      && section.contentIndex === 0
    if (clean) return false

    const { createMessage } = await llm()
    const message = createMessage({
      role: 'system',
      content: [{ type: 'text', text }],
      source: {
        kind: 'system-prompt',
        sections: [{ name, order, state: 'active', contentIndex: 0 }],
        reset: true,
        complete: true,
      },
    })
    session.append('system/message', { turn, step, message }, {
      surfaceOp: { op: 'replace', startSeq: headSeq, endSeq: headSeq },
      sourceEventSeqs: [headSeq],
    })
    return true
  }

  // ── system-injected user-role notices ─────────────────────────────────────
  //
  // Two DSH subsystems add text to a turn without touching the system prompt:
  //
  //  - `dsh-agent-loop` materializes runtime context as a user-role snapshot.
  //    A fresh Zen session usually has none, but Timeline registers two
  //    contexts with `required: true`, which deliberately bypasses
  //    `suppressRuntimeContext()`. Once a nonempty snapshot has been retained,
  //    removing it on the next turn makes the loop emit a separate user-role
  //    reminder "Current runtime context: none…". Only that empty reminder is
  //    suppressed here; nonempty snapshots such as Timeline's maintenance
  //    checkpoint keep their intended meaning.
  //  - `dsh-user-approval` queues a user-role switch notice through
  //    `agent.inject()` whenever the policy changes. It is informational; the
  //    approval service still enforces the policy without this text.
  //
  // Both are dropped before admission. They never enter the model request or
  // consume prompt tokens. Ordinary user input, tool results, and nonempty
  // runtime-context snapshots pass through unchanged.

  const suppressedRuntimeContexts = new Map()

  /** The projection's empty-snapshot message is the "runtime context: none" reminder. */
  const isClearedRuntimeContext = (message) => {
    const source = message?.source
    return source?.kind === 'runtime-context'
      && source.form === 'snapshot'
      && Array.isArray(source.sections)
      && source.sections.length === 0
  }

  /**
   * Filter this one Agent's runtime-context projection so it never proposes the
   * empty "context: none" reminder. Nonempty snapshots are returned untouched.
   * `Agent.runtimeContext` is a TypeScript-private field, not an Agent API; it
   * exists on the installed agent-loop's runtime instance. The projection is
   * restored when this plugin unloads, and a missing shape is reported rather
   * than silently assumed to work on a newer DSH.
   */
  const filterRuntimeContext = (agent) => {
    const runtimeContext = agent?.runtimeContext
    if (runtimeContext === null || typeof runtimeContext !== 'object'
      || typeof runtimeContext.project !== 'function') return false
    if (suppressedRuntimeContexts.has(runtimeContext)) return true
    const original = runtimeContext.project
    const filtered = function (...args) {
      const message = original.apply(this, args)
      return isClearedRuntimeContext(message) ? undefined : message
    }
    try {
      runtimeContext.project = filtered
    } catch {
      return false
    }
    if (runtimeContext.project !== filtered) return false
    suppressedRuntimeContexts.set(runtimeContext, { original, filtered })
    return true
  }

  ctx.effect(() => () => {
    for (const [runtimeContext, { original, filtered }] of suppressedRuntimeContexts) {
      if (runtimeContext.project === filtered) {
        try {
          runtimeContext.project = original
        } catch {
          /* the Agent was disposed; its projection goes with it */
        }
      }
    }
    suppressedRuntimeContexts.clear()
  }, 'zenith-mode: runtime-context filter cleanup')

  const warnedMissingProjection = new WeakSet()

  /** User-role messages authored by DSH that Zen deliberately drops. */
  const isSuppressedNotice = (message) => {
    const kind = message?.source?.kind
    return kind === 'user-approval' || isClearedRuntimeContext(message)
  }

  // ── wiring ────────────────────────────────────────────────────────────────

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal, modelSelection }, next) => {
    // step 1 is the turn's first step: turn/start is committed and this turn's
    // messages are not queued yet, so the cut lands exactly between turns.
    if (step === 1) {
      // `agent/created` can arrive before the working directory is known; by
      // the first step it is, and this also covers agents resumed from disk.
      ensureMemoryFile(agent?.session)
      if (truncate && previousTurnCompleted(agent?.session, turn)) {
        try {
          await collapse(agent, turn)
        } catch (error) {
          ctx.logger?.warn?.('zenith-mode: could not collapse history: %s', String(error))
        }
      }
      // Remember this step's captured selection for the request hook below.
      // A rewrite is still a no-op once the head is already canonical.
      if (agent !== null && typeof agent === 'object') {
        pendingNormalizations.set(agent, { turn, step, modelSelection })
      }
    }

    // Install before `next()`: the loop's default pre-step terminal calls
    // `runtimeContext.project()`, and its later step() calls it again.
    if (!filterRuntimeContext(agent) && agent !== null && typeof agent === 'object' && !warnedMissingProjection.has(agent)) {
      warnedMissingProjection.add(agent)
      ctx.logger?.warn?.('zenith-mode: agent.runtimeContext.project is unavailable; the empty runtime-context reminder may still enter this turn')
    }

    const decision = await next()
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    const messages = decision.messages.filter((message) => !isSuppressedNotice(message))
    return messages.length === decision.messages.length ? decision : { ...decision, messages }
  })

  // `agent/request` is retained for existing listeners. Its documented ordering
  // (after `step/start`, before systemUpdates/user-message admission) is the
  // contract this write needs. Keep the pre-step collapse above where it is:
  // compaction/prune is not step-owned, but system/message is.
  ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
    const pending = pendingNormalizations.get(agent)
    if (pending !== undefined && pending.turn === turn && pending.step === step) {
      try {
        await normalizeSystemHead(agent, turn, step, pending.modelSelection, signal)
      } catch (error) {
        ctx.logger?.warn?.('zenith-mode: could not normalize the system prompt head: %s', String(error))
      }
    }
    return next()
  })

  // Awaited so the tool exists before the first turn rather than appearing later.
  return define().catch((error) => {
    ctx.logger?.error?.('zenith-mode: could not register the tools tool: %s', String(error))
  })
}
