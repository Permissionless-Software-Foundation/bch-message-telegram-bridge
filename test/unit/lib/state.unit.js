/*
  Unit tests for lib/state.js (JSON journal, atomic write, persistence).
*/

'use strict'

const fs = require('fs').promises
const os = require('os')
const path = require('path')
const { assert } = require('chai')

const BridgeState = require('../../../lib/state')
const { createTempState, makeLogger } = require('../helpers')

describe('#state', () => {
  let cleanup = null

  afterEach(async () => {
    if (cleanup) {
      await cleanup()
      cleanup = null
    }
  })

  it('should start with defaults when the state file does not exist', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-state-'))
    cleanup = async () => fs.rm(dir, { recursive: true, force: true })
    const file = path.join(dir, 'nested', 'bridge-state.json')

    const state = await BridgeState.load(file, { logger: makeLogger() })

    assert.deepEqual(state.data.processedEventIds, [])
    assert.deepEqual(state.data.threadMap, {})
    assert.equal(state.tgOffset, 0)
    assert.equal(state.lastInboundTs, 0)
    assert.isFalse(state.isProcessed('event-1'))
    assert.equal(state.getThread(500), null)
  })

  it('should start fresh and warn when the state file is corrupt JSON', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-state-'))
    cleanup = async () => fs.rm(dir, { recursive: true, force: true })
    const file = path.join(dir, 'bridge-state.json')
    await fs.writeFile(file, '{ not valid json', 'utf8')
    const logger = makeLogger()

    const state = await BridgeState.load(file, { logger })

    assert.isTrue(logger.warn.calledOnce)
    assert.include(logger.warn.firstCall.args[0], '[state]')
    assert.equal(state.tgOffset, 0)
    assert.deepEqual(state.data.processedEventIds, [])
  })

  it('should persist threadMap, counters, offset, processed set and reload after restart', async () => {
    const fixedNow = 1700000000000
    const temp = await createTempState({ now: () => fixedNow })
    cleanup = temp.cleanup

    await temp.state.markProcessed('event-1')
    await temp.state.recordThread(777, {
      senderAddr: 'bitcoincash:qsender',
      eventId: 'event-1',
      ts: 1700000001
    })
    await temp.state.setTgOffset(12345)
    await temp.state.setLastInboundTs(1700000123)
    const budget = await temp.state.consumeReplyBudget({
      hourlyCap: 20,
      dailyCap: 100,
      now: fixedNow
    })
    assert.isTrue(budget.allowed)

    // Simulate a restart: a brand new instance loads the same file.
    const reloaded = await BridgeState.load(temp.file, { now: () => fixedNow })
    assert.isTrue(reloaded.isProcessed('event-1'))
    assert.deepEqual(reloaded.getThread(777), {
      senderAddr: 'bitcoincash:qsender',
      eventId: 'event-1',
      ts: 1700000001
    })
    assert.equal(reloaded.tgOffset, 12345)
    assert.equal(reloaded.lastInboundTs, 1700000123)
    assert.deepEqual(reloaded.getCounters(fixedNow), {
      hourly: { count: 1, resetAt: fixedNow + BridgeState.HOUR_MS },
      daily: { count: 1, resetAt: fixedNow + BridgeState.DAY_MS }
    })
  })

  it('should bound processedEventIds to the configured maximum (500 default)', async () => {
    const temp = await createTempState({ maxProcessed: 3 })
    cleanup = temp.cleanup

    for (const id of ['e1', 'e2', 'e3', 'e4', 'e5']) {
      await temp.state.markProcessed(id)
    }

    assert.deepEqual(temp.state.data.processedEventIds, ['e3', 'e4', 'e5'])
    assert.isFalse(temp.state.isProcessed('e1'))
    assert.isTrue(temp.state.isProcessed('e5'))

    const reloaded = await BridgeState.load(temp.file, { maxProcessed: 3 })
    assert.deepEqual(reloaded.data.processedEventIds, ['e3', 'e4', 'e5'])
  })

  it('should default the processed bound to 500 and drop the oldest entries', async () => {
    const temp = await createTempState()
    cleanup = temp.cleanup

    for (let i = 0; i < 505; i++) {
      await temp.state.markProcessed(`event-${i}`)
    }

    const ids = temp.state.data.processedEventIds
    assert.equal(ids.length, 500)
    assert.equal(ids[0], 'event-5')
    assert.equal(ids[ids.length - 1], 'event-504')
  })

  it('should write atomically via tmp file + rename', async () => {
    const calls = []
    const fakeFs = {
      mkdir: async (dir) => { calls.push({ op: 'mkdir', dir }) },
      writeFile: async (file, data) => { calls.push({ op: 'writeFile', file, data }) },
      rename: async (from, to) => { calls.push({ op: 'rename', from, to }) },
      readFile: async () => {
        const err = new Error('not found')
        err.code = 'ENOENT'
        throw err
      }
    }

    const file = '/tmp/fake-bridge-dir/bridge-state.json'
    const state = new BridgeState(file, { fs: fakeFs })
    await state.markProcessed('event-atomic')

    assert.deepEqual(calls.map(c => c.op), ['mkdir', 'writeFile', 'rename'])
    const writeCall = calls.find(c => c.op === 'writeFile')
    const renameCall = calls.find(c => c.op === 'rename')
    assert.notEqual(writeCall.file, file)
    assert.include(writeCall.file, '.tmp')
    assert.equal(renameCall.from, writeCall.file)
    assert.equal(renameCall.to, file)
    assert.deepEqual(JSON.parse(writeCall.data).processedEventIds, ['event-atomic'])
  })

  it('should leave no tmp file behind after a real save', async () => {
    const temp = await createTempState()
    cleanup = temp.cleanup

    await temp.state.markProcessed('event-1')
    const entries = await fs.readdir(temp.dir)

    assert.deepEqual(entries, ['bridge-state.json'])
  })

  it('should block replies at the hourly cap', async () => {
    const fixedNow = 1700000000000
    const temp = await createTempState({ now: () => fixedNow })
    cleanup = temp.cleanup

    const first = await temp.state.consumeReplyBudget({ hourlyCap: 2, dailyCap: 100, now: fixedNow })
    const second = await temp.state.consumeReplyBudget({ hourlyCap: 2, dailyCap: 100, now: fixedNow })
    const third = await temp.state.consumeReplyBudget({ hourlyCap: 2, dailyCap: 100, now: fixedNow })

    assert.isTrue(first.allowed)
    assert.isTrue(second.allowed)
    assert.isFalse(third.allowed)
    assert.equal(third.reason, 'hourly')
    assert.equal(third.counters.hourly.count, 2)
    assert.equal(third.counters.daily.count, 2)
  })

  it('should block replies at the daily cap', async () => {
    const fixedNow = 1700000000000
    const temp = await createTempState({ now: () => fixedNow })
    cleanup = temp.cleanup

    const first = await temp.state.consumeReplyBudget({ hourlyCap: 100, dailyCap: 1, now: fixedNow })
    const second = await temp.state.consumeReplyBudget({ hourlyCap: 100, dailyCap: 1, now: fixedNow })

    assert.isTrue(first.allowed)
    assert.isFalse(second.allowed)
    assert.equal(second.reason, 'daily')
  })

  it('should reset hourly and daily counters when their windows expire', async () => {
    const t0 = 1700000000000
    let current = t0
    const temp = await createTempState({ now: () => current })
    cleanup = temp.cleanup

    await temp.state.consumeReplyBudget({ hourlyCap: 20, dailyCap: 100, now: t0 })
    await temp.state.consumeReplyBudget({ hourlyCap: 20, dailyCap: 100, now: t0 })

    current = t0 + BridgeState.HOUR_MS
    const afterHour = temp.state.getCounters(current)
    assert.equal(afterHour.hourly.count, 0)
    assert.equal(afterHour.daily.count, 2)

    current = t0 + BridgeState.DAY_MS
    const afterDay = temp.state.getCounters(current)
    assert.equal(afterDay.hourly.count, 0)
    assert.equal(afterDay.daily.count, 0)
  })

  it('should persist spend across restarts so restarts do not reset caps', async () => {
    const fixedNow = 1700000000000
    const temp = await createTempState({ now: () => fixedNow })
    cleanup = temp.cleanup

    const first = await temp.state.consumeReplyBudget({ hourlyCap: 1, dailyCap: 100, now: fixedNow })
    assert.isTrue(first.allowed)

    const reloaded = await BridgeState.load(temp.file, { now: () => fixedNow })
    const blocked = await reloaded.consumeReplyBudget({ hourlyCap: 1, dailyCap: 100, now: fixedNow })

    assert.isFalse(blocked.allowed)
    assert.equal(blocked.reason, 'hourly')
  })
})
