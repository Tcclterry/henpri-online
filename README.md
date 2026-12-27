# HENPRI · browser port

Public playable site: https://henpri-online.pages.dev/

This repository documents the free, serverless deployment of the HENPRI v1.0.2 browser port.

- The actual site is served by **Cloudflare Pages** (`henpri-online.pages.dev`), which is reachable from mainland China.
- Game volumes are split into 1 MiB chunks and served by a Pages Function that returns HTTP Range/206 responses. That avoids needing a VPS or keeping a home computer online.
- GitHub was tested as the data CDN, but GitHub Release downloads from this network were only around 77 KB/s, so it is not used for game data.

Adults only (18+). This is a non-official fan port; only distribute it if you have the rights to the original game assets.