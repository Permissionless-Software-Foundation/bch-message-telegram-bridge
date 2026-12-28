#!/bin/bash

# Production start script for bch-message-telegram-bridge (PSF service pattern).
#
# No keys, wallets, mnemonics, or bot tokens are configured here. Provide the
# required values (BRIDGE_WALLET_WIF or BRIDGE_WALLET_MNEMONIC,
# TELEGRAM_BOT_TOKEN, TELEGRAM_CHANNEL_ID) via the deployment environment or a
# deployment-local .env file that is never committed.

export BRIDGE_WALLET_INTERFACE="${BRIDGE_WALLET_INTERFACE:-rest-api}"
export BRIDGE_WALLET_API_URL="${BRIDGE_WALLET_API_URL:-https://bch.fullstack.cash}"
export BCH_MESSAGE_SERVICE_URL="${BCH_MESSAGE_SERVICE_URL:-https://msg.cashstack.nl}"

export TELEGRAM_API_BASE="${TELEGRAM_API_BASE:-https://api.telegram.org}"
# export TELEGRAM_DISCUSSION_ID="-100..."  # optional linked discussion group

export INBOUND_POLL_MS="${INBOUND_POLL_MS:-60000}"
export TELEGRAM_POLL_MS="${TELEGRAM_POLL_MS:-5000}"
export MAX_POST_CHARS="${MAX_POST_CHARS:-3000}"
export REPLY_HOURLY_CAP="${REPLY_HOURLY_CAP:-20}"
export REPLY_DAILY_CAP="${REPLY_DAILY_CAP:-100}"
export STATE_FILE="${STATE_FILE:-./data/bridge-state.json}"

export SVC_ENV="${SVC_ENV:-prod}"

exec npm start
