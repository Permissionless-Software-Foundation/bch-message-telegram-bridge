/*
  Minimal Telegram Bot API client over HTTPS (global fetch, no SDK).

  Methods:
    sendMessage({ chatId, text, replyToMessageId }) -> result object
    getUpdates(offset, timeoutMs)                     -> update array
    getMe()                                           -> bot user object

  The global fetch is injectable for tests. The bot token is never included in
  error messages or logs.
*/

'use strict'

/* global fetch */

const DEFAULT_API_BASE = 'https://api.telegram.org'
const DEFAULT_LONG_POLL_TIMEOUT_MS = 25000

class TelegramApiError extends Error {
  constructor (message, options = {}) {
    super(message)
    this.name = 'TelegramApiError'
    this.method = options.method
    this.status = options.status
    this.code = options.code
    this.description = options.description
    this.retryAfter = options.retryAfter
    if (options.cause) this.cause = options.cause
  }
}

class TelegramClient {
  constructor (config = {}) {
    const token = config.token || config.botToken
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new Error('TELEGRAM_BOT_TOKEN is required to create a TelegramClient.')
    }

    this.token = token.trim()
    const apiBase = config.apiBase || DEFAULT_API_BASE
    this.apiBase = String(apiBase).trim().replace(/\/+$/, '') || DEFAULT_API_BASE

    const fetchImpl = config.fetch || (typeof fetch === 'function' ? fetch : null)
    if (typeof fetchImpl !== 'function') {
      throw new Error('No fetch implementation available for TelegramClient.')
    }
    this.fetch = fetchImpl
  }

  // Replace the bot token if it ever appears in an error string.
  _redact (text) {
    if (typeof text !== 'string' || !text) return ''
    return text.split(this.token).join('***')
  }

  _buildUrl (method, query) {
    const base = `${this.apiBase}/bot${this.token}/${method}`
    if (!query || !Object.keys(query).length) return base
    return `${base}?${new URLSearchParams(query).toString()}`
  }

  async _call (method, options = {}) {
    const url = this._buildUrl(method, options.query)
    const fetchOptions = { method: options.body ? 'POST' : 'GET' }
    if (options.body) {
      fetchOptions.headers = { 'content-type': 'application/json' }
      fetchOptions.body = JSON.stringify(options.body)
    }

    let res
    try {
      res = await this.fetch(url, fetchOptions)
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      throw new TelegramApiError(
        `Telegram ${method} request failed: ${this._redact(msg)}`,
        { method, cause: err }
      )
    }

    let data = null
    try {
      data = await res.json()
    } catch (err) {
      data = null
    }

    const status = typeof res.status === 'number' ? res.status : (res.ok ? 200 : 0)
    const isOk = typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300)

    if (!isOk || !data || data.ok === false) {
      const description = data && typeof data.description === 'string' && data.description
        ? data.description
        : `HTTP ${status}`
      const code = data && data.error_code ? data.error_code : status
      const retryAfter = data && data.parameters && typeof data.parameters.retry_after === 'number'
        ? data.parameters.retry_after
        : undefined
      throw new TelegramApiError(
        `Telegram ${method} error (${code}): ${this._redact(description)}`,
        { method, status, code, description, retryAfter }
      )
    }

    return data.result
  }

  async sendMessage (inObj = {}) {
    const { chatId, text, replyToMessageId } = inObj
    if (chatId === undefined || chatId === null || String(chatId).trim() === '') {
      throw new Error('sendMessage requires a chatId.')
    }
    if (typeof text !== 'string') {
      throw new Error('sendMessage requires a text string.')
    }

    const body = {
      chat_id: chatId,
      text
    }
    if (replyToMessageId !== undefined && replyToMessageId !== null) {
      body.reply_to_message_id = replyToMessageId
    }

    return this._call('sendMessage', { body })
  }

  async getUpdates (offset = 0, timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS) {
    const parsedOffset = Number(offset)
    const normalizedOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0
      ? Math.floor(parsedOffset)
      : 0

    const parsedTimeout = Number(timeoutMs)
    const timeoutSeconds = Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? Math.round(parsedTimeout / 1000)
      : 0

    const query = {
      offset: String(normalizedOffset),
      timeout: String(timeoutSeconds),
      allowed_updates: JSON.stringify(['message'])
    }

    const result = await this._call('getUpdates', { query })
    return Array.isArray(result) ? result : []
  }

  async getMe () {
    return this._call('getMe')
  }
}

module.exports = TelegramClient
module.exports.TelegramClient = TelegramClient
module.exports.TelegramApiError = TelegramApiError
module.exports.DEFAULT_LONG_POLL_TIMEOUT_MS = DEFAULT_LONG_POLL_TIMEOUT_MS
