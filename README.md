# bch-message-telegram-bridge

A small Node daemon that bridges the **paid PSF BCH-message rail** to a **PSF Telegram channel**.

It is deliberately built on the **message capability** (BCH-paid, signal-tx gated), not the free chat rail:

- **Inbound (SPA → Telegram):** the bridge wallet polls its own BCH-message inbox via `bch-message-lib`'s `MsgOrchestrator` + `RestRelayClient`. Only messages with `verified: true` (a verified on-chain signal tx — the payment gate) are posted to the Telegram channel. Unverified messages are logged and skipped.
- **Outbound (Telegram → SPA):** the bot long-polls Telegram `getUpdates`. Only replies threaded on a bridge-posted message are accepted (and only from the configured channel or optional linked discussion group). The bridge sends the reply back over the paid rail with `signal: true`, protected by hourly/daily burn caps.

Every bridged inbound message cost its sender ~1,000 sats on-chain; every bridge reply costs the bridge wallet ~1,000 sats.

---

## Quick start

```bash
npm install

# Required (one of WIF or mnemonic, plus bot token + channel id):
export BRIDGE_WALLET_WIF="<bridge-wallet-wif>"
export TELEGRAM_BOT_TOKEN="<telegram-bot-token>"
export TELEGRAM_CHANNEL_ID="-100<channel-id>"

npm start
```

Tests and lint:

```bash
npm test        # mocha unit tests (fully mocked, zero network)
npm run lint    # standard
```

The daemon logs with structured prefixes: `[daemon]`, `[wallet]`, `[inbound]`, `[outbound]`, `[telegram]`, `[state]`.

Secret material (wallet WIF/mnemonic, bot token) is **never logged**. Config helpers only expose a masked view (`****` + last 4 characters).

---

## Environment variables

See `.env.example` for a copyable template. **Never commit a real `.env` or any secret material.**

| Variable | Required | Default | Description |
|---|---|---|---|
| `BRIDGE_WALLET_WIF` | one of WIF/MNEMONIC | none | Bridge wallet WIF private key. Its derived address is the bridge inbox. |
| `BRIDGE_WALLET_MNEMONIC` | one of WIF/MNEMONIC | none | Bridge wallet mnemonic (used if no WIF). |
| `BRIDGE_WALLET_INTERFACE` | no | `rest-api` | minimal-slp-wallet network interface. |
| `BRIDGE_WALLET_API_URL` | no | `https://bch.fullstack.cash` | BCH REST API used by the wallet (`restURL`). |
| `BCH_MESSAGE_SERVICE_URL` | no | `https://msg.cashstack.nl` | Base URL of the bch-message-service REST relay. |
| `TELEGRAM_BOT_TOKEN` | **YES** | none | BotFather bot token. |
| `TELEGRAM_CHANNEL_ID` | **YES** | none | Channel id the bridge posts inbound messages to. |
| `TELEGRAM_DISCUSSION_ID` | no | none | Optional linked discussion group id; replies there are accepted too. |
| `TELEGRAM_API_BASE` | no | `https://api.telegram.org` | Telegram Bot API base URL. |
| `INBOUND_POLL_MS` | no | `60000` | Inbound poll interval in ms. |
| `TELEGRAM_POLL_MS` | no | `5000` | Delay after each getUpdates cycle in ms (getUpdates long-polls for 25s). |
| `MAX_POST_CHARS` | no | `3000` | Maximum inbound Telegram post length (truncated with `…`). |
| `REPLY_HOURLY_CAP` | no | `20` | Maximum outbound replies per hour (burn cap). |
| `REPLY_DAILY_CAP` | no | `100` | Maximum outbound replies per day (burn cap). |
| `STATE_FILE` | no | `./data/bridge-state.json` | Persisted state journal path. |
| `SVC_ENV` | no | `development` | Runtime label (`prod` in production). |

Startup fails fast (exit 1) if wallet material, bot token, or channel id is missing.

---

## Behaviour

### Inbound (SPA → Telegram)

1. `orchestrator.read({ addr, since })` with the bridge wallet address and the persisted `lastInboundTs` cursor.
2. Skip unverified messages (`verified !== true`) with a log line only.
3. Dedupe on `eventId` using the persisted processed set (bounded to the last 500).
4. Format: `📧 Message from <senderAddr>:\n\n<text>`; truncate to `MAX_POST_CHARS` with `…`; append `📎 N attachment(s)` when attachments exist. Attachments are **not** downloaded or decrypted in v1 — CIDs stay in the message.
5. Post via Telegram `sendMessage` to `TELEGRAM_CHANNEL_ID`, record `message_id -> { senderAddr, eventId, ts }` in `threadMap`, and mark the event processed.

A read/post failure is caught and logged; the cycle continues and the daemon loop keeps running.

### Outbound (Telegram → SPA)

1. `getUpdates(offset, 25000)` using the persisted `tgOffset`; only `message` updates are requested.
2. Accept only messages from `TELEGRAM_CHANNEL_ID` or `TELEGRAM_DISCUSSION_ID` that have `reply_to_message.message_id` present in the persisted `threadMap`. Everything else is ignored + logged.
3. Check `REPLY_HOURLY_CAP` / `REPLY_DAILY_CAP` counters (persisted with reset timestamps so restarts don't reset spend). Cap hit → ignore silently + log.
4. Send via `orchestrator.send({ recipientAddr, text, signal: true })`; reply text is truncated to 950 UTF-8 bytes.
5. On success, post `✅ Delivered via BCH message to <senderAddr> · txid <signalTxid>` in the same thread. On failure, log only (no free feedback to trolls) and retry at most once on the next poll.

### State journal

`STATE_FILE` is a JSON file written atomically (temporary file + rename) after every mutation:

```json
{
  "processedEventIds": ["...bounded to 500..."],
  "threadMap": { "<telegram_message_id>": { "senderAddr": "bitcoincash:...", "eventId": "...", "ts": 1700000000 } },
  "counters": {
    "hourly": { "count": 0, "resetAt": 1700003600000 },
    "daily": { "count": 0, "resetAt": 1700086400000 }
  },
  "tgOffset": 0,
  "lastInboundTs": 0
}
```

---

## Ops runbook (for devops)

### 1. BotFather and Telegram setup

1. In Telegram, open **@BotFather** → `/newbot` → choose a name and username → save the bot token.
2. Add the bot to the target PSF Telegram channel as an **admin** (needs permission to post messages).
3. Determine the channel id (a negative integer such as `-1001234567890`) and set it as `TELEGRAM_CHANNEL_ID`. If the channel has a linked discussion group and replies should be accepted there, set that group id as `TELEGRAM_DISCUSSION_ID` too.
4. Set `TELEGRAM_BOT_TOKEN` and the channel/discussion ids in the deployment environment or a deployment-local `.env`. **Never commit them.**

### 2. Bridge wallet: PRIME, then FUND

The bridge wallet is configured with `BRIDGE_WALLET_WIF` **or** `BRIDGE_WALLET_MNEMONIC`. Generate it separately (e.g. any BCH wallet) and derive its cash address; the daemon logs `[wallet] bridge address: bitcoincash:...` on startup.

1. **PRIME the bridge wallet address with one small on-chain transaction** before first use.
   - Senders call `getPubKey` on the bridge address, and **an address with zero history cannot receive encrypted messages**. One small incoming tx gives the address an on-chain history and makes its public key discoverable.
   - Send a small amount (e.g. 10,000 sats) to the bridge address from another wallet and wait for 1 confirmation.
2. **FUND the bridge wallet** with ~**200,000 sats**.
   - Each outbound reply broadcasts a signal tx costing roughly ~1,000 sats (plus fee), so ~200,000 sats covers `REPLY_DAILY_CAP` signal txs for days at typical volume.
   - The bridge does **not** auto-fund. On startup it checks the wallet balance and warns when below `REPLY_DAILY_CAP × 1000` sats (default 100,000 sats). Top up when the warning appears.
3. Confirm the state directory (`./data` by default) is writable and persisted across restarts. Back up `bridge-state.json` if you care about preserving the processed set and thread map.

### 3. Run with Docker compose (PSF service pattern)

```bash
cp .env.example .env
# Edit .env: set BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC,
# TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID (and optionally others).
# Never commit .env.

docker compose build
docker compose up -d
docker compose logs -f
```

`docker-compose.yml` uses:

- `mem_limit: 512mb`, `restart: always`
- `json-file` logging, `max-size: 10m`, `max-file: 10`
- a bind mount for `./data:/home/safeuser/bch-message-telegram-bridge/data` so the state journal survives container recreation
- a read-only mount for `start-production.sh`

### 4. Run with systemd (alternative)

```ini
[Unit]
Description=bch-message-telegram-bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/bch-message-telegram-bridge
EnvironmentFile=/etc/bch-message-telegram-bridge.env
ExecStart=/usr/bin/node index.js
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=40
# run as an unprivileged user with write access to the state directory
User=bridge
Group=bridge

[Install]
WantedBy=multi-user.target
```

Keep `/etc/bch-message-telegram-bridge.env` mode `600`, owned by root (or the service user), and never commit it. A 40s stop timeout is recommended because `getUpdates` may be long-polling for up to 25s when SIGTERM arrives; the daemon finishes the in-flight cycle and exits gracefully.

### 5. Health checks / troubleshooting

- Startup logs `[telegram] authenticated as @<botname>` only after a successful `getMe` check; failure exits non-zero.
- Startup logs `[wallet] bridge address: bitcoincash:...` — verify this is the address you primed and funded.
- `[wallet] low balance` means the wallet needs funding (threshold `REPLY_DAILY_CAP × 1000` sats).
- `[inbound] poll cycle failed` is non-fatal; the loop retries at the next interval.
- `[outbound] reply cap hit (hourly|daily)` means burn caps blocked a reply; counters reset automatically.

---

## Tests

`npm test` runs the mocha unit suite with sinon mocks — **zero network calls**, no real wallet, no real Telegram API:

- **inbound:** verified message posts + records thread; unverified skipped; duplicate eventId skipped; truncation; attachment note appended; relay/read error → cycle continues; Telegram post failure continues with later messages.
- **outbound:** threaded reply sends with `signal: true` + confirmation posted; non-thread ignored; unknown thread ignored; wrong chat ignored; discussion chat accepted; hourly/daily cap blocks; send failure logged with one retry max; confirmation failure still advances offset; UTF-8 truncation to 950 bytes; getUpdates failure caught.
- **state:** persists threadMap/counters/offset/processed set; reload after restart; atomic write (tmp + rename); processed set bounded to 500; counter resets; spend survives restart.
- **telegram-client:** request shaping (POST JSON body, query params, offset/timeout math), error mapping, token redaction, injected fetch.
- **config:** defaults, custom values, invalid-value fallbacks, missing-required-var errors (wallet material, bot token, channel id), secret masking.
- **bridge-wallet:** fail-fast config errors, wallet/orchestrator wiring with injected fakes, mnemonic fallback, low-balance warning.

`npm run lint` runs `standard`.

---

## Project structure

```text
bch-message-telegram-bridge/
├── config/
│   ├── index.js                   # Config loaded from process.env
│   └── env/
│       └── common.js              # Env parsing, validation, secret masking
├── lib/
│   ├── bridge-wallet.js           # Wallet init + MsgOrchestrator wiring + balance check
│   ├── telegram-client.js         # Minimal Bot API client (injectable fetch, no SDK)
│   ├── state.js                   # Atomic JSON journal + reply burn caps
│   ├── inbound.js                 # Poll → verify → dedupe → format → post → record
│   └── outbound.js                # getUpdates → thread match → caps → send → confirm
├── index.js                       # Daemon: startup checks, two loops, graceful stop
├── test/unit/                     # Mocha + sinon tests (mocked, no network)
├── .env.example
├── .editorconfig
├── .gitignore
├── Dockerfile
├── docker-compose.yml
├── start-production.sh
├── package.json
└── README.md
```

---

## Security posture

- Wallet material and bot token live in the environment only; never logged, never written to state, never committed.
- All network I/O is behind injectable interfaces (`fetch`, orchestrator, Telegram client) so unit tests are fully mocked.
- Inbound spam defense is the paid signal-tx gate (`verified: true`); outbound spam defense is the paid-thread rule plus hourly/daily burn caps.
- No attachment content is fetched/decrypted in v1.
- No admin commands or per-user allowlist in v1.

## License

MIT — see `LICENSE.md`.
