/*
  Unit tests for env parsing in config/env/common.js
*/

'use strict'

const { assert } = require('chai')

const {
  readEnvConfig,
  validateConfig,
  assertValidConfig,
  maskSecret,
  maskConfig,
  parsePositiveInt,
  normalizeBaseUrl,
  DEFAULT_WALLET_INTERFACE,
  DEFAULT_WALLET_API_URL,
  DEFAULT_BCH_MESSAGE_SERVICE_URL,
  DEFAULT_TELEGRAM_API_BASE,
  DEFAULT_INBOUND_POLL_MS,
  DEFAULT_TELEGRAM_POLL_MS,
  DEFAULT_TELEGRAM_LONG_POLL_TIMEOUT_MS,
  DEFAULT_MAX_POST_CHARS,
  DEFAULT_REPLY_HOURLY_CAP,
  DEFAULT_REPLY_DAILY_CAP,
  DEFAULT_STATE_FILE
} = require('../../../config/env/common.js')

describe('#config-env', () => {
  describe('#readEnvConfig defaults', () => {
    it('should use safe defaults when env is empty', () => {
      const cfg = readEnvConfig({})

      assert.equal(cfg.serviceName, 'bch-message-telegram-bridge')
      assert.equal(cfg.env, 'development')
      assert.equal(cfg.bridgeWalletWif, undefined)
      assert.equal(cfg.bridgeWalletMnemonic, undefined)
      assert.equal(cfg.bridgeWalletInterface, DEFAULT_WALLET_INTERFACE)
      assert.equal(cfg.bridgeWalletInterface, 'rest-api')
      assert.equal(cfg.bridgeWalletApiUrl, DEFAULT_WALLET_API_URL)
      assert.equal(cfg.bridgeWalletApiUrl, 'https://bch.fullstack.cash')
      assert.equal(cfg.bchMessageServiceUrl, DEFAULT_BCH_MESSAGE_SERVICE_URL)
      assert.equal(cfg.bchMessageServiceUrl, 'https://msg.cashstack.nl')
      assert.equal(cfg.telegramBotToken, undefined)
      assert.equal(cfg.telegramChannelId, undefined)
      assert.equal(cfg.telegramDiscussionId, undefined)
      assert.equal(cfg.telegramApiBase, DEFAULT_TELEGRAM_API_BASE)
      assert.equal(cfg.telegramApiBase, 'https://api.telegram.org')
      assert.equal(cfg.inboundPollMs, DEFAULT_INBOUND_POLL_MS)
      assert.equal(cfg.inboundPollMs, 60000)
      assert.equal(cfg.telegramPollMs, DEFAULT_TELEGRAM_POLL_MS)
      assert.equal(cfg.telegramPollMs, 5000)
      assert.equal(cfg.telegramLongPollTimeoutMs, DEFAULT_TELEGRAM_LONG_POLL_TIMEOUT_MS)
      assert.equal(cfg.telegramLongPollTimeoutMs, 25000)
      assert.equal(cfg.maxPostChars, DEFAULT_MAX_POST_CHARS)
      assert.equal(cfg.maxPostChars, 3000)
      assert.equal(cfg.replyHourlyCap, DEFAULT_REPLY_HOURLY_CAP)
      assert.equal(cfg.replyHourlyCap, 20)
      assert.equal(cfg.replyDailyCap, DEFAULT_REPLY_DAILY_CAP)
      assert.equal(cfg.replyDailyCap, 100)
      assert.equal(cfg.stateFile, DEFAULT_STATE_FILE)
      assert.equal(cfg.stateFile, './data/bridge-state.json')
    })

    it('should trim blank values to undefined and normalize URLs/ints', () => {
      const cfg = readEnvConfig({
        BRIDGE_WALLET_WIF: '  wif-placeholder  ',
        BRIDGE_WALLET_MNEMONIC: '   ',
        BRIDGE_WALLET_INTERFACE: 'rest-api',
        BRIDGE_WALLET_API_URL: ' https://bch.example.com/// ',
        BCH_MESSAGE_SERVICE_URL: ' https://msg.example.com/ ',
        TELEGRAM_BOT_TOKEN: ' token-placeholder ',
        TELEGRAM_CHANNEL_ID: ' -100999 ',
        TELEGRAM_DISCUSSION_ID: '',
        TELEGRAM_API_BASE: ' https://tg.example.com/ ',
        INBOUND_POLL_MS: '15000',
        TELEGRAM_POLL_MS: '2500',
        MAX_POST_CHARS: '1200',
        REPLY_HOURLY_CAP: '5',
        REPLY_DAILY_CAP: '40',
        STATE_FILE: ' /tmp/bridge.json ',
        SVC_ENV: 'prod'
      })

      assert.equal(cfg.bridgeWalletWif, 'wif-placeholder')
      assert.equal(cfg.bridgeWalletMnemonic, undefined)
      assert.equal(cfg.bridgeWalletApiUrl, 'https://bch.example.com')
      assert.equal(cfg.bchMessageServiceUrl, 'https://msg.example.com')
      assert.equal(cfg.telegramBotToken, 'token-placeholder')
      assert.equal(cfg.telegramChannelId, '-100999')
      assert.equal(cfg.telegramDiscussionId, undefined)
      assert.equal(cfg.telegramApiBase, 'https://tg.example.com')
      assert.equal(cfg.inboundPollMs, 15000)
      assert.equal(cfg.telegramPollMs, 2500)
      assert.equal(cfg.maxPostChars, 1200)
      assert.equal(cfg.replyHourlyCap, 5)
      assert.equal(cfg.replyDailyCap, 40)
      assert.equal(cfg.stateFile, '/tmp/bridge.json')
      assert.equal(cfg.env, 'prod')
    })

    it('should fall back to defaults for invalid integers and blank URLs', () => {
      const cfg = readEnvConfig({
        INBOUND_POLL_MS: 'not-a-number',
        TELEGRAM_POLL_MS: '-5',
        REPLY_HOURLY_CAP: '0',
        REPLY_DAILY_CAP: '2.5',
        MAX_POST_CHARS: '',
        BCH_MESSAGE_SERVICE_URL: '   ',
        TELEGRAM_API_BASE: ''
      })

      assert.equal(cfg.inboundPollMs, DEFAULT_INBOUND_POLL_MS)
      assert.equal(cfg.telegramPollMs, DEFAULT_TELEGRAM_POLL_MS)
      assert.equal(cfg.replyHourlyCap, DEFAULT_REPLY_HOURLY_CAP)
      assert.equal(cfg.replyDailyCap, DEFAULT_REPLY_DAILY_CAP)
      assert.equal(cfg.maxPostChars, DEFAULT_MAX_POST_CHARS)
      assert.equal(cfg.bchMessageServiceUrl, DEFAULT_BCH_MESSAGE_SERVICE_URL)
      assert.equal(cfg.telegramApiBase, DEFAULT_TELEGRAM_API_BASE)
    })
  })

  describe('#parsePositiveInt / #normalizeBaseUrl', () => {
    it('should parse positive integers and normalize base URLs', () => {
      assert.equal(parsePositiveInt('42', 7), 42)
      assert.equal(parsePositiveInt('0', 7), 7)
      assert.equal(parsePositiveInt(undefined, 7), 7)
      assert.equal(normalizeBaseUrl(' https://example.com// ', 'https://default'), 'https://example.com')
      assert.equal(normalizeBaseUrl('', 'https://default'), 'https://default')
    })
  })

  describe('#validateConfig', () => {
    it('should report missing wallet material, bot token and channel id', () => {
      const errors = validateConfig({})

      assert.equal(errors.length, 3)
      assert.match(errors[0], /BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC/)
      assert.match(errors[1], /TELEGRAM_BOT_TOKEN/)
      assert.match(errors[2], /TELEGRAM_CHANNEL_ID/)
    })

    it('should accept either WIF or mnemonic as wallet material', () => {
      const base = { telegramBotToken: 'fake-token', telegramChannelId: '-100' }

      assert.deepEqual(validateConfig(Object.assign({ bridgeWalletWif: 'fake-wif' }, base)), [])
      assert.deepEqual(validateConfig(Object.assign({ bridgeWalletMnemonic: 'fake words here' }, base)), [])
      assert.equal(validateConfig(Object.assign({}, base)).length, 1)
    })

    it('should throw CONFIG_ERROR from assertValidConfig without leaking secrets', () => {
      const cfg = { bridgeWalletWif: 'super-secret-wif-value', telegramBotToken: '', telegramChannelId: '' }

      let caught = null
      try {
        assertValidConfig(cfg)
      } catch (err) {
        caught = err
      }

      assert.isNotNull(caught)
      assert.equal(caught.code, 'CONFIG_ERROR')
      assert.equal(caught.errors.length, 2)
      assert.include(caught.message, 'TELEGRAM_BOT_TOKEN')
      assert.notInclude(caught.message, 'super-secret-wif-value')
    })

    it('should pass assertValidConfig for a complete config', () => {
      const cfg = {
        bridgeWalletWif: 'fake-wif',
        telegramBotToken: 'fake-token',
        telegramChannelId: '-100'
      }
      assert.isTrue(assertValidConfig(cfg))
    })
  })

  describe('#masking', () => {
    it('should mask secrets showing only the last 4 characters', () => {
      assert.equal(maskSecret('abcdef123456'), '****3456')
      assert.equal(maskSecret('abcd'), '****')
      assert.equal(maskSecret(''), undefined)
      assert.equal(maskSecret(undefined), undefined)
    })

    it('should mask secrets in a config copy', () => {
      const cfg = {
        bridgeWalletWif: 'secret-wif-value',
        bridgeWalletMnemonic: 'secret mnemonic words',
        telegramBotToken: 'secret-bot-token',
        telegramChannelId: '-100'
      }
      const masked = maskConfig(cfg)
      const serialized = JSON.stringify(masked)

      assert.notInclude(serialized, 'secret-wif-value')
      assert.notInclude(serialized, 'secret mnemonic words')
      assert.notInclude(serialized, 'secret-bot-token')
      assert.equal(masked.telegramChannelId, '-100')
      assert.equal(masked.bridgeWalletWif, '****alue')
      assert.equal(masked.telegramBotToken, '****oken')
    })
  })
})
