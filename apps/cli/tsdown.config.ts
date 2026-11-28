import { defineConfig } from 'tsdown'

/**
 * The zb CLI ships its command, the profile lifecycle and the sign-in flows shared with Desktop.
 * Declarations come from `tsc -b` (dts: false), matching every package.
 */
export default defineConfig({
  entry: { bin: 'lib/types/installed-bin.js', 'profile-boot': 'lib/types/profile-boot.js', login: 'lib/types/login.js', 'update-feed': 'lib/types/update-feed.js' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
})
