import { describe, expect, it } from 'vitest'
import { SampledFiles, isBoundedRead, touchOf } from '../src/sampled-files.ts'

describe('what counts as a sample rather than a read', () => {
  it('reads a whole file through a read tool', () => {
    expect(touchOf('read', { path: '/src/a.c' })).toEqual({ path: '/src/a.c', touch: 'whole' })
    expect(touchOf('read_file', { file_path: '/src/a.c' })).toEqual({ path: '/src/a.c', touch: 'whole' })
  })

  it('treats a line-bounded read as a sample', () => {
    expect(touchOf('read', { path: '/src/a.c', offset: 400, limit: 200 })?.touch).toBe('sampled')
    expect(touchOf('read', { path: '/src/a.c', start_line: 1, end_line: 50 })?.touch).toBe('sampled')
  })

  it('treats a search as a sample however much of the file it scanned', () => {
    expect(touchOf('grep', { path: '/src/a.c' })?.touch).toBe('sampled')
    expect(touchOf('bash', { command: 'grep -n needle /src/a.c' })?.touch).toBe('sampled')
  })

  it('reads the bash forms that show only part of a file as samples', () => {
    expect(touchOf('bash', { command: 'sed -n 40,80p /src/a.c' })?.touch).toBe('sampled')
    expect(touchOf('bash', { command: 'head -n 50 /src/a.c' })?.touch).toBe('sampled')
  })

  it('reads a whole-file cat as a read', () => {
    expect(touchOf('bash', { command: 'cat /src/a.c' })).toEqual({ path: '/src/a.c', touch: 'whole' })
  })

  it('says nothing about calls that are not a single-file touch', () => {
    expect(touchOf('bash', { command: 'ls /src' })).toBeUndefined()
    expect(touchOf('read', {})).toBeUndefined()
    expect(touchOf('write', { path: '' })).toBeUndefined()
  })

  it('detects a bounded read from its arguments alone', () => {
    expect(isBoundedRead({ offset: 1 })).toBe(true)
    expect(isBoundedRead({ path: '/a' })).toBe(false)
    expect(isBoundedRead(null)).toBe(false)
  })
})

describe('tracking what was only sampled', () => {
  it('reports a file that was only grepped', () => {
    const files = new SampledFiles()
    files.record('/src/a.c', 'sampled')
    expect(files.sampled()).toEqual(['/src/a.c'])
  })

  it('clears a file once it has been read whole, in either order', () => {
    const sampledFirst = new SampledFiles()
    sampledFirst.record('/src/a.c', 'sampled')
    sampledFirst.record('/src/a.c', 'whole')
    expect(sampledFirst.sampled()).toEqual([])

    // Having seen the file, a later grep of it does not un-see it.
    const readFirst = new SampledFiles()
    readFirst.record('/src/a.c', 'whole')
    readFirst.record('/src/a.c', 'sampled')
    expect(readFirst.sampled()).toEqual([])
  })

  it('keeps the order files were first touched, so the note reads chronologically', () => {
    const files = new SampledFiles()
    files.record('/src/b.c', 'sampled')
    files.record('/src/a.c', 'sampled')
    expect(files.sampled()).toEqual(['/src/b.c', '/src/a.c'])
  })

  it('reproduces the measured session shape: grep then three ranges leaves the file unread', () => {
    const files = new SampledFiles()
    for (const command of [
      'grep -n period_bytes /src/target.c',
      'sed -n 100,160p /src/target.c',
      'sed -n 400,460p /src/target.c',
      'sed -n 900,960p /src/target.c',
    ]) {
      const touch = touchOf('bash', { command })
      expect(touch).toBeDefined()
      files.record(touch!.path, touch!.touch)
    }
    expect(files.sampled()).toEqual(['/src/target.c'])
  })
})
