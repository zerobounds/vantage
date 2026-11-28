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
- The key is stored as `ZEROBOUNDS_API_KEY` in `~/.zerobounds/.credentials.yaml` (mode 600) and is never printed. `zb logout` removes it; revoke the key itself on the API keys page.
- `ZEROBOUNDS_BASE_URL` overrides `https://chat.zerobounds.org/api/v1`. `DSH_HOME` overrides `~/.zerobounds`.

## Usage and limits

- The Web UI shows `zb · 5h 41% (4h 38m) · week 37% (3d 2h) · key 26%` under the composer; it turns amber at 80% and red at 95%, with a notice when you cross each.
- `/usage` in a session prints the full report; `/usage-reset` lists banked resets and `/usage-reset confirm` spends one.
- `zb headless` prints per-turn tokens and the status line on stderr after each turn.
- `zb usage` prints the report without starting a session.
- `/zb-sessions` lists your API sessions; `/zb-rate up|down [comment]` rates the conversation and closes its API session.

## Privacy

No telemetry, update checks, DeepSeek account, or DeepSeek web search are enabled. Model requests go only to the Zerobounds API. `web_fetch` fetches the pages the model asks for directly.

## Testing without the real API

`tools/zerobounds-mock/server.mjs` is a local mock of the Zerobounds API (models, streaming chat with tool calls and reasoning, usage, resets, sessions, sign-in, and 401/429/503 cases).

```sh
node tools/zerobounds-mock/e2e.mjs          # CLI + headless end to end (run inside `unshare -rn` for no network)
node tools/zerobounds-mock/web-smoke.mjs    # Web UI in headless Chromium
pnpm exec vitest run packages/zerobounds apps/cli/tests/login.spec.ts
```

The upstream developer documentation under `docs/` still describes DeepSeek Harness.
