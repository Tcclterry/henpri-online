# Cloudflare Pages 部署（无 VPS / 无需绑卡）

公网地址：**https://henpri-online.pages.dev/**

不依赖本机电脑、不需要 R2、不需要绑定支付方式。只使用 Cloudflare Pages 免费静态资源 + Functions（100,000 Functions 请求/天免费额度）。

## 当前方案（2026-12-28）：86 块静态预取 + 剧本前瞻 + 场景闸门

- 首屏前缀仍是 16 组 25 块（gzip 14.2MiB）；后台静态只预取 **25 组 61 块**（gzip 56.1MiB，覆盖到第一章前 12 次点击）。之前额外 90 块的静态预取已移除。
- 新增 `scenario-lookahead.json`（363 剧本 / 75,065 block / 8.61MiB）。Worker 通过新 wasm 导出 `web_debug_scenario()` 读取 Lua `scr.ip.file/block`，每 0.5 秒沿 `linknext + excall` 前瞻最多 200 block / 128MiB；带 12 块 trace extras（movie / 规则 UI / CG）。
- **场景闸门**：下一 block 的资源还没缓存时，Worker 拦截 pointerDown，页面显示“正在预载下一场景…”，资源就绪后自动补发这次点击。慢变成可见 Loading，而不是画面中同步卡死。目前只拦指针点击，键盘尚未走闸门。
- 公网验收：`pages-scenario-gate-final-2.log` 首章 46.7s、`HOSTED MODE OK`、60.0 ticks/s、`scenarioLoaded true`、186 个前瞻块、failed 0。`pages-scenario-gate-walk.log` 120 次快速点击 133.8s：真实同步缺块 **missingReads 0 / missingMs 0**、`scenarioGateWaits 2`、文本推进 106 条。82 个 Range 请求是后台前瞻下载，不是同步卡顿。

## 历史方案（2026-12-27 晚，字体子集化版）

### 文件与 Range

`build_assets.py` 把 18 个数据卷和 `henpri.wasm` 切成 **1 MiB 分块**（6,774 个），放进 `public/chunks/<id>/<nnnnn>`。`public/_worker.js` 接管请求：

- `/assets/HENPRI.pfs*`：把 `Range: bytes=start-end` 映射到 1 MiB 分块，返回 206 + Content-Range + Accept-Ranges
- `/henpri.wasm`：无 Range 时按序流式拼出 29 个分块（Cloudflare 自动 gzip，29.8MiB → 7.4MiB 压缩传输）
- 其他静态外壳：`env.ASSETS.fetch(request)`
- 整个站点约 6,8xx 个文件，低于 20,000 上限；单文件 25MiB 以下。

### 字体优化（内容改动，画质与游戏逻辑不变）

1. **懒加载**：在生效补丁卷 `HENPRI.pfs.060` 的 `system/table/list_windows.tbl` 中，把 `fontmax=10` 等长替换为 `fontmax=0`（1 处，大小不变）。`base_fontcache()` 不再启动时预载 `font01..font10` 全部字体（首屏访问原约 107MiB 字体）；字体仍保存在 PFS 中，引擎用到时再读。
2. **字体无损子集化**：收集全游戏 `.ast`/`.lua`/`.tbl`/`.csv`/`.iet`/`.ini`/`.txt` 的 5,263 个实际用字（加可打印 ASCII），用 `fontTools` 对 `HENPRI.pfs` 的 21 个 `.ttf/.otf` 字体保留全部 layout features 做子集，**166.8MiB → 37.7MiB**。按 PFS 原地写入并只更新记录 size（偏移不变），旧尾部填零。
   - 脚本：`apply_font_lazy.py`、`subset_fonts.py`（加 `--apply` 才修改）。
   - **原游戏目录未动**；`web/assets/HENPRI.pfs.060` 与 `HENPRI.pfs` 是独立副本（已断硬链接）。
   - 实测首帧访问块数 **134→28→21**，到第一章 **187→92→73**；本地第一章对白、60.0 ticks/s 通过。字体懒加载轮次 12 次连续点击最大慢 tick 68ms；场景前瞻轮次 12 次点击慢 tick 1 次 92ms、额外同步 Range 13→2 块。

### 预取（首章 73 块 + 场景前瞻 103 块 = 176 块）

按新访问表按连续性合并，最多 8MiB/组：

- **首屏前缀**：16 个 gzip 组、25 块、原始 25MiB → **14.2MiB**（`/prefetch/p00.gz`…`p15.gz`）；全部并行下载完才 `await` 回 `initialize()` 调 `web_start`，遮罩显示进度。
- **后台余量**：42 个 gzip 组、151 块、原始约151MiB → **144.6MiB**（`/prefetch/r00.gz`…`r41.gz`）；首屏出现后继续。前 13 块来自第一章后 12 次点击，随后 90 块来自再连续 120 次点击的新 PNG/OGG/过场数据；共 176 块。`build_prefetch_gz.py` 已处理 movie 文件末尾非整块。
- 并行度 6；Worker 用 `DecompressionStream('gzip')` 解压写入 Emscripten `LazyUint8Array.chunks`，失败自动回退原 Range。游戏期间正常按需读取完全不变。
- 生成：`python -X utf8 build_prefetch_gz.py`（读取 `boot-prefix.json` / `boot-rest.json`）；`build_assets.py` 会复制 `web/site/prefetch` 到 `public/prefetch`。

## 公网验收（最终）

最新 176 块版 `web/test-output/pages-scene-lookahead-final-3.log`：`HOSTED MODE OK`、第一章中文对白正常、**60.0 ticks/s**、page errors []、总耗时 **57.0 秒**；首屏 16/16 组、后台 25/42 组完成（queued 15、inFlight 2、failed 0）、`/assets/` GET 0。

- 本地同样的 120 次点击对比：扩展前额外 90 个同步 Range，扩展后 **0 个**；慢 tick 增量从 31 降到 12（脚本 CPU，最大约137ms）。
- **交互优先**：首屏后后台并发 6→2，且在 `web_start` 成功后才启动；同步读取未缓存块时只暂停启动新的后台组，**不 abort 进行中的组**（保留进度），读完 500ms 后恢复。首屏仍并发6。
- 调试字段：`prefetch.restPaused`、`restConcurrency`。此前曾短暂采用 abort 重下导致慢网标题卡住，已撤销；相关日志保留在 `pages-scene-lookahead-final-1/2.log`、`pages-yield-prefetch-probe-1.log`。
- 前代记录：`pages-yield-prefetch-final-1.log`（86块、51.0秒）、`pages-lookahead-save-final-1.log`（86块、206.5秒）；网络波动很大。

### 存档导出/导入

播放器工具栏有“导出存档 / 导入存档”：

- `exportSaves`（Worker 消息）读取 `/home/savedata` 下所有文件，作为 `{name, bytes}` 数组返回；页面把字节转 Base64 打包为 `{format:"henpri-save-bundle", version:1, files:[...]}` 的 JSON 下载。
- `importSaves` 校验并写回 `/home/savedata`（拒绝 `..` 等不安全路径），调用 `FS.syncfs(false)` 写入 IndexedDB，然后页面自动刷新。
- 测试：`web/test_save_export.py` 本地通过（`SAVE EXPORT/IMPORT OK`）：F1 写出 `save0102.png / save0102.dat / system.dat` → 导出 JSON → 添加探针文件 → 导入并刷新 → `debugSaves()` 能看到探针；page errors []。

## 重新生成并上传

```powershell
# 0. 若 web/assets 又从原始游戏硬链接重建，需要重新应用字体优化
python -X utf8 web\cloudflare\apply_font_lazy.py
python -X utf8 web\cloudflare\subset_fonts.py --apply

# 1. 生成 public/prefetch gzip 组、分块和 _worker.js
python -X utf8 web\cloudflare\build_prefetch_gz.py
python -X utf8 web\cloudflare\build_assets.py

# 2. Pages 部署要求 wrangler.jsonc 使用 pages_build_output_dir；Worker 部署配置必须临时换开
cd web\cloudflare
Copy-Item wrangler.jsonc wrangler.worker.jsonc -Force
Copy-Item wrangler.pages.jsonc wrangler.jsonc -Force
node ..\..\tools\node-wrangler\node_modules\wrangler\bin\wrangler.js pages deploy public `
  --project-name henpri-online --branch main --commit-dirty=true
Copy-Item wrangler.worker.jsonc wrangler.jsonc -Force
```

- 项目名 `henpri-online`；Workers 子域 `henpri-web`；wrangler OAuth 凭据在用户配置目录（勿分享）。
- 若想撤销：用 `HENPRIVer1.0.2\HENPRI.pfs.060` 与 `HENPRI.pfs` 恢复 `web/assets/` 对应文件，旧预取表备份在 `boot-prefix.json.before-fontlazy` 等。
- 预取表在字体优化后重新录制；若游戏文本或版本变化，需要重新录制并更新 `web/static/worker.js` 的 `BOOT_PREFIX_GROUPS` / `BOOT_REST_GROUPS`。

## 限制与其它

- 免费额度：每天 100,000 次 Functions 调用；这一版冷启动约 35 个 gzip 预取 + 十来个静态/HEAD = 约 50 个请求，理论上约 2,000 次冷启动/天，以 Cloudflare 面板为准。
- GitHub 仓库 <https://github.com/Tcclterry/henpri-online> 只作说明记录；Release 实测下载约 77KB/s，未作数据 CDN。
- workers.dev 子域被 DNS 污染，最终用 pages.dev；旧 Worker 仅备用。
- 成人向商业素材，Cloudflare 内容政策仍然适用。
- hosts 里的临时 GitHub 映射已从 `web\state\hosts.backup` 恢复。
