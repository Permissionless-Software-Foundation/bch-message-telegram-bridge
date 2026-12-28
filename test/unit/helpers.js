/*
  Shared test helpers: sample config, fake credentials, mock logger, temp state.
  No real secrets, keys, or tokens appear here.
*/

'use strict'

const fs = require('fs').promises
const os = require('os')
const path = require('path')
const sinon = require('sinon')

const BridgeState = require('../../lib/state')

const TEST_CHANNEL_ID = '-1001234567890'
const TEST_DISCUSSION_ID = '-1009876543210'
const TEST_BRIDGE_ADDRESS = 'bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a'
const TEST_SENDER_ADDRESS = 'bitcoincash:qrl2nlsaayk6ekxn80pq0ks32dya8xfclyktem2mqj'
const TEST_BOT_TOKEN = 'fake-telegram-bot-token-for-tests'
const TEST_WIF = 'FAKE_TEST_WIF_PLACEHOLDER_NOT_A_REAL_KEY'

function makeConfig (overrides = {}) {
  return Object.assign({
    serviceName: 'bch-message-telegram-bridge',
    env: 'test',
    bridgeWalletWif: TEST_WIF,
    bridgeWalletMnemonic: undefined,
    bridgeWalletInterface: 'rest-api',
    bridgeWalletApiUrl: 'https://bch.fullstack.cash',
    bchMessageServiceUrl: 'https://msg.cashstack.nl',
    telegramBotToken: TEST_BOT_TOKEN,
    telegramChannelId: TEST_CHANNEL_ID,
    telegramDiscussionId: undefined,
    telegramApiBase: 'https://api.telegram.org',
    inboundPollMs: 60000,
    telegramPollMs: 5000,
    telegramLongPollTimeoutMs: 25000,
    maxPostChars: 3000,
    replyHourlyCap: 20,
    replyDailyCap: 100,
    stateFile: './data/bridge-state.json',
    maxProcessedEvents: 500
  }, overrides)
}

function makeLogger () {
  return {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub()
  }
}

function makeMessage (overrides = {}) {
  return Object.assign({
    eventId: 'event-1',
    text: 'hello from the paid rail',
    attachments: [],
    verified: true,
    sender: TEST_SENDER_ADDRESS,
    created_at: 1700000000
  }, overrides)
}

function makeUpdate (overrides = {}) {
  const {
    updateId = 100,
    messageId = 900,
    chatId = TEST_CHANNEL_ID,
    replyToMessageId = 500,
    text = 'hello back'
  } = overrides

  const message = {
    message_id: messageId,
    chat: { id: chatId },
    text
  }
  if (replyToMessageId !== null && replyToMessageId !== undefined) {
    message.reply_to_message = { message_id: replyToMessageId }
  }

  return {
    update_id: updateId,
    message
  }
}

async function createTempState (options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-state-'))
  const file = path.join(dir, 'bridge-state.json')
  const logger = options.logger || makeLogger()
  const state = await BridgeState.load(file, {
    logger,
    maxProcessed: options.maxProcessed || 500,
    now: options.now
  })
  return {
    dir,
    file,
    state,
    logger,
    async cleanup () {
      await fs.rm(dir, { recursive: true, force: true })
    }
  }
}

module.exports = {
  TEST_CHANNEL_ID,
  TEST_DISCUSSION_ID,
  TEST_BRIDGE_ADDRESS,
  TEST_SENDER_ADDRESS,
  TEST_BOT_TOKEN,
  TEST_WIF,
  makeConfig,
  makeLogger,
  makeMessage,
  makeUpdate,
  createTempState
}
