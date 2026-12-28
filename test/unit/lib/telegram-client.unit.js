/*
  Unit tests for lib/telegram-client.js (request shaping, offset math, errors).
  A fake fetch is injected; no real network calls are made.
*/

'use strict'

const { assert } = require('chai')
const sinon = require('sinon')

const TelegramClient = require('../../../lib/telegram-client')
const { TelegramApiError } = require('../../../lib/telegram-client')
const { TEST_BOT_TOKEN } = require('../helpers')

function makeFetch (result, options = {}) {
  return sinon.stub().resolves({
    ok: options.ok !== undefined ? options.ok : true,
    status: options.status !== undefined ? options.status : 200,
    json: async () => ({ ok: options.ok !== undefined ? options.ok : true, result })
  })
}

describe('#telegram-client', () => {
  it('should POST JSON to sendMessage with chat_id, text and optional reply_to_message_id', async () => {
    const fetch = makeFetch({ message_id: 55 })
    const client = new TelegramClient({
      token: TEST_BOT_TOKEN,
      apiBase: 'https://tg.example.com/',
      fetch
    })

    const result = await client.sendMessage({
      chatId: '-100123',
      text: 'hello',
      replyToMessageId: 42
    })

    assert.deepEqual(result, { message_id: 55 })
    assert.isTrue(fetch.calledOnce)

    const [url, opts] = fetch.firstCall.args
    assert.equal(url, `https://tg.example.com/bot${TEST_BOT_TOKEN}/sendMessage`)
    assert.equal(opts.method, 'POST')
    assert.equal(opts.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(opts.body), {
      chat_id: '-100123',
      text: 'hello',
      reply_to_message_id: 42
    })
  })

  it('should omit reply_to_message_id when not provided', async () => {
    const fetch = makeFetch({ message_id: 56 })
    const client = new TelegramClient({
      token: TEST_BOT_TOKEN,
      apiBase: 'https://api.telegram.org',
      fetch
    })

    await client.sendMessage({ chatId: 123, text: 'plain' })

    const body = JSON.parse(fetch.firstCall.args[1].body)
    assert.deepEqual(body, { chat_id: 123, text: 'plain' })
    assert.notProperty(body, 'reply_to_message_id')
  })

  it('should shape getUpdates query params and convert timeout ms to seconds', async () => {
    const fetch = makeFetch([{ update_id: 7 }])
    const client = new TelegramClient({
      token: TEST_BOT_TOKEN,
      apiBase: 'https://api.telegram.org',
      fetch
    })

    const updates = await client.getUpdates(123, 25000)

    assert.deepEqual(updates, [{ update_id: 7 }])
    const [url, opts] = fetch.firstCall.args
    const parsed = new URL(url)
    assert.equal(parsed.pathname, `/bot${TEST_BOT_TOKEN}/getUpdates`)
    assert.equal(parsed.searchParams.get('offset'), '123')
    assert.equal(parsed.searchParams.get('timeout'), '25')
    assert.equal(parsed.searchParams.get('allowed_updates'), '["message"]')
    assert.equal(opts.method, 'GET')
  })

  it('should normalize offset math for missing/negative values and non-array results', async () => {
    const fetch = makeFetch(null)
    const client = new TelegramClient({ token: TEST_BOT_TOKEN, fetch })

    const updates = await client.getUpdates(-5, 0)

    assert.deepEqual(updates, [])
    const parsed = new URL(fetch.firstCall.args[0])
    assert.equal(parsed.searchParams.get('offset'), '0')
    assert.equal(parsed.searchParams.get('timeout'), '0')
  })

  it('should call getMe and return the result', async () => {
    const fetch = makeFetch({ id: 99, username: 'bridge_bot' })
    const client = new TelegramClient({ token: TEST_BOT_TOKEN, fetch })

    const me = await client.getMe()

    assert.deepEqual(me, { id: 99, username: 'bridge_bot' })
    assert.equal(fetch.firstCall.args[0], `https://api.telegram.org/bot${TEST_BOT_TOKEN}/getMe`)
  })

  it('should map Telegram API error bodies to TelegramApiError', async () => {
    const fetch = sinon.stub().resolves({
      ok: false,
      status: 400,
      json: async () => ({
        ok: false,
        error_code: 400,
        description: 'Bad Request: chat not found',
        parameters: { retry_after: 7 }
      })
    })
    const client = new TelegramClient({ token: TEST_BOT_TOKEN, fetch })

    try {
      await client.sendMessage({ chatId: '-100', text: 'hi' })
      assert.fail('expected error')
    } catch (err) {
      assert.instanceOf(err, TelegramApiError)
      assert.equal(err.method, 'sendMessage')
      assert.equal(err.status, 400)
      assert.equal(err.code, 400)
      assert.equal(err.description, 'Bad Request: chat not found')
      assert.equal(err.retryAfter, 7)
      assert.include(err.message, 'Telegram sendMessage error (400)')
      assert.include(err.message, 'chat not found')
      assert.notInclude(err.message, TEST_BOT_TOKEN)
    }
  })

  it('should map non-JSON HTTP failures to an error with the HTTP status', async () => {
    const fetch = sinon.stub().resolves({
      ok: false,
      status: 502,
      json: async () => { throw new Error('not json') }
    })
    const client = new TelegramClient({ token: TEST_BOT_TOKEN, fetch })

    try {
      await client.getMe()
      assert.fail('expected error')
    } catch (err) {
      assert.instanceOf(err, TelegramApiError)
      assert.equal(err.status, 502)
      assert.include(err.message, 'HTTP 502')
    }
  })

  it('should map fetch network rejections and redact the bot token', async () => {
    const fetch = sinon.stub().rejects(
      new Error(`connect ECONNREFUSED https://api.telegram.org/bot${TEST_BOT_TOKEN}/getMe`)
    )
    const client = new TelegramClient({ token: TEST_BOT_TOKEN, fetch })

    try {
      await client.getMe()
      assert.fail('expected error')
    } catch (err) {
      assert.instanceOf(err, TelegramApiError)
      assert.include(err.message, 'Telegram getMe request failed')
      assert.notInclude(err.message, TEST_BOT_TOKEN)
      assert.include(err.message, '***')
    }
  })

  it('should require a bot token', () => {
    assert.throws(() => new TelegramClient({}), /TELEGRAM_BOT_TOKEN/)
  })
})
