---
kind: upgrade-guide
description: "Zerobounds 不再暂停对话并请求确认，仅在显式设置的单次对话限额用尽后停止新请求。"
---

# Zerobounds 单次对话限额默认关闭

[English](guide.md) | 中文

## 变更

过去，一次对话累计使用 2,000 万个提示词 token 或发出 1,500 个请求后，Web 和桌面端会询问是否继续，无界面模式则会停止。现在这两项设置的默认值都是 `0`（无本地限制）。如果设置了正数限额，达到限额后的下一个请求会返回 `QUOTA`，不再询问是否继续。账户配额、API 密钥限额和并发设置仍然生效。

## 迁移

1. 检查配置方案的 `cordis.patch.yml` 中的 `zerobounds` 条目。若不希望对话因本地限额而中断，请移除 `config.sessionMaxPromptTokens` 和 `config.sessionMaxRequests`，或将它们设为 `0`。
2. 若依靠原有阈值控制开支，请在 `config` 下设置 `sessionMaxPromptTokens: 20000000` 和 `sessionMaxRequests: 1500`。达到限额后，系统将停止新请求，不再提供追加额度的选项。
3. 重启应用，在对话中运行 `/usage`。对话用量一行只会列出你设置的限额。
