#!/usr/bin/env node
/**
 * Stand-in for a web browser in sign-in tests: `ZB_BROWSER=tools/zerobounds-mock/fake-browser.mjs zb login`.
 * It visits the mock's approval page with ZB_FAKE_BROWSER_DECISION (approve | deny | ignore), follows the
 * redirect to the harness's loopback callback and on to the "done" page, and appends each hop to
 * ZB_FAKE_BROWSER_LOG. Only for the local mock; it never talks to a real site.
 */
import { appendFileSync } from 'node:fs'

const log = line => { if (process.env.ZB_FAKE_BROWSER_LOG) appendFileSync(process.env.ZB_FAKE_BROWSER_LOG, `${line}\n`) }
const decision = process.env.ZB_FAKE_BROWSER_DECISION ?? 'approve'
const start = new URL(process.argv[2])
log(`open ${start.origin}${start.pathname}`)
if (decision === 'ignore') process.exit(0)
start.searchParams.set('decision', decision)
let next = start.toString()
for (let hop = 0; hop < 4 && next; hop++) {
  const response = await fetch(next, { redirect: 'manual' })
  const location = response.headers.get('location')
  const shown = new URL(next)
  log(`${response.status} ${shown.origin}${shown.pathname}${shown.searchParams.has('result') ? `?result=${shown.searchParams.get('result')}` : ''}${location ? ' -> redirect' : ''}`)
  next = location ? new URL(location, next).toString() : ''
}
