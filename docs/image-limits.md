---
title: Source image limits
description: Which source images the media stream accepts, how it finds a file's real format, and the contract the API copies to refuse such an upload earlier.
---

# Source image limits

This page lists what the service accepts as a **source** image, and how the API that stores uploads
learns it. Read it before you change a limit or the format detection.

## Size per format

| Format | Largest file |
|---|---|
| JPEG | 5 MiB |
| PNG | 8 MiB |
| WebP | 3 MiB |
| GIF | 2 MiB |
| TIFF | 10 MiB |
| AVIF | 10 MiB |
| SVG | 1 MiB |

Every source that Sharp reads is also held to its `limitInputPixels` (`SHARP_INPUT_PIXEL_LIMIT`, 16383 x
16383). That refuses a decompression bomb before a pixel is decoded.

The 7680 x 4320 pixel budget is not a source limit: it bounds the requested output size.

A source with an unsupported format, or a file over its size limit, is answered with the
[default image](caching.md#the-default-image). Its request is logged as `rejected`.

A source over the pixel limit gets the default image too, but it is logged differently. The request
says `fallback` with the error `InternalServerErrorException`, and an ERROR line carries Sharp's
message.

## The format comes from the bytes

The URL extension is never used. `ResourceFetcher` holds back the first kilobyte, detects the format
from it, and only then applies that format's limit.

- The limit applies to the declared `Content-Length` at once, and to every byte streamed after.
- Nothing reaches the temporary file before the format is known.
- The detected format also picks the SVG or raster pipeline, so limit and pipeline always agree.
- An SVG saved as `.png` gets the SVG limit, and a PNG saved as `.svg` gets the PNG limit.
- Anything else is refused. That includes gzip-compressed SVG, which Sharp would rasterise without
  sanitisation, and libvips' own `.v` format.
- A raster signature wins over SVG text inside the file. Some PNG metadata embeds an SVG icon.

## The contract

`contract/image-limits.json` publishes the byte limits and the pixel limit.
`grooveshop-django-api` copies it to `src/core/data/image-limits.json`, pinned by git id, and checks new
image uploads against it (`src/core/uploads.py`). An upload that would show as a placeholder is then
refused when it is made.

A weekly workflow in that repository fails when this file has changed and its copy has not.

To change a limit:

1. Change `image-limits.constant.ts` and `contract/image-limits.json` together.
   `image-limits-contract.spec.ts` fails until they agree.
2. Release this service.
3. Refresh the API's copy with its `.github/scripts/sync_upstream_sources.py`.

## Source files

| File | What it does |
|---|---|
| `src/MediaStream/common/constants/image-limits.constant.ts` | The limits |
| `src/MediaStream/Cache/utils/image-format-sniff.util.ts` | Format detection |
| `src/MediaStream/Cache/operations/resource-fetcher.service.ts` | Applies the limit while streaming |
| `src/MediaStream/Validation/services/resource-validation.service.ts` | The size check |
| `src/test/common/constants/image-limits-contract.spec.ts` | Holds the contract equal to the constants |
