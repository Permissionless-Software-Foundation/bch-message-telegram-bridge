/*
  bch-message-telegram-bridge daemon entry point.

  Startup checks: config validation, bridge wallet init (derives the BCH
  address), Telegram getMe, state load, wallet balance warning.
  Then runs two independent loops:
    - inbound:  poll BCH-message inbox every INBOUND_POLL_MS
    - outbound: long-poll Telegram getUpdates, then wait TELEGRAM_POLL_MS
  SIGTERM/SIGINT stop the loops gracefully.
*/

'use strict'

const config = require('./config')
const common = require('./config/env/common.js')
const { initBridgeWallet, checkWalletBalance } = require('./lib/bridge-wallet')
const TelegramClient = require('./lib/telegram-client')
const BridgeState = require('./lib/state')
const InboundBridge = require('./lib/inbound')
const OutboundBridge = require('./lib/outbound')

// Never let a secret reach a log line, even if an upstream error message
// accidentally included one.
function redactSecrets (text, cfg) {
  let out = typeof text === 'string' ? text : String(text === undefined || text === null ? '' : text)
  const secrets = [cfg.bridgeWalletWif, cfg.bridgeWalletMnemonic, cfg.telegramBotToken]
  for (const secret of secrets) {
    if (secret && typeof secret === 'string') {
      out = out.split(secret).join('***')
    }
  }
  return out
}

class BridgeDaemon {
  constructor (localConfig = {}) {
    this.config = localConfig.config || config
    this.deps = localConfig.deps || {}
    this.logger = localConfig.logger || console

    this.running = false
    this.stopped = false
    this.inboundTimer = null
    this.outboundTimer = null
    this.inboundInFlight = null
    this.outboundInFlight = null
  }

  async start () {
    // Fail fast on missing wallet material / Telegram credentials.
    common.assertValidConfig(this.config)
    this.logger.info(`[daemon] starting ${this.config.serviceName} (env=${this.config.env})`)

    const initWallet = this.deps.initBridgeWallet || initBridgeWallet
    const walletCtx = await initWallet(this.config, {
      logger: this.logger,
      BchWallet: this.deps.BchWallet,
      BchMessage: this.deps.BchMessage
    })

    this.walletCtx = walletCtx
    this.address = walletCtx.address
    this.orchestrator = walletCtx.orchestrator

    this.telegram = this.deps.telegram || new TelegramClient({
      token: this.config.telegramBotToken,
      apiBase: this.config.telegramApiBase,
      fetch: this.deps.fetch
    })

    // Startup check: bot token is valid and Telegram is reachable.
    let me
    try {
      me = await this.telegram.getMe()
    } catch (err) {
      throw new Error(`Telegram getMe startup check failed: ${redactSecrets(err.message, this.config)}`)
    }
    const botName = me && me.username ? `@${me.username}` : (me && me.id ? `id ${me.id}` : 'unknown')
    this.logger.info(`[telegram] authenticated as ${botName}`)

    this.state = this.deps.state || await BridgeState.load(this.config.stateFile, {
      maxProcessed: this.config.maxProcessedEvents,
      logger: this.logger
    })

    const checkBalance = this.deps.checkWalletBalance || checkWalletBalance
    await checkBalance({
      wallet: walletCtx.wallet,
      config: this.config,
      logger: this.logger
    })

    this.inbound = new InboundBridge({
      config: this.config,
      state: this.state,
      orchestrator: this.orchestrator,
      telegram: this.telegram,
      address: this.address,
      logger: this.logger
    })

    this.outbound = new OutboundBridge({
      config: this.config,
      state: this.state,
      orchestrator: this.orchestrator,
      telegram: this.telegram,
      logger: this.logger
    })

    this.running = true
    this.stopped = false
    this.logger.info(`[wallet] bridge address: ${this.address}`)
    this.logger.info(`[daemon] inbound poll every ${this.config.inboundPollMs}ms; Telegram poll ${this.config.telegramPollMs}ms (long-poll ${this.config.telegramLongPollTimeoutMs}ms)`)

    this._scheduleInbound(0)
    this._scheduleOutbound(0)

    return this
  }

  _scheduleInbound (delayMs) {
    if (this.stopped) return
    this.inboundTimer = setTimeout(() => {
      if (this.stopped) return
      this.inboundInFlight = this._runInboundCycle()
      this.inboundInFlight.finally(() => {
        this.inboundInFlight = null
        if (!this.stopped) this._scheduleInbound(this.config.inboundPollMs)
      })
    }, delayMs)
  }

  async _runInboundCycle () {
    try {
      await this.inbound.runCycle()
    } catch (err) {
      this.logger.error(`[inbound] unhandled cycle error: ${redactSecrets(err.message, this.config)}`)
    }
  }

  _scheduleOutbound (delayMs) {
    if (this.stopped) return
    this.outboundTimer = setTimeout(() => {
      if (this.stopped) return
      this.outboundInFlight = this._runOutboundCycle()
      this.outboundInFlight.finally(() => {
        this.outboundInFlight = null
        if (!this.stopped) this._scheduleOutbound(this.config.telegramPollMs)
      })
    }, delayMs)
  }

  async _runOutboundCycle () {
    try {
      await this.outbound.runCycle()
    } catch (err) {
      this.logger.error(`[outbound] unhandled cycle error: ${redactSecrets(err.message, this.config)}`)
    }
  }

  async stop () {
    this.stopped = true
    this.running = false

    if (this.inboundTimer) {
      clearTimeout(this.inboundTimer)
      this.inboundTimer = null
    }
    if (this.outboundTimer) {
      clearTimeout(this.outboundTimer)
      this.outboundTimer = null
    }

    if (this.inboundInFlight) {
      try {
        await this.inboundInFlight
      } catch (err) {
        // Cycle errors are already logged by the scheduler wrapper.
      }
    }
    if (this.outboundInFlight) {
      try {
        await this.outboundInFlight
      } catch (err) {
        // Cycle errors are already logged by the scheduler wrapper.
      }
    }

    this.logger.info('[daemon] stopped')
  }
}

if (require.main === module) {
  const daemon = new BridgeDaemon()
  const log = daemon.logger

  const shutdown = (signal) => {
    log.info(`[daemon] received ${signal}; stopping gracefully`)
    daemon.stop()
      .catch((err) => {
        log.error(`[daemon] error during shutdown: ${redactSecrets(err.message, daemon.config)}`)
      })
      .finally(() => {
        process.exit(0)
      })
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))

  process.on('unhandledRejection', (reason) => {
    const msg = reason && reason.message ? reason.message : String(reason)
    log.error(`[daemon] unhandled rejection: ${redactSecrets(msg, daemon.config)}`)
  })

  daemon.start().catch((err) => {
    log.error(`[daemon] fatal startup error: ${redactSecrets(err.message, daemon.config)}`)
    process.exit(1)
  })
}

module.exports = BridgeDaemon
module.exports.BridgeDaemon = BridgeDaemon
module.exports.redactSecrets = redactSecrets
