import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AnnouncementsService, announcementLine, cleanServerText, parseAnnouncements, safeLink } from '../src/index.ts'

describe('site announcements', () => {
  it('keeps at most one warning and one info, warning first, and drops malformed entries', () => {
    const parsed = parseAnnouncements({
      object: 'list',
      data: [
        { id: 2, tone: 'info', message: 'New model', link: null },
        { id: 1, tone: 'warning', message: 'Maintenance', link: { url: 'https://status.example.org/x', label: 'Status' } },
        { id: 3, tone: 'warning', message: 'Second warning', link: null },
        { id: 4, tone: 'danger', message: 'Unknown tone', link: null },
        { id: 'x', tone: 'info', message: 'Bad id', link: null },
        { id: 5, tone: 'info', message: '   ', link: null },
        null,
      ],
    })
    expect(parsed).toEqual([
      { id: 1, tone: 'warning', message: 'Maintenance', link: { url: 'https://status.example.org/x', label: 'Status' } },
      { id: 2, tone: 'info', message: 'New model', link: null },
    ])
    expect(parseAnnouncements({ data: 'nope' })).toEqual([])
    expect(parseAnnouncements(null)).toEqual([])
  })

  it.each([
    ['javascript:alert(1)', null],
    ['http://status.example.org/', null],
    ['data:text/html,hi', null],
    ['file:///etc/passwd', null],
    ['vbscript:x', null],
    ['https://user:pw@example.org/', null],
    ['//example.org/', null],
    [' https://status.example.org/a?b=1 ', 'https://status.example.org/a?b=1'],
  ])('opens only https links: %s', (url, expected) => {
    expect(safeLink(url)).toBe(expected)
  })

  it('labels a link with its host when the server gives no label, and drops unsafe links', () => {
    const [withHost, unsafe] = parseAnnouncements({ data: [
      { id: 1, tone: 'warning', message: 'A', link: { url: 'https://status.example.org/', label: '' } },
      { id: 2, tone: 'info', message: 'B', link: { url: 'javascript:alert(1)', label: 'Click' } },
    ] })
    expect(withHost?.link).toEqual({ url: 'https://status.example.org/', label: 'status.example.org' })
    expect(unsafe?.link).toBeNull()
  })

  it('strips control characters and terminal escapes and caps the length', () => {
    expect(cleanServerText('Down\u001b[31m now\u001b]0;title\u0007 \u009b2J\r\nback ‮evil\u0000', 240)).toBe('Down now back evil')
    expect(cleanServerText('x'.repeat(300), 240)).toHaveLength(240)
    const [entry] = parseAnnouncements({ data: [{ id: 9, tone: 'warning', message: 'Hi\u001b[2J there', link: { url: 'https://a.example/', label: 'S\u0007tatus' } }] })
    expect(entry).toMatchObject({ message: 'Hi there', link: { label: 'Status' } })
    expect(announcementLine(entry!)).toBe('zb: ⚠ Hi there (https://a.example/)')
  })
})

describe('AnnouncementsService', () => {
  let server: Server | undefined
  let ctx: Context | undefined
  afterEach(async () => {
    await ctx?.fiber.dispose()
    ctx = undefined
    await new Promise<void>((resolve) => { if (server) server.close(() => { resolve() }); else resolve() })
    server = undefined
    vi.restoreAllMocks()
  })

  it('reads anonymously, prints a live warning once, and keeps the last list when a read fails', async () => {
    const seen: { auth: boolean; path: string }[] = []
    let body = JSON.stringify({ object: 'list', data: [
      { id: 1, tone: 'warning', message: 'Maintenance\u001b[0m tonight', link: null },
      { id: 2, tone: 'info', message: 'News', link: null },
    ] })
    let fail = false
    server = createServer((req, res) => {
      seen.push({ auth: req.headers.authorization !== undefined || req.headers['api-key'] !== undefined, path: req.url ?? '' })
      if (fail) { res.writeHead(500).end(); return }
      res.writeHead(200, { 'content-type': 'application/json' }).end(body)
    })
    await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve) })
    const port = (server.address() as { port: number }).port
    const writes: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { writes.push(String(chunk)); return true })
    ctx = new Context()
    await ctx.plugin(AnnouncementsService, { baseURL: `http://127.0.0.1:${port}/api/v1`, announcementsLine: 'warnings' })
    const service = ctx.zbAnnouncements
    const first = await service.refresh(true)
    expect(first.map(entry => entry.id)).toEqual([1, 2])
    await service.refresh(true)
    expect(writes.filter(line => line.startsWith('zb: '))).toEqual(['zb: ⚠ Maintenance tonight\n'])
    expect(seen.every(request => !request.auth && request.path === '/api/v1/announcements')).toBe(true)
    // A focus read within a minute reuses the last answer.
    const before = seen.length
    await service.list()
    expect(seen.length).toBe(before)
    fail = true
    body = '{}'
    expect((await service.refresh(true)).map(entry => entry.id)).toEqual([1, 2])
  })
})
