/*
  Service configuration.

  Values come from environment variables (see .env.example). The daemon holds
  the bridge wallet and Telegram bot token in memory only; they are never
  logged and never written to disk.
*/

'use strict'

const common = require('./env/common.js')

const config = common.readEnvConfig(process.env)

module.exports = config
