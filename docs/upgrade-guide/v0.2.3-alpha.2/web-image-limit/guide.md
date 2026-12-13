---
kind: upgrade-guide
description: "Web and Desktop now accept up to 10 images per message by default instead of 20."
---

# Web and Desktop limit each message to 10 images by default

English | [中文](guide.zh.md)

## Change

The Web bundle sets `attachment-local.config.maxImagesPerMessage` to 10 instead of inheriting 20. This affects custom model providers that use the same composer. Existing attachments remain readable.

## Migration

1. For Zerobounds, split larger batches into messages of at most 10 images. The API counts images in history too, so ask about each batch before sending the next one.
2. If a different provider accepts 20 images per request, set `config.maxImagesPerMessage: 20` on the `attachment-local` row in the profile’s `cordis.patch.yml` to restore the previous limit.
3. Restart the app and select a batch within the configured limit. Check that the composer displays a thumbnail for every image before sending.
