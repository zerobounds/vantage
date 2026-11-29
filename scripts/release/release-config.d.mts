import type { KeyObject } from 'node:crypto'

export interface ReleaseConfig {
  readonly productName: string
  readonly product: string
  readonly command: string
  readonly releaseRepo: string
  readonly updateUrl: string
  readonly publicKeys: string[]
  readonly timestampKeys: string[]
  readonly keyThreshold: number
  readonly keySerial: number
}
export interface Signer { readonly key: KeyObject; readonly raw: Buffer }
export function releaseConfig(env?: NodeJS.ProcessEnv): ReleaseConfig
export function loadSigningKey(path: string): Signer
export function keyIdOf(raw: Buffer): string
export function signDocument(payload: Buffer, signer: Signer): Buffer
export function verifyDocument(document: Buffer, keys: readonly string[]): Buffer
export function resolveTool(name: string, env?: NodeJS.ProcessEnv): string
