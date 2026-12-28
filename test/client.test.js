/* Copyright (c) 2026 Richard Rodger and other contributors, MIT License */
'use strict'

// The beanstalkd client against a local server that sends set replies, so
// these tests need no beanstalkd.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const net = require('node:net')

const Client = require('../lib/client')

async function connect (t) {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const client = new Client('127.0.0.1', server.address().port)
  const accepted = once(server, 'connection')
  client.connect()
  await once(client, 'connect')
  const [peer] = await accepted
  t.after(() => { client.end(); peer.end(); server.close() })
  return { client, peer }
}

// Run one command, and resolve to the arguments of its callback.
const run = (client, name, ...args) =>
  new Promise((resolve) => client[name](...args, (...out) => resolve(out)))

describe('client', function () {
  it('commands', async function (t) {
    const { client, peer } = await connect(t)
    const sent = async () => String((await once(peer, 'data'))[0])
    const cases = [
      ['use', ['a'], 'use a\r\n', 'USING a\r\n', ['a']],
      ['watch', ['a'], 'watch a\r\n', 'WATCHING 2\r\n', ['2']],
      ['put', [1, 2, 3, 'zoë'], 'put 1 2 3 4\r\nzoë\r\n', 'INSERTED 7\r\n', ['7']],
      ['reserve', [], 'reserve\r\n', 'RESERVED 7 4\r\nzoë\r\n', ['7', 'zoë']],
      ['release', ['7', 1, 2], 'release 7 1 2\r\n', 'RELEASED\r\n', []],
      ['destroy', ['7'], 'delete 7\r\n', 'DELETED\r\n', []],
      ['stats_job', ['7'], 'stats-job 7\r\n', 'OK 29\r\n---\nid: 7\ntube: a\nreleases: 3\r\n',
        [{ id: 7, tube: 'a', releases: 3 }]],
      ['stats_tube', ['a'], 'stats-tube a\r\n', 'OK 12\r\n---\nname: a\n\r\n', [{ name: 'a' }]],
    ]
    for (const [name, args, command, reply, results] of cases) {
      const command_sent = sent()
      const replied = run(client, name, ...args)
      assert.equal(await command_sent, command)
      peer.write(reply)
      assert.deepEqual(await replied, [null, ...results], name)
    }
  })

  it('split-replies', async function (t) {
    const { client, peer } = await connect(t)
    // Data that contains a line end, and a second reply behind it.
    const replies = Buffer.from('RESERVED 1 7\r\nzoë\r\nx\r\nDELETED\r\n')
    const all = Promise.all([run(client, 'reserve'), run(client, 'destroy', '1')])
    for (const byte of replies) {
      peer.write(Buffer.from([byte]))
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.deepEqual(await all, [[null, '1', 'zoë\r\nx'], [null]])
  })

  it('joined-replies', async function (t) {
    const { client, peer } = await connect(t)
    const all = Promise.all([
      run(client, 'reserve'), run(client, 'destroy', '1'), run(client, 'reserve'),
    ])
    peer.write('RESERVED 1 0\r\n\r\nDELETED\r\nRESERVED 2 1\r\nx\r\n')
    assert.deepEqual(await all, [[null, '1', ''], [null], [null, '2', 'x']])
  })

  it('error-replies', async function (t) {
    const { client, peer } = await connect(t)
    const all = Promise.all([run(client, 'destroy', '1'), run(client, 'stats_job', '1')])
    peer.write('NOT_FOUND\r\nEXPECTED_CRLF x\r\n')
    const [[one], [two]] = await all
    assert.equal(one.code, 'NOT_FOUND')
    assert.equal(one.message, 'beanstalkd: NOT_FOUND')
    assert.equal(two.code, 'EXPECTED_CRLF')
    assert.equal(two.message, 'beanstalkd: EXPECTED_CRLF x')
  })
})
