# Zerobounds Harness

Zerobounds Harness (`zb`) is an agent harness for the [Zerobounds](https://chat.zerobounds.org) models.

Based on DeepSeek Harness (MIT), © DeepSeek. See [NOTICE](NOTICE) and [LICENSE](LICENSE). Forked from upstream commit `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` (0.2.3-alpha.2).

## Install and run from source

```sh
pnpm install          # uses pnpm-lock.yaml
pnpm run build
pnpm zb login         # sign in through your browser (or: --device, --key)
pnpm zb web           # Web UI at http://127.0.0.1:3080
pnpm zb headless "summarize this repository"
```

`node apps/cli/lib/bin.js` is the same CLI without pnpm; link it as `zb` if you like (`ln -s "$PWD/apps/cli/lib/bin.js" ~/.local/bin/zb`).

## Installing and updating

```sh
curl -fsSL https://<update service>/install.sh | sh            # macOS, Linux (add `-s -- --desktop` for the Linux app)
irm https://<update service>/install.ps1 | iex                 # Windows PowerShell
```

The scripts check the release list's signature against the key pinned in them, then the size and SHA-256 of each download, and install into `~/.local/share/vantage` with `zb` in `~/.local/bin` (`%LOCALAPPDATA%\vantage` on Windows), without root.

- `zb update` installs a newer release (only for installer-made installs); `zb update --check` only reports; `--channel beta` switches channels.
- Once a day at most, `zb` refreshes a cached check in the background and prints one line on a terminal when a newer version is available. `ZB_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER=1`, or `CI`) turns that off. Nothing about you is sent: the request carries `vantage-cli/<version> (<os>; <arch>)`; the rollout id never leaves `~/.zerobounds/update/install-id`.
- Every feed carries two signatures: the offline release key's over the release list, and the update service's timestamp key's over a short expiry (re-signed daily, 14 days). `zb` refuses an expired feed, and one older than the newest it (or the installer, `~/.zerobounds/update/floor.json`) has seen on any channel, or than the floor sealed into the build, so an old feed (one that still offered a pulled version or a rollback) cannot be replayed.
- An installed CLI uses only the update service and keys sealed into its bundle's `release.json` (`publicKeys`, `timestampKeys`, `keySerial`, `keyThreshold`, `updateFloor`); signed key-rotation documents from the service (`/v1/keys`, signed by a threshold of the old and of the new release keys) can replace them and are kept in `~/.zerobounds/update/keys.json`. A source checkout has updates only with `ZB_UPDATE_URL`, `ZB_UPDATE_PUBLIC_KEYS` and `ZB_UPDATE_TIMESTAMP_KEYS` set. `zb update` unpacks with `/usr/bin/tar` (`%SystemRoot%\System32\tar.exe` on Windows), never a `tar` from the current directory.

## Releasing

Three separate steps, so the offline signing key is never on the computer while the build (pnpm, the repository's code and its dependencies) runs:

```sh
export ZB_DESKTOP_UPDATE_URL=https://<update service>/ ZB_UPDATE_PUBLIC_KEYS=<primary>,<cold backup> ZB_UPDATE_TIMESTAMP_KEYS=<service timestamp key>
node scripts/release/release.mjs build  --version 1.2.0 --floor-serial "$(updater ledger --serial)"   # no key; ~10 minutes
node scripts/release/release.mjs sign   --version 1.2.0 --key /media/usb/release-signing.key       # no child processes
node scripts/release/release.mjs upload --version 1.2.0 [--dry-run]                               # gh release create
updater publish 1.2.0 --channel beta --rollout 10 --manifest dist/release/1.2.0/release-manifest.signed
```

- `build` refuses to start while `UPDATER_SIGNING_KEY`/`RELEASE_SIGNING_KEY` name a readable file, removes every `*SIGNING_KEY*` variable from the packaging environment, and refuses a dirty git tree unless `--allow-dirty` (recorded in the manifest with the exact commit and the builder: Node, pnpm, OS, architecture, `RELEASE_BUILDER`). It seals the service URL, release and timestamp keys, the key-rotation threshold (`ZB_UPDATE_KEY_THRESHOLD`, default 2 with two or more release keys) and the floor (`--floor-serial` and the build time) into both apps, and writes the artifacts, `SHA256SUMS` and the unsigned `release-manifest.json`. `--skip-build` reuses the last packaging output; `--no-desktop` releases the CLI bundle and icon only. The CLI archive is reproducible (sorted entries, `SOURCE_DATE_EPOCH` or the commit time as every mtime, owner 0, `gzip -n`).
- `sign` re-hashes every built file against the manifest and `SHA256SUMS`, checks the key is one the builds pin, and writes `release-manifest.signed`. Run it on a separate offline computer (copy `dist/release/<v>` over and back), or with the key on removable media mounted only for this step; a hardware token that signs Ed25519 can stand in for the key file the same way.
- `upload` verifies the signed manifest against the sealed keys and the files once more before `gh release create`.

### Releasing from GitHub Actions

GitHub can do the `build` and `upload` steps; `sign` stays on the release computer, so the key never reaches GitHub.

1. **Once**, in the repository's Settings > Secrets and variables > Actions > **Variables** (public values): `ZB_DESKTOP_UPDATE_URL`, `ZB_UPDATE_PUBLIC_KEYS`, `ZB_UPDATE_TIMESTAMP_KEYS` (and optionally `ZB_UPDATE_KEY_THRESHOLD`, `ZB_UPDATE_KEY_SERIAL`, `RELEASE_REPO`, `ATTEST_PROVENANCE=true` for a GitHub build-provenance attestation). Under Settings > Environments, create `release` (add required reviewers if you like) with the secret `RELEASES_REPO_TOKEN`: a fine-grained token with Contents read and write on the releases repository only. Run `scripts/release/disable-upstream-workflows.sh` once, so the workflows inherited from DeepSeek Harness (their runners, secrets and publishing targets) do not run; to keep them from starting at all, turn Actions off before the first push and back on after the script.
2. **Build**: push a tag (`git tag v0.2.3-alpha.2.20261129.1 && git push origin v0.2.3-alpha.2.20261129.1`) or run **Release build** by hand (Actions tab, or `gh workflow run vantage-release-build.yml [-f version=<v>] [-f floor_serial=<n>]`). Without a version it uses `<product version>.<date>.<run>.<attempt>`, which always sorts after the previous build; a version has to extend `apps/desktop/package.json`'s version (or equal it) for installs to update to it. Without `floor_serial` it reads the serial from the service's `/healthz`. The job has no secrets; it runs `release.mjs build` on Ubuntu 22.04 and keeps `dist/release/<v>` as the run's artifact for 30 days. The run summary lists the next commands.
3. **Sign** on the release computer, in a checkout of the same commit:
   ```sh
   gh run download <run id> --name release-<v> --dir dist/release/<v>
   node scripts/release/release.mjs sign --version <v> --key /media/usb/release-signing.key
   ```
4. **Upload**, either `node scripts/release/release.mjs upload --version <v>` from there, or let GitHub upload exactly the files it built:
   ```sh
   gh workflow run vantage-release-upload.yml -f build_run_id=<run id> -f version=<v> \
     -f signed_manifest="$(base64 -w0 dist/release/<v>/release-manifest.signed)"
   ```
   The job checks out the build's commit, adds the signature to the build artifact, verifies it against the release keys and every file against the signed hashes (`upload --dry-run`), then creates the release in `RELEASE_REPO`.
5. **Offer** it on the update service (`updater publish …`); `install.sh`/`install.ps1`, `zb update` and the desktop app only ever see releases offered there.

Only Linux x64 is built (the desktop AppImage and the CLI bundle), as `release.mjs` builds only that target so far.

Product names, the command and the releases repository are in `scripts/release/product.json` (environment overrides: `RELEASE_PRODUCT_NAME`, `RELEASE_PRODUCT`, `RELEASE_COMMAND`, `RELEASE_REPO`); its `product` also names the clients in their User-Agent (`vantage-cli/<v>`, `vantage-desktop/<v>`). Offering a release to users happens on the update service (`updater publish`); see `~/Documents/Updater/README.md`.

## Signing in

- `zb login` opens chat.zerobounds.org in your browser; approve the request and the CLI receives a new API key named "Harness on <host>" (PKCE, loopback redirect to 127.0.0.1).
- Over SSH, without a display, or with `zb login --device`, it prints a short code to enter at chat.zerobounds.org/connect and waits.
- `zb login --key` pastes an existing key (input hidden; `--key-stdin` reads it from stdin). `ZEROBOUNDS_API_KEY` in the environment also works.
- The key is stored as `ZEROBOUNDS_API_KEY` in `~/.zerobounds/.credentials.yaml` (mode 600), with the origin that issued it as `ZEROBOUNDS_API_KEY_ORIGIN`, and is never printed. A stored key is only ever sent to that origin. `zb logout` (and **Sign out** in the Web UI and the desktop app) revokes a key made by sign-in on the server and removes it; a pasted key is only removed, so revoke it on the API keys page.
- `ZEROBOUNDS_BASE_URL` overrides `https://chat.zerobounds.org/api/v1`; it must be `https:` (plain `http:` only for 127.0.0.1 or localhost) and may come from your shell or `~/.zerobounds/.env`, never from a project's `.env`. `DSH_HOME` overrides `~/.zerobounds`.
- A project's `.env` may not set `ZEROBOUNDS_BASE_URL`, `ZEROBOUNDS_API_KEY`, or any `ZB_*`/`VANTAGE_*` variable; `zb` refuses to start and says so.
- After a browser or device sign-in, `zb login` prints `Signed in as <name or email>.` and `zb usage` starts with the same line. Both come from `GET /me`, which answers only for keys made by sign-in; a pasted or environment key shows no account (the server answers 403 `sign_in_required`).
- The Web UI and the desktop app show the signed-in account (name, email, **Sign out**) in the lower left of the sidebar. Sign out removes the stored key from this computer; in the desktop app it returns to the welcome window.

## Usage and limits

- The Web UI shows `zb · 5h 41% (4h 38m) · week 37% (3d 2h) · key 26%` under the composer; it turns amber at 80% and red at 95%, with a notice when you cross each.
- `/usage` in a session prints the full report; `/usage-reset` lists banked resets and `/usage-reset confirm` spends one.
- `zb headless` prints per-turn tokens and the status line on stderr after each turn.
- `zb usage` prints the report without starting a session.
- `/zb-sessions` lists your API sessions; `/zb-rate up|down [comment]` rates the conversation and closes its API session.

## Desktop app (Linux)

The desktop app (`apps/desktop`) is the same Web UI in an Electron window with its own Host process. It runs as its own program; `zb desktop` is not a way to start it. Build it inside the toolbox:

```sh
pnpm install
pnpm run package:desktop:linux:x64        # unsigned AppImage + tar.gz; nothing is signed or published
pnpm run package:desktop:linux:x64:dir    # only the unpacked directory
```

Artifacts land in `apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts/`:

- `zerobounds-harness-<version>-linux-x86_64-unsigned.AppImage`
- `zerobounds-harness-<version>-linux-x64-unsigned.tar.gz`
- `linux-unpacked/zerobounds-harness` (the executable both are made from)

Run it with `./zerobounds-harness-<version>-linux-x86_64-unsigned.AppImage`. Where FUSE is unavailable (some containers), add `--appimage-extract-and-run`.

The app always runs inside Chromium's sandbox, which needs unprivileged user namespaces (or, for the tar.gz build only, a setuid `chrome-sandbox` helper). Nothing adds `--no-sandbox` for you: where neither is available Chromium refuses to start, and the AppImage then explains the fix (on stderr, and in a dialog when `zenity` is installed). To fix it:

- Ubuntu 24.04 and later restrict user namespaces with AppArmor. Allow them for the app's executable with a profile in `/etc/apparmor.d/zerobounds-harness`, then run `sudo apparmor_parser -r /etc/apparmor.d/zerobounds-harness`. The AppImage runs its executable from a `/tmp/.mount_*` directory; for the tar.gz build, use the path you extracted it to:
  ```
  abi <abi/4.0>,
  include <tunables/global>
  profile zerobounds-harness /{tmp/.mount_*,home/*/Applications/zerobounds-harness}/zerobounds-harness flags=(unconfined) {
    userns,
    include if exists <local/zerobounds-harness>
  }
  ```
  Or turn the restriction off for every program: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.
- Other distributions: enable user namespaces (`sudo sysctl -w kernel.unprivileged_userns_clone=1`, or a non-zero `user.max_user_namespaces`).
- tar.gz installs where user namespaces stay off: make the helper next to the executable setuid root, `sudo chown root:root chrome-sandbox && sudo chmod 4755 chrome-sandbox`. The AppImage cannot use this, because its mount is `nosuid`. Where user namespaces work, leave `chrome-sandbox` as shipped.

Passing `--no-sandbox` yourself still starts the app unsandboxed; don't, except to diagnose.

To add it to the application menu, copy the AppImage and icon somewhere stable and write a `.desktop` entry:

```sh
ART=apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts
mkdir -p ~/Applications ~/.local/share/icons/hicolor/1024x1024/apps ~/.local/share/applications
cp "$ART"/zerobounds-harness-*-linux-x86_64-unsigned.AppImage ~/Applications/zerobounds-harness.AppImage
chmod +x ~/Applications/zerobounds-harness.AppImage
cp apps/desktop/resources/icon.png ~/.local/share/icons/hicolor/1024x1024/apps/zerobounds-harness.png
printf '%s\n' '[Desktop Entry]' 'Type=Application' 'Name=Zerobounds Harness' \
  'GenericName=Agent workspace' 'Comment=Agent workspace for the Zerobounds models' \
  "Exec=$HOME/Applications/zerobounds-harness.AppImage %U" 'Icon=zerobounds-harness' \
  'Terminal=false' 'Categories=Development;' 'StartupWMClass=Zerobounds Harness' \
  > ~/.local/share/applications/zerobounds-harness.desktop
update-desktop-database ~/.local/share/applications 2>/dev/null || true
```

On first launch the welcome window offers **Sign in with Zerobounds** (the same code as `zb login`: system browser, PKCE, loopback callback, and a device code shown in the window when the callback cannot be used) or **Add API Key**. The key goes to `~/.zerobounds/.credentials.yaml` as `ZEROBOUNDS_API_KEY`, the store the CLI uses, so signing in with one signs in both. The Desktop profile lives in `~/.zerobounds/profiles/desktop`, Electron's data in `~/.config/Zerobounds Harness`. `ZEROBOUNDS_BASE_URL` in the environment points the app at another API root (the tests use the local mock).

On Linux the Host runs under the bundled standalone Node (the same version as Electron's) instead of Electron's Node mode, because Electron's GLib breaks sharp's image processing; the packaged `dsh` tree is therefore unpacked from the ASAR archive.

Development: `pnpm run dev:desktop` (build and launch) or `pnpm run start:desktop` (launch the last build).

The packaged app has no developer tools (no menu item, no F12). Start it with `ZB_DESKTOP_DEVTOOLS=1` in the environment to turn them on for that run; development launches always have them.

**Updates.** A build has updates only when it is packaged with `ZB_DESKTOP_UPDATE_URL=https://<update service>/`, `ZB_UPDATE_PUBLIC_KEYS=<release public keys>` and `ZB_UPDATE_TIMESTAMP_KEYS=<the service's timestamp key>` (plus the floor, which `release.mjs build` sets); they are sealed into the app, and a packaged app ignores those variables at launch. Without them (the default) the app never checks, and **Check for Updates…** says updates are off. With them, every check downloads the service's signed feed and verifies both its timestamp and its release signature against the pinned Ed25519 keys, refuses an expired feed and one older than the newest serial seen (on any channel) or the build's floor, picks a release by a random install id kept on this computer (staged rollouts), refuses downgrades unless the feed marks a signed rollback, checks electron-updater's metadata against the signed feed, and hashes the downloaded AppImage before it may be installed. Update requests send only `User-Agent: vantage-desktop/<version>`: electron-updater's per-install `x-user-staging-id` is replaced by the zero UUID (no `.updaterId` file is created) and `Accept-Language` is removed. A failed check drops any earlier target.

**Hardening.** Packaged builds refuse to start with `--remote-debugging-port`/`--remote-debugging-pipe` or `--inspect*`/`--debug*` (test builds made with `ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING=1`, which `release.mjs` refuses, allow remote debugging for the desktop update e2e). The Electron fuses turn off `NODE_OPTIONS`, Node's inspector arguments and extra `file:` privileges, load the app only from `app.asar`, and validate the ASAR's embedded integrity on macOS and Windows (Electron has no Linux support for it). `runAsNode` stays on, because the Host runs Electron in Node mode on macOS and Windows and the bundled `zb` launcher does too; on Linux the Host runs under the bundled standalone Node. The Host is started without `NODE_OPTIONS` (so commands it runs do not get yours either). install.sh installs the AppImage as `~/.local/share/vantage/desktop/vantage.AppImage`, a name without a version, which electron-updater replaces in place, so the desktop entry keeps working across updates. The service is in `~/Documents/Updater` (its README describes the formats); `apps/desktop/src/update-verification.ts` is the gate. The beta channel is the desktop's development (`nightly`) setting.

The Windows and macOS configurations are branded too (`org.zerobounds.harness`, Z icons), but they are not built or tested here.

## Sandbox and safety defaults

In the default `workspace-write` mode:

- Commands run without network access (bubblewrap's own network namespace, Seatbelt's IP denial on macOS); a command that needs the network asks to run once with `danger-full-access`, which shows an approval prompt. Set `network: host` on the `sandbox-local` row to keep the host network. The Landlock fallback (Linux without bubblewrap) cannot cut the network.
- Commands and the file tools cannot read `~/.zerobounds/.credentials.yaml` or `~/.zerobounds/.env`, and the read and grep tools never return any `.credentials.yaml`. Tool results have stored credentials and `zbt_…` keys replaced with `[redacted credential]` before they are logged, shown or sent to the model.
- `.git/hooks`, `.git/config`, the workspace's `.env*` files, `.dsh`, `.agents/skills` and `AGENTS.md`/`CLAUDE.md` are read-only to commands and the file tools; changing them takes the same approval. (The Landlock fallback protects only through the file tools.)
- `web_fetch` reaches public addresses only (no loopback, private, link-local or metadata addresses); `allowPrivateAddresses: true` on the `web-fetch-http` row restores intranet fetches.
- `zb web` login links work once and for 15 minutes; open the printed link again in a browser that already signed in, or restart `zb web` for a new one. Browser sessions last as long as the `zb web` process.

## Privacy

No telemetry, product analytics, crash upload, DeepSeek account, or DeepSeek web search are enabled. Model requests go only to the Zerobounds API. Update checks happen only in builds with an update service configured, at most once a day for the CLI notice, and send only the product version. `web_fetch` fetches the pages the model asks for directly.

The desktop app also has DeepSeek's product-analytics exporter, mandatory-update policy service, embedded Platform pages and Feishu test sign-in turned off, and Chromium's spellcheck dictionary download disabled. Crash reports stay in the local logs directory. Network use that happens only when you ask for it: model calls and sign-in (Zerobounds), `web_fetch`, plugin installs (npm registry), the sidebar Browser tab, and the optional plugin-market bundle if you switch it on.

## Memory

The agent keeps short notes between conversations: the user's preferences (personal notes, every project) and a project's conventions, decisions, gotchas and working commands (project notes). They are Markdown files under `~/.zerobounds/memory/` (`personal/`, `projects/<name>-<path hash>/`; files 0600, folders 0700), never in the workspace, so a cloned repository can't bring any. Each conversation starts with a short index of the notes (titles and one-line summaries, at most 3 KB); the agent reads a note in full with `note_read` and saves with `note_write`, which shows in the chat as "Saved a note: <title>". `/notes` lists them; Settings > Memory lists, opens, edits, deletes and creates them and has two switches: **Memory** (off: no note tools, no index) and **Let the agent save notes without asking** (off: every save asks first). Notes that look like they hold a secret (API keys, tokens, private keys, passwords) are refused, and a save also asks first after the agent has read a web page or other outside content in that conversation. Details: [packages/memory](packages/memory/README.md).

## Site announcements

Notices posted on chat.zerobounds.org (maintenance, outages, news) show as a banner at the top of the Web UI and Desktop app: amber with a caution sign for a warning, an info sign otherwise, with an optional link that opens in your browser (`https:` links only). Dismissing hides it; a dismissed warning comes back at the next start while it is still live. The Host reads the public `GET /announcements` (no key, nothing about you) at startup, every 5 minutes and when the window regains focus (at most once a minute), and never waits for it. `zb headless` prints a live warning as one stderr line (`zb: ⚠ <message> (<link>)`); `zb web` also prints info notices.

## Testing without the real API

`tools/zerobounds-mock/server.mjs` is a local mock of the Zerobounds API (models, streaming chat with tool calls and reasoning, usage, resets, sessions, sign-in, and 401/429/503 cases).

```sh
node tools/zerobounds-mock/e2e.mjs          # CLI + headless end to end (run inside `unshare -rn` for no network)
node tools/zerobounds-mock/web-smoke.mjs    # Web UI in headless Chromium
pnpm exec vitest run packages/zerobounds packages/memory apps/cli/tests apps/desktop apps/desktop-host apps/desktop-publisher

# Desktop app in a loopback-only sandbox: Xvfb, the mock, a recording proxy, and a packet capture of
# anything that tries to leave loopback (results in /tmp/zb-run: outbound.txt, proxy.jsonl).
ZB_SANDBOX_UID=$(id -u) ZB_SANDBOX_GID=$(id -g) unshare -rnm tools/zerobounds-mock/desktop-sandbox.sh /tmp/zb-run \
  node tools/zerobounds-mock/desktop-smoke.mjs --theme light   # add --executable <AppImage> for the package
```

`desktop-update-e2e.mjs` (inside the same sandbox) and `cli-update-e2e.mjs` (inside `unshare -rn`) run two packaged releases against the local update service and a fake GitHub over TLS with a test-only CA: rollout, pull, forged feed, tampered download, downgrade, rollback, and the update itself (see the files for the commands).

`desktop-smoke.mjs` signs in through the browser flow, chats, reads the usage pill and the account spot, opens Plugins, Settings, Check for Updates and About, signs out, and pastes a key. Screenshots go to `/tmp/zb-desktop-shots`.

The upstream developer documentation under `docs/` still describes DeepSeek Harness.
