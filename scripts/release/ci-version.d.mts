/**
 * The release version a CI build publishes: RELEASE_VERSION, else a v-tag, else
 * <product version>.<UTC date>.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>, validated like the packager.
 * @param env - CI environment.
 * @param productVersion - version the manifests declare.
 * @param now - build time.
 * @returns the validated release version.
 */
export function releaseCiVersion(env: NodeJS.ProcessEnv, productVersion: string, now?: Date): string
