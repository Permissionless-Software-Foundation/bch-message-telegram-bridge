/*
  JSON journal for the bridge daemon.

  Persisted fields:
    processedEventIds  last N processed inbound event ids (bounded, default 500)
    threadMap          Telegram message_id -> { senderAddr, eventId, ts }
    counters           hourly/daily reply counters with reset timestamps
    tgOffset           next Telegram getUpdates offset
    lastInboundTs      last inbound cursor (unix seconds)

  Writes are atomic: write to a temporary file, then rename over the target.
  State is loaded on start and saved after every mutation.
*/

'use strict'

const path = require('path')
const fsPromises = require('fs').promises

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_PROCESSED = 500

function cloneCounter (counter) {
  return { count: counter.count, resetAt: counter.resetAt }
}

function defaultState (now = Date.now()) {
  return {
    processedEventIds: [],
    threadMap: {},
    counters: {
      hourly: { count: 0, resetAt: now + HOUR_MS },
      daily: { count: 0, resetAt: now + DAY_MS }
    },
    tgOffset: 0,
    lastInboundTs: 0
  }
}

function normalizeCounter (raw, fallbackResetAt) {
  if (!raw || typeof raw !== 'object') {
    return { count: 0, resetAt: fallbackResetAt }
  }
  const count = Number.isInteger(raw.count) && raw.count >= 0 ? raw.count : 0
  const resetAt = typeof raw.resetAt === 'number' && Number.isFinite(raw.resetAt)
    ? raw.resetAt
    : fallbackResetAt
  return { count, resetAt }
}

class BridgeState {
  constructor (filePath, options = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('BridgeState requires a state file path.')
    }

    this.filePath = filePath
    this.maxProcessed = Number.isInteger(options.maxProcessed) && options.maxProcessed > 0
      ? options.maxProcessed
      : DEFAULT_MAX_PROCESSED
    this.fs = options.fs || fsPromises
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.logger = options.logger || null
    this._tmpCounter = 0
    this.data = defaultState(this.now())
  }

  static async load (filePath, options = {}) {
    const state = new BridgeState(filePath, options)
    await state.loadFromDisk()
    return state
  }

  async loadFromDisk () {
    try {
      const raw = await this.fs.readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      this.data = this._normalize(parsed)
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        this.data = defaultState(this.now())
        return this
      }
      if (this.logger && typeof this.logger.warn === 'function') {
        this.logger.warn(`[state] could not load state file (${err.message}); starting fresh`)
      }
      this.data = defaultState(this.now())
    }
    return this
  }

  _normalize (parsed) {
    const fallback = defaultState(this.now())
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback
    }

    const processedEventIds = Array.isArray(parsed.processedEventIds)
      ? parsed.processedEventIds.filter(id => typeof id === 'string' && id)
      : []

    const threadMap = parsed.threadMap &&
      typeof parsed.threadMap === 'object' &&
      !Array.isArray(parsed.threadMap)
      ? Object.assign({}, parsed.threadMap)
      : {}

    const rawCounters = parsed.counters && typeof parsed.counters === 'object'
      ? parsed.counters
      : {}

    const tgOffset = Number.isInteger(parsed.tgOffset) && parsed.tgOffset >= 0
      ? parsed.tgOffset
      : 0

    const lastInboundTs = typeof parsed.lastInboundTs === 'number' &&
      Number.isFinite(parsed.lastInboundTs) &&
      parsed.lastInboundTs >= 0
      ? parsed.lastInboundTs
      : 0

    return {
      processedEventIds: processedEventIds.slice(-this.maxProcessed),
      threadMap,
      counters: {
        hourly: normalizeCounter(rawCounters.hourly, fallback.counters.hourly.resetAt),
        daily: normalizeCounter(rawCounters.daily, fallback.counters.daily.resetAt)
      },
      tgOffset,
      lastInboundTs
    }
  }

  async save () {
    const dir = path.dirname(this.filePath)
    if (this.fs.mkdir) {
      await this.fs.mkdir(dir, { recursive: true })
    }

    this._tmpCounter += 1
    const tmpFile = `${this.filePath}.${process.pid}.${this._tmpCounter}.tmp`
    const payload = JSON.stringify(this.data, null, 2)

    await this.fs.writeFile(tmpFile, payload, 'utf8')
    await this.fs.rename(tmpFile, this.filePath)
  }

  // ---- Inbound dedupe set -------------------------------------------------

  isProcessed (eventId) {
    return this.data.processedEventIds.includes(eventId)
  }

  async markProcessed (eventId) {
    if (typeof eventId !== 'string' || !eventId) return
    if (this.isProcessed(eventId)) return

    this.data.processedEventIds.push(eventId)
    if (this.data.processedEventIds.length > this.maxProcessed) {
      this.data.processedEventIds = this.data.processedEventIds.slice(-this.maxProcessed)
    }
    await this.save()
  }

  // ---- Thread map ---------------------------------------------------------

  getThread (messageId) {
    if (messageId === undefined || messageId === null) return null
    const entry = this.data.threadMap[String(messageId)]
    return entry || null
  }

  async recordThread (messageId, entry = {}) {
    if (messageId === undefined || messageId === null) {
      throw new Error('recordThread requires a Telegram message id.')
    }
    const ts = typeof entry.ts === 'number' ? entry.ts : Math.floor(this.now() / 1000)
    this.data.threadMap[String(messageId)] = {
      senderAddr: entry.senderAddr,
      eventId: entry.eventId,
      ts
    }
    await this.save()
  }

  // ---- Telegram offset / inbound cursor -----------------------------------

  get tgOffset () {
    return this.data.tgOffset
  }

  async setTgOffset (offset) {
    const parsed = Number(offset)
    if (!Number.isFinite(parsed) || parsed < 0) return
    const normalized = Math.floor(parsed)
    if (this.data.tgOffset === normalized) return
    this.data.tgOffset = normalized
    await this.save()
  }

  get lastInboundTs () {
    return this.data.lastInboundTs
  }

  async setLastInboundTs (ts) {
    const parsed = Number(ts)
    if (!Number.isFinite(parsed) || parsed < 0) return
    const normalized = Math.floor(parsed)
    if (this.data.lastInboundTs === normalized) return
    this.data.lastInboundTs = normalized
    await this.save()
  }

  // ---- Reply burn caps ----------------------------------------------------

  _normalizeCounters (now) {
    const counters = this.data.counters

    if (counters.hourly.resetAt <= now) {
      counters.hourly = { count: 0, resetAt: now + HOUR_MS }
    }
    if (counters.daily.resetAt <= now) {
      counters.daily = { count: 0, resetAt: now + DAY_MS }
    }

    return counters
  }

  getCounters (now = this.now()) {
    const counters = this._normalizeCounters(now)
    return {
      hourly: cloneCounter(counters.hourly),
      daily: cloneCounter(counters.daily)
    }
  }

  // Atomically check both caps and reserve one reply slot. Returns
  // { allowed, reason?, counters }. A successful reservation is persisted
  // immediately so a restart cannot reset spend.
  async consumeReplyBudget (options = {}) {
    const now = typeof options.now === 'number' ? options.now : this.now()
    const hourlyCap = options.hourlyCap
    const dailyCap = options.dailyCap
    const counters = this._normalizeCounters(now)

    if (typeof hourlyCap === 'number' && counters.hourly.count >= hourlyCap) {
      return { allowed: false, reason: 'hourly', counters: this.getCounters(now) }
    }
    if (typeof dailyCap === 'number' && counters.daily.count >= dailyCap) {
      return { allowed: false, reason: 'daily', counters: this.getCounters(now) }
    }

    counters.hourly.count += 1
    counters.daily.count += 1
    await this.save()

    return { allowed: true, counters: this.getCounters(now) }
  }
}

module.exports = BridgeState
module.exports.BridgeState = BridgeState
module.exports.defaultState = defaultState
module.exports.HOUR_MS = HOUR_MS
module.exports.DAY_MS = DAY_MS
module.exports.DEFAULT_MAX_PROCESSED = DEFAULT_MAX_PROCESSED
