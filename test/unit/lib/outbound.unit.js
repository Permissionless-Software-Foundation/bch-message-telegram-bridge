/*
  Unit tests for lib/outbound.js (Telegram -> SPA direction).
  Orchestrator and Telegram client are sinon mocks; state uses a temp file.
*/

'use strict'

const { assert } = require('chai')
const sinon = require('sinon')

const OutboundBridge = require('../../../lib/outbound')
const { truncateUtf8, MAX_REPLY_BYTES } = require('../../../lib/outbound')
const {
  TEST_CHANNEL_ID,
  TEST_DISCUSSION_ID,
  TEST_SENDER_ADDRESS,
  makeConfig,
  makeLogger,
  makeUpdate,
  createTempState
} = require('../helpers')

const FIXED_NOW = 1700000100000

describe('#outbound', () => {
  let temp = null

  afterEach(async () => {
    if (temp) {
      await temp.cleanup()
      temp = null
    }
  })

  async function setup (configOverrides = {}, opts = {}) {
    temp = await createTempState({ now: () => FIXED_NOW })
    const config = makeConfig(configOverrides)
    const logger = makeLogger()
    const orchestrator = {
      send: opts.send || sinon.stub().resolves({ eventId: 'event-reply', signalTxid: 'txid-abc123' })
    }
    const telegram = {
      getUpdates: opts.getUpdates || sinon.stub().resolves([]),
      sendMessage: opts.sendMessage || sinon.stub().resolves({ message_id: 1001 })
    }
    const outbound = new OutboundBridge({
      config,
      state: temp.state,
      orchestrator,
      telegram,
      logger,
      now: () => FIXED_NOW
    })

    if (opts.thread !== false) {
      await temp.state.recordThread(500, {
        senderAddr: TEST_SENDER_ADDRESS,
        eventId: 'event-inbound',
        ts: 1700000000
      })
    }

    return { config, logger, orchestrator, telegram, outbound, state: temp.state }
  }

  it('should send a threaded reply with signal:true and post a confirmation', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 10, replyToMessageId: 500, text: 'reply text', messageId: 900 })
    ])
    const { outbound, orchestrator, telegram, state, logger } = await setup({}, { getUpdates })

    const summary = await outbound.runCycle()

    assert.equal(summary.delivered, 1)
    assert.isTrue(telegram.getUpdates.calledOnceWith(0, 25000))
    assert.isTrue(orchestrator.send.calledOnce)
    assert.deepEqual(orchestrator.send.firstCall.args[0], {
      recipientAddr: TEST_SENDER_ADDRESS,
      text: 'reply text',
      signal: true
    })
    assert.isTrue(telegram.sendMessage.calledOnce)
    assert.deepEqual(telegram.sendMessage.firstCall.args[0], {
      chatId: TEST_CHANNEL_ID,
      text: `✅ Delivered via BCH message to ${TEST_SENDER_ADDRESS} · txid txid-abc123`,
      replyToMessageId: 900
    })
    assert.equal(state.tgOffset, 11)
    assert.isTrue(logger.info.calledWithMatch('[outbound] delivered reply for update 10'))
  })

  it('should ignore non-threaded messages', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 11, replyToMessageId: null, text: 'not a reply' })
    ])
    const { outbound, orchestrator, telegram, state, logger } = await setup({}, { getUpdates })

    const summary = await outbound.runCycle()

    assert.equal(summary.ignored, 1)
    assert.isFalse(orchestrator.send.called)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 12)
    assert.isTrue(logger.info.calledWithMatch('not a threaded reply'))
  })

  it('should ignore replies on an unknown thread', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 12, replyToMessageId: 999, text: 'unknown thread' })
    ])
    const { outbound, orchestrator, telegram, state, logger } = await setup({}, { getUpdates })

    const summary = await outbound.runCycle()

    assert.equal(summary.ignored, 1)
    assert.isFalse(orchestrator.send.called)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 13)
    assert.isTrue(logger.info.calledWithMatch('unknown thread 999'))
  })

  it('should ignore messages from an unconfigured chat', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 13, chatId: '-100777', replyToMessageId: 500 })
    ])
    const { outbound, orchestrator, telegram, state } = await setup({}, { getUpdates })

    const summary = await outbound.runCycle()

    assert.equal(summary.ignored, 1)
    assert.isFalse(orchestrator.send.called)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 14)
  })

  it('should accept replies from the linked discussion group when configured', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 14, chatId: TEST_DISCUSSION_ID, replyToMessageId: 500 })
    ])
    const { outbound, orchestrator, state } = await setup(
      { telegramDiscussionId: TEST_DISCUSSION_ID },
      { getUpdates }
    )

    const summary = await outbound.runCycle()

    assert.equal(summary.delivered, 1)
    assert.isTrue(orchestrator.send.calledOnce)
    assert.equal(state.tgOffset, 15)
  })

  it('should block replies when the hourly cap is hit (state counter)', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 15, replyToMessageId: 500, text: 'capped' })
    ])
    const { outbound, orchestrator, telegram, state, logger } = await setup(
      { replyHourlyCap: 1, replyDailyCap: 100 },
      { getUpdates }
    )
    const pre = await state.consumeReplyBudget({ hourlyCap: 1, dailyCap: 100, now: FIXED_NOW })
    assert.isTrue(pre.allowed)

    const summary = await outbound.runCycle()

    assert.equal(summary.capped, 1)
    assert.isFalse(orchestrator.send.called)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 16)
    assert.isTrue(logger.warn.calledWithMatch('[outbound] reply cap hit (hourly)'))
  })

  it('should block replies when the daily cap is hit', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 16, replyToMessageId: 500, text: 'daily capped' })
    ])
    const { outbound, orchestrator, telegram, state, logger } = await setup(
      { replyHourlyCap: 100, replyDailyCap: 1 },
      { getUpdates }
    )
    await state.consumeReplyBudget({ hourlyCap: 100, dailyCap: 1, now: FIXED_NOW })

    const summary = await outbound.runCycle()

    assert.equal(summary.capped, 1)
    assert.isFalse(orchestrator.send.called)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 17)
    assert.isTrue(logger.warn.calledWithMatch('reply cap hit (daily)'))
  })

  it('should log a send failure without crashing and retry at most once next poll', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 20, replyToMessageId: 500, text: 'will fail' })
    ])
    const send = sinon.stub().rejects(new Error('relay exploded'))
    const { outbound, telegram, state, logger } = await setup({}, { getUpdates, send })

    // First attempt fails: offset is left unconfirmed for one retry.
    const first = await outbound.runCycle()
    assert.equal(first.failed, 1)
    assert.equal(first.delivered, 0)
    assert.isFalse(telegram.sendMessage.called)
    assert.equal(state.tgOffset, 0)
    assert.isTrue(logger.error.calledWithMatch('will retry once next poll'))

    // Second attempt also fails: give up and advance the offset.
    const second = await outbound.runCycle()
    assert.equal(second.failed, 1)
    assert.equal(second.delivered, 0)
    assert.equal(state.tgOffset, 21)
    assert.equal(send.callCount, 2)
    assert.isTrue(logger.error.calledWithMatch('giving up'))
  })

  it('should deliver on the single retry after a transient failure', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 21, replyToMessageId: 500, text: 'retry me' })
    ])
    const send = sinon.stub()
    send.onFirstCall().rejects(new Error('transient'))
    send.onSecondCall().resolves({ eventId: 'event-reply', signalTxid: 'txid-retry' })
    const { outbound, telegram, state } = await setup({}, { getUpdates, send })

    const first = await outbound.runCycle()
    assert.equal(first.failed, 1)
    assert.equal(state.tgOffset, 0)

    const second = await outbound.runCycle()
    assert.equal(second.delivered, 1)
    assert.equal(state.tgOffset, 22)
    assert.isTrue(telegram.sendMessage.calledOnce)
  })

  it('should truncate the reply text to 950 UTF-8 bytes', async () => {
    const longText = 'a'.repeat(2000)
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 30, replyToMessageId: 500, text: longText })
    ])
    const { outbound, orchestrator, state } = await setup({}, { getUpdates })

    await outbound.runCycle()

    const sentText = orchestrator.send.firstCall.args[0].text
    assert.equal(MAX_REPLY_BYTES, 950)
    assert.equal(Buffer.byteLength(sentText, 'utf8'), 950)
    assert.equal(state.tgOffset, 31)
  })

  it('should truncate multi-byte UTF-8 text without splitting code points', async () => {
    const result = truncateUtf8('😀'.repeat(400), 950)

    assert.isAtMost(Buffer.byteLength(result, 'utf8'), 950)
    assert.equal(Buffer.byteLength(result, 'utf8'), 948)
    assert.notInclude(result, '\uFFFD')
  })

  it('should still advance the offset when posting the confirmation fails', async () => {
    const getUpdates = sinon.stub().resolves([
      makeUpdate({ updateId: 40, replyToMessageId: 500, text: 'confirm fails' })
    ])
    const sendMessage = sinon.stub().rejects(new Error('telegram down'))
    const { outbound, orchestrator, state, logger } = await setup({}, { getUpdates, sendMessage })

    const summary = await outbound.runCycle()

    assert.equal(summary.delivered, 1)
    assert.isTrue(orchestrator.send.calledOnce)
    assert.equal(state.tgOffset, 41)
    assert.isTrue(logger.error.calledWithMatch('failed to post confirmation'))
  })

  it('should catch a getUpdates failure and continue the loop', async () => {
    const getUpdates = sinon.stub().rejects(new Error('telegram timeout'))
    const { outbound, logger } = await setup({}, { getUpdates })

    const summary = await outbound.runCycle()

    assert.equal(summary.error, 'telegram timeout')
    assert.isTrue(logger.error.calledWithMatch('[outbound] poll cycle failed: telegram timeout'))
  })
})
