---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-11-29-agent-pacing-notices

[English](2026-11-29-agent-pacing-notices.md) | 中文

## 概述

为节奏守卫的提示新增 agent-pacing 生产者归属，并补上该 fork 尚未记录的 memory-index 归属。两者都使用既有的 notice 形态与文本内容。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

仍为 Session format V4。新读取方保留此前的每个 source kind 与事件字段。已发布的 V4 读取方接受 user 与 developer 消息中非空的未知生产者 kind，保留其元数据与文本，且已理解 notice 摘要。相同的 source 对象也出现在排队的 inbox 消息与已记录的标题请求消息中。agent-pacing kind 除了每个上下文生产者都会写入的 notice 形态与摘要之外，不携带自己的载荷，因此不认识该 kind 的读取方会把它渲染为带归属的提示，而不是用户输入。守卫自身的计数仅存在于进程内、从不持久化，因此恢复或派生 Session 只会把这些提示作为历史回放，不会重新获得检查点、阅读预算或领域归属。事件判别字段、头部、消息角色以及既有 source 含义均无变化。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/guard/agent-pacing：140 项测试通过，通过真实的 agent loop 覆盖了每一条注入提示与每一次拒绝。pnpm exec vitest run packages/zerobounds：113 项通过。pnpm exec vitest run packages/bundle packages/guard packages/shell/tool-bash packages/shell/tool-pwsh：740 项通过、8 项跳过。pnpm run typecheck：5 个 gate 通过。提示的 source 标签有直接断言：测试套件按 agent-pacing source kind 从 Session 日志中读回每条注入消息，并检查其 form 与 summary。

<a id="dev-note"></a>
## 开发备注

无。
