import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { SESSION_FORMAT_VERSION, type SessionEvent } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it } from 'vitest'
import { readSweepScan } from '../src/sweep-read.ts'
import { scanOpenTurn } from '../src/sweep.ts'

/** Temp homes created per test, removed after each one. */
const homes: string[] = []

function makeHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'revive-sweep-read-'))
  homes.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** One zstd frame holding the given JSON lines (complete, newline-terminated). */
function frame(lines: readonly unknown[]): Buffer {
  const body = lines.map((line) => JSON.stringify(line)).join('\n')
  return zstdCompressSync(Buffer.from(`${body}\n`, 'utf8'))
}

/** The v4 session header every real transcript starts with. */
function header(id: string): unknown {
  return { type: 'session', version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: 'X', isSeeded: false }
}

/** A frame whose text does NOT end in a newline — the crash-torn tail shape. */
function tornFrame(lines: readonly unknown[]): Buffer {
  const body = lines.map((line) => JSON.stringify(line)).join('\n')
  return zstdCompressSync(Buffer.from(body, 'utf8'))
}

/** Write a transcript file under `home/sessions/<project>/<segment>/`. */
function writeTranscript(home: string, segment: string, frames: readonly Buffer[], project = 'proj'): string {
  const dir = join(home, 'sessions', project, segment)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat([...frames]))
  return file
}

const ID = 'session-11111111-2222-3333-4444-555555555555'

async function expectExact(home: string, frames: readonly Buffer[], events: readonly unknown[]): Promise<void> {
  writeTranscript(home, ID, frames)
  const lean = await readSweepScan(home, ID)
  const array = scanOpenTurn(events as unknown as SessionEvent[])
  expect(lean).toEqual(array)
}

/** Deterministic LCG so the property sweep is reproducible. */
function lcg(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 48271) % 2147483647
    return s / 2147483647
  }
}

describe('lean confirm read (sweep-read) exactness against scanOpenTurn', () => {
  it('operator reads a multi-frame transcript and the lean fold equals the array fold', async () => {
    // Given a transcript whose sweep-relevant events are split over three frames, When the lean reader balances it, Then the scan is deep-equal to scanOpenTurn over the same events.
    const home = makeHome()
    const events = [
      header(ID),
      { seq: 1, time: 1, type: 'turn/start', data: {} },
      { seq: 2, time: 2, type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 50 } } },
      { seq: 3, time: 3, type: 'model/selection', data: { provider: 'pi', model: 'm1' } },
      { seq: 4, time: 4, type: 'request/header', data: { header: { config: { provider: 'pi', model: 'm2' } } } },
      { seq: 5, time: 5, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'QUOTA', message: 'out' } } } },
      { seq: 6, time: 6, type: 'model/selection', data: { provider: 'pi', model: 'm1' } },
    ]
    await expectExact(home, [frame(events.slice(0, 3)), frame(events.slice(3, 5)), frame(events.slice(5))], events)
  })

  it('operator reads interrupted closers and pending clears and gets the array fold', async () => {
    // Given a transcript with a matching pending route clear, an interrupted closer and a noise type, When the lean reader balances it, Then the scan is deep-equal to scanOpenTurn over the same events.
    const home = makeHome()
    const events = [
      header(ID),
      { seq: 1, time: 1, type: 'model/selection', data: { provider: 'pi', model: 'm1' } },
      { seq: 2, time: 2, type: 'request/header', data: { header: { config: { provider: 'pi', model: 'm1' } } } },
      { seq: 3, time: 3, type: 'turn/start', data: {} },
      { seq: 4, time: 4, type: 'turn/end', data: { reason: { kind: 'interrupted' } } },
      { seq: 5, time: 5, type: 'noise/type', data: { anything: true } },
    ]
    await expectExact(home, [frame(events.slice(0, 4)), frame(events.slice(4))], events)
  })

  it('operator reads sixty pseudo-random transcripts and every lean fold equals the array fold', async () => {
    // Given sixty deterministic pseudo-random event sequences split at random frame boundaries, When each transcript is balanced by both readers, Then every scan is deep-equal (the exactness property).
    const rand = lcg(20261229)
    const types = ['turn/start', 'turn/end', 'assistant/message', 'model/selection', 'request/header', 'noise/a']
    for (let n = 0; n < 60; n++) {
      const home = makeHome()
      const events: unknown[] = [header(ID)]
      const count = 1 + Math.floor(rand() * 40)
      for (let i = 0; i < count; i++) {
        const type = types[Math.floor(rand() * types.length)]
        if (type === 'turn/end') {
          const kindRoll = rand()
          const reason =
            kindRoll < 0.25
              ? { kind: 'error', error: { code: 'QUOTA', message: 'm' } }
              : kindRoll < 0.5
                ? { kind: 'interrupted' }
                : { kind: 'completed' }
          events.push({ seq: i + 1, time: i + 1, type, data: { reason } })
        } else if (type === 'assistant/message') {
          events.push({ seq: i + 1, time: i + 1, type, data: { usage: { inputTokens: Math.floor(rand() * 1000) } } })
        } else if (type === 'model/selection') {
          events.push({ seq: i + 1, time: i + 1, type, data: { provider: 'pi', model: `m${Math.floor(rand() * 3)}` } })
        } else if (type === 'request/header') {
          events.push({
            seq: i + 1,
            time: i + 1,
            type,
            data: { header: { config: { provider: 'pi', model: `m${Math.floor(rand() * 3)}` } } },
          })
        } else {
          events.push({ seq: i + 1, time: i + 1, type, data: {} })
        }
      }
      // Random frame split points (always keeping line order intact).
      const frames: Buffer[] = []
      let cursor = 0
      while (cursor < events.length) {
        const take = 1 + Math.floor(rand() * Math.max(1, Math.floor(events.length / 3)))
        frames.push(frame(events.slice(cursor, cursor + take)))
        cursor += take
      }
      writeTranscript(home, ID, frames)
      const lean = await readSweepScan(home, ID)
      const array = scanOpenTurn(events as unknown as SessionEvent[])
      expect(lean, `sequence #${n}`).toEqual(array)
    }
  })
})

describe('lean confirm read (sweep-read) failure modes — fail closed', () => {
  it('operator reads a transcript cut mid-append and the torn line is dropped, not fatal', async () => {
    // Given a transcript whose last frame ends in a partial JSON record (crash-torn tail), When the lean reader balances it, Then the complete records before it fold and no error escapes.
    const home = makeHome()
    const good = [header(ID), { seq: 1, time: 1, type: 'turn/start', data: {} }]
    const file = writeTranscript(home, ID, [frame(good)])
    const withTorn = Buffer.concat([
      readFileSync(file),
      tornFrame([{ seq: 2, time: 2, type: 'turn/start', data: {} }]),
      zstdCompressSync(Buffer.from('{"seq":3,"type":"turn/en', 'utf8')),
    ])
    writeFileSync(file, withTorn)
    const lean = await readSweepScan(home, ID)
    // The torn record is dropped; the two complete ones fold (open tail).
    expect(lean).toEqual(
      scanOpenTurn([...good, { seq: 2, time: 2, type: 'turn/start', data: {} }] as unknown as SessionEvent[]),
    )
  })

  it('operator reads a corrupt line that is not the torn tail and the confirm refuses', async () => {
    // Given a transcript with a bad JSON line inside a complete frame, When the lean reader balances it, Then it rejects with transcript-corrupt instead of guessing a scan.
    const home = makeHome()
    const good = [header(ID), { seq: 1, time: 1, type: 'turn/start', data: {} }]
    const file = writeTranscript(home, ID, [frame(good)])
    const withBad = Buffer.concat([
      readFileSync(file),
      frame([{ seq: 2, time: 2, type: 'turn/start', data: {} }]),
      zstdCompressSync(Buffer.from('{"broken\n', 'utf8')),
    ])
    writeFileSync(file, withBad)
    await expect(readSweepScan(home, ID)).rejects.toThrow('transcript-corrupt')
  })

  it('operator reads a transcript with an undecodable frame and the confirm refuses', async () => {
    // Given a transcript whose second frame carries the zstd magic but a broken payload, When the lean reader balances it, Then it rejects with transcript-corrupt.
    const home = makeHome()
    const brokenFrame = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('broken-payload', 'utf8')])
    writeTranscript(home, ID, [frame([header(ID)]), brokenFrame])
    await expect(readSweepScan(home, ID)).rejects.toThrow('transcript-corrupt')
  })

  it('operator reads a legacy session header and the confirm refuses by version pin', async () => {
    // Given a transcript whose session header carries an older format version, When the lean reader balances it, Then it rejects with transcript-unsupported — the same refusal the harness version gate makes.
    const home = makeHome()
    writeTranscript(home, ID, [
      frame([{ type: 'session', version: SESSION_FORMAT_VERSION - 1, id: ID, createdAt: 1 }]),
    ])
    await expect(readSweepScan(home, ID)).rejects.toThrow('transcript-unsupported')
  })

  it('operator asks for a session with no transcript and the confirm refuses by name', async () => {
    // Given a home that holds no transcript for the id, When the lean reader is asked to balance it, Then it rejects with transcript-not-found.
    const home = makeHome()
    await expect(readSweepScan(home, 'session-99999999-9999-9999-9999-999999999999')).rejects.toThrow(
      'transcript-not-found',
    )
  })

  it('operator aborts before the read and the confirm stops with an AbortError', async () => {
    // Given an already-aborted signal, When the lean reader starts on an existing transcript, Then it rejects with an error named AbortError.
    const home = makeHome()
    writeTranscript(home, ID, [frame([header(ID)])])
    const controller = new AbortController()
    controller.abort()
    const failure = await readSweepScan(home, ID, controller.signal).catch((error: unknown) => error)
    expect((failure as Error).name).toBe('AbortError')
  })

  it('operator reads a header-only transcript and the scan folds to closed', async () => {
    // Given a transcript holding only the session header, When the lean reader balances it, Then the scan equals scanOpenTurn over the same single event (closed tail).
    const home = makeHome()
    writeTranscript(home, ID, [frame([header(ID)])])
    expect(await readSweepScan(home, ID)).toEqual(scanOpenTurn([header(ID)] as unknown as SessionEvent[]))
  })
})
