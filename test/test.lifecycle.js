'use strict'

const http = require('http')
const os = require('os')
const express = require('express')
const should = require('should')
const routes = require('../lib/routes')
const { isLoopbackCaller, requireLoopback } = require('../lib/loopback')

const originalExit = process.exit

function findNonLoopbackIPv4 () {
  const interfaces = os.networkInterfaces()
  const names = Object.keys(interfaces)
  for (let i = 0; i < names.length; i++) {
    const addresses = interfaces[names[i]] || []
    for (let j = 0; j < addresses.length; j++) {
      const address = addresses[j]
      if (address.family === 'IPv4' && address.internal === false) return address.address
    }
  }
  return null
}

function request (options, callback) {
  const req = http.request(options, function (res) {
    const chunks = []
    res.on('data', function (chunk) { chunks.push(chunk) })
    res.on('end', function () {
      callback(null, res, Buffer.concat(chunks).toString())
    })
  })
  req.on('error', callback)
  req.setTimeout(3000, function () {
    req.destroy(new Error('request timed out'))
  })
  req.end()
}

describe('lifecycle route access', function () {
  describe('isLoopbackCaller', function () {
    function caller (remoteAddress, headers) {
      return {
        socket: { remoteAddress: remoteAddress },
        headers: headers || {},
        path: '/stopServer'
      }
    }

    it('allows the exact loopback addresses used by an in-pod preStop hook', function () {
      isLoopbackCaller(caller('127.0.0.1')).should.equal(true)
      isLoopbackCaller(caller('::1')).should.equal(true)
      isLoopbackCaller(caller('::ffff:127.0.0.1')).should.equal(true)
      isLoopbackCaller(caller('::FFFF:127.0.0.1')).should.equal(true)
    })

    it('refuses the mesh sidecar address, other loopback addresses, and a missing socket', function () {
      isLoopbackCaller(caller('127.0.0.6')).should.equal(false)
      isLoopbackCaller(caller('::ffff:127.0.0.6')).should.equal(false)
      isLoopbackCaller(caller('127.0.0.2')).should.equal(false)
      isLoopbackCaller(caller('10.0.0.8')).should.equal(false)
      isLoopbackCaller(caller('')).should.equal(false)
      isLoopbackCaller({ headers: { 'x-forwarded-for': '127.0.0.1' } }).should.equal(false)
      isLoopbackCaller(caller('10.0.0.8', { 'x-forwarded-for': '127.0.0.1' })).should.equal(false)
    })
  })

  describe('requireLoopback', function () {
    it('returns 403 and does not continue when the socket is not loopback', function () {
      let statusCode
      let continued = false
      requireLoopback({
        socket: { remoteAddress: '127.0.0.6' },
        path: '/openConnections',
        headers: { 'x-forwarded-for': '127.0.0.1' }
      }, {
        sendStatus: function (code) { statusCode = code }
      }, function () { continued = true })
      statusCode.should.equal(403)
      continued.should.equal(false)
    })

    it('continues for a loopback socket', function () {
      let continued = false
      requireLoopback({
        socket: { remoteAddress: '::ffff:127.0.0.1' },
        path: '/stopServer'
      }, {
        sendStatus: function () { throw new Error('loopback caller was refused') }
      }, function () { continued = true })
      continued.should.equal(true)
    })
  })

  describe('mounted routes', function () {
    let server
    let port
    const nonLoopbackAddress = findNonLoopbackIPv4()

    before(function (done) {
      const app = express()
      app.set('__server_live__', true)
      app.set('__server_ready__', true)
      routes(app)
      server = app.listen(0, function () {
        port = server.address().port
        done()
      })
    })

    beforeEach(function () {
      global.__isInTerminatingState__ = false
      process.exit = originalExit
    })

    afterEach(function () {
      process.exit = originalExit
      global.__isInTerminatingState__ = false
    })

    after(function (done) {
      process.exit = originalExit
      global.__isInTerminatingState__ = false
      if (!server || !server.listening) return done()
      server.close(done)
    })

    function get (host, path, headers, callback) {
      request({
        host: host,
        port: port,
        path: path,
        method: 'GET',
        headers: Object.assign({ connection: 'close' }, headers || {})
      }, callback)
    }

    it('returns the open connection count to a loopback caller', function (done) {
      get('127.0.0.1', '/openConnections', null, function (err, res, body) {
        if (err) return done(err)
        res.statusCode.should.equal(200)
        body.should.equal('0')
        done()
      })
    })

    it('still honors terminate=true from loopback when X-Forwarded-For names another address', function (done) {
      get('127.0.0.1', '/openConnections?terminate=true', {
        'X-Forwarded-For': '10.1.2.3'
      }, function (err, res) {
        if (err) return done(err)
        res.statusCode.should.equal(200)
        global.__isInTerminatingState__.should.equal(true)
        done()
      })
    })

    it('keeps probes and the function route off the loopback gate', function (done) {
      get('127.0.0.1', '/livez', null, function (err, live) {
        if (err) return done(err)
        live.statusCode.should.equal(200)
        request({
          host: '127.0.0.1',
          port: port,
          path: '/function',
          method: 'POST',
          headers: { 'content-type': 'application/json' }
        }, function (postErr, fnRes) {
          if (postErr) return done(postErr)
          fnRes.statusCode.should.equal(401)
          done()
        })
      })
    })

    it('does not serve a different case or a trailing slash', function (done) {
      const paths = ['/StopServer', '/stopServer/', '/OpenConnections', '/openConnections/']
      function nextPath (index) {
        if (index === paths.length) return done()
        get('127.0.0.1', paths[index], null, function (err, res) {
          if (err) return done(err)
          res.statusCode.should.equal(404)
          should(global.__isInTerminatingState__).not.equal(true)
          nextPath(index + 1)
        })
      }
      nextPath(0)
    })

    it('refuses a non-loopback caller without terminating or exiting', function (done) {
      if (!nonLoopbackAddress) return this.skip()
      let exitCode
      process.exit = function (code) { exitCode = code }
      get(nonLoopbackAddress, '/openConnections?terminate=true', {
        'X-Forwarded-For': '127.0.0.1'
      }, function (err, openRes) {
        if (err) return done(err)
        openRes.statusCode.should.equal(403)
        should(global.__isInTerminatingState__).not.equal(true)
        get(nonLoopbackAddress, '/stopServer', null, function (stopErr, stopRes) {
          if (stopErr) return done(stopErr)
          stopRes.statusCode.should.equal(403)
          get(nonLoopbackAddress, '/livez', null, function (liveErr, liveRes) {
            if (liveErr) return done(liveErr)
            liveRes.statusCode.should.equal(200)
            setTimeout(function () {
              should(exitCode).equal(undefined)
              done()
            }, 50)
          })
        })
      })
    })

    it('shuts down for a loopback /stopServer call and exits the process', function (done) {
      const app = express()
      routes(app)
      const quiet = app.listen(0, function () {
        let exitCode
        process.exit = function (code) { exitCode = code }
        request({
          host: '127.0.0.1',
          port: quiet.address().port,
          path: '/stopServer',
          method: 'GET',
          headers: { connection: 'close' }
        }, function (err, res, body) {
          if (err) return done(err)
          res.statusCode.should.equal(200)
          body.should.equal('preparing to shut down.')
          const started = Date.now()
          const timer = setInterval(function () {
            if (exitCode !== undefined) {
              clearInterval(timer)
              exitCode.should.equal(1)
              done()
            } else if (Date.now() - started > 2000) {
              clearInterval(timer)
              done(new Error('process.exit was not called'))
            }
          }, 20)
        })
      })
    })
  })
})
