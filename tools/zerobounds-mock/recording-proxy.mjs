#!/usr/bin/env node
/**
 * A recording HTTP proxy for the no-calls-home check. Every request and CONNECT
 * tunnel is appended as one JSON line to the log, with its target and whether it
 * was allowed. Only loopback targets are forwarded (the Zerobounds mock and the
 * app's own local Host); anything else is refused with 403 and recorded.
 *
 * Usage: node tools/zerobounds-mock/recording-proxy.mjs --port 8899 --log /tmp/proxy.jsonl
 * Point Chromium at it with --proxy-server=http://127.0.0.1:8899 --proxy-bypass-list='<-loopback>'
 * and Node with HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:8899 NODE_USE_ENV_PROXY=1.
 */
import { appendFileSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'

const args = process.argv.slice(2)
const flag = (name, fallback) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : fallback }
const port = Number(flag('port', '8899'))
const log = flag('log', '/tmp/zb-recording-proxy.jsonl')

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const record = (entry) => { appendFileSync(log, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`) }

const server = createServer((req, res) => {
  let target
  try { target = new URL(req.url) } catch { res.writeHead(400).end(); return }
  const allowed = LOOPBACK.has(target.hostname)
  // Paths only; query strings can carry sign-in codes.
  record({ kind: 'http', method: req.method, host: target.host, path: target.pathname, allowed })
  if (!allowed) { res.writeHead(403, { 'content-type': 'text/plain' }).end('blocked by recording proxy'); return }
  const upstream = httpRequest({ host: target.hostname.replace(/^\[|\]$/gu, ''), port: target.port || 80, method: req.method,
    path: `${target.pathname}${target.search}`, headers: req.headers }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers)
    answer.pipe(res)
  })
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
  req.pipe(upstream)
})
server.on('connect', (req, socket, head) => {
  const [host, targetPort] = (req.url ?? '').split(/:(?=\d+$)/u)
  const allowed = LOOPBACK.has(host ?? '')
  record({ kind: 'connect', host: req.url, allowed })
  if (!allowed) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
  const upstream = connect(Number(targetPort), host.replace(/^\[|\]$/gu, ''), () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => { socket.destroy() })
  socket.on('error', () => { upstream.destroy() })
})
server.listen(port, '127.0.0.1', () => { console.log(`recording proxy on http://127.0.0.1:${server.address().port} -> ${log}`) })
