/**
 * Relevance-search unit test for `tools search`.
 *
 * The pool fixture mirrors the 40 tools a real zen session listed (names and
 * their summary lines). Assertions are about ordering and recall, not exact
 * scores.
 *
 * Run: node scripts/search-test.mjs
 */
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { rankTools } = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

const FIXTURE = [
  ['apply_patch', 'Create, update, delete, or move UTF-8 text files with one patch; prefer it over multiple edits.'],
  ['ask_user_question', 'Ask the user a concise question when you need confirmation, a choice, or missing information.'],
  ['cua_run_code', 'Run a TypeScript program to observe and operate desktop applications. The global cua object exposes screenshots and input.'],
  ['deja_blame', 'Call before editing, refactoring, or deleting a file: the past sessions that discussed it.'],
  ['deja_fix', 'Call after an unfamiliar command, test, or CI failure: what this machine ran after that same error before.'],
  ['deja_how', 'Call before running an unfamiliar build, test, deploy, or lint command: the real invocation this machine uses.'],
  ['deja_recall', "Search this machine's own past AI coding sessions — every agent used on it, including months before deja was installed."],
  ['deja_remember', 'Call once when the user corrects a choice or settles a non-obvious constraint or gotcha: store one durable fact.'],
  ['deja_session', 'A full digest of the single best-matching past session — what was tried, what was decided, what it cost.'],
  ['edit', 'Edit an existing UTF-8 text file by replacing literal text.'],
  ['enter_worktree', "Change this session's working directory to a Git worktree of the checkout it is in."],
  ['exit_worktree', "Change this session's working directory from the worktree it is in back to the checkout."],
  ['glob', 'Find files, not directories, whose paths match a glob pattern, including hidden and ignored files.'],
  ['grep', 'Search file contents with a ripgrep regular expression. Returns matching lines with line numbers.'],
  ['job_kill', 'Request cancellation of a running background job.'],
  ['job_list', 'List your background jobs (running and finished) with their ids, kinds, and statuses.'],
  ['job_output', 'Read a background job: output since the previous read for stream jobs, or the result of a finished final-output job.'],
  ['load_workspace_dependencies', 'Get absolute paths to bundled Python and library directories, plus bundled Python distribution versions.'],
  ['modlens_read_image', 'Read an image through the modlens vision bridge. Use whenever a message references an image the current model cannot see.'],
  ['read', 'Read a UTF-8 text file and return line-numbered content.'],
  ['read_image', 'Read a PNG/JPEG/WebP/GIF file and return the image itself. Large images are downscaled automatically.'],
  ['read_page', 'Read one web page through the modsearch bridge and return digested evidence: a summary, the extracted content, outgoing links.'],
  ['render_ui', 'Render an interactive UI card in the conversation tool row by passing a GenUI spec: a white-listed component tree.'],
  ['session_event_read', 'Read one full unabridged event and optional neighboring raw-event summaries from an authorized session.'],
  ['session_event_search', 'Search prior events in one authorized session; the current session excludes the step performing the call.'],
  ['session_event_trace', 'Read every direct replacement and relationship to a cited source event for one event in a session log.'],
  ['session_search', 'Search prior sessions in the caller workspace and return the strongest matching event fragments.'],
  ['session_trace', 'Read the authorized session lineage around one session, including complete visible ancestors and descendants.'],
  ['terminal_close', 'Close one persistent terminal and wait until its captured owned process tree is gone.'],
  ['terminal_list', 'List persistent terminal sessions owned by the current agent.'],
  ['terminal_open', 'Create a persistent, owner-isolated terminal session from a registered backend type.'],
  ['terminal_read', 'Read a bounded page of retained output from a persistent terminal without sending input.'],
  ['terminal_send', 'Send text to a persistent terminal. By default Enter is submitted and the call waits for a prompt.'],
  ['terminal_signal', 'Send an allowed signal to the current foreground process group of a persistent terminal.'],
  ['timeline_pull', 'Check what remains before closing the current goal. Returns active or pending leaves in priority order.'],
  ['timeline_read', 'Read the selected plan, its discussions, and up to three recent reports. Filter by task for details or status.'],
  ['timeline_reply', 'Save one reply after addressing a discussion. For pause or continue, record the requested state on affected leaves.'],
  ['timeline_tasks', 'Patch tasks in one tree. Send parents and children in the same batch when adding a branch.'],
  ['timeline_tree', 'Start and select a new task tree, or select an existing tree for the goal. Add or edit tasks with timeline_tasks.'],
  ['user_terminal_list', 'List the terminals the user controls in the side panel beside this conversation, including terminals the user took over.'],
].map(([name, description]) => ({ name, description }))

const names = (query) => rankTools(FIXTURE, query).map((h) => h.entry.name)

// 1. The complaint that started this: a pile of near-synonyms used to return nothing.
{
  const hits = rankTools(FIXTURE, 'image picture read view screenshot')
  assert.ok(hits.length > 0, 'multi-word synonym query must return results')
  assert.equal(hits[0].entry.name, 'read_image', 'best match first')
  assert.equal(hits[1].entry.name, 'modlens_read_image')
  assert.ok(names('image picture read view screenshot').includes('cua_run_code'), 'screenshot mention pulls cua in')
}

// 2. Single keyword: two direct image readers first, native one before the bridge on a tie.
assert.deepEqual(names('image').slice(0, 2), ['read_image', 'modlens_read_image'])
assert.ok(names('image').length <= 10)

// 3. Chinese queries reach English descriptions through the synonym groups.
for (const q of ['读图', '读取图片', '图片', '看图', '截图']) {
  const top = names(q).slice(0, 2)
  assert.ok(top.includes('read_image'), `CJK query ${q} should surface read_image, got ${top.join(',')}`)
}
assert.ok(names('搜索会话').slice(0, 4).some((n) => n.startsWith('session')), 'CJK 搜索会话 should surface session tools')
assert.ok(names('终端命令').slice(0, 3).some((n) => n.startsWith('terminal')), 'CJK 终端命令 should surface terminal tools')

// 4. Multi-word English needs: several concepts add up and the obvious tool wins.
assert.equal(names('find files by name')[0], 'glob')
assert.equal(names('edit file')[0], 'edit')
assert.equal(names('web page')[0], 'read_page')
assert.ok(names('background job output').slice(0, 3).includes('job_output'))
assert.ok(names('会话 历史 搜索').slice(0, 3).some((n) => n.startsWith('session')))

// 5. Prefix and one-typo tolerance.
assert.ok(['read_image', 'modlens_read_image'].includes(names('imag')[0]))
for (const q of ['serach', 'sesssion']) {
  const hits = rankTools(FIXTURE, q)
  assert.ok(hits.length > 0, `typo query ${q} still finds something`)
  assert.ok(hits.slice(0, 6).some((h) => /search|session/.test(h.entry.name)), `typo query ${q} surfaces relevant tools`)
}

// 6. Ordering contract, scores finite.
for (const q of ['image', 'read file', 'web page', 'session search', '搜索会话']) {
  const hits = rankTools(FIXTURE, q)
  assert.ok(hits.length > 0)
  for (let i = 1; i < hits.length; i += 1) assert.ok(hits[i - 1].score >= hits[i].score, `sorted for ${q}`)
  assert.ok(hits.every((h) => Number.isFinite(h.score) && h.score > 0))
}

// 7. True misses and empty/stop-word queries.
assert.deepEqual(names('zzzzqqq'), [])
assert.deepEqual(names('the of and'), [])
assert.deepEqual(names(''), [])
assert.deepEqual(names('   ,;  '), [])

if (process.argv.includes('--show')) {
  for (const q of ['image', 'image picture read view screenshot', '读图', '搜索会话', 'read file', 'terminal', 'session', 'web page', 'edit file', 'imag', 'serach']) {
    console.log(q.padEnd(36), '→', rankTools(FIXTURE, q).slice(0, 6).map((h) => `${h.entry.name}(${h.score.toFixed(1)})`).join(', '))
  }
}

console.log('SEARCH TEST OK')
