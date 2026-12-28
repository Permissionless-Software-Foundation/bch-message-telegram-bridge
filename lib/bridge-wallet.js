/*
  Bridge wallet + message orchestrator wiring.

  The wallet is a minimal-slp-wallet instance initialized from either
  BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC. The orchestrator talks to the
  paid BCH-message rail through bch-message-lib's MsgOrchestrator and the
  REST relay client (BCH_MESSAGE_SERVICE_URL).

  Missing required configuration fails fast (throws CONFIG_ERROR); index.js
  catches startup errors and exits.
*/

'use strict'

const BchMessage = require('bch-message-lib')
const walletModule = require('minimal-slp-wallet')
const { assertValidConfig } = require('../config/env/common.js')

// minimal-slp-wallet's CommonJS build exposes the class under `.default`.
const DefaultBchWallet = walletModule.default || walletModule

async function initBridgeWallet (config, deps = {}) {
  assertValidConfig(config)

  const WalletClass = deps.BchWallet || DefaultBchWallet
  const BchMessageLib = deps.BchMessage || BchMessage
  const logger = deps.logger || console

  const material = config.bridgeWalletWif || config.bridgeWalletMnemonic
  const walletInterface = config.bridgeWalletInterface || 'rest-api'
  const apiUrl = config.bridgeWalletApiUrl || 'https://bch.fullstack.cash'

  // minimal-slp-wallet reads `restURL`; `apiURL` is passed as well so the
  // wiring matches the documented option name.
  const wallet = new WalletClass(material, {
    interface: walletInterface,
    apiURL: apiUrl,
    restURL: apiUrl
  })

  if (wallet.walletInfoPromise) {
    await wallet.walletInfoPromise
  }

  const walletInfo = wallet.walletInfo
  if (!walletInfo || !walletInfo.cashAddress) {
    throw new Error('Bridge wallet failed to initialize: missing walletInfo.cashAddress.')
  }

  const relayClient = new BchMessageLib.RestRelayClient({
    baseUrl: config.bchMessageServiceUrl
  })

  const orchestrator = new BchMessageLib.MsgOrchestrator({
    wallet,
    relayClient
  })

  if (logger && typeof logger.info === 'function') {
    logger.info(`[wallet] bridge wallet initialized: ${walletInfo.cashAddress}`)
  }

  return {
    wallet,
    orchestrator,
    relayClient,
    address: walletInfo.cashAddress
  }
}

// Startup balance check. Warn (never crash) when below
// REPLY_DAILY_CAP x 1000 sats. Returns the balance in sats when known.
async function checkWalletBalance (deps = {}) {
  const { wallet, config, logger = console } = deps
  if (!wallet || typeof wallet.getBalance !== 'function') return null

  const dailyCap = config && Number.isInteger(config.replyDailyCap)
    ? config.replyDailyCap
    : 100
  const threshold = dailyCap * 1000

  try {
    const result = await wallet.getBalance()
    let sats = null
    if (typeof result === 'number' && Number.isFinite(result)) {
      sats = result
    } else if (result && typeof result.balance === 'number') {
      sats = result.balance
    }

    if (sats === null) return null

    if (sats < threshold) {
      logger.warn(
        `[wallet] low balance: ${sats} sats (warn threshold ${threshold} sats = REPLY_DAILY_CAP x 1000). Fund the bridge address.`
      )
    } else if (typeof logger.info === 'function') {
      logger.info(`[wallet] balance: ${sats} sats`)
    }

    return sats
  } catch (err) {
    if (typeof logger.warn === 'function') {
      logger.warn(`[wallet] balance check failed: ${err.message}`)
    }
    return null
  }
}

module.exports = {
  initBridgeWallet,
  checkWalletBalance
}
