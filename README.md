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

**Updates are off.** No feed is built in, the app never checks, and **Check for Updates…** says so. To turn them on later, package with `ZB_DESKTOP_UPDATE_URL=https://…/feed/` (a generic electron-updater feed, HTTPS only); the URL is sealed into the app, and `ZB_DESKTOP_UPDATE_URL` at launch overrides it.

The Windows and macOS configurations are branded too (`org.zerobounds.harness`, Z icons), but they are not built or tested here.

## Sandbox and safety defaults

In the default `workspace-write` mode:

- Commands run without network access (bubblewrap's own network namespace, Seatbelt's IP denial on macOS); a command that needs the network asks to run once with `danger-full-access`, which shows an approval prompt. Set `network: host` on the `sandbox-local` row to keep the host network. The Landlock fallback (Linux without bubblewrap) cannot cut the network.
- Commands and the file tools cannot read `~/.zerobounds/.credentials.yaml` or `~/.zerobounds/.env`, and the read and grep tools never return any `.credentials.yaml`. Tool results have stored credentials and `zbt_…` keys replaced with `[redacted credential]` before they are logged, shown or sent to the model.
- `.git/hooks`, `.git/config`, the workspace's `.env*` files, `.dsh`, `.agents/skills` and `AGENTS.md`/`CLAUDE.md` are read-only to commands and the file tools; changing them takes the same approval. (The Landlock fallback protects only through the file tools.)
- `web_fetch` reaches public addresses only (no loopback, private, link-local or metadata addresses); `allowPrivateAddresses: true` on the `web-fetch-http` row restores intranet fetches.
- `zb web` login links work once and for 15 minutes; open the printed link again in a browser that already signed in, or restart `zb web` for a new one. Browser sessions last as long as the `zb web` process.

## Privacy

No telemetry, product analytics, crash upload, update checks, DeepSeek account, or DeepSeek web search are enabled. Model requests go only to the Zerobounds API. `web_fetch` fetches the pages the model asks for directly.

The desktop app also has DeepSeek's product-analytics exporter, mandatory-update policy service, embedded Platform pages and Feishu test sign-in turned off, and Chromium's spellcheck dictionary download disabled. Crash reports stay in the local logs directory. Network use that happens only when you ask for it: model calls and sign-in (Zerobounds), `web_fetch`, plugin installs (npm registry), the sidebar Browser tab, and the optional plugin-market bundle if you switch it on.

## Testing without the real API

`tools/zerobounds-mock/server.mjs` is a local mock of the Zerobounds API (models, streaming chat with tool calls and reasoning, usage, resets, sessions, sign-in, and 401/429/503 cases).

```sh
node tools/zerobounds-mock/e2e.mjs          # CLI + headless end to end (run inside `unshare -rn` for no network)
node tools/zerobounds-mock/web-smoke.mjs    # Web UI in headless Chromium
pnpm exec vitest run packages/zerobounds apps/cli/tests apps/desktop apps/desktop-host apps/desktop-publisher

# Desktop app in a loopback-only sandbox: Xvfb, the mock, a recording proxy, and a packet capture of
# anything that tries to leave loopback (results in /tmp/zb-run: outbound.txt, proxy.jsonl).
ZB_SANDBOX_UID=$(id -u) ZB_SANDBOX_GID=$(id -g) unshare -rnm tools/zerobounds-mock/desktop-sandbox.sh /tmp/zb-run \
  node tools/zerobounds-mock/desktop-smoke.mjs --theme light   # add --executable <AppImage> for the package
```

`desktop-smoke.mjs` signs in through the browser flow, chats, reads the usage pill and the account spot, opens Plugins, Settings, Check for Updates and About, signs out, and pastes a key. Screenshots go to `/tmp/zb-desktop-shots`.

The upstream developer documentation under `docs/` still describes DeepSeek Harness.
