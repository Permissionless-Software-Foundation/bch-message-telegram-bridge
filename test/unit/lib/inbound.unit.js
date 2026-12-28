/*
  Unit tests for lib/inbound.js (SPA -> Telegram direction).
  Orchestrator and Telegram client are sinon mocks; state uses a temp file.
*/

'use strict'

const { assert } = require('chai')
const sinon = require('sinon')

const InboundBridge = require('../../../lib/inbound')
const {
  TEST_BRIDGE_ADDRESS,
  TEST_SENDER_ADDRESS,
  TEST_CHANNEL_ID,
  makeConfig,
  makeLogger,
  makeMessage,
  createTempState
} = require('../helpers')

describe('#inbound', () => {
  let temp = null

  afterEach(async () => {
    if (temp) {
      await temp.cleanup()
      temp = null
    }
  })

  async function setup (configOverrides = {}, opts = {}) {
    temp = await createTempState()
    const config = makeConfig(configOverrides)
    const logger = makeLogger()
    const orchestrator = {
      read: opts.read || sinon.stub().resolves([]),
      send: sinon.stub()
    }
    const telegram = {
      sendMessage: opts.sendMessage || sinon.stub().resolves({ message_id: 777 })
    }
    const inbound = new InboundBridge({
      config,
      state: opts.state || temp.state,
      orchestrator,
      telegram,
      address: TEST_BRIDGE_ADDRESS,
      logger,
      now: () => 1700000100000
    })
    return { config, logger, orchestrator, telegram, inbound, state: opts.state || temp.state }
  }

  it('should post a verified message and record the Telegram thread mapping', async () => {
    const read = sinon.stub().resolves([
      makeMessage({ eventId: 'event-verified', text: 'hello world', created_at: 1700000000 })
    ])
    const { inbound, orchestrator, telegram, state, logger } = await setup({}, { read })

    const summary = await inbound.runCycle()

    assert.equal(summary.posted, 1)
    assert.deepEqual(orchestrator.read.firstCall.args[0], { addr: TEST_BRIDGE_ADDRESS })
    assert.isTrue(telegram.sendMessage.calledOnce)
    assert.deepEqual(telegram.sendMessage.firstCall.args[0], {
      chatId: TEST_CHANNEL_ID,
      text: `📧 Message from ${TEST_SENDER_ADDRESS}:\n\nhello world`
    })
    assert.isTrue(state.isProcessed('event-verified'))
    assert.deepEqual(state.getThread(777), {
      senderAddr: TEST_SENDER_ADDRESS,
      eventId: 'event-verified',
      ts: 1700000100
    })
    assert.equal(state.lastInboundTs, 1700000000)
    assert.isTrue(logger.info.calledWithMatch('[inbound] posted event event-verified'))
  })

  it('should skip unverified messages (log only, no post, not marked processed)', async () => {
    const read = sinon.stub().resolves([
      makeMessage({ eventId: 'event-unverified', verified: false })
    ])
    const { inbound, telegram, state, logger } = await setup({}, { read })

    const summary = await inbound.runCycle()

    assert.equal(summary.skippedUnverified, 1)
    assert.equal(summary.posted, 0)
    assert.isFalse(telegram.sendMessage.called)
    assert.isFalse(state.isProcessed('event-unverified'))
    assert.isTrue(logger.info.calledWithMatch('skipping unverified event event-unverified'))
  })

  it('should skip a duplicate eventId without posting again', async () => {
    const read = sinon.stub().resolves([makeMessage({ eventId: 'event-dup' })])
    const { inbound, telegram, state } = await setup({}, { read })

    const first = await inbound.runCycle()
    assert.equal(first.posted, 1)
    assert.isTrue(telegram.sendMessage.calledOnce)

    telegram.sendMessage.resetHistory()
    const second = await inbound.runCycle()

    assert.equal(second.skippedDuplicate, 1)
    assert.equal(second.posted, 0)
    assert.isFalse(telegram.sendMessage.called)
    assert.isTrue(state.isProcessed('event-dup'))
  })

  it('should truncate long text to MAX_POST_CHARS with an ellipsis', async () => {
    const read = sinon.stub().resolves([
      makeMessage({ eventId: 'event-long', text: 'x'.repeat(300) })
    ])
    const { inbound, telegram, logger } = await setup({ maxPostChars: 120 }, { read })

    const summary = await inbound.runCycle()

    assert.equal(summary.posted, 1)
    assert.isTrue(logger.error.notCalled)
    const posted = telegram.sendMessage.firstCall.args[0].text
    assert.equal(posted.length, 120)
    assert.isAtMost(posted.length, 120)
    assert.isTrue(posted.endsWith('…'))
    assert.isTrue(posted.startsWith(`📧 Message from ${TEST_SENDER_ADDRESS}:\n\n`))
  })

  it('should append the attachment note (CIDs noted only, not fetched)', async () => {
    const read = sinon.stub().resolves([
      makeMessage({
        eventId: 'event-attach',
        text: 'see attached',
        attachments: [
          { cid: 'bafy-one', name: 'one.txt', size: 10 },
          { cid: 'bafy-two', name: 'two.txt', size: 20 }
        ]
      })
    ])
    const { inbound, telegram } = await setup({}, { read })

    await inbound.runCycle()

    const posted = telegram.sendMessage.firstCall.args[0].text
    assert.equal(
      posted,
      `📧 Message from ${TEST_SENDER_ADDRESS}:\n\nsee attached\n\n📎 2 attachment(s)`
    )
  })

  it('should keep the attachment note when truncating long text', async () => {
    const read = sinon.stub().resolves([
      makeMessage({
        eventId: 'event-attach-long',
        text: 'y'.repeat(400),
        attachments: [{ cid: 'bafy-one', name: 'one.txt', size: 10 }]
      })
    ])
    const { inbound, telegram } = await setup({ maxPostChars: 130 }, { read })

    await inbound.runCycle()

    const posted = telegram.sendMessage.firstCall.args[0].text
    assert.isAtMost(posted.length, 130)
    assert.isTrue(posted.endsWith('\n\n📎 1 attachment(s)'))
    assert.include(posted, '…')
  })

  it('should catch a relay/read error and continue the cycle', async () => {
    const read = sinon.stub().rejects(new Error('relay unreachable'))
    const { inbound, telegram, logger } = await setup({}, { read })

    const summary = await inbound.runCycle()

    assert.equal(summary.posted, 0)
    assert.equal(summary.error, 'relay unreachable')
    assert.isFalse(telegram.sendMessage.called)
    assert.isTrue(logger.error.calledWithMatch('[inbound] poll cycle failed: relay unreachable'))
  })

  it('should continue with later messages when one Telegram post fails', async () => {
    const read = sinon.stub().resolves([
      makeMessage({ eventId: 'event-fail', text: 'first' }),
      makeMessage({ eventId: 'event-ok', text: 'second', sender: TEST_SENDER_ADDRESS })
    ])
    const sendMessage = sinon.stub()
    sendMessage.onFirstCall().rejects(new Error('telegram 500'))
    sendMessage.onSecondCall().resolves({ message_id: 888 })
    const { inbound, state, logger } = await setup({}, { read, sendMessage })

    const summary = await inbound.runCycle()

    assert.equal(summary.failed, 1)
    assert.equal(summary.posted, 1)
    assert.isFalse(state.isProcessed('event-fail'))
    assert.isTrue(state.isProcessed('event-ok'))
    assert.deepEqual(state.getThread(888).eventId, 'event-ok')
    assert.isTrue(logger.error.calledWithMatch('[inbound] failed to handle event event-fail'))
  })

  it('should pass lastInboundTs as the read since cursor', async () => {
    const read = sinon.stub().resolves([])
    const { inbound, state } = await setup({}, { read })
    await state.setLastInboundTs(1700000500)

    await inbound.runCycle()

    assert.deepEqual(read.firstCall.args[0], {
      addr: TEST_BRIDGE_ADDRESS,
      since: 1700000500
    })
  })

  it('should require a bridge address', async () => {
    temp = await createTempState()
    assert.throws(() => new InboundBridge({
      config: makeConfig(),
      state: temp.state,
      orchestrator: { read: sinon.stub() },
      telegram: { sendMessage: sinon.stub() },
      logger: makeLogger()
    }), /bridge wallet address/)
  })
})
