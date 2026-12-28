/* Copyright (c) 2014-2026 Richard Rodger and other contributors, MIT License */
'use strict'

// The scenarios below were provided by seneca-transport-test@0.1.3, which
// depends on Seneca 3 only APIs (seneca.good). They are inlined here with the
// same test names and assertions.

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const net = require('node:net')

const Seneca = require('seneca')

// Defaults match docker-compose.yml.
const HOST = process.env.SENECA_TEST_BEANSTALK_HOST || '127.0.0.1'
const PORT = parseInt(process.env.SENECA_TEST_BEANSTALK_PORT || '11400', 10)

// As with every Seneca transport, listen() and client() fill in the core
// default host and port (10101) when none is given, so pass them explicitly.

const fafmap = {}

function foo_plugin () {
  this.add('foo:1', function (msg, reply) { reply(null, { dee: '1-' + msg.bar }) })
  this.add('nores:1', function (msg, reply) { reply() })
  this.add('faf:1', function (msg, reply) { fafmap[msg.k] = msg.v; reply() })
  this.add('role:a,cmd:1', function (msg, reply) { reply({ out: 'a1-' + msg.bar }) })
  this.add('role:b,cmd:2', function (msg, reply) { reply({ out: 'b2-' + msg.bar }) })
  this.add('slow:1', function (msg, reply) {
    // Later messages reply sooner, so that replies overtake each other.
    setTimeout(function () { reply({ out: 'slow-' + msg.i }) }, 100 - 10 * msg.i)
  })
  this.add('fail:1', function (msg, reply) {
    const err = new Error('fail-' + msg.bar)
    err.code = 'foo_failed'
    reply(err)
  })
}

function make_seneca () {
  return Seneca({ log: 'silent' })
    .test()
    .quiet()
    .use('@seneca/transport')
    .use(require('..'))
}

function foo_service (seneca) {
  return seneca
    .use(foo_plugin)
    .listen({ type: 'beanstalk', host: HOST, port: PORT, pin: { role: 'a', cmd: '*' } })
    .listen({ type: 'beanstalk', host: HOST, port: PORT })
    .listen({ type: 'beanstalk', host: HOST, port: PORT, pin: { role: 'b', cmd: '*' } })
}

function close_all (client, service, fin) {
  client.close(function (err) {
    if (err) return fin(err)
    service.close(fin)
  })
}

const ready = (seneca) => new Promise((resolve) => seneca.ready(resolve))
const close = (seneca) => new Promise((resolve) => seneca.close(resolve))
const act = (seneca, msg) => new Promise((resolve, reject) =>
  seneca.act(msg, (err, out) => err ? reject(err) : resolve(out)))

// Send commands to beanstalkd without the plugin, and return its replies.
function beanstalkd (text) {
  return new Promise((resolve, reject) => {
    let replies = ''
    const stream = net.connect(PORT, HOST)
    stream.on('error', reject)
    stream.on('data', (data) => { replies += data })
    stream.on('close', () => resolve(replies))
    stream.end(text)
  })
}

async function put (tube, body) {
  const length = Buffer.byteLength(body)
  const replies = await beanstalkd(
    `use ${tube}\r\nput 100 0 111 ${length}\r\n${body}\r\n`)
  assert.match(replies, /INSERTED/)
}

async function count_jobs (tube) {
  const replies = await beanstalkd(`stats-tube ${tube}\r\n`)
  return [...replies.matchAll(/current-jobs-(?:ready|reserved|delayed): (\d+)/g)]
    .reduce((sum, match) => sum + Number(match[1]), 0)
}

describe('beanstalk-transport', function () {
  it('happy-any', function (t, fin) {
    const service = foo_service(make_seneca())
    service.ready(function () {
      const client = make_seneca().client({ type: 'beanstalk', host: HOST, port: PORT })
      client.ready(function () {
        const done = (err) => err ? fin(err) : close_all(client, service, fin)
        client.act('foo:1,bar:A', function (err, out) {
          if (err) return done(err)
          assert.equal('{"dee":"1-A"}', JSON.stringify(out))
          client.act('foo:1,bar:AA', function (err, out) {
            if (err) return done(err)
            assert.equal('{"dee":"1-AA"}', JSON.stringify(out))
            client.act('nores:1', function (err, out) {
              if (err) return done(err)
              assert.equal(null, out)

              // fire-and-forget
              const k = '' + Math.random()
              const v = '' + Math.random()
              client.act('faf:1', { k: k, v: v })
              setTimeout(function () {
                try {
                  assert.equal(v, fafmap[k])
                } catch (e) { return done(e) }
                done()
              }, 222)
            })
          })
        })
      })
    })
  })

  it('happy-pin', function (t, fin) {
    const service = foo_service(make_seneca())
    service.ready(function () {
      const client = make_seneca()
        .client({ type: 'beanstalk', host: HOST, port: PORT, pin: { role: 'a', cmd: '*' } })
        .client({ type: 'beanstalk', host: HOST, port: PORT, pin: { role: 'b', cmd: '*' } })
      client.ready(function () {
        const done = (err) => err ? fin(err) : close_all(client, service, fin)
        client.act('role:a,cmd:1,bar:B', function (err, out) {
          if (err) return done(err)
          assert.equal('{"out":"a1-B"}', JSON.stringify(out))
          client.act('role:b,cmd:2,bar:BB', function (err, out) {
            if (err) return done(err)
            assert.equal('{"out":"b2-BB"}', JSON.stringify(out))
            done()
          })
        })
      })
    })
  })

  // Several acts in flight at once: each reply must reach its own callback.
  // On Seneca 4 this needs the meta argument of the client's send function.
  it('concurrent', { timeout: 11111 }, function (t, fin) {
    const service = foo_service(make_seneca())
    service.ready(function () {
      const client = make_seneca().client({ type: 'beanstalk', host: HOST, port: PORT })
      client.ready(function () {
        const done = (err) => err ? fin(err) : close_all(client, service, fin)
        const n = 5
        const outs = []
        let count = 0
        for (let i = 0; i < n; i++) {
          client.act('slow:1', { i: i }, function (err, out) {
            if (err) return done(err)
            outs[i] = out && out.out
            if (n === ++count) {
              try {
                assert.deepEqual(outs, ['slow-0', 'slow-1', 'slow-2', 'slow-3', 'slow-4'])
              } catch (e) { return done(e) }
              done()
            }
          })
        }
      })
    })
  })

  it('remote-error', { timeout: 11111 }, function (t, fin) {
    const service = foo_service(make_seneca())
    service.ready(function () {
      const client = make_seneca().client({ type: 'beanstalk', host: HOST, port: PORT })
      client.ready(function () {
        const done = (err) => err ? fin(err) : close_all(client, service, fin)
        client.act('fail:1,bar:C', function (err, out) {
          try {
            assert.ok(err, 'expected an error')
            assert.equal(err.code, 'foo_failed')
            assert.match(err.message, /fail-C/)
          } catch (e) { return done(e) }

          // The service keeps answering after the error.
          client.act('foo:1,bar:D', function (err, out) {
            if (err) return done(err)
            assert.equal('{"dee":"1-D"}', JSON.stringify(out))
            done()
          })
        })
      })
    })
  })

  it('unreadable-jobs', { timeout: 11111 }, async function () {
    // The pin gives this test tubes of its own.
    const opts = { type: 'beanstalk', host: HOST, port: PORT, pin: 'unreadable:1' }
    const topic = 'seneca_unreadable_1_'
    const service = make_seneca()
      .add('unreadable:1', (msg, reply) => reply({ x: msg.x }))
      .listen(opts)
    await ready(service)

    await put(topic + '_act', '{not json')
    await put(topic + '_act', 'null')
    await put(topic + '_act', '{}')

    const client = make_seneca().client(opts)
    await ready(client)
    assert.deepEqual(await act(client, 'unreadable:1,x:2'), { x: 2 })
    assert.deepEqual(await act(client, 'unreadable:1,x:3'), { x: 3 })

    assert.equal(await count_jobs(topic + '_act'), 0)
    assert.equal(await count_jobs(topic + '_res'), 0)

    await close(client)
    await close(service)
  })

  it('client-gone', { timeout: 22222 }, async function () {
    const opts = { type: 'beanstalk', host: HOST, port: PORT, pin: 'gone:1' }
    const service = make_seneca()
      .add('gone:1', (msg, reply) => setTimeout(reply, msg.wait, { x: msg.x }))
      .listen(opts)
    await ready(service)

    // These clients close before their replies arrive.
    for (let i = 0; i < 3; i++) {
      const gone = make_seneca().client(opts)
      await ready(gone)
      gone.act('gone:1', { wait: 200, x: 'gone' })
      await new Promise((resolve) => setTimeout(resolve, 50))
      await close(gone)
    }
    while (await count_jobs('seneca_gone_1__res') < 3) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const first = make_seneca().client(opts)
    const second = make_seneca().client(opts)
    await ready(first)
    await ready(second)
    for (let x = 0; x < 5; x++) {
      const outs = await Promise.all([
        act(first, { gone: 1, wait: 0, x: 'first' + x }),
        act(second, { gone: 1, wait: 0, x: 'second' + x }),
      ])
      assert.deepEqual(outs, [{ x: 'first' + x }, { x: 'second' + x }])
    }

    await close(first)
    await close(second)
    await close(service)
    await beanstalkd('watch seneca_gone_1__res\r\n' +
      'reserve-with-timeout 0\r\n'.repeat(3))
  })

  it('refused', { timeout: 11111 }, function () {
    const script = `
      require('seneca')()
        .use('@seneca/transport')
        .use(require(${JSON.stringify(require.resolve('..'))}))
        .listen({ type: 'beanstalk', host: '127.0.0.1', port: 1 })`
    const run = spawnSync(process.execPath, ['-e', script], {
      cwd: __dirname, encoding: 'utf8', timeout: 9999,
    })
    assert.equal(run.status, 1)
    assert.match(run.stdout + run.stderr, /connect ECONNREFUSED 127.0.0.1:1/)
  })
})
