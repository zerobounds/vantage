---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-11-29-agent-pacing-notices

English | [中文](2026-11-29-agent-pacing-notices.zh.md)

## Summary

Adds agent-pacing producer attribution for the pacing guards' notices, and picks up the memory-index attribution the fork had not yet recorded. Both use the existing notice form and text content.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-11-29-agent-pacing-notices
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-19-cua-input-notices"
    after: "7cfd3528e61d17338b68f66341821be5e0bd0ee7d1a69e9f7febfbbb5474720f"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-19-cua-input-notices"
    after: "e784b52f9889ad23aaf666186fa4ef06e746ee2f086adb90a182c109126a8125"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-19-cua-input-notices"
    after: "a1d41275558a78d5ccd3d3cca2fe332f21127d0cbaf2986c41dc956243b4e21c"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-19-cua-input-notices"
    after: "6905c447e6f9e903237aa7e625d8305388797f940e28d84fb1655928f0f04148"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

This remains Session format V4. New readers retain every previous source kind and event field. Released V4 readers accept nonempty unknown producer kinds in user and developer messages, preserve their metadata and text, and already understand notice summaries. The same source objects occur in queued inbox messages and in recorded title-request messages. The agent-pacing kind carries no payload of its own beyond the notice form and summary every context producer already writes, so a reader that does not know the kind renders it as an attributed notice rather than as a user prompt. The guards' own counts are process-local and never persisted, so restoring or deriving a Session replays the notices as history without re-earning a checkpoint, a read budget or an ownership claim. No event discriminator, header, message role or existing source meaning changes.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/guard/agent-pacing: 140 tests passed, covering every injected notice and every refusal through a real agent loop. pnpm exec vitest run packages/zerobounds: 113 passed. pnpm exec vitest run packages/bundle packages/guard packages/shell/tool-bash packages/shell/tool-pwsh: 740 passed, 8 skipped. pnpm run typecheck: 5 gates passed. The notice source label is asserted directly: the suite reads every injected message back out of the Session log by its agent-pacing source kind and checks its form and summary.

<a id="dev-note"></a>
## Dev Note

None.
