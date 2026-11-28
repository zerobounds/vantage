# zerobounds/ — Zerobounds provider and usage UI

| Package | Role |
|---|---|
| `zerobounds/` (`@deepseek-ai/dsh-zerobounds`) | Host plugin row `zerobounds` (in `dsh-base`): the `zerobounds` provider route on `ctx.llm` (OpenAI-compatible streaming chat completions, `GET /models` catalog with the `latest` alias, reasoning efforts off/low/high/max), one Zerobounds API session per harness Session (`start-session` + `Session` header), usage state from `GET /usage` and `X-Usage-*` headers, the `/usage`, `/usage-reset`, `/zb-sessions` and `/zb-rate` commands, the `zerobounds` Remote namespace (`snapshot`, `refresh`) and, with `statusLine: stderr` (headless), a per-turn token line, the status line and 80%/95% warnings on stderr. |
| `client-ui-zerobounds/` (`@deepseek-ai/dsh-client-ui-zerobounds`) | Web row `ui-zerobounds` (in `dsh-web-app`): the usage pill in `conversation.composer.dock`, polling the Host snapshot every 15 s (no model calls), amber at 80%, red at 95%, a toast when a threshold is crossed, and the `/usage` report as its tooltip. |

Configuration of the `zerobounds` row (all optional): `baseURL` (empty: `$ZEROBOUNDS_BASE_URL`, then `https://chat.zerobounds.org/api/v1`), `apiKeyEnv` (`ZEROBOUNDS_API_KEY`), `reasoningEffort` (`low`), `replayReasoning` (`false`), `sessions` (`true`), `streamIdleTimeoutMs` (600000), `usageRefreshMs` (60000), `warnPercent` (80), `criticalPercent` (95), `statusLine` (`off` | `stderr`), `maxRetries` (8), `maxRetryDelayMs` (120000).

Errors map to harness failure codes: 401/403 → `AUTH` (with a `zb login` hint), `quota_exceeded`/`key_quota_exceeded` → `QUOTA` (with the reset time and banked resets; not retried), `rate_limit_exceeded`/`too_many_running` → `RATE_LIMIT` and `capacity_starting` (503) → `SERVER` (both retried after `Retry-After`), `model_unavailable_in_region` → `MODEL_UNSUPPORTED`, `conversation_ended` → `CONTENT_REFUSED`.

Tests: `tests/adapter.spec.ts` runs against `tools/zerobounds-mock/server.mjs`.
