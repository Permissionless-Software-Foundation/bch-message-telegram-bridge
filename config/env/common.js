/*
  Environment-driven configuration common to all environments.

  All values are read from the environment with safe defaults, except the
  bridge wallet material and Telegram bot credentials, which are required.
  Secrets are never logged: config only exposes masking helpers.
*/

'use strict'

const DEFAULT_WALLET_INTERFACE = 'rest-api'
const DEFAULT_WALLET_API_URL = 'https://bch.fullstack.cash'
const DEFAULT_BCH_MESSAGE_SERVICE_URL = 'https://msg.cashstack.nl'
const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org'
const DEFAULT_INBOUND_POLL_MS = 60000
const DEFAULT_TELEGRAM_POLL_MS = 5000
const DEFAULT_TELEGRAM_LONG_POLL_TIMEOUT_MS = 25000
const DEFAULT_MAX_POST_CHARS = 3000
const DEFAULT_REPLY_HOURLY_CAP = 20
const DEFAULT_REPLY_DAILY_CAP = 100
const DEFAULT_STATE_FILE = './data/bridge-state.json'
const DEFAULT_MAX_PROCESSED_EVENTS = 500

// Parse a positive integer from an env value, falling back to the default.
function parsePositiveInt (value, defaultValue) {
  if (value === undefined || value === null || value === '') return defaultValue
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultValue
}

// Normalize a base URL by trimming whitespace and trailing slashes.
function normalizeBaseUrl (value, defaultValue) {
  if (value === undefined || value === null || !String(value).trim()) {
    return defaultValue
  }
  return String(value).trim().replace(/\/+$/, '')
}

// Read an optional trimmed string env value. Blank values become undefined.
function readString (env, name) {
  const value = env[name]
  if (value === undefined || value === null) return undefined
  const trimmed = String(value).trim()
  return trimmed || undefined
}

// Mask a secret, showing only the last 4 characters. Never returns the full
// value. Returns undefined when the secret is unset.
function maskSecret (value) {
  if (value === undefined || value === null || value === '') return undefined
  const str = String(value)
  if (str.length <= 4) return '****'
  return `****${str.slice(-4)}`
}

// Build the config object from an environment object (defaults to process.env).
// Kept as a pure function so env parsing can be unit tested without re-importing
// modules.
function readEnvConfig (env = process.env) {
  const bridgeWalletWif = readString(env, 'BRIDGE_WALLET_WIF')
  const bridgeWalletMnemonic = readString(env, 'BRIDGE_WALLET_MNEMONIC')
  const telegramBotToken = readString(env, 'TELEGRAM_BOT_TOKEN')
  const telegramChannelId = readString(env, 'TELEGRAM_CHANNEL_ID')
  const telegramDiscussionId = readString(env, 'TELEGRAM_DISCUSSION_ID')

  return {
    serviceName: 'bch-message-telegram-bridge',
    env: readString(env, 'SVC_ENV') || 'development',
    bridgeWalletWif,
    bridgeWalletMnemonic,
    bridgeWalletInterface: readString(env, 'BRIDGE_WALLET_INTERFACE') || DEFAULT_WALLET_INTERFACE,
    bridgeWalletApiUrl: normalizeBaseUrl(env.BRIDGE_WALLET_API_URL, DEFAULT_WALLET_API_URL),
    bchMessageServiceUrl: normalizeBaseUrl(env.BCH_MESSAGE_SERVICE_URL, DEFAULT_BCH_MESSAGE_SERVICE_URL),
    telegramBotToken,
    telegramChannelId,
    telegramDiscussionId,
    telegramApiBase: normalizeBaseUrl(env.TELEGRAM_API_BASE, DEFAULT_TELEGRAM_API_BASE),
    inboundPollMs: parsePositiveInt(env.INBOUND_POLL_MS, DEFAULT_INBOUND_POLL_MS),
    telegramPollMs: parsePositiveInt(env.TELEGRAM_POLL_MS, DEFAULT_TELEGRAM_POLL_MS),
    telegramLongPollTimeoutMs: DEFAULT_TELEGRAM_LONG_POLL_TIMEOUT_MS,
    maxPostChars: parsePositiveInt(env.MAX_POST_CHARS, DEFAULT_MAX_POST_CHARS),
    replyHourlyCap: parsePositiveInt(env.REPLY_HOURLY_CAP, DEFAULT_REPLY_HOURLY_CAP),
    replyDailyCap: parsePositiveInt(env.REPLY_DAILY_CAP, DEFAULT_REPLY_DAILY_CAP),
    stateFile: readString(env, 'STATE_FILE') || DEFAULT_STATE_FILE,
    maxProcessedEvents: DEFAULT_MAX_PROCESSED_EVENTS
  }
}

// Return a list of human-readable configuration errors. Error messages name
// the env vars involved and never include secret values.
function validateConfig (config = {}) {
  const errors = []

  if (!config.bridgeWalletWif && !config.bridgeWalletMnemonic) {
    errors.push('Missing bridge wallet material: set BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC.')
  }
  if (!config.telegramBotToken) {
    errors.push('Missing Telegram bot token: set TELEGRAM_BOT_TOKEN.')
  }
  if (!config.telegramChannelId) {
    errors.push('Missing Telegram channel id: set TELEGRAM_CHANNEL_ID.')
  }

  return errors
}

// Throw a CONFIG_ERROR if the configuration is incomplete. The daemon catches
// this at startup and exits (fail fast).
function assertValidConfig (config = {}) {
  const errors = validateConfig(config)
  if (errors.length > 0) {
    const err = new Error(`Invalid configuration: ${errors.join(' ')}`)
    err.code = 'CONFIG_ERROR'
    err.errors = errors
    throw err
  }
  return true
}

// Return a copy of the config with secret fields masked, safe for logging.
function maskConfig (config = {}) {
  return Object.assign({}, config, {
    bridgeWalletWif: maskSecret(config.bridgeWalletWif),
    bridgeWalletMnemonic: maskSecret(config.bridgeWalletMnemonic),
    telegramBotToken: maskSecret(config.telegramBotToken)
  })
}

module.exports = {
  readEnvConfig,
  validateConfig,
  assertValidConfig,
  maskConfig,
  maskSecret,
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
  DEFAULT_STATE_FILE,
  DEFAULT_MAX_PROCESSED_EVENTS
}
