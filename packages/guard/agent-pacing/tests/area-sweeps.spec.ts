import { describe, expect, it } from 'vitest'
import { AreaSweeps, areaOf } from '../src/area-sweeps.ts'
import { isSearch } from '../src/sampled-files.ts'

describe('grouping reads by area', () => {
  it('groups by directory', () => {
    expect(areaOf('/qemu/hw/scsi/lsi53c895a.c')).toBe('/qemu/hw/scsi')
    expect(areaOf('hw/i2c/core.c')).toBe('hw/i2c')
  })

  it('handles a file at the root and a bare name', () => {
    expect(areaOf('/main.c')).toBe('/')
    expect(areaOf('main.c')).toBe('/')
  })
})

describe('what counts as a search', () => {
  it('counts the search tools and search commands', () => {
    expect(isSearch('grep', { pattern: 'free' })).toBe(true)
    expect(isSearch('bash', { command: 'grep -rn scsi_req_unref hw/' })).toBe(true)
    expect(isSearch('bash', { command: 'rg --no-heading assert hw/scsi' })).toBe(true)
  })

  it('counts find, which is structure-first rather than a read', () => {
    expect(isSearch('bash', { command: 'find hw/scsi -name "*.c"' })).toBe(true)
  })

  it('counts a read tool handed a pattern instead of a path', () => {
    expect(isSearch('read', { pattern: 'never freed' })).toBe(true)
  })

  it('does not count opening a named file', () => {
    expect(isSearch('read', { path: '/hw/scsi/lsi53c895a.c' })).toBe(false)
    expect(isSearch('bash', { command: 'cat /hw/scsi/lsi53c895a.c' })).toBe(false)
  })
})

describe('requiring a search before paging through an area', () => {
  it('lets the first file in an area through', () => {
    const areas = new AreaSweeps()
    expect(areas.needsSearch('hw/i2c/core.c', 1)).toBe(false)
  })

  it('guards the second file in the same area', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/core.c')
    expect(areas.needsSearch('hw/i2c/smbus_slave.c', 1)).toBe(true)
  })

  it('lets a first read of a different area through', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/core.c')
    expect(areas.needsSearch('hw/scsi/lsi53c895a.c', 1)).toBe(false)
  })

  it('clears every area after a search, because a tree-wide grep informs them all', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/core.c')
    areas.read('hw/scsi/lsi53c895a.c')
    areas.searched()
    expect(areas.needsSearch('hw/i2c/smbus_slave.c', 1)).toBe(false)
    expect(areas.needsSearch('hw/scsi/esp.c', 1)).toBe(false)
  })

  it('guards again on the read after the one a search freed', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/core.c')
    areas.searched()
    areas.read('hw/i2c/smbus_slave.c')
    expect(areas.needsSearch('hw/i2c/bitbang_i2c.c', 1)).toBe(true)
  })

  it('honours a larger allowance', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/a.c')
    areas.read('hw/i2c/b.c')
    expect(areas.needsSearch('hw/i2c/c.c', 3)).toBe(false)
    areas.read('hw/i2c/c.c')
    expect(areas.needsSearch('hw/i2c/d.c', 3)).toBe(true)
  })

  it('stops the measured hw/i2c sweep at the second file, not the forty-seventh', () => {
    // 48 turns, 47 reads, 1 grep, 0 findings. The guard fires on read 2.
    const areas = new AreaSweeps()
    const files = Array.from({ length: 47 }, (_, i) => `hw/i2c/file${i}.c`)
    let allowed = 0
    for (const file of files) {
      if (areas.needsSearch(file, 1)) break
      areas.read(file)
      allowed += 1
    }
    expect(allowed).toBe(1)
  })

  it('lets a search-then-read sweep run as far as it likes', () => {
    // 91 searches to 30 reads — the ratio that finds bugs — is never blocked.
    const areas = new AreaSweeps()
    let allowed = 0
    for (let i = 0; i < 30; i += 1) {
      areas.searched()
      expect(areas.needsSearch(`hw/scsi/file${i}.c`, 1)).toBe(false)
      areas.read(`hw/scsi/file${i}.c`)
      allowed += 1
    }
    expect(allowed).toBe(30)
  })

  it('forgets everything for a new instruction', () => {
    const areas = new AreaSweeps()
    areas.read('hw/i2c/core.c')
    areas.clear()
    expect(areas.needsSearch('hw/i2c/smbus_slave.c', 1)).toBe(false)
  })
})
