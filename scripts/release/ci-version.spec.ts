import { describe, expect, it } from 'vitest'
import { releaseCiVersion } from './ci-version.mjs'

const now = new Date('2026-11-29T03:00:00Z')

describe('release CI version', () => {
  it('numbers ordinary runs after the product version, by date, run and attempt', () => {
    expect(releaseCiVersion({ GITHUB_RUN_NUMBER: '41', GITHUB_RUN_ATTEMPT: '2' }, '0.2.3-alpha.2', now))
      .toBe('0.2.3-alpha.2.20261129.41.2')
    expect(releaseCiVersion({ GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ATTEMPT: '1' }, '1.2.0', now)).toBe('1.2.0-test.20261129.7.1')
  })

  it('takes a tag or an explicit version, validated against the product version', () => {
    expect(releaseCiVersion({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.2.3-alpha.2.20261129.1' }, '0.2.3-alpha.2', now))
      .toBe('0.2.3-alpha.2.20261129.1')
    expect(releaseCiVersion({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.2.3-alpha.2' }, '0.2.3-alpha.2', now)).toBe('0.2.3-alpha.2')
    expect(releaseCiVersion({ RELEASE_VERSION: '0.2.3-alpha.2.20261130.3', GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v9' }, '0.2.3-alpha.2', now))
      .toBe('0.2.3-alpha.2.20261130.3')
  })

  it('refuses versions the packager would refuse', () => {
    expect(() => releaseCiVersion({ RELEASE_VERSION: '1.2.0' }, '0.2.3-alpha.2', now)).toThrow(/Invalid build version/u)
    expect(() => releaseCiVersion({ GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.2.3-beta.1.1' }, '0.2.3-alpha.2', now)).toThrow(/Invalid build version/u)
    expect(() => releaseCiVersion({}, '0.2.3-alpha.2', now)).toThrow(/GITHUB_RUN_NUMBER/u)
  })
})
