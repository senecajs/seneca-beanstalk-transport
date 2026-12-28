/* Copyright (c) 2026 Richard Rodger and other contributors, MIT License */

'use strict'

// A small beanstalkd client with the commands that the transport uses.
// Each command takes a callback, function (err, ...results). An error reply
// from beanstalkd, such as NOT_FOUND, is an Error with that word as `code`.
//
// Events: connect, close, and error for a failed connection.
//
// https://github.com/beanstalkd/beanstalkd/blob/master/doc/protocol.txt

const EventEmitter = require('node:events')
const Net = require('node:net')

const CRLF = Buffer.from('\r\n')

// Replies that are followed by data; the last word is its length in bytes.
const WITH_DATA = { RESERVED: true, OK: true }

class Client extends EventEmitter {
  constructor (host, port) {
    super()
    this.host = host
    this.port = port
    this.stream = null
    this.buffer = Buffer.alloc(0)
    // Commands that wait for a reply. beanstalkd replies in order.
    this.waiting = []
  }

  connect () {
    this.stream = Net.createConnection(this.port, this.host)
    this.stream.on('connect', () => this.emit('connect'))
    this.stream.on('error', (err) => this.emit('error', err))
    this.stream.on('close', () => this.emit('close'))
    this.stream.on('data', (data) => {
      this.buffer = Buffer.concat([this.buffer, data])
      while (this.read_reply());
    })
  }

  end () {
    if (this.stream) this.stream.end()
  }

  use (tube, done) { this.send(['use', tube], 'USING', done) }
  watch (tube, done) { this.send(['watch', tube], 'WATCHING', done) }
  reserve (done) { this.send(['reserve'], 'RESERVED', done) }
  destroy (id, done) { this.send(['delete', id], 'DELETED', done) }

  release (id, priority, delay, done) {
    this.send(['release', id, priority, delay], 'RELEASED', done)
  }

  put (priority, delay, ttr, body, done) {
    this.send(['put', priority, delay, ttr], 'INSERTED', done, body)
  }

  stats_job (id, done) { this.stats(['stats-job', id], done) }
  stats_tube (tube, done) { this.stats(['stats-tube', tube], done) }

  // Statistics, as an object with number values where they are numbers.
  // The reply is a flat YAML map, one `name: value` on each line.
  stats (words, done) {
    this.send(words, 'OK', (err, text) => {
      if (err) return done(err)
      const stats = {}
      for (const [, name, value] of text.matchAll(/^([\w-]+): (.*)$/gm)) {
        stats[name] = /^\d+$/.test(value) ? Number(value) : value
      }
      done(null, stats)
    })
  }

  send (words, expected, done, body) {
    if (body != null) {
      body = Buffer.from(body)
      words.push(body.length)
    }
    this.waiting.push({ expected, done })
    const line = Buffer.from(words.join(' ') + '\r\n')
    this.stream.write(body ? Buffer.concat([line, body, CRLF]) : line)
  }

  // Take one complete reply from the buffer. False when there is none yet.
  read_reply () {
    const end = this.buffer.indexOf(CRLF)
    if (end < 0) return false

    const words = this.buffer.toString('utf8', 0, end).split(' ')
    let next = end + 2

    if (WITH_DATA[words[0]]) {
      const length = Number(words.pop())
      if (this.buffer.length < next + length + 2) return false
      words.push(this.buffer.toString('utf8', next, next + length))
      next += length + 2
    }

    this.buffer = this.buffer.subarray(next)

    const command = this.waiting.shift()
    if (command) {
      const [reply, ...results] = words
      if (reply === command.expected) {
        command.done(null, ...results)
      } else {
        const err = new Error('beanstalkd: ' + words.join(' '))
        err.code = reply
        command.done(err)
      }
    }

    return true
  }
}

module.exports = Client
