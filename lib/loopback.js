'use strict'

const { makeLogger } = require('./logger')

const logger = makeLogger()
const IPV4_MAPPED_PREFIX = '::ffff:'
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1'])

// Socket peer address only. req.ip and X-Forwarded-For are caller-controlled.
function isLoopbackCaller (req) {
  const remoteAddress = req && req.socket && req.socket.remoteAddress
  if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) return false
  const normalized = remoteAddress.toLowerCase().startsWith(IPV4_MAPPED_PREFIX)
    ? remoteAddress.slice(IPV4_MAPPED_PREFIX.length)
    : remoteAddress
  return LOOPBACK_ADDRESSES.has(normalized)
}

function requireLoopback (req, res, next) {
  if (isLoopbackCaller(req)) return next()
  const path = (req && req.path) || 'unknown'
  logger.warn(`logName=lifecycleRouteRefused, path=${path}, reason=nonLoopbackCaller`)
  return res.sendStatus(403)
}

module.exports = {
  isLoopbackCaller,
  requireLoopback
}
