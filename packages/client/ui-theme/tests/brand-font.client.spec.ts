/** The brand font remains self-contained in the packaged Web application. */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('offline brand font', () => {
  it('ships a local WOFF2 with its redistribution license', () => {
    const css = readFileSync(new URL('../src/styles/brand-font.css', import.meta.url), 'utf8')
    const fontPath = /url\(\.\/([^)]*\.woff2)\)/.exec(css)?.[1]
    expect(fontPath).toBeDefined()
    const font = readFileSync(new URL(`../src/styles/${fontPath!}`, import.meta.url))
    expect(font.readUInt32BE(0)).toBe(0x774f4632)
    expect(css).toContain('font-weight: 400')
    expect(css).toContain('font-weight: 300')
    const light = readFileSync(new URL('../src/styles/montserrat-light.woff2', import.meta.url))
    expect(light.readUInt32BE(0)).toBe(0x774f4632)
    expect(css).toContain('font-weight: 500')
    const medium = readFileSync(new URL('../src/styles/montserrat-medium.woff2', import.meta.url))
    expect(medium.readUInt32BE(0)).toBe(0x774f4632)
    expect(css).toContain('font-style: normal')
    expect(css).not.toMatch(/url\(https?:/)
    const license = readFileSync(new URL('../src/styles/Montserrat-OFL.txt', import.meta.url), 'utf8')
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1')
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      files: string[]
      exports: Record<string, unknown>
    }
    expect(manifest.files).toContain('lib/styles')
    expect(manifest.exports['./brand-font.css']).toBe('./lib/styles/brand-font.css')
  })

  it('ships Inter and JetBrains Mono, the chat site\'s type, as local WOFF2 with their licenses', () => {
    const css = readFileSync(new URL('../src/styles/brand-font.css', import.meta.url), 'utf8')
    for (const family of ['Inter', 'JetBrains Mono']) expect(css).toContain(`font-family: '${family}'`)
    const files = [...css.matchAll(/url\(\.\/((?:inter|jetbrains-mono)-[\w-]+\.woff2)\)/gu)].map(match => match[1]!)
    expect(files).toHaveLength(6)
    for (const file of files) expect(readFileSync(new URL(`../src/styles/${file}`, import.meta.url)).readUInt32BE(0)).toBe(0x774f4632)
    for (const license of ['Inter-OFL.txt', 'JetBrainsMono-OFL.txt']) {
      expect(readFileSync(new URL(`../src/styles/${license}`, import.meta.url), 'utf8')).toContain('SIL OPEN FONT LICENSE Version 1.1')
    }
    const theme = readFileSync(new URL('../src/styles/zerobounds.css', import.meta.url), 'utf8')
    expect(theme).toMatch(/--dsh-font-family-text-default: 'Inter'/u)
    expect(theme).toMatch(/--dsh-font-family-code-default: 'JetBrains Mono'/u)
  })
})
