export interface ReleaseArtifact {
  readonly id: string
  readonly kind: string
  readonly os: string
  readonly arch: string
  readonly format: string
  readonly name: string
  readonly size: number
  readonly sha256: string
  readonly sha512: string
  readonly blockmap_size?: number
}
export const SIGNING_KEY_VARIABLES: readonly string[]
export function checkBuildEnvironment(env: NodeJS.ProcessEnv, values: { key?: string }): void
export function scrubBuildEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv
export function hashFile(file: string, algorithm: string, encoding: 'hex' | 'base64'): Promise<string>
export function appImageBlockMapSize(file: string): number
export function describeArtifact(file: string, entry: Omit<ReleaseArtifact, 'size' | 'sha256' | 'sha512' | 'blockmap_size'>): Promise<ReleaseArtifact>
export function verifyBuiltFiles(out: string, manifest: { artifacts: readonly ReleaseArtifact[] }): Promise<void>
export function manifestKeys(manifest: { sealed?: { public_keys?: string[] } }, configured: string[]): string[]
export function manifestPayload(manifest: object): Buffer
export function signRelease(out: string, keyPath: string, configuredKeys: string[]): Promise<string>
export function checkSignedRelease(out: string, configuredKeys: string[]): Promise<Record<string, unknown> & { version: string; tag: string; artifacts: ReleaseArtifact[] }>
