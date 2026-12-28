/*
  Direction 1: SPA -> Telegram (inbound).

  Polls the bridge wallet's BCH-message inbox, accepts only messages with
  verified: true (a verified on-chain signal tx is the payment gate), dedupes
  on eventId, posts to the Telegram channel and records the Telegram
  message_id -> sender address mapping for outbound replies.

  A poll cycle never throws: errors are caught, logged and the daemon loop
  continues.
*/

'use strict'

const ELLIPSIS = '…'

// Truncate a string to at most maxChars characters, appending an ellipsis when
// it had to cut.
function truncateText (text, maxChars) {
  const str = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
  if (!Number.isFinite(maxChars) || maxChars <= 0) return ''
  if (str.length <= maxChars) return str
  if (maxChars === 1) return ELLIPSIS
  return str.slice(0, maxChars - 1) + ELLIPSIS
}

// Format an inbound message for the Telegram channel. The whole post
// (header + body + attachment note) is capped at maxPostChars, with the body
// truncated using an ellipsis when needed.
function formatInboundMessage (inObj = {}) {
  const senderAddr = inObj.senderAddr || 'unknown'
  const text = typeof inObj.text === 'string' ? inObj.text : String(inObj.text || '')
  const maxPostChars = Number.isInteger(inObj.maxPostChars) && inObj.maxPostChars > 0
    ? inObj.maxPostChars
    : 3000
  const attachmentCount = Array.isArray(inObj.attachments) ? inObj.attachments.length : 0

  const header = `📧 Message from ${senderAddr}:\n\n`
  const footer = attachmentCount > 0 ? `\n\n📎 ${attachmentCount} attachment(s)` : ''
  const full = header + text + footer

  if (full.length <= maxPostChars) return full

  const bodyBudget = maxPostChars - header.length - footer.length - ELLIPSIS.length
  if (bodyBudget <= 0) {
    return truncateText(full, maxPostChars)
  }

  return header + text.slice(0, bodyBudget) + ELLIPSIS + footer
}

class InboundBridge {
  constructor (deps = {}) {
    const { config, state, orchestrator, telegram, address, logger = console, now = Date.now } = deps
    if (!config) throw new Error('InboundBridge requires config.')
    if (!state) throw new Error('InboundBridge requires state.')
    if (!orchestrator) throw new Error('InboundBridge requires orchestrator.')
    if (!telegram) throw new Error('InboundBridge requires telegram client.')
    if (!address) throw new Error('InboundBridge requires the bridge wallet address.')

    this.config = config
    this.state = state
    this.orchestrator = orchestrator
    this.telegram = telegram
    this.address = address
    this.logger = logger
    this.now = now
  }

  async runCycle () {
    const summary = { posted: 0, skippedUnverified: 0, skippedDuplicate: 0, failed: 0 }

    try {
      const since = this.state.lastInboundTs > 0 ? this.state.lastInboundTs : undefined
      const readObj = { addr: this.address }
      if (since !== undefined) readObj.since = since

      const messages = await this.orchestrator.read(readObj)
      if (!Array.isArray(messages)) return summary

      for (const message of messages) {
        try {
          await this._handleMessage(message, summary)
        } catch (err) {
          summary.failed += 1
          const eventId = message && message.eventId ? message.eventId : 'unknown'
          this.logger.error(`[inbound] failed to handle event ${eventId}: ${err.message}`)
        }
      }
    } catch (err) {
      this.logger.error(`[inbound] poll cycle failed: ${err.message}`)
      summary.error = err.message
    }

    return summary
  }

  async _handleMessage (message, summary) {
    if (!message || typeof message.eventId !== 'string' || !message.eventId) {
      this.logger.warn('[inbound] skipping message without a valid eventId')
      return
    }

    const eventId = message.eventId

    // Payment gate: only verified signal-tx messages are bridged.
    if (message.verified !== true) {
      summary.skippedUnverified += 1
      this.logger.info(`[inbound] skipping unverified event ${eventId}`)
      return
    }

    // Dedupe on eventId.
    if (this.state.isProcessed(eventId)) {
      summary.skippedDuplicate += 1
      this.logger.info(`[inbound] skipping duplicate event ${eventId}`)
      return
    }

    const senderAddr = message.sender || 'unknown'
    if (!message.sender) {
      this.logger.warn(`[inbound] verified event ${eventId} has no sender; using unknown`)
    }

    const text = formatInboundMessage({
      senderAddr,
      text: message.text,
      attachments: message.attachments,
      maxPostChars: this.config.maxPostChars
    })

    const sent = await this.telegram.sendMessage({
      chatId: this.config.telegramChannelId,
      text
    })

    const messageId = sent && (sent.message_id !== undefined ? sent.message_id : sent.messageId)
    if (messageId === undefined || messageId === null) {
      throw new Error('Telegram sendMessage did not return a message_id')
    }

    // Mark processed before recording the thread mapping to avoid duplicate
    // channel posts if the process dies between the two writes.
    await this.state.markProcessed(eventId)
    await this.state.recordThread(messageId, {
      senderAddr,
      eventId,
      ts: Math.floor(this.now() / 1000)
    })

    if (typeof message.created_at === 'number' &&
        Number.isFinite(message.created_at) &&
        message.created_at > this.state.lastInboundTs) {
      await this.state.setLastInboundTs(message.created_at)
    }

    summary.posted += 1
    this.logger.info(`[inbound] posted event ${eventId} from ${senderAddr} as Telegram message ${messageId}`)
  }
}

module.exports = InboundBridge
module.exports.InboundBridge = InboundBridge
module.exports.formatInboundMessage = formatInboundMessage
module.exports.truncateText = truncateText
