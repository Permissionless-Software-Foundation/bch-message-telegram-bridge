# bch-message-telegram-bridge — Build Spec (v1)

Bridge daemon connecting the **paid PSF BCH-message rail** to the **PSF Telegram channel**.

Design intent (Chris 2026-12-28): use the **message capability** (BCH-paid, signal tx gated),
**not** the free chat rail — chat is free and would be a spam/attack vector. Every bridged
inbound message cost its sender ~1,000 sats on-chain; every bridge reply costs the bridge
wallet ~1,000 sats. Devops runs and manages the deployed service.

## Direction 1 — SPA → Telegram (inbound)

1. Bridge wallet polls `MsgOrchestrator.read({ addr, since })` for its own BCH address.
   Relay transport = `RestRelayClient` pointed at the message service (`BCH_MESSAGE_SERVICE_URL`).
2. Process **only messages with `verified: true`** (a verified on-chain signal tx — the
   payment gate). Skip unverified ones silently (log-only).
3. Sender identity = `message.sender` from the signal record (comes from the chain, not a
   spoofable payload field). Use it for the reply map and display.
4. Post to the Telegram channel via Bot API `sendMessage`:
   `📧 Message from <senderAddr>:\n\n<text>` — truncate to `MAX_POST_CHARS` (default 3000)
   with `…` ellipsis. If attachments exist, append `📎 N attachment(s)` (v1 does not fetch or
   decrypt attachments; CIDs stay in the message).
5. Record the posted Telegram message_id → `{ senderAddr, eventId, ts }` in the thread map
   (persisted). Dedupe on `eventId` (processed set, bounded to last 500).

## Direction 2 — Telegram → SPA (outbound)

1. Bot API `getUpdates` long-poll loop (25s timeout, `offset` tracked in state).
2. Accept **only messages that are replies threaded on a bridge-posted message**
   (`reply_to_message.message_id` present in the thread map). Chat must match
   `TELEGRAM_CHANNEL_ID` or `TELEGRAM_DISCUSSION_ID` (optional, for linked discussion groups).
   Everything else: ignore + log.
3. Reply path: `MsgOrchestrator.send({ recipientAddr: senderAddr, text, signal: true })`.
   Text = the Telegram reply text truncated to 950 bytes (lib limit ~1000; stay safe).
4. On success: post a short confirmation reply in the same thread:
   `✅ Delivered via BCH message to <senderAddr> · txid <signalTxid>`.
   On failure: log-only (no free feedback to trolls), retry next poll at most once.
5. **Burn caps** (protect the bridge wallet): `REPLY_HOURLY_CAP` (default 20),
   `REPLY_DAILY_CAP` (default 100). When a cap is hit, ignore silently + log. Counters reset
   hourly/daily (persisted so restarts don't reset spend).

## Components

- `config/env/common.js` + `config/index.js` — env config (pattern: bch-message-service).
  - `BRIDGE_WALLET_WIF` **or** `BRIDGE_WALLET_MNEMONIC` (never logged; env only)
  - `BRIDGE_WALLET_INTERFACE` (default `rest-api`), `BRIDGE_WALLET_API_URL` (default `https://bch.fullstack.cash`)
  - `BCH_MESSAGE_SERVICE_URL` (default `https://msg.cashstack.nl`)
  - `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_ID`, `TELEGRAM_DISCUSSION_ID` (optional),
    `TELEGRAM_API_BASE` (default `https://api.telegram.org`)
  - `INBOUND_POLL_MS` (default 60000), `TELEGRAM_POLL_MS` (default 5000, getUpdates long-poll timeout 25000)
  - `MAX_POST_CHARS` (3000), `REPLY_HOURLY_CAP` (20), `REPLY_DAILY_CAP` (100)
  - `STATE_FILE` (default `./data/bridge-state.json`)
- `lib/bridge-wallet.js` — wallet init (`new BchWallet(wif|mnemonic, { interface, apiURL })`,
  await `walletInfoPromise`) + `MsgOrchestrator` wiring. Fail fast (exit) on missing wallet
  material or missing Telegram token/channel.
- `lib/telegram-client.js` — minimal Bot API client over HTTPS (no SDK): `sendMessage`,
  `getUpdates(offset, timeoutMs)`, `getMe()` startup check. Global `fetch` injectable for tests.
- `lib/state.js` — JSON journal with atomic write (tmp + rename): processedEventIds (bounded),
  threadMap, counters (hourly/daily), tgOffset. Load-on-start, save after every mutation.
- `lib/inbound.js` — poll cycle: read → filter verified → dedupe → format → post → record.
  One cycle never crashes the loop (catch + log + continue).
- `lib/outbound.js` — getUpdates cycle: thread-match → caps → send → confirm.
- `index.js` — daemon: startup checks (getMe, wallet address), two interval loops, SIGTERM
  graceful stop. Structured logs with `[inbound]` `[outbound]` `[telegram]` `[wallet]` prefixes.
- Ops parity with bch-message-service: `package.json` (mocha + standard), `test/unit/`,
  `Dockerfile`, `docker-compose.yml` (mem_limit 512mb, restart always, json-file logging),
  `.env.example`, README with a devops runbook (BotFather setup, wallet funding, env table,
  systemd/compose notes).

## Tests (mocha + sinon, mocks — no network)

- inbound: verified message posts + records thread; unverified skipped; duplicate eventId
  skipped; truncation; attachment note appended; relay/read error → cycle continues.
- outbound: threaded reply sends with signal:true + confirmation posted; non-thread ignored;
  unknown thread ignored; hourly cap blocks (state counter); send failure → logged, no crash.
- state: persists threadMap/counters/offset/processed set; reload after restart; atomic write.
- telegram-client: request shaping (query params, offset math), error mapping, injected fetch.
- config: defaults + missing-required-var errors (wallet material, bot token, channel id).

`npm test` must pass, `standard` lint clean, before commit.

## Explicit non-goals (v1)

- No attachment content bridging (CIDs noted only).
- No admin command interface (/stats etc. later).
- No per-user allowlist (caps + paid-thread rule are the spam defense).
- Bridge does NOT auto-fund; wallet balance check on startup, warn below `REPLY_DAILY_CAP × 1000` sats.
