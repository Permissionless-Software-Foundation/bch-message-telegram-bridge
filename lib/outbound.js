/*
  Direction 2: Telegram -> SPA (outbound).

  Long-polls Telegram getUpdates. Accepts only replies threaded on a
  bridge-posted message (reply_to_message.message_id present in the thread
  map) from the configured channel or linked discussion group. Enforces the
  hourly/daily reply burn caps, sends via MsgOrchestrator with signal: true,
  and posts a short confirmation in the same thread.

  Failures are logged only (no free feedback to trolls). A failed send is
  retried at most once, on the next poll.

  A poll cycle never throws: errors are caught, logged and the daemon loop
  continues.
*/

'use strict'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 25000
const MAX_REPLY_BYTES = 950

// Truncate a string to at most maxBytes UTF-8 bytes without splitting a
// multi-byte code point.
function truncateUtf8 (text, maxBytes = MAX_REPLY_BYTES) {
  const str = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str

  let out = ''
  let used = 0
  for (const char of str) {
    const charBytes = Buffer.byteLength(char, 'utf8')
    if (used + charBytes > maxBytes) break
    out += char
    used += charBytes
  }
  return out
}

class OutboundBridge {
  constructor (deps = {}) {
    const { config, state, orchestrator, telegram, logger = console, now = Date.now } = deps
    if (!config) throw new Error('OutboundBridge requires config.')
    if (!state) throw new Error('OutboundBridge requires state.')
    if (!orchestrator) throw new Error('OutboundBridge requires orchestrator.')
    if (!telegram) throw new Error('OutboundBridge requires telegram client.')

    this.config = config
    this.state = state
    this.orchestrator = orchestrator
    this.telegram = telegram
    this.logger = logger
    this.now = now

    // In-memory retry tracker keyed by update_id: a failed send is retried at
    // most once, on the next poll.
    this.retryAttempts = new Map()
  }

  _isAllowedChat (chatId) {
    if (chatId === undefined || chatId === null) return false
    const id = String(chatId)
    if (this.config.telegramChannelId !== undefined &&
        this.config.telegramChannelId !== null &&
        id === String(this.config.telegramChannelId)) {
      return true
    }
    if (this.config.telegramDiscussionId !== undefined &&
        this.config.telegramDiscussionId !== null &&
        this.config.telegramDiscussionId !== '' &&
        id === String(this.config.telegramDiscussionId)) {
      return true
    }
    return false
  }

  async runCycle () {
    const summary = { processed: 0, delivered: 0, ignored: 0, capped: 0, failed: 0 }

    try {
      const offset = this.state.tgOffset || 0
      const timeoutMs = this.config.telegramLongPollTimeoutMs || DEFAULT_LONG_POLL_TIMEOUT_MS
      const updates = await this.telegram.getUpdates(offset, timeoutMs)
      if (!Array.isArray(updates)) return summary

      for (const update of updates) {
        const outcome = await this._handleUpdate(update, summary)
        if (outcome === 'retry') break
      }
    } catch (err) {
      this.logger.error(`[outbound] poll cycle failed: ${err.message}`)
      summary.error = err.message
    }

    return summary
  }

  // Returns 'retry' when the update was left unconfirmed for one retry.
  async _handleUpdate (update, summary) {
    if (!update || !Number.isInteger(update.update_id)) {
      this.logger.warn('[outbound] ignoring update without an update_id')
      return 'continue'
    }

    const updateId = update.update_id
    const nextOffset = updateId + 1
    const advance = async () => {
      this.retryAttempts.delete(updateId)
      await this.state.setTgOffset(nextOffset)
    }

    const message = update.message
    if (!message || typeof message !== 'object') {
      summary.ignored += 1
      this.logger.info(`[outbound] ignoring update ${updateId}: not a message`)
      await advance()
      return 'continue'
    }

    const chatId = message.chat && message.chat.id
    if (!this._isAllowedChat(chatId)) {
      summary.ignored += 1
      this.logger.info(`[outbound] ignoring update ${updateId}: chat ${chatId} is not the bridge channel/discussion`)
      await advance()
      return 'continue'
    }

    const replyTo = message.reply_to_message
    const replyToMessageId = replyTo && replyTo.message_id
    if (replyToMessageId === undefined || replyToMessageId === null) {
      summary.ignored += 1
      this.logger.info(`[outbound] ignoring update ${updateId}: not a threaded reply`)
      await advance()
      return 'continue'
    }

    const threadEntry = this.state.getThread(replyToMessageId)
    if (!threadEntry || !threadEntry.senderAddr) {
      summary.ignored += 1
      this.logger.info(`[outbound] ignoring update ${updateId}: unknown thread ${replyToMessageId}`)
      await advance()
      return 'continue'
    }

    const rawText = typeof message.text === 'string' ? message.text : ''
    if (!rawText.trim()) {
      summary.ignored += 1
      this.logger.info(`[outbound] ignoring update ${updateId}: empty or non-text message`)
      await advance()
      return 'continue'
    }

    // Burn caps: reserve a reply slot before touching the wallet.
    const budget = await this.state.consumeReplyBudget({
      hourlyCap: this.config.replyHourlyCap,
      dailyCap: this.config.replyDailyCap,
      now: this.now()
    })
    if (!budget.allowed) {
      summary.capped += 1
      this.logger.warn(`[outbound] reply cap hit (${budget.reason}); ignoring update ${updateId}`)
      await advance()
      return 'continue'
    }

    const senderAddr = threadEntry.senderAddr
    const text = truncateUtf8(rawText, MAX_REPLY_BYTES)

    let result
    try {
      result = await this.orchestrator.send({
        recipientAddr: senderAddr,
        text,
        signal: true
      })
    } catch (err) {
      const attempts = (this.retryAttempts.get(updateId) || 0) + 1
      if (attempts === 1) {
        this.retryAttempts.set(updateId, 1)
        summary.failed += 1
        this.logger.error(`[outbound] send failed for update ${updateId} (will retry once next poll): ${err.message}`)
        // Leave the offset unconfirmed so Telegram re-delivers this update.
        return 'retry'
      }

      summary.failed += 1
      this.retryAttempts.delete(updateId)
      this.logger.error(`[outbound] send failed for update ${updateId} again; giving up: ${err.message}`)
      await this.state.setTgOffset(nextOffset)
      return 'continue'
    }

    this.retryAttempts.delete(updateId)
    summary.delivered += 1
    summary.processed += 1

    const signalTxid = result && result.signalTxid
    this.logger.info(`[outbound] delivered reply for update ${updateId} to ${senderAddr} (txid ${signalTxid || 'unknown'})`)

    if (signalTxid) {
      const confirmation = `✅ Delivered via BCH message to ${senderAddr} · txid ${signalTxid}`
      try {
        await this.telegram.sendMessage({
          chatId,
          text: confirmation,
          replyToMessageId: message.message_id
        })
      } catch (err) {
        this.logger.error(`[outbound] failed to post confirmation for update ${updateId}: ${err.message}`)
      }
    } else {
      this.logger.warn(`[outbound] send for update ${updateId} returned no signalTxid; skipping confirmation`)
    }

    await advance()
    return 'continue'
  }
}

module.exports = OutboundBridge
module.exports.OutboundBridge = OutboundBridge
module.exports.truncateUtf8 = truncateUtf8
module.exports.MAX_REPLY_BYTES = MAX_REPLY_BYTES
