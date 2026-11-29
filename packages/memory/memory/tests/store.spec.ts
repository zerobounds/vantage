import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryError, NoteStore, projectIdOf, projectOf, type ScopeTarget } from '../src/index.ts'

let root: string
let limits = { maxNoteBytes: 8192, maxNotesPerScope: 200 }
let store: NoteStore
const personal: ScopeTarget = { scope: 'personal' }

beforeEach(async () => {
  root = join(await mkdtemp(join(tmpdir(), 'dsh-memory-store-')), 'memory')
  limits = { maxNoteBytes: 8192, maxNotesPerScope: 200 }
  store = new NoteStore(root, () => limits)
})

afterEach(async () => {
  await rm(join(root, '..'), { recursive: true, force: true })
})

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    if (error instanceof MemoryError) return error.code
    throw error
  }
  throw new Error('expected a MemoryError')
}

describe('NoteStore', () => {
  it('writes a personal note as a 0600 Markdown file with front matter in 0700 directories', async () => {
    const outcome = await store.write(personal, { title: 'Prefers short answers', body: 'Keep replies under ten lines.\n\nNo emoji.', tags: ['Style', '#style', 'tone'] }, '2026-11-28T10:00:00.000Z')
    expect(outcome.action).toBe('created')
    expect(outcome.note).toMatchObject({ id: 'prefers-short-answers', scope: 'personal', projectId: null, summary: 'Keep replies under ten lines.', tags: ['style', 'tone'] })
    const file = join(root, 'personal', 'prefers-short-answers.md')
    expect(await readFile(file, 'utf8')).toBe([
      '---',
      'title: Prefers short answers',
      'tags:',
      '  - style',
      '  - tone',
      'created: 2026-11-28T10:00:00.000Z',
      'updated: 2026-11-28T10:00:00.000Z',
      '---',
      '',
      'Keep replies under ten lines.',
      '',
      'No emoji.',
      '',
    ].join('\n'))
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect((await stat(root)).mode & 0o777).toBe(0o700)
      expect((await stat(join(root, 'personal'))).mode & 0o777).toBe(0o700)
    }
    expect((await store.list(personal)).map(note => note.id)).toEqual(['prefers-short-answers'])
  })

  it('updates the note with the same title or the given id and keeps its creation time', async () => {
    await store.write(personal, { title: 'Editor', body: 'Uses vim.', summary: 'Vim user' }, '2026-11-01T00:00:00.000Z')
    const byTitle = await store.write(personal, { title: 'editor', body: 'Uses neovim.' }, '2026-11-02T00:00:00.000Z')
    expect(byTitle.action).toBe('updated')
    expect(byTitle.note).toMatchObject({ id: 'editor', created: '2026-11-01T00:00:00.000Z', updated: '2026-11-02T00:00:00.000Z', summary: 'Vim user' })
    const byId = await store.write(personal, { id: 'editor', title: 'Editor of choice', body: 'Uses neovim with lazy.nvim.', summary: null })
    expect(byId.note).toMatchObject({ id: 'editor', title: 'Editor of choice', summary: 'Uses neovim with lazy.nvim.' })
    expect(byId.count).toBe(1)
    expect(await codeOf(store.write(personal, { id: 'missing', title: 'x', body: 'y' }))).toBe('MEMORY_NOT_FOUND')
  })

  it('gives notes whose titles share a slug distinct ids', async () => {
    await store.write(personal, { title: 'Build: fast', body: 'a' })
    const second = await store.write(personal, { title: 'Build fast!', body: 'b' })
    expect(second.note.id).toBe('build-fast-2')
  })

  it('refuses oversized notes and a full scope with clear errors', async () => {
    limits = { maxNoteBytes: 600, maxNotesPerScope: 2 }
    const tooBig = store.write(personal, { title: 'Big', body: 'x'.repeat(700) })
    await expect(tooBig).rejects.toThrow(/over the 600-byte limit/u)
    expect(await codeOf(store.write(personal, { title: 'Big', body: '€'.repeat(200) }))).toBe('MEMORY_NOTE_TOO_LARGE')
    await store.write(personal, { title: 'One', body: '1' })
    await store.write(personal, { title: 'Two', body: '2' })
    await expect(store.write(personal, { title: 'Three', body: '3' })).rejects.toThrow(/already has 2 notes, the limit is 2/u)
    // Updating an existing note still works at the cap.
    await expect(store.write(personal, { title: 'Two', body: '2 again' })).resolves.toMatchObject({ action: 'updated' })
  })

  it.each([
    ['a Zerobounds key', 'The key is zbt_live_0123456789abcdef'],
    ['an OpenAI-style key', 'export OPENAI_API_KEY=sk-proj-abc123def456ghi789jkl012'],
    ['a private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'],
    ['a .env secret', 'DATABASE_PASSWORD=Tr0ub4dor&3xyz'],
    ['a GitHub token', 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['a password in a URL', 'Connect to postgres://admin:s3cretpw@db.internal/app'],
  ])('refuses %s and does not echo it', async (_label, body) => {
    const error = await store.write(personal, { title: 'Credentials', body }).then(() => undefined, (failure: unknown) => failure)
    expect(error).toBeInstanceOf(MemoryError)
    expect((error as MemoryError).code).toBe('MEMORY_SECRET')
    expect((error as MemoryError).message).toMatch(/looks like a secret/u)
    const message = (error as MemoryError).message
    for (const token of body.split(/[\s=:@/]+/u).filter(part => part.length > 12)) expect(message).not.toContain(token)
    expect(await readdir(join(root, 'personal')).catch(() => [])).toEqual([])
  })

  it('refuses secrets in titles and tags too, and accepts text that only names a secret', async () => {
    expect(await codeOf(store.write(personal, { title: 'key zbt_abcdefgh12345', body: 'x' }))).toBe('MEMORY_SECRET')
    expect(await codeOf(store.write(personal, { title: 'x', body: 'y', tags: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'] }))).toBe('MEMORY_SECRET')
    const ok = await store.write(personal, {
      title: 'Where the keys are',
      body: 'OPENAI_API_KEY is in .env (never commit it). Use `export API_KEY=$API_KEY` in CI.\npassword: <your password>\nThe token: is refreshed hourly.',
    })
    expect(ok.action).toBe('created')
  })

  it('rejects ids that are not plain slugs, so an id never names another path', async () => {
    expect(await codeOf(store.write(personal, { id: '../escape', title: 'x', body: 'y' }))).toBe('MEMORY_INVALID')
    expect(await store.read(personal, '../../etc/passwd')).toBeUndefined()
    expect(await codeOf(store.delete(personal, '../x'))).toBe('MEMORY_NOT_FOUND')
  })

  it('deletes notes', async () => {
    await store.write(personal, { title: 'Temp', body: 'gone soon' })
    const deleted = await store.delete(personal, 'temp')
    expect(deleted.title).toBe('Temp')
    expect(await store.list(personal)).toEqual([])
    expect(await codeOf(store.delete(personal, 'temp'))).toBe('MEMORY_NOT_FOUND')
  })

  it('keeps project notes under projects/<id> with the project path recorded', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'dsh-memory-project-'))
    try {
      await mkdir(join(workspace, '.git'))
      await mkdir(join(workspace, 'src', 'deep'), { recursive: true })
      const project = await projectOf(join(workspace, 'src', 'deep'))
      expect(project.path).toBe(await import('node:fs/promises').then(fs => fs.realpath(workspace)))
      expect(project.id).toBe(projectIdOf(project.path))
      expect(project.id).toMatch(/^dsh-memory-project-[a-z0-9]+-[0-9a-f]{12}$/u)
      const target: ScopeTarget = { scope: 'project', project }
      const outcome = await store.write(target, { title: 'Tests', body: 'Run pnpm test.' })
      expect(outcome.note.projectId).toBe(project.id)
      expect(JSON.parse(await readFile(join(root, 'projects', project.id, 'project.json'), 'utf8'))).toEqual({ path: project.path })
      expect(await store.projects()).toEqual([project])
      // Nothing is written into the workspace.
      expect((await readdir(workspace)).sort()).toEqual(['.git', 'src'])
    } finally {
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('lists hand-edited files, including ones without front matter, and sees edits made outside', async () => {
    await mkdir(join(root, 'personal'), { recursive: true })
    await writeFile(join(root, 'personal', 'handwritten.md'), '# Deploys\n\nDeploy with `make ship` on Fridays only.\n')
    await writeFile(join(root, 'personal', 'Not A Note.txt'), 'ignored')
    const [note] = await store.list(personal)
    expect(note).toMatchObject({ id: 'handwritten', title: 'Deploys', summary: 'Deploys', tags: [] })
    await writeFile(join(root, 'personal', 'handwritten.md'), '---\ntitle: Deploys (updated)\ntags: ops, release\n---\nOnly on Fridays, with make ship.\n')
    const [edited] = await store.list(personal)
    expect(edited).toMatchObject({ title: 'Deploys (updated)', tags: ['ops', 'release'], summary: 'Only on Fridays, with make ship.' })
  })

  it('serializes concurrent writers so no note is lost', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, n) => store.write(personal, { title: `Note ${n}`, body: `body ${n}` })))
    expect((await store.list(personal)).length).toBe(8)
    const second = new NoteStore(root, () => limits)
    await Promise.all([
      store.write(personal, { title: 'From A', body: 'a' }),
      second.write(personal, { title: 'From B', body: 'b' }),
    ])
    expect((await second.list(personal)).map(note => note.id)).toEqual(expect.arrayContaining(['from-a', 'from-b']))
  })
})
