---
kind: upgrade-guide
description: "Web 和桌面端每条消息默认允许的图片数量从 20 张降至 10 张。"
---

# Web 和桌面端每条消息默认最多可附加 10 张图片

[English](guide.md) | 中文

## 变更

Web bundle 将 `attachment-local.config.maxImagesPerMessage` 设为 10，不再沿用默认值 20。使用同一输入框的自定义模型提供方也受影响。已有附件仍可读取。

## 迁移

1. 使用 Zerobounds 时，将图片分批发送，每条消息最多附加 10 张。API 也会统计历史消息中的图片，请在发送下一批前问完当前这批图片的相关问题。
2. 如果其他提供方每次请求支持 20 张图片，可在 profile 的 `cordis.patch.yml` 中为 `attachment-local` 条目设置 `config.maxImagesPerMessage: 20`，恢复原先的上限。
3. 重启应用，选择一批数量不超过上限的图片。发送前确认每张图片都在输入框中显示缩略图。
