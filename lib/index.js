/* Copyright (c) 2014-2015 Richard Rodger, MIT License */

'use strict'

var nid = require('nid')

var Client = require('./client')

// A reply for another client is offered this many times for each client of
// the tube. After that the other client is taken to be gone, and the reply
// waits before each new attempt, at most for MAX_PAUSE seconds.
var OFFERS = 10
var MAX_PAUSE = 60

module.exports = function (options) {
  var seneca = this
  var plugin = 'beanstalk-transport'

  var so = seneca.options()

  options = seneca.util.deep(
    {
      beanstalk: {
        timeout: so.timeout ? so.timeout - 555 : 22222,
        type: 'beanstalk',
        alivetime: 111,
        priority: 100,
        delay: 0,
        port: 11300,
        host: 'localhost'
      }
    },
    so.transport,
    options)

  // Seneca 4 has no network transport built in: load the @seneca/transport
  // plugin before this one. (Seneca 4 core exports a smaller
  // transport/utils without listen_topics and make_client.)
  var tu = seneca.export('transport/utils')
  if (!tu || !tu.listen_topics || !tu.make_client) {
    throw new Error(
      'beanstalk-transport: transport/utils not found; ' +
      'call seneca.use(\'@seneca/transport\') before this plugin')
  }

  var close_pattern = 'sys:seneca,cmd:close'

  seneca.add({role: 'transport', hook: 'listen', type: 'beanstalk'},
    hook_listen_beanstalk)

  seneca.add({role: 'transport', hook: 'client', type: 'beanstalk'},
    hook_client_beanstalk)

  // Legacy patterns
  seneca.add({role: 'transport', hook: 'listen', type: 'queue'}, hook_listen_beanstalk)
  seneca.add({role: 'transport', hook: 'client', type: 'queue'}, hook_client_beanstalk)

  function make_error_handler (type, tag, instance) {
    return function (note, err) {
      if (instance.closed$) {
        seneca.log.error(type, tag, note, err, 'CLOSED')
      } else {
        seneca.die(err, 'beanstalk', {type: type, tag: tag, note: note})
      }
    }
  }

  function hook_listen_beanstalk (args, done) {
    var seneca = this
    var type = args.type
    var listen_options = seneca.util.clean(Object.assign({}, options[type], args))

    tu.listen_topics(seneca, args, listen_options, function (topic) {
      var beanstalk_out = make_connection(listen_options, 'listen-out')
      var out_err = make_error_handler(type, 'listen-out', beanstalk_out)

      beanstalk_out
        .on('connect', function () {
          beanstalk_out.use(topic + '_res', function (err, numwatched) {
            if (err) return out_err('use', err)

            seneca.log.info('listen', 'connect', 'out', topic,
              listen_options, seneca)
          })
        })

      open_connection(seneca, beanstalk_out, 'listen', 'out',
        topic, listen_options, out_err)

      var beanstalk_in = make_connection(listen_options, 'listen-in')
      var in_err = make_error_handler(type, 'listen-in', beanstalk_in)

      beanstalk_in
        .on('connect', function () {
          var acttopic = topic + '_act'

          beanstalk_in.watch(acttopic, function (err, numwatched) {
            if (err) return in_err('watch/' + acttopic, err)

            function do_reserve () {
              if (beanstalk_in.closed$) return

              beanstalk_in.reserve(function (err, jobid, payload) {
                if (err) return in_err('reserve/' + jobid, err)

                // Every job is deleted, also when there is nothing to reply.
                // beanstalkd gives a job that is kept to another listener.
                function finish () {
                  beanstalk_in.destroy(jobid, function (err) {
                    if (err) return in_err('destroy/' + jobid, err)

                    process.nextTick(do_reserve)
                  })
                }

                var data = tu.parseJSON(seneca, 'listen-' + type, payload)
                if (data) {
                  tu.handle_request(seneca, data, listen_options, function (out) {
                    if (out == null) return finish()

                    var outstr = tu.stringifyJSON(seneca, 'listen-' + type, out)

                    beanstalk_out.put(
                      listen_options.priority,
                      listen_options.delay,
                      listen_options.alivetime,
                      outstr,
                      function (err, outjobid) {
                        if (err) return out_err('put', err)

                        finish()
                      })
                  })
                } else {
                  finish()
                }
              })
            }
            do_reserve()
          })
        })

      open_connection(seneca, beanstalk_in, 'listen', 'in',
        topic, listen_options, in_err)
    })

    done()
  }

  function hook_client_beanstalk (args, clientdone) {
    var seneca = this
    var type = args.type
    var client_options = seneca.util.clean(Object.assign({}, options[type], args))

    tu.make_client(make_send, client_options, clientdone)

    function make_send (spec, topic, send_done) {
      var beanstalk_in = make_connection(client_options, 'client-in')
      var in_err = make_error_handler(type, 'client-in', beanstalk_in, in_err)

      beanstalk_in
        .on('connect', function () {
          var restopic = topic + '_res'

          beanstalk_in.watch(restopic, function (err, numwatched) {
            if (err) return in_err('watch/' + restopic, err)

            function do_reserve () {
              if (beanstalk_in.closed$) return

              beanstalk_in.reserve(function (err, jobid, payload) {
                if (err) return in_err('reserve/' + jobid, err)

                var data = tu.parseJSON(seneca, 'client-' + type, payload)
                var matched = data &&
                  tu.handle_response(seneca, data, client_options)

                // Only a reply (kind `res`) can be for another client.
                if (data && !matched && data.kind === 'res') {
                  return give_back(jobid)
                }

                beanstalk_in.destroy(jobid, function (err) {
                  if (err) return in_err('destroy/' + jobid, err)

                  process.nextTick(do_reserve)
                })
              })
            }

            // The reply is for another client, which may no longer exist.
            // beanstalkd offers the oldest job first, so a reply that is
            // always released at once blocks every later one.
            function give_back (jobid) {
              beanstalk_in.stats_job(jobid, function (err, job) {
                if (err) return in_err('stats/' + jobid, err)

                if (job.releases < OFFERS) return release(jobid, 0)

                beanstalk_in.stats_tube(restopic, function (err, tube) {
                  if (err) return in_err('stats/' + restopic, err)

                  var extra = job.releases - OFFERS * tube['current-watching']
                  release(jobid, Math.min(Math.max(extra + 1, 0), MAX_PAUSE))
                })
              })
            }

            function release (jobid, pause) {
              beanstalk_in.release(
                jobid,
                client_options.priority,
                Math.max(client_options.delay, pause),
                function (err) {
                  if (err) return in_err('release/' + jobid, err)

                  process.nextTick(do_reserve)
                })
            }

            do_reserve()
          })
        })

      open_connection(seneca, beanstalk_in, 'client', 'in',
        topic, client_options, in_err)

      var client

      var beanstalk_out = make_connection(client_options, 'client-out')
      var out_err = make_error_handler(type, 'client-out', beanstalk_in)

      beanstalk_out
        .on('connect', function () {
          var acttopic = topic + '_act'

          beanstalk_out.use(acttopic, function (err, numwatched) {
            if (err) return out_err('use/' + acttopic, err)

            var firsttime = !client

            // Seneca 4 passes the message meta data (id, pattern, sync) as
            // a separate argument; prepare_request needs it to correlate
            // the reply with its callback.
            client = function (args, done, meta) {
              var outmsg = tu.prepare_request(this, args, done, meta)
              var outstr = tu.stringifyJSON(seneca, 'client-beanstalk', outmsg)

              try {
                beanstalk_out.put(
                  client_options.priority,
                  client_options.delay,
                  client_options.alivetime,
                  outstr,
                  function (err, outjobid) {
                    if (err) return out_err('put/' + outjobid, err)
                  })
              } catch (e) {
                if (e) return out_err('put', e)
              }
            }
            client.id$ = nid()

            if (firsttime) {
              send_done(null, function (args, done, meta) {
                client.call(this, args, done, meta)
              })
            }
          })
        })

      open_connection(seneca, beanstalk_out, 'client', 'out',
        topic, client_options, out_err)
    }
  }

  function make_connection (opts, note) {
    var client = new Client(opts.host, opts.port)
    client.id$ = nid()
    client.note$ = note
    return client
  }

  function open_connection (seneca, instance, position, direction,
    topic, opts, errhandler) {
    instance
      .on('error', function (err) {
        errhandler && errhandler('connect', err)
      })
      .on('close', function () {
        seneca.log.error(position, 'close', direction, topic,
          opts, seneca)
      })
      .connect()

    seneca.add(close_pattern, function (close_args, done) {
      var closer = this

      instance.closed$ = true
      instance.end()
      closer.prior(close_args, done)
    })
  }

  return {
    name: plugin
  }
}
