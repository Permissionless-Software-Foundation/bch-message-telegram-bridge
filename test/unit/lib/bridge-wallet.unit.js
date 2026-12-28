/*
  Unit tests for lib/bridge-wallet.js (wallet init wiring + balance warning).
  The wallet class and bch-message-lib are injected fakes; no network calls.
*/

'use strict'

const { assert } = require('chai')
const sinon = require('sinon')

const { initBridgeWallet, checkWalletBalance } = require('../../../lib/bridge-wallet')
const {
  TEST_BRIDGE_ADDRESS,
  makeConfig,
  makeLogger
} = require('../helpers')

describe('#bridge-wallet', () => {
  it('should fail fast with CONFIG_ERROR when wallet material is missing', async () => {
    const BchWallet = sinon.spy()
    const config = makeConfig({ bridgeWalletWif: undefined, bridgeWalletMnemonic: undefined })

    let caught = null
    try {
      await initBridgeWallet(config, { BchWallet, logger: makeLogger() })
    } catch (err) {
      caught = err
    }

    assert.isNotNull(caught)
    assert.equal(caught.code, 'CONFIG_ERROR')
    assert.include(caught.message, 'BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC')
    assert.isFalse(BchWallet.called)
  })

  it('should fail fast when the Telegram bot token or channel id is missing', async () => {
    const config = makeConfig({ telegramBotToken: undefined })

    let caught = null
    try {
      await initBridgeWallet(config, { BchWallet: sinon.spy(), logger: makeLogger() })
    } catch (err) {
      caught = err
    }

    assert.isNotNull(caught)
    assert.equal(caught.code, 'CONFIG_ERROR')
    assert.include(caught.message, 'TELEGRAM_BOT_TOKEN')
  })

  it('should construct the wallet and wire MsgOrchestrator with RestRelayClient', async () => {
    const walletInstance = {
      walletInfoPromise: Promise.resolve(),
      walletInfo: { cashAddress: TEST_BRIDGE_ADDRESS, privateKey: 'fake-private-key-not-real' }
    }
    const walletCalls = []
    function FakeBchWallet (material, options) {
      walletCalls.push({ material, options })
      return walletInstance
    }

    const relayClientInstance = { publish: sinon.stub() }
    const relayCalls = []
    const orchestratorInstance = { read: sinon.stub(), send: sinon.stub() }
    const orchestratorCalls = []
    const FakeBchMessage = {
      RestRelayClient: function (options) {
        relayCalls.push(options)
        return relayClientInstance
      },
      MsgOrchestrator: function (options) {
        orchestratorCalls.push(options)
        return orchestratorInstance
      }
    }

    const config = makeConfig()
    const logger = makeLogger()
    const result = await initBridgeWallet(config, {
      BchWallet: FakeBchWallet,
      BchMessage: FakeBchMessage,
      logger
    })

    assert.equal(walletCalls.length, 1)
    assert.equal(walletCalls[0].material, config.bridgeWalletWif)
    assert.equal(walletCalls[0].options.interface, 'rest-api')
    assert.equal(walletCalls[0].options.restURL, 'https://bch.fullstack.cash')
    assert.equal(walletCalls[0].options.apiURL, 'https://bch.fullstack.cash')

    assert.deepEqual(relayCalls, [{ baseUrl: 'https://msg.cashstack.nl' }])
    assert.deepEqual(orchestratorCalls, [{
      wallet: walletInstance,
      relayClient: relayClientInstance
    }])

    assert.equal(result.address, TEST_BRIDGE_ADDRESS)
    assert.equal(result.wallet, walletInstance)
    assert.equal(result.orchestrator, orchestratorInstance)
    assert.equal(result.relayClient, relayClientInstance)
    assert.isTrue(logger.info.calledWithMatch(`[wallet] bridge wallet initialized: ${TEST_BRIDGE_ADDRESS}`))
  })

  it('should use the mnemonic when no WIF is provided', async () => {
    const walletCalls = []
    function FakeBchWallet (material, options) {
      walletCalls.push({ material, options })
      return {
        walletInfoPromise: Promise.resolve(),
        walletInfo: { cashAddress: TEST_BRIDGE_ADDRESS }
      }
    }
    const FakeBchMessage = {
      RestRelayClient: function () { return {} },
      MsgOrchestrator: function () { return {} }
    }

    const config = makeConfig({
      bridgeWalletWif: undefined,
      bridgeWalletMnemonic: 'fake test mnemonic words only'
    })
    await initBridgeWallet(config, {
      BchWallet: FakeBchWallet,
      BchMessage: FakeBchMessage,
      logger: makeLogger()
    })

    assert.equal(walletCalls[0].material, 'fake test mnemonic words only')
  })

  it('should throw when wallet init does not yield a cashAddress', async () => {
    function FakeBchWallet () {
      return { walletInfoPromise: Promise.resolve(), walletInfo: {} }
    }
    const FakeBchMessage = {
      RestRelayClient: function () { return {} },
      MsgOrchestrator: function () { return {} }
    }

    let caught = null
    try {
      await initBridgeWallet(makeConfig(), {
        BchWallet: FakeBchWallet,
        BchMessage: FakeBchMessage,
        logger: makeLogger()
      })
    } catch (err) {
      caught = err
    }

    assert.isNotNull(caught)
    assert.include(caught.message, 'cashAddress')
  })

  it('should warn on startup when the wallet balance is below REPLY_DAILY_CAP x 1000 sats', async () => {
    const wallet = { getBalance: sinon.stub().resolves(50000) }
    const logger = makeLogger()
    const config = makeConfig({ replyDailyCap: 100 })

    const sats = await checkWalletBalance({ wallet, config, logger })

    assert.equal(sats, 50000)
    assert.isTrue(logger.warn.calledOnce)
    assert.include(logger.warn.firstCall.args[0], 'low balance')
    assert.include(logger.warn.firstCall.args[0], '100000')
  })

  it('should log the balance without warning when above the threshold', async () => {
    const wallet = { getBalance: sinon.stub().resolves({ balance: 250000 }) }
    const logger = makeLogger()
    const config = makeConfig({ replyDailyCap: 100 })

    const sats = await checkWalletBalance({ wallet, config, logger })

    assert.equal(sats, 250000)
    assert.isFalse(logger.warn.called)
    assert.isTrue(logger.info.calledWithMatch('[wallet] balance: 250000 sats'))
  })

  it('should not crash when the balance check fails', async () => {
    const wallet = { getBalance: sinon.stub().rejects(new Error('api down')) }
    const logger = makeLogger()

    const sats = await checkWalletBalance({ wallet, config: makeConfig(), logger })

    assert.isNull(sats)
    assert.isTrue(logger.warn.calledWithMatch('[wallet] balance check failed: api down'))
  })
})
