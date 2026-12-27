#!/usr/bin/env node
/**
 * Recover logs written by dsh-zenith-mode 1.3.2–1.6.1 whose canonical
 * system/message was appended immediately before its own step/start.
 *
 * The repair is deliberately narrow. It accepts only a log whose single
 * lifecycle error is a system/message at seq N followed immediately by the
 * matching step/start at seq N+1, with no explicit references to either seq.
 * It moves the step/start one slot earlier (the system/message moves to N+1),
 * preserves every event payload/timestamp and the total event count, then
 * re-encodes the complete artifact as checksummed zstd frames. DSH's current
 * decoder is used to normalize older tolerated row shapes while re-encoding.
 *
 * Dry-run is the default; --apply requires --backup-dir. Originals are backed
 * up read-only and hashed before an atomic same-directory rename. Candidate
 * bytes are decoded and checked by the installed DSH validator before and
 * after replacement. No message text is printed.
 *
 * Run with the installed DSH Electron runtime, e.g. on Windows:
 *   $env:ELECTRON_RUN_AS_NODE = '1'
 *   & 'C:\...\DeepSeek Harness.exe' repair-system-head-log.cjs <log> --apply --backup-dir <dir>
 */
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')
const assert = require('node:assert/strict')

const INSTALL = process.env.DSH_INSTALL_DIR
  || path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'dsh')
const DSH = path.join(INSTALL, 'node_modules', '@deepseek-ai')
const { sessionFormatCatalog } = require(path.join(DSH, 'dsh-session-format-catalog'))
const { restoreReleasedV4Artifact } = require(path.join(DSH, 'dsh-session-format-v3-to-v4'))
const { KNOWN_SESSION_EVENT_TYPES } = require(path.join(DSH, 'dsh-session'))

const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUMMED = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }
const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')
const json = (value) => JSON.stringify(value)

function usage(exitCode = 0) {
  const out = exitCode === 0 ? console.log : console.error
  out('Usage: repair-system-head-log.cjs [--apply --backup-dir <dir>] <session.v4.jsonl.zstd> [...]')
  out('Default is a read-only dry run. Run under ELECTRON_RUN_AS_NODE=1 with the installed DSH executable.')
  process.exit(exitCode)
}

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('invalid frame magic at byte ' + offset)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset++)
    if ((descriptor & 0x18) !== 0) throw new Error('reserved frame-header bit at byte ' + (offset - 1))
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('reserved block type at byte ' + (offset - 3))
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** Decode as DSH's current stored-log reader does: checksummed frames, transformed rows. */
function decodeLog(buffer) {
  const { frames, tornStart } = scanZstdFrames(buffer)
  if (frames.length === 0) throw new Error('empty or header-less Zstandard session log')
  if (tornStart !== undefined) throw new Error('torn zstd tail at byte ' + tornStart + '; this tool only rewrites complete-frame logs')
  const plain = frames.map((frame) => zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)))
  const firstLines = plain[0].toString('utf8').split('\n')
  if (firstLines.length !== 2 || firstLines[1] !== '') throw new Error('first frame is not exactly one header line')
  const physicalHeader = JSON.parse(firstLines[0])
  if (physicalHeader.type !== 'session' || physicalHeader.version !== 4) throw new Error('not a current physical v4 session log')
  const restore = sessionFormatCatalog.createRestore(physicalHeader, { recovery: 'recoverable', validation: 'transformed' })
  const linesByFrame = []
  for (let i = 1; i < plain.length; i++) {
    const lines = plain[i].toString('utf8').split('\n')
    if (lines.at(-1) !== '') throw new Error('complete frame ' + i + ' contains a torn JSONL record')
    lines.pop()
    if (lines.some((line) => line.length === 0)) throw new Error('empty event line in frame ' + i)
    linesByFrame.push(lines)
    for (const line of lines) restore.decodeRow(JSON.parse(line))
  }
  const artifact = restore.finish()
  return { artifact, physicalHeader, frames, plain, linesByFrame }
}

function validateArtifact(artifact) {
  restoreReleasedV4Artifact(artifact, KNOWN_SESSION_EVENT_TYPES)
}

function findInvalidStepEvents(artifact) {
  let turn = null
  let step = null
  const invalid = []
  for (const event of artifact.events) {
    const data = event.data
    if (['system/message', 'developer/message', 'assistant/attempt'].includes(event.type)) {
      if (turn === null || step === null || data?.turn !== turn || data?.step !== step) {
        invalid.push({ seq: event.seq, type: event.type, expected: { turn, step }, actual: { turn: data?.turn, step: data?.step } })
      }
    }
    if (event.type === 'turn/start') { turn = data.turn; step = null }
    else if (event.type === 'step/start') step = data.step
    else if (event.type === 'step/end') step = null
    else if (event.type === 'turn/end') turn = null
  }
  return invalid
}

function structuredReferences(events, target) {
  const hits = []
  for (const event of events) {
    const data = event.data ?? {}
    const fields = []
    if (event.surfaceOp && typeof event.surfaceOp === 'object'
      && (event.surfaceOp.startSeq === target || event.surfaceOp.endSeq === target)) fields.push('surfaceOp')
    if (Array.isArray(event.sourceEventSeqs) && event.sourceEventSeqs.some((value) => value === target || (Array.isArray(value) && value.includes(target)))) fields.push('sourceEventSeqs')
    if (data.headerSeq === target) fields.push('data.headerSeq')
    if (data.sourceEventSeq === target) fields.push('data.sourceEventSeq')
    if (Array.isArray(data.messageSeqs) && data.messageSeqs.includes(target)) fields.push('data.messageSeqs')
    if (Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.includes(target)) fields.push('data.shadowedSeqs')
    if (data.shadowedRange && (data.shadowedRange.start === target || data.shadowedRange.end === target)) fields.push('data.shadowedRange')
    if (fields.length > 0) hits.push({ seq: event.seq, type: event.type, fields })
  }
  return hits
}

function buildRepairedArtifact(artifact) {
  const invalid = findInvalidStepEvents(artifact)
  assert.equal(invalid.length, 1, `expected exactly one invalid step-owned event, got ${json(invalid)}`)
  const bad = invalid[0]
  assert.equal(bad.type, 'system/message')
  const events = artifact.events
  const system = events[bad.seq]
  const stepStart = events[bad.seq + 1]
  assert.ok(system && stepStart, 'the misplaced message must have a successor')
  assert.equal(system.type, 'system/message')
  assert.equal(stepStart.type, 'step/start')
  assert.equal(stepStart.data.turn, system.data.turn)
  assert.equal(stepStart.data.step, system.data.step)
  assert.equal(system.surfaceOp?.op, 'replace')
  assert.equal(system.surfaceOp.startSeq, system.surfaceOp.endSeq)
  assert.equal(system.sourceEventSeqs?.length, 1)
  assert.equal(system.sourceEventSeqs[0], system.surfaceOp.startSeq)
  assert.deepEqual(structuredReferences(events, bad.seq), [], 'no other record references the misplaced event seq')
  assert.deepEqual(structuredReferences(events, stepStart.seq), [], 'no other record references the adjacent step/start seq')
  const repaired = [...events]
  repaired[bad.seq] = { ...stepStart, seq: bad.seq }
  repaired[bad.seq + 1] = { ...system, seq: stepStart.seq }
  return { repaired, badSeq: bad.seq, turn: system.data.turn, step: system.data.step }
}

function encodeRepaired(log, repairedEvents) {
  const frames = [zlib.zstdCompressSync(log.plain[0], CHECKSUMMED)]
  let index = 0
  for (const lines of log.linesByFrame) {
    const group = repairedEvents.slice(index, index + lines.length)
    assert.equal(group.length, lines.length)
    frames.push(zlib.zstdCompressSync(Buffer.from(group.map(json).join('\n') + '\n', 'utf8'), CHECKSUMMED))
    index += group.length
  }
  assert.equal(index, repairedEvents.length)
  return Buffer.concat(frames)
}

function verifyCandidate(buffer, original, repairedEvents, expected) {
  const decoded = decodeLog(buffer)
  validateArtifact(decoded.artifact)
  assert.equal(decoded.artifact.header.id, original.artifact.header.id)
  assert.equal(decoded.artifact.inheritedEventCount, original.artifact.inheritedEventCount)
  assert.equal(decoded.artifact.events.length, original.artifact.events.length)
  for (let i = 0; i < repairedEvents.length; i++) {
    assert.equal(json(decoded.artifact.events[i]), json(repairedEvents[i]), `round-trip mismatch at seq ${i}`)
  }
  assert.deepEqual(findInvalidStepEvents(decoded.artifact), [])
  const step = decoded.artifact.events[expected.badSeq]
  const system = decoded.artifact.events[expected.badSeq + 1]
  assert.equal(step.type, 'step/start')
  assert.equal(system.type, 'system/message')
  assert.equal(step.data.turn, expected.turn)
  assert.equal(step.data.step, expected.step)
  assert.equal(system.data.turn, expected.turn)
  assert.equal(system.data.step, expected.step)
  return decoded
}

function repairOne(file, apply, backupDir) {
  const originalBytes = fs.readFileSync(file)
  const sourceSha256 = sha256(originalBytes)
  const original = decodeLog(originalBytes)
  const id = original.artifact.header.id
  let originalError
  try { validateArtifact(original.artifact) } catch (error) { originalError = error }
  if (originalError === undefined) return { status: 'already-valid', id, sourceSha256 }
  if (originalError.message !== 'system/message does not match an open turn and step') {
    throw new Error(`unsupported validation error: ${originalError.message}`)
  }
  const { repaired, badSeq, turn, step } = buildRepairedArtifact(original.artifact)
  const candidate = encodeRepaired(original, repaired)
  const candidateSha256 = sha256(candidate)
  verifyCandidate(candidate, original, repaired, { badSeq, turn, step })
  const summary = {
    status: apply ? 'repaired' : 'would-repair', id, file, sourceSha256, candidateSha256,
    events: repaired.length, frames: original.frames.length, repairedSeq: badSeq, turn, step,
    moved: `step/start ${badSeq + 1} -> ${badSeq}; system/message ${badSeq} -> ${badSeq + 1}`,
  }
  if (!apply) return summary

  const backup = path.join(path.resolve(backupDir), id, 'session.v4.jsonl.zstd.orig')
  fs.mkdirSync(path.dirname(backup), { recursive: true })
  if (fs.existsSync(backup)) {
    assert.equal(sha256(fs.readFileSync(backup)), sourceSha256, 'existing backup differs; refusing to overwrite it')
  } else {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(backup, 0o444)
  }
  assert.equal(sha256(fs.readFileSync(backup)), sourceSha256)
  assert.equal(sha256(fs.readFileSync(file)), sourceSha256, 'the log changed while the repair was being prepared')
  const temporary = `${file}.zen-repair-${process.pid}-${Date.now()}.tmp`
  try {
    const handle = fs.openSync(temporary, 'wx')
    try {
      fs.writeFileSync(handle, candidate)
      fs.fsyncSync(handle)
    } finally {
      fs.closeSync(handle)
    }
    const written = fs.readFileSync(temporary)
    assert.equal(sha256(written), candidateSha256)
    verifyCandidate(written, original, repaired, { badSeq, turn, step })
    fs.renameSync(temporary, file)
  } finally {
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const after = fs.readFileSync(file)
  assert.equal(sha256(after), candidateSha256)
  verifyCandidate(after, original, repaired, { badSeq, turn, step })
  assert.equal(sha256(fs.readFileSync(backup)), sourceSha256)
  return { ...summary, backup }
}

function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) usage(0)
  const apply = args.includes('--apply')
  const backupIndex = args.indexOf('--backup-dir')
  const backupDir = backupIndex >= 0 ? args[backupIndex + 1] : undefined
  if (apply && (backupDir === undefined || backupDir.startsWith('--'))) {
    console.error('--apply requires --backup-dir <dir>')
    process.exit(2)
  }
  const logs = args.filter((arg, index) => !arg.startsWith('--') && !(backupIndex >= 0 && index === backupIndex + 1))
  if (logs.length === 0) usage(2)
  let failed = false
  for (const file of logs) {
    try {
      const result = repairOne(file, apply, backupDir)
      if (result.status === 'already-valid') console.log(`VALID (no change) ${result.id}`)
      else console.log(`${result.status.toUpperCase()} ${json(result)}`)
    } catch (error) {
      failed = true
      console.error(`FAILED ${file}: ${error.message}`)
    }
  }
  if (failed) process.exitCode = 1
  else if (!apply) console.log('DRY RUN ONLY: nothing was written; pass --apply --backup-dir <dir> to repair')
}

if (require.main === module) main()
module.exports = { decodeLog, validateArtifact, findInvalidStepEvents, buildRepairedArtifact, encodeRepaired }
