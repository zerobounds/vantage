---
kind: upgrade-guide
description: "Zerobounds no longer pauses chats for confirmation, and only explicit per-chat limits stop requests."
---

# Zerobounds chat limits are opt-in

English | [中文](guide.zh.md)

## Change

Web and Desktop used to ask whether to continue after 20 million prompt tokens or 1,500 requests in one chat. Headless runs stopped at those thresholds. Both settings now default to `0` (no local limit). If you set a positive limit, the next request after the chat reaches it fails with `QUOTA` instead of asking for confirmation. Account quotas, API key limits and concurrency settings still apply.

## Migration

1. Check the `zerobounds` row in your profile’s `cordis.patch.yml`. Remove `config.sessionMaxPromptTokens` and `config.sessionMaxRequests` or set them to `0` for uninterrupted chats.
2. If you relied on the previous thresholds to control spending, set `sessionMaxPromptTokens: 20000000` and `sessionMaxRequests: 1500` under `config`. These limits now stop new requests without offering an extension.
3. Restart the harness and run `/usage` in a chat. The chat line lists only the limits you set.
