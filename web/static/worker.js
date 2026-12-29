/* global HenpriModule */
"use strict";

// Dedicated worker: loads the Emscripten module and exposes the game's PFS
// volumes to the engine.  The default hosted mode uses Emscripten lazy files:
// synchronous worker XHRs fetch only the needed 1 MiB chunks via HTTP Range.
// Local development mode can still mount a picked folder through WORKERFS.
// IndexedDB-backed saves are kept in the IDBFS mount at /home.

let Module = null;
let FS = null;
let initStarted = false;
let languageHint = "ja";
let running = false;
let syncInFlight = false;
let pendingFlush = false;
let saveTimer = 0;
let lastSaveWarning = "";
let videoFailureReported = false;
let ticker = 0;
let tickCount = 0;
let lastTickMs = 0;
let nextTickAt = 0;
let tickerPaused = false;
let maxTickMs = 0;
let longTickCount = 0;
let recentSlowTicks = [];
let releaseAllAfterTick = false;
let bulkReadCalls = 0;
let bulkReadXhrMs = 0;
let bulkReadCopyMs = 0;
let syncMissingReads = 0;
let syncMissingMs = 0;
const syncMissingLog = [];
let reportedMissingLogCount = 0;

function reportNewMissingReads() {
  if (syncMissingLog.length <= reportedMissingLogCount) return;
  for (let i = reportedMissingLogCount; i < syncMissingLog.length; i += 1) {
    const e = syncMissingLog[i];
    self.postMessage({ type: "henpri-console", err: false,
      text: "同步缺块：" + e.path + " 第" + e.chunk + "块（" + e.ms + "ms）" });
  }
  reportedMissingLogCount = syncMissingLog.length;
}

// The font-lazy + subset first-chapter access trace is merged into contiguous
// Range groups of at most 8 MiB.  The boot prefix (16 gzip groups / 25 MiB raw,
// 14.2 MiB compressed) is fetched in parallel BEFORE web_start; it covers the
// language screen and first rendered frame.  The remaining 25 groups / 61 MiB
// are fetched in the background after startup.  Results go directly into
// Emscripten's LazyUint8Array chunk cache so later sync reads do not wait on RTTs.
const PREFETCH_CHUNK_SIZE = 1048576;
const HENPRI_DIRECT_CHUNK_API = /\.pages\.dev$/i.test(location.hostname);
const HENPRI_CHUNK_API_CACHE_VERSION = "6";
const PREFETCH_CONCURRENCY = 6;
const PREFETCH_REST_CONCURRENCY = 2;
const PREFETCH_REST_PRIORITY = 7;
const PREFETCH_READ_RESUME_MS = 500;
// /henpri.wasm is served with a long-lived cache; this query string must be
// bumped whenever the WASM binary changes so phones never mix old wasm + new JS.
const WEB_CORE_CACHE_VERSION = "1925158";
const BOOT_PREFIX_GROUPS = [["HENPRI.pfs",0,1],["HENPRI.pfs.000",0,1],["HENPRI.pfs.010",0,1],["HENPRI.pfs.011",0,1],["HENPRI.pfs.012",0,1],["HENPRI.pfs.013",0,2],["HENPRI.pfs.014",0,2],["HENPRI.pfs.020",0,1],["HENPRI.pfs.060",0,2],["HENPRI.pfs",167,3],["HENPRI.pfs",385,1],["HENPRI.pfs",223,1],["HENPRI.pfs",95,3],["HENPRI.pfs",258,1],["HENPRI.pfs",221,1],["HENPRI.pfs.010",142,3]];
const BOOT_CN_EXTRA_GROUPS = [["HENPRI.pfs",181,2],["HENPRI.pfs",151,4],["HENPRI.pfs.010",54,3]];
const CN_UI_PREFETCH_GROUPS = [["HENPRI.pfs",179,1],["HENPRI.pfs.010",73,7]];
const CN_TITLE_REST_GROUPS = [["HENPRI.pfs",188,3],["HENPRI.pfs.010",83,5],["HENPRI.pfs",320,4],["HENPRI.pfs.010",330,1],["HENPRI.pfs",296,4],["HENPRI.pfs",521,3],["HENPRI.pfs",559,1],["HENPRI.pfs",353,4],["HENPRI.pfs",359,2]];
const BOOT_REST_GROUPS = [["HENPRI.pfs",182,1],["HENPRI.pfs.010",54,3],["HENPRI.pfs",173,3],["HENPRI.pfs",170,1],["HENPRI.pfs",188,3],["HENPRI.pfs.010",83,5],["HENPRI.pfs.060",2,1],["HENPRI.pfs",320,4],["HENPRI.pfs.010",330,1],["HENPRI.pfs",391,1],["HENPRI.pfs.020",50,1],["HENPRI.pfs.060",132,1],["HENPRI.pfs",296,4],["HENPRI.pfs",521,3],["HENPRI.pfs",559,1],["HENPRI.pfs",353,4],["HENPRI.pfs",359,2],["HENPRI.pfs",513,8],["HENPRI.pfs",112,3],["HENPRI.pfs",476,1],["HENPRI.pfs.011",772,2],["HENPRI.pfs",525,4],["HENPRI.pfs",363,1],["HENPRI.pfs.000",6,2],["HENPRI.pfs.000",4,1]];

const hostedFiles = new Map();
const prefetchQueue = [];
const prefetchQueuedIds = new Set();
let prefetchInFlight = 0;
let prefetchStarted = false;
let prefetchBootDone = 0;
let prefetchBootTotal = 0;
let prefetchBootComplete = false;
let prefetchBootResolve = null;
let prefetchRestDone = 0;
let prefetchRestTotal = 0;
let prefetchRestComplete = false;
let restPrefetchStarted = false;
let prefetchRequests = 0;
let prefetchBytes = 0;
let prefetchLoadedChunks = 0;
let prefetchFailed = 0;
let restPrefetchPaused = false;
let restResumeTimer = 0;
const activePrefetchJobs = new Set();
let scenarioLookahead = null;
let scenarioLookaheadLoading = false;
let scenarioTimer = 0;
let routesUnlocked = false;
let routesUnlockTries = 0;
let unlockRequested = false;
let scenarioLastSignature = "";
let scenarioFile = "";
let scenarioBlock = "";
const scenarioQueuedChunkIds = new Set();
let scenarioGatePending = null;
let scenarioGateTimer = 0;
let scenarioGateStartedAt = 0;
let scenarioGateWaits = 0;
let ctrlForwarded = false;
let ctrlBlockedNotified = false;

function listSaveFiles() {
  if (!FS) return "";
  const root = "/home/savedata";
  const lines = [];
  function walk(dir) {
    let names;
    try { names = FS.readdir(dir); } catch (_) { return; }
    for (const name of names) {
      if (name === "." || name === "..") continue;
      const path = `${dir}/${name}`;
      try {
        const stat = FS.stat(path);
        if (FS.isDir(stat.mode)) walk(path);
        else lines.push(`${path.slice(root.length + 1)} ${stat.size}`);
      } catch (_) { /* file may have been atomically replaced */ }
    }
  }
  walk(root);
  return lines.join("\n");
}

function collectSaveFiles() {
  const root = "/home/savedata";
  const files = [];
  function walk(dir) {
    let names;
    try { names = FS.readdir(dir); } catch (_) { return; }
    for (const name of names) {
      if (name === "." || name === "..") continue;
      const path = `${dir}/${name}`;
      try {
        const stat = FS.stat(path);
        if (FS.isDir(stat.mode)) walk(path);
        else {
          files.push({
            name: path.slice(root.length + 1),
            bytes: FS.readFile(path),
          });
        }
      } catch (_) { /* skip a file being atomically replaced */ }
    }
  }
  walk(root);
  return files;
}

async function importSaveFiles(entries) {
  if (!Array.isArray(entries)) throw new Error("存档包格式不对：files 不是数组");
  const root = "/home/savedata";
  let written = 0;
  for (const entry of entries) {
    const name = String((entry && entry.name) || "").replace(/\\/g, "/");
    const parts = name.split("/");
    if (!name || name.startsWith("/") || parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error(`存档包含不安全路径：${name}`);
    }
    let bytes = entry.bytes;
    if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
    else if (ArrayBuffer.isView(bytes)) bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!bytes || typeof bytes.length !== "number") throw new Error(`存档文件缺少数据：${name}`);
    const path = `${root}/${name}`;
    const slash = path.lastIndexOf("/");
    try { FS.mkdirTree(path.slice(0, slash)); } catch (_) { /* already present */ }
    FS.writeFile(path, bytes);
    written += 1;
  }
  await new Promise((resolve, reject) => {
    try {
      FS.syncfs(false, (error) => (error ? reject(error) : resolve()));
    } catch (error) {
      reject(error);
    }
  });
  return written;
}

function postStatus(text, title, detail) {
  self.postMessage({
    type: "henpri-status",
    text: text || "",
    title: title || text || "",
    detail: detail || "",
  });
}

function describeError(error) {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  if (error.stack) return String(error.stack);
  return String(error.message || error);
}

function postFatal(error) {
  self.postMessage({ type: "henpri-fatal", message: describeError(error) });
}

function syncSaves() {
  if (!FS || !running) return;
  if (syncInFlight) {
    pendingFlush = true;
    return;
  }
  syncInFlight = true;
  try {
    FS.syncfs(false, (error) => {
      syncInFlight = false;
      if (error) {
        const message = describeError(error);
        if (message !== lastSaveWarning) {
          lastSaveWarning = message;
          self.postMessage({ type: "henpri-console", err: true, text: `存档同步失败：${message}` });
        }
      } else {
        lastSaveWarning = "";
      }
      if (pendingFlush) {
        pendingFlush = false;
        syncSaves();
      }
    });
  } catch (error) {
    syncInFlight = false;
    self.postMessage({ type: "henpri-console", err: true, text: `存档同步异常：${describeError(error)}` });
  }
}

// Simulation runs at a fixed ~60 Hz inside the worker rather than being tied
// to the display refresh rate.  On 120/144/165 Hz screens the old rAF-driven
// loop ticked the engine that many times per second; this timer keeps the
// story clock and audio cadence steady while avoiding needless GPU/CPU load.
function stopTicker() {
  if (ticker) {
    clearTimeout(ticker);
    ticker = 0;
  }
}

function tickOnce() {
  ticker = 0;
  if (!running || tickerPaused) return;
  const now = performance.now();
  let dt = now - lastTickMs;
  lastTickMs = now;
  if (!Number.isFinite(dt) || dt < 0) dt = 0;
  // A slow HarmonyOS tick used to lose time: dt was capped at 100ms, so a
  // 200-500ms gap produced only 100ms of game clock + audio while the
  // AudioWorklet kept consuming.  Advance the same frame budget in <=100ms
  // slices (web_main's own clamp) instead of silently dropping the rest.
  if (dt > 200) dt = 200;
  const tickStartedAt = performance.now();
  try {
    const steps = Math.max(1, Math.ceil(dt / 100));
    for (let s = 0; s < steps; s += 1) {
      Module._web_frame(dt / steps);
      enforceCtrlUnreadLimit();
    }
    if (releaseAllAfterTick) {
      releaseAllAfterTick = false;
      Module._web_key_up_all();
    }
    if (Module._web_prefetch_step) {
      try {
        for (let i = 0; i < 3; i += 1) Module._web_prefetch_step();
      } catch (_) {
        // Predecoding is an optional latency optimization; never break the
        // simulation tick because of it.
      }
    }
    reportNewMissingReads();
  } catch (error) {
    running = false;
    postFatal(error);
    return;
  }
  const tickDuration = performance.now() - tickStartedAt;
  if (tickDuration > maxTickMs) maxTickMs = tickDuration;
  if (tickDuration > 25) {
    longTickCount += 1;
    recentSlowTicks.push({
      at: Math.round(tickStartedAt),
      ms: Math.round(tickDuration),
      tick: tickCount + 1,
    });
    if (recentSlowTicks.length > 12) recentSlowTicks.shift();
  }
  tickCount += 1;
  if (tickCount === 1) self.postMessage({ type: "henpri-first-frame" });
  if (tickCount % 15 === 0) self.postMessage({ type: "henpri-frame", ticks: tickCount });

  nextTickAt += 1000 / 60;
  const after = performance.now();
  if (nextTickAt < after) nextTickAt = after;
  ticker = setTimeout(tickOnce, Math.max(0, nextTickAt - after));
}

function enforceCtrlUnreadLimit() {
  if (!ctrlForwarded) return;
  let allowed = true;
  try {
    allowed = Module.ccall("web_debug_read_state", "number", [], []) !== 0;
  } catch (_) {
    return;
  }
  if (allowed) return;
  ctrlForwarded = false;
  Module._web_push_key(17, 0);
  if (!ctrlBlockedNotified) {
    ctrlBlockedNotified = true;
    self.postMessage({ type: "henpri-console", err: false,
      text: "已到未读文本，Ctrl 快进自动停止（设置里可允许跳未读）。" });
  }
}

function startTicker() {
  if (ticker || !running || tickerPaused) return;
  lastTickMs = performance.now();
  nextTickAt = lastTickMs + 1000 / 60;
  ticker = setTimeout(tickOnce, 1000 / 60);
}

function resourceSummary() {
  try {
    const entries = performance.getEntriesByType("resource") || [];
    return entries
      .filter((entry) => entry.duration > 25)
      .sort((a, b) => b.duration - a.duration)
      .slice(0, 12)
      .map((entry) => ({
        name: String(entry.name).split("/").pop().split("?")[0],
        ms: Math.round(entry.duration),
        at: Math.round(entry.startTime),
        bytes: entry.transferSize || 0,
      }));
  } catch (_) {
    return [];
  }
}

const predecodedImages = new Map();
const predecodePending = new Set();
let predecodePixels = 0;
const PREDECODE_PIXEL_BUDGET = 32 * 1024 * 1024;

function henpriPredecodeDims(key) {
  const entry = predecodedImages.get(key);
  return entry ? entry.width * 65536 + entry.height : 0;
}

function henpriPredecodeGet(key) {
  return predecodedImages.get(key) || null;
}

function trimPredecodedImages() {
  while (predecodePixels > PREDECODE_PIXEL_BUDGET && predecodedImages.size > 1) {
    const oldestKey = predecodedImages.keys().next().value;
    const oldest = predecodedImages.get(oldestKey);
    predecodedImages.delete(oldestKey);
    predecodePixels -= oldest.width * oldest.height;
  }
}

function henpriStartPredecode(key, bytes) {
  if (predecodedImages.has(key) || predecodePending.has(key)) return;
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return;
  predecodePending.add(key);
  let mime = "application/octet-stream";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) mime = "image/jpeg";
  else if (bytes[0] === 0x89 && bytes[1] === 0x50) mime = "image/png";
  else if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) mime = "image/webp";
  else if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) mime = "image/avif";
  createImageBitmap(new Blob([bytes], { type: mime }), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  })
    .then((bitmap) => {
      try {
        const width = bitmap.width;
        const height = bitmap.height;
        if (width < 1 || height < 1 || width > 16384 || height > 16384) {
          bitmap.close();
          return;
        }
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) {
          bitmap.close();
          return;
        }
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        const image = context.getImageData(0, 0, width, height);
        predecodedImages.set(key, { width, height, pixels: image.data });
        predecodePixels += width * height;
        trimPredecodedImages();
      } catch (_) {
        // Fall back to the normal synchronous stb_image decode.
      }
    })
    .catch(() => {})
    .finally(() => predecodePending.delete(key));
}

globalThis.henpriPredecodeDims = henpriPredecodeDims;
globalThis.henpriPredecodeGet = henpriPredecodeGet;
globalThis.henpriStartPredecode = henpriStartPredecode;

// Emscripten's stock LazyUint8Array.read forwards one byte at a time through
// contents.get(i).  For a 1-2 MiB background that alone costs tens of
// milliseconds in JS, even when the chunk is already cached, and several
// backgrounds loaded by one click add up to a visible freeze.  Copy whole
// cached chunks with Uint8Array.set instead; only the first access to a chunk
// still performs the synchronous range request.
function installBulkLazyRead(node, remoteUrl) {
  const data = node && node.contents;
  // data.getter is created lazily by cacheLength() on the first chunk access,
  // so do not require it here; accessing contents.chunkSize below triggers it.
  if (!data || !node.stream_ops) return;
  node.stream_ops.read = function bulkLazyRead(stream, buffer, offset, length, position) {
    const contents = stream.node.contents;
    if (!contents || position >= contents.length) return 0;
    const total = Math.min(contents.length - position, length);
    const chunkSize = contents.chunkSize;
    if (HENPRI_DIRECT_CHUNK_API && !contents.__henpriDirectChunkApi) {
      contents.__henpriDirectChunkApi = true;
      contents.getter = function directChunkGetter(chunkNum) {
        if (contents.chunks[chunkNum] === undefined) {
          const chunkUrl = new URL(remoteUrl);
          chunkUrl.searchParams.set("chunk", String(chunkNum));
          chunkUrl.searchParams.set("v", HENPRI_CHUNK_API_CACHE_VERSION);
          const xhr = new XMLHttpRequest();
          xhr.open("GET", chunkUrl.href, false);
          xhr.responseType = "arraybuffer";
          if (xhr.overrideMimeType) xhr.overrideMimeType("text/plain; charset=x-user-defined");
          xhr.send(null);
          if (!(xhr.status >= 200 && xhr.status < 300 || xhr.status === 304)) {
            throw new Error("chunk API HTTP " + xhr.status);
          }
          contents.chunks[chunkNum] = new Uint8Array(xhr.response || new ArrayBuffer(0));
        }
        return contents.chunks[chunkNum];
      };
    }
    let done = 0;
    let pausedForMissing = false;
    while (done < total) {
      const absolute = position + done;
      const chunkIndex = Math.floor(absolute / chunkSize);
      const chunkOffset = absolute - chunkIndex * chunkSize;
      const missing = !!contents.chunks && contents.chunks[chunkIndex] === undefined;
      if (missing && !pausedForMissing) {
        // A synchronous Range read is about to block the game.  Stop starting
        // new background groups until the read has returned (already running
        // groups finish normally and keep their downloaded progress).
        pauseRestPrefetchForRead();
        pausedForMissing = true;
      }
      const beforeGetter = performance.now();
      const chunk = contents.getter(chunkIndex);
      const copyStarted = performance.now();
      bulkReadXhrMs += copyStarted - beforeGetter;
      if (missing) {
        syncMissingReads += 1;
        const missingMs = copyStarted - beforeGetter;
        syncMissingMs += missingMs;
        if (syncMissingLog.length < 100) {
          let missingPath = "";
          for (const [name, info] of hostedFiles) {
            if (info.contents === contents) { missingPath = name; break; }
          }
          syncMissingLog.push({ path: missingPath, chunk: chunkIndex, ms: Math.round(missingMs) });
        }
      }
      const take = Math.min(chunk.length - chunkOffset, total - done);
      if (take <= 0) break;
      if (chunkOffset === 0 && take === chunk.length) {
        buffer.set(chunk, offset + done);
      } else {
        buffer.set(chunk.subarray(chunkOffset, chunkOffset + take), offset + done);
      }
      bulkReadCopyMs += performance.now() - copyStarted;
      done += take;
    }
    if (pausedForMissing) scheduleRestPrefetchResume();
    bulkReadCalls += 1;
    return done;
  };
}

function prefetchTaskId(task) {
  return task.path + "@" + task.start + ":" + task.count;
}

function pumpPrefetch() {
  while (prefetchQueue.length > 0) {
    const next = prefetchQueue[0];
    const priorityBypass = prefetchBootComplete && next && next.priority;
    if (prefetchBootComplete && restPrefetchPaused && !priorityBypass) break;
    const limit = prefetchBootComplete && next && next.priority
      ? PREFETCH_CONCURRENCY
      : (prefetchBootComplete ? PREFETCH_REST_CONCURRENCY : PREFETCH_CONCURRENCY);
    if (prefetchInFlight >= limit) break;
    const task = prefetchQueue.shift();
    prefetchInFlight += 1;
    prefetchRequests += 1;
    const controller = new AbortController();
    const job = { task, controller };
    activePrefetchJobs.add(job);
    runPrefetchTask(task, controller.signal).then(
      () => finishPrefetchTask(job),
      (error) => finishPrefetchTask(job, error)
    );
  }
}

function finishPrefetchTask(job, error) {
  const task = job.task;
  activePrefetchJobs.delete(job);
  prefetchInFlight -= 1;
  const id = prefetchTaskId(task);
  if (error && (error.name === "AbortError" || job.controller.signal.aborted)) {
    // A synchronous read is waiting: put the task back at the front, but do
    // not count it as completed or failed.  The idle timer resumes the queue.
    prefetchQueue.unshift(task);
    pumpPrefetch();
    return;
  }
  if (error) prefetchFailed += 1;
  prefetchQueuedIds.delete(id);
  if (task.boot) {
    prefetchBootDone += 1;
    if (prefetchBootDone >= prefetchBootTotal) {
      prefetchBootComplete = true;
      self.postMessage({
        type: "henpri-console",
        err: false,
        text: "首屏资源并行预载完成：" + prefetchLoadedChunks + " 个 1 MiB 块，"
          + Math.round(prefetchBytes / 1048576) + " MiB，失败 " + prefetchFailed + " 个请求。",
      });
      if (prefetchBootResolve) {
        const resolve = prefetchBootResolve;
        prefetchBootResolve = null;
        resolve();
      }
    } else if (prefetchBootDone % 4 === 0) {
      postStatus(
        "正在并行预载首屏资源…",
        "正在加速首屏加载…",
        "已完成 " + prefetchBootDone + " / " + prefetchBootTotal + " 组；完成后自动继续启动。"
      );
    }
  }
  if (task.rest) {
    prefetchRestDone += 1;
    if (prefetchRestDone >= prefetchRestTotal && prefetchRestTotal > 0) {
      prefetchRestComplete = true;
      self.postMessage({
        type: "henpri-console",
        err: false,
        text: "后续剧情资源后台预载完成："
          + Math.round(prefetchBytes / 1048576) + " MiB，失败 " + prefetchFailed + " 个请求。",
      });
      // Do not compete with the static first-chapter prefetch.  Start the
      // script-aware look-ahead only after this queue has finished.
      pollScenarioLookahead();
    }
  }
  pumpPrefetch();
}

function pauseRestPrefetchForRead() {
  if (!prefetchBootComplete) return;
  if (prefetchQueue.some(task => task.priority) ||
      Array.from(activePrefetchJobs).some(job => job.task.priority)) return;
  restPrefetchPaused = true;
  if (restResumeTimer) {
    clearTimeout(restResumeTimer);
    restResumeTimer = 0;
  }
}

function scheduleRestPrefetchResume() {
  if (!prefetchBootComplete) return;
  if (restResumeTimer) clearTimeout(restResumeTimer);
  restResumeTimer = setTimeout(() => {
    restResumeTimer = 0;
    restPrefetchPaused = false;
    pumpPrefetch();
  }, PREFETCH_READ_RESUME_MS);
}

async function runPrefetchTask(task, signal) {
  const info = hostedFiles.get(task.path);
  if (!info) {
    prefetchFailed += 1;
    return;
  }
  const startByte = task.start * PREFETCH_CHUNK_SIZE;
  const endByte = Math.min(info.size - 1, (task.start + task.count) * PREFETCH_CHUNK_SIZE - 1);
  if (startByte > endByte) return;
  const cachedChunks = info.contents && info.contents.chunks;
  if (cachedChunks) {
    let missing = false;
    for (let i = 0; i < task.count; i += 1) {
      if (cachedChunks[task.start + i] === undefined) { missing = true; break; }
    }
    if (!missing) return;
  }
  const expected = endByte - startByte + 1;
  let buffer = null;
  if (task.gz && typeof DecompressionStream === "function") {
    try {
      const gzUrl = new URL(task.gz + "?v=5", self.location.href).href;
      let gzResponse = null;
      try {
        if (typeof caches !== "undefined") {
          const cache = await caches.open("henpri-boot-prefetch-" + WEB_CORE_CACHE_VERSION);
          gzResponse = await cache.match(gzUrl);
        }
      } catch (_) { /* Cache Storage can be unavailable in private modes */ }
      if (!gzResponse) gzResponse = await fetch(gzUrl, signal ? { signal } : undefined);
      if (gzResponse.status === 200) {
        const encoding = (gzResponse.headers.get("content-encoding") || "").toLowerCase();
        if (encoding.includes("gzip")) {
          // The browser/edge already inflated it.
          buffer = new Uint8Array(await gzResponse.arrayBuffer());
        } else {
          const stream = gzResponse.body.pipeThrough(new DecompressionStream("gzip"));
          buffer = new Uint8Array(await new Response(stream).arrayBuffer());
        }
        if (buffer.length !== expected) buffer = null;
      }
    } catch (error) {
      if (signal && signal.aborted) throw error;
      buffer = null;
    }
  }
  if (!buffer) {
    // Fallback to the normal on-demand Range path if the compressed prefetch
    // asset is unavailable (or DecompressionStream is unsupported).
    let response;
    try {
      response = await fetch(info.url, {
        headers: { Range: "bytes=" + startByte + "-" + endByte },
        signal,
      });
    } catch (error) {
      if (signal && signal.aborted) throw error;
      prefetchFailed += 1;
      return;
    }
    if (response.status !== 206) {
      prefetchFailed += 1;
      return;
    }
    try {
      buffer = new Uint8Array(await response.arrayBuffer());
    } catch (_) {
      prefetchFailed += 1;
      return;
    }
  }
  if (buffer.length !== expected) {
    prefetchFailed += 1;
    return;
  }
  prefetchBytes += buffer.length;
  const chunks = info.contents.chunks;
  for (let i = 0; i < task.count; i += 1) {
    const index = task.start + i;
    if (chunks[index] !== undefined) continue;
    const from = i * PREFETCH_CHUNK_SIZE;
    const to = Math.min(buffer.length, from + PREFETCH_CHUNK_SIZE);
    chunks[index] = buffer.subarray(from, to);
    prefetchLoadedChunks += 1;
  }
}

function enqueuePrefetch(task) {
  const id = prefetchTaskId(task);
  if (prefetchQueuedIds.has(id)) return;
  prefetchQueuedIds.add(id);
  prefetchQueue.push(task);
  pumpPrefetch();
}

function startBootPrefetch() {
  if (prefetchStarted) return Promise.resolve();
  prefetchStarted = true;
  const tasks = [];
  for (let index = 0; index < BOOT_PREFIX_GROUPS.length; index += 1) {
    const [path, start, count] = BOOT_PREFIX_GROUPS[index];
    const info = hostedFiles.get(path);
    if (!info) continue;
    tasks.push({
      path,
      start,
      count,
      boot: true,
      gz: "prefetch/p" + String(index).padStart(2, "0") + ".gz",
    });
  }
  if (languageHint === "cn") {
    for (let i = 0; i < BOOT_CN_EXTRA_GROUPS.length; i += 1) {
      const [path, start, count] = BOOT_CN_EXTRA_GROUPS[i];
      const info = hostedFiles.get(path);
      if (!info) continue;
      tasks.push({ path, start, count, boot: true,
        gz: "prefetch/p" + String(BOOT_PREFIX_GROUPS.length + i).padStart(2, "0") + ".gz" });
    }
  }
  prefetchBootTotal = tasks.length;
  if (prefetchBootTotal === 0) {
    prefetchBootComplete = true;
    return Promise.resolve();
  }
  const promise = new Promise((resolve) => { prefetchBootResolve = resolve; });
  self.postMessage({
    type: "henpri-console",
    err: false,
    text: "正在并行预载首屏资源（" + tasks.length + " 个 gzip 组，压缩后约 "
      + (languageHint === "cn" ? "21.6" : "14.2") + " MiB）…",
  });
  for (const task of tasks) enqueuePrefetch(task);
  return promise;
}

let cnTitlePrefetchStarted = false;
let cnUiPrefetchStarted = false;

function startCnTitlePrefetch() {
  if (cnTitlePrefetchStarted || languageHint !== "cn" || !prefetchBootComplete) return;
  cnTitlePrefetchStarted = true;
  for (const [path, start, count] of CN_TITLE_REST_GROUPS) {
    const index = BOOT_REST_GROUPS.findIndex(([p, s, c]) => p === path && s === start && c === count);
    if (index < 0 || !hostedFiles.get(path)) continue;
    enqueuePrefetch({
      path, start, count, rest: true, priority: true,
      gz: "prefetch/r" + String(index).padStart(2, "0") + ".gz",
    });
  }
}

function startCnUiPrefetch() {
  if (cnUiPrefetchStarted || languageHint !== "cn" || !prefetchBootComplete) return;
  cnUiPrefetchStarted = true;
  for (let i = CN_UI_PREFETCH_GROUPS.length - 1; i >= 0; i -= 1) {
    const [path, start, count] = CN_UI_PREFETCH_GROUPS[i];
    if (!hostedFiles.get(path)) continue;
    const task = { path, start, count, priority: true,
      gz: "prefetch/p" + String(BOOT_PREFIX_GROUPS.length + BOOT_CN_EXTRA_GROUPS.length + i).padStart(2, "0") + ".gz" };
    const id = prefetchTaskId(task);
    if (prefetchQueuedIds.has(id)) continue;
    prefetchQueuedIds.add(id);
    let at = prefetchQueue.findIndex((queued) => !queued.priority);
    if (at < 0) at = prefetchQueue.length;
    prefetchQueue.splice(at, 0, task);
  }
  pumpPrefetch();
}

function startRestPrefetch() {
  if (restPrefetchStarted) return;
  restPrefetchStarted = true;
  const tasks = [];
  for (let index = 0; index < BOOT_REST_GROUPS.length; index += 1) {
    const [path, start, count] = BOOT_REST_GROUPS[index];
    const info = hostedFiles.get(path);
    if (!info) continue;
    tasks.push({
      path,
      start,
      count,
      rest: true,
      priority: index < PREFETCH_REST_PRIORITY,
      gz: "prefetch/r" + String(index).padStart(2, "0") + ".gz",
    });
  }
  prefetchRestTotal = tasks.length;
  if (prefetchRestTotal === 0) {
    prefetchRestComplete = true;
    return;
  }
  for (const task of tasks) enqueuePrefetch(task);
}

function enqueueScenarioTask(path, start, count) {
  const task = { path, start, count, priority: true };
  const id = prefetchTaskId(task);
  if (prefetchQueuedIds.has(id)) {
    const index = prefetchQueue.findIndex((queued) => prefetchTaskId(queued) === id);
    if (index >= 0) {
      const queued = prefetchQueue[index];
      queued.priority = true;
      if (index > 0) {
        prefetchQueue.splice(index, 1);
        prefetchQueue.unshift(queued);
      }
    } else {
      for (const job of activePrefetchJobs) {
        if (prefetchTaskId(job.task) === id) job.task.priority = true;
      }
    }
    return;
  }
  prefetchQueuedIds.add(id);
  prefetchQueue.unshift(task);
}

function promoteNearScenarioTasks(file, block) {
  if (!scenarioLookahead || !block) return false;
  const scripts = scenarioLookahead.scripts || {};
  let currentScript = scripts[file] || scripts[file.toLowerCase()];
  if (!currentScript || !currentScript[block]) return false;
  let name = block;
  const wantedByPath = new Map();
  for (let depth = 0; depth < 3 && name; depth += 1) {
    const info = currentScript[name];
    if (!info) break;
    for (const [path, start, count] of info.tasks || []) {
      let ranges = wantedByPath.get(path);
      if (!ranges) { ranges = []; wantedByPath.set(path, ranges); }
      ranges.push([start, start + count]);
    }
    let nextName = info.next || "";
    if (info.excall) {
      const target = scripts[info.excall] || scripts[info.excall.toLowerCase()];
      if (target) {
        currentScript = target;
        nextName = Object.keys(target)[0] || "";
      }
    }
    name = nextName;
  }
  if (!wantedByPath.size || !prefetchQueue.length) return false;
  const promoted = [];
  const rest = [];
  for (const task of prefetchQueue) {
    const ranges = wantedByPath.get(task.path);
    let hit = false;
    if (ranges) {
      const end = task.start + task.count;
      for (const [start, stop] of ranges) {
        if (task.start < stop && start < end) { hit = true; break; }
      }
    }
    if (hit) {
      task.priority = true;
      promoted.push(task);
    } else {
      rest.push(task);
    }
  }
  if (!promoted.length) return false;
  prefetchQueue.length = 0;
  for (const task of promoted) prefetchQueue.push(task);
  for (const task of rest) prefetchQueue.push(task);
  return true;
}

function scheduleScenarioLookahead(file, block) {
  if (!scenarioLookahead || !block) return;
  const scripts = scenarioLookahead.scripts || {};
  let currentScript = scripts[file] || scripts[file.toLowerCase()];
  if (!currentScript || !currentScript[block]) return;
  let name = block;
  let budget = 128 * 1024 * 1024;
  const chunks = [];
  // Extras are tiny and used later, but queue them first so they are ready
  // before the trace reaches them.  They are deliberately NOT in the gate's
  // visualTasks list.
  for (const [path, start, count] of scenarioLookahead.extras || []) {
    const hosted = hostedFiles.get(path);
    if (!hosted) continue;
    for (let i = 0; i < count; i += 1) {
      const chunkIndex = start + i;
      const chunkId = path + "@" + chunkIndex;
      if (scenarioQueuedChunkIds.has(chunkId)) continue;
      if (hosted.contents.chunks && hosted.contents.chunks[chunkIndex] !== undefined) continue;
      scenarioQueuedChunkIds.add(chunkId);
      chunks.push([path, chunkIndex]);
    }
  }
  for (let depth = 0; depth < 200 && name && budget > 0; depth += 1) {
    const info = currentScript[name];
    if (!info) break;
    for (const [path, start, count] of info.tasks || []) {
      const hosted = hostedFiles.get(path);
      if (!hosted) continue;
      for (let i = 0; i < count; i += 1) {
        const chunkIndex = start + i;
        const chunkId = path + "@" + chunkIndex;
        if (scenarioQueuedChunkIds.has(chunkId)) continue;
        if (hosted.contents.chunks && hosted.contents.chunks[chunkIndex] !== undefined) continue;
        scenarioQueuedChunkIds.add(chunkId);
        chunks.push([path, chunkIndex]);
        budget -= PREFETCH_CHUNK_SIZE;
        if (budget <= 0) break;
      }
      if (budget <= 0) break;
    }
    let nextName = info.next || "";
    if (info.excall) {
      const target = scripts[info.excall] || scripts[info.excall.toLowerCase()];
      if (target) {
        currentScript = target;
        nextName = Object.keys(target)[0] || "";
      }
    }
    name = nextName;
  }
  if (!chunks.length) {
    promoteNearScenarioTasks(file, block);
    pumpPrefetch();
    return;
  }
  // Coalesce only chunks that are adjacent in STORY order.  Grouping by path
  // would put every chunk of the first volume ahead of the next block's
  // smaller, later file and make the gate wait for a whole 200-block window.
  const tasks = [];
  let i = 0;
  while (i < chunks.length) {
    const path = chunks[i][0];
    let j = i;
    while (j + 1 < chunks.length && j - i + 1 < 8
      && chunks[j + 1][0] === path && chunks[j + 1][1] === chunks[j][1] + 1) j += 1;
    tasks.push([path, chunks[i][1], j - i + 1]);
    i = j + 1;
  }
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    enqueueScenarioTask(tasks[i][0], tasks[i][1], tasks[i][2]);
  }
  promoteNearScenarioTasks(file, block);
  pumpPrefetch();
}

function pollScenarioLookahead() {
  if (!running || !scenarioLookahead) return;
  if (!cnUiPrefetchStarted && languageHint === "cn" && prefetchBootComplete) {
    try {
      const titleHit = Module.ccall("web_debug_hit", "string", ["number", "number"], [238, 845]) || "";
      if (titleHit.indexOf("500.d.1") >= 0) startCnUiPrefetch();
    } catch (_) { /* hit test is best-effort */ }
  }
  if (unlockRequested && !routesUnlocked) {
    routesUnlockTries += 1;
    try {
      const unlockResult = Module.ccall("web_unlock_routes", "number", [], []);
      if (unlockResult === 1) {
        routesUnlocked = true;
        self.postMessage({ type: "henpri-console", err: false,
          text: "全章节解锁完成（SCENARIOS 已开放）。" });
      } else if (routesUnlockTries === 1 || routesUnlockTries % 20 === 0) {
        self.postMessage({ type: "henpri-console", err: false,
          text: "全章节解锁等待 gscr 就绪（返回值 " + unlockResult + "）。" });
      }
    } catch (error) {
      if (routesUnlockTries === 1 || routesUnlockTries % 20 === 0) {
        self.postMessage({ type: "henpri-console", err: true,
          text: "全章节解锁异常：" + describeError(error) });
      }
    }
  }
  let raw = "";
  try {
    raw = Module.ccall("web_debug_scenario", "string", [], []);
  } catch (_) {
    return;
  }
  const match = /^file=(\S+) block=(\S*) count=(\S*)/.exec(raw || "");
  if (!match) return;
  const file = match[1].replace(/^.*[\\/]/, "").replace(/\.ast$/i, "");
  const block = match[2];
  scenarioFile = file;
  scenarioBlock = block;
  const signature = file + "|" + block;
  if (signature === scenarioLastSignature) return;
  scenarioLastSignature = signature;
  scheduleScenarioLookahead(file, block);
}

function scenarioNextTasks() {
  if (!scenarioLookahead || !scenarioFile || !scenarioBlock) return null;
  const scripts = scenarioLookahead.scripts || {};
  const script = scripts[scenarioFile] || scripts[scenarioFile.toLowerCase()];
  const current = script && script[scenarioBlock];
  if (!current) return null;
  let target = script;
  let name = current.next || "";
  if (current.excall) {
    const nextScript = scripts[current.excall] || scripts[current.excall.toLowerCase()];
    if (nextScript) {
      target = nextScript;
      if (!name) name = Object.keys(nextScript)[0] || "";
    }
  }
  const nextInfo = name && target[name];
  if (!nextInfo) return null;
  // For normal story blocks also wait for the small set of non-visual tasks
  // (voice/SE/fg parts), otherwise the visual-only gate lets the click pass
  // and the new block synchronously blocks on those chunks.  Very large task
  // lists (e.g. pack/special blocks) keep the visual-only behaviour so they
  // cannot stall the whole 200-block lookahead window.
  const allTasks = nextInfo.tasks || [];
  let allChunkCount = 0;
  for (const [, , count] of allTasks) allChunkCount += count;
  if (allChunkCount > 0 && allChunkCount <= 12) return allTasks;
  return nextInfo.visualTasks !== undefined ? nextInfo.visualTasks : (nextInfo.tasks || []);
}

function scenarioNextReady() {
  const tasks = scenarioNextTasks();
  if (!tasks) return true;
  for (const [path, start, count] of tasks) {
    const hosted = hostedFiles.get(path);
    if (!hosted) continue;
    const chunks = hosted.contents.chunks;
    for (let i = 0; i < count; i += 1) {
      if (!chunks || chunks[start + i] === undefined) return false;
    }
  }
  return true;
}

function scheduleScenarioGateCheck(delay = 200) {
  if (scenarioGateTimer) return;
  scenarioGateTimer = setTimeout(checkScenarioGate, delay);
}

function checkScenarioGate() {
  scenarioGateTimer = 0;
  if (!scenarioGatePending) return;
  if (!scenarioNextReady()) {
    if (performance.now() - scenarioGateStartedAt > 30000) {
      self.postMessage({ type: "henpri-console", err: true,
        text: "场景预载等待超过 30 秒，先放行这次点击。" });
    } else {
      scheduleScenarioGateCheck();
      return;
    }
  }
  const point = scenarioGatePending;
  scenarioGatePending = null;
  self.postMessage({ type: "henpri-gate", active: false });
  Module._web_pointer_move(point.x, point.y);
  Module._web_pointer_down(point.x, point.y);
  Module._web_pointer_up(point.x, point.y);
}

function currentUiName() {
  try {
    const raw = Module.ccall("web_debug_scenario", "string", [], []);
    const match = /(?:^|\s)ui=(\S*)/.exec(raw || "");
    return match ? match[1] : "";
  } catch (_) {
    return "";
  }
}

function pointerBypassesScenarioGate(msg) {
  if (currentUiName()) return true;
  try {
    const hit = Module.ccall("web_debug_hit", "string", ["number", "number"],
      [msg.x | 0, msg.y | 0]);
    if (hit && hit.includes(".mw.bt.dc.")) return true;
  } catch (_) { /* optional diagnostic */ }
  return false;
}

function cancelScenarioGate() {
  if (!scenarioGatePending) return;
  scenarioGatePending = null;
  if (scenarioGateTimer) {
    clearTimeout(scenarioGateTimer);
    scenarioGateTimer = 0;
  }
  self.postMessage({ type: "henpri-gate", active: false });
}

function holdPointerForScenarioIfNeeded(msg) {
  if (!scenarioLookahead) return false;
  if (pointerBypassesScenarioGate(msg)) return false;
  if (scenarioGatePending) return true;
  if (scenarioNextReady()) return false;
  scenarioGatePending = { x: msg.x | 0, y: msg.y | 0 };
  scenarioGateStartedAt = performance.now();
  scenarioGateWaits += 1;
  self.postMessage({
    type: "henpri-gate",
    active: true,
    title: "正在预载下一场景…",
    detail: "网络较慢，当前场景资源下载完成后会自动继续。",
  });
  scheduleScenarioGateCheck();
  return true;
}

async function loadScenarioLookahead() {
  if (scenarioLookahead || scenarioLookaheadLoading) return;
  scenarioLookaheadLoading = true;
  try {
    const response = await fetch(new URL("scenario-lookahead.json", self.location.href));
    if (!response.ok) throw new Error("scenario-lookahead HTTP " + response.status);
    scenarioLookahead = await response.json();
    self.postMessage({ type: "henpri-console", err: false,
      text: "剧本前瞻索引已加载：" + Object.keys(scenarioLookahead.scripts || {}).length + " 个剧本。" });
    if (!scenarioTimer) scenarioTimer = setInterval(pollScenarioLookahead, 100);
    pollScenarioLookahead();
  } catch (error) {
    self.postMessage({ type: "henpri-console", err: true,
      text: "剧本前瞻索引加载失败（不影响游戏）：" + describeError(error) });
  } finally {
    scenarioLookaheadLoading = false;
  }
}

async function mountHostedGame(assetBase, initialBase) {
  const base = new URL(assetBase || initialBase || "./assets/", self.location.href);
  if (!base.pathname.endsWith("/")) base.pathname += "/";

  postStatus(
    "正在获取在线资源清单…",
    "正在连接在线资源…",
    "只需要下载一个很小的资源清单；游戏包会按需分段读取。"
  );
  let response;
  try {
    response = await fetch(new URL("manifest.json", base), { cache: "no-store" });
  } catch (error) {
    throw new Error(`无法访问在线资源清单：${describeError(error)}`);
  }
  if (!response.ok) {
    throw new Error(`在线资源清单返回 HTTP ${response.status}（${new URL("manifest.json", base).href}）`);
  }
  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error("manifest.json 中没有 files 列表");
  }
  if (!manifest.files.some((entry) => entry && entry.path === "HENPRI.pfs")) {
    throw new Error("manifest.json 缺少必需的 HENPRI.pfs");
  }

  postStatus(
    `已取得在线清单：${manifest.files.length} 个数据卷`,
    "正在建立按需读取映射…",
    "不会在开始时下载 6.6 GB；引擎第一次读到哪一段就只取那一段。"
  );

  try { FS.mkdir("/game"); } catch (_) { /* already present */ }
  for (const entry of manifest.files) {
    const rel = String(entry && entry.path || "").replace(/^\/+/, "");
    if (!rel || rel.includes("..")) throw new Error(`manifest 包含非法路径：${entry && entry.path}`);
    const slash = rel.lastIndexOf("/");
    const parent = slash >= 0 ? `/game/${rel.slice(0, slash)}` : "/game";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    if (slash >= 0) {
      try { FS.mkdirTree(parent); } catch (_) { /* already present */ }
    }
    const remoteUrl = new URL(rel.split("/").map(encodeURIComponent).join("/"), base).href;
    // Lazy files use synchronous XHR Range requests inside this worker.  Each
    // requested 1 MiB chunk is cached in JS memory for the session.
    const node = FS.createLazyFile(parent, name, remoteUrl, true, false);
    installBulkLazyRead(node, remoteUrl);
    hostedFiles.set(rel, {
      contents: node.contents,
      url: remoteUrl,
      size: Number(entry.size),
    });
  }
  postStatus(
    "正在并行预载首屏资源…",
    "正在加速首屏加载…",
    "首屏资源会先并行预载；完成后自动启动游戏。后续资源会在后台继续加载。"
  );
  await startBootPrefetch();
}

async function initialize(message) {
  if (initStarted) return;
  initStarted = true;
  unlockRequested = !!message.unlockAll;
  languageHint = message.languageHint === "cn" ? "cn" : "ja";

  try {
    const hosted = message.mode === "hosted";
    postStatus(
      hosted ? "正在加载在线试玩核心…" : "正在加载 henpri.js…",
      "正在加载浏览器原生核心…",
      "首次需要下载约 2 MB WebAssembly；游戏数据另按需读取。"
    );

    importScripts("./henpri.js");
    if (typeof HenpriModule !== "function") {
      throw new Error("henpri.js 没有导出 HenpriModule。请重新构建 Web 核心。");
    }

    let printed = 0;
    Module = await HenpriModule({
      canvas: message.canvas,
      ...(message.coreModule ? {
        instantiateWasm: (imports, successCallback) => {
          WebAssembly.instantiate(message.coreModule, imports).then(
            (instance) => successCallback(instance, message.coreModule),
            (error) => postFatal(error)
          );
          return {};
        },
      } : {}),
      locateFile: (file) => {
        const url = new URL(file, self.location.href);
        if (file === "henpri.wasm") url.searchParams.set("v", WEB_CORE_CACHE_VERSION);
        return url.href;
      },
      print: (text) => {
        if (printed < 120) {
          printed += 1;
          self.postMessage({ type: "henpri-console", text });
        }
      },
      printErr: (text) => {
        // The Artemis logger mirrors everything (including its high-volume
        // INFO / tag[trace] chatter) to stderr.  Keep only actionable lines;
        // the C++ host reports its own failures via henpri-host-event.
        if (typeof text === "string" && text.startsWith("[Artemis] [INFO]")) {
          // Click diagnostics are low-volume and crucial when testing input
          // routing; other INFO lines are the engine's high-volume tag trace.
          if (!text.includes(" click:")) return;
          if (printed < 120) {
            printed += 1;
            self.postMessage({ type: "henpri-console", err: false, level: "INFO", text });
          }
          return;
        }
        if (typeof text === "string" && text.includes("tag[trace]:")) return;
        if (typeof text === "string" && text.includes("video: decoder failed")) {
          // The Web demo intentionally omits FFmpeg/WMV codecs.  A missing
          // decorative OGV layer is non-fatal; report it once, then let the
          // narrative continue without flooding the log on every click.
          if (videoFailureReported) return;
          videoFailureReported = true;
          text = text + "（Web 试玩版未启用视频解码，已跳过该视频层）";
        }
        if (printed < 120) {
          printed += 1;
          let level = "WARN";
          if (typeof text === "string" && text.includes("[Artemis] [ERROR]")) level = "ERROR";
          self.postMessage({ type: "henpri-console", err: true, level, text });
        }
      },
    });
    // Emscripten 7 only copies an allow-listed subset of moduleArg into
    // Module (canvas is not in that list by default).  The WebGL code reads
    // Module.canvas, so publish the transferred OffscreenCanvas explicitly.
    Module.canvas = message.canvas;

    FS = Module.FS;
    const WorkerFS = Module.WORKERFS || (FS && FS.filesystems && FS.filesystems.WORKERFS);
    const IDBFS = Module.IDBFS || (FS && FS.filesystems && FS.filesystems.IDBFS);
    if (!FS || !IDBFS) {
      throw new Error("此构建缺少 IDBFS 或 FS 导出。");
    }
    if (!hosted && !WorkerFS) {
      throw new Error("此构建缺少 WORKERFS，无法使用本地目录模式。");
    }
    if (!Module.ccall) {
      throw new Error("此构建缺少 ccall 导出。");
    }

    if (hosted) {
      await mountHostedGame(message.assetBase, new URL("./assets/", self.location.href).href);
    } else {
      postStatus(
        "正在挂载所选游戏目录（只读）…",
        "正在挂载游戏资源…",
        "资源以 File/Blob 引用方式读取，不会把 6.6 GB 文件复制进内存。"
      );
      try { FS.mkdir("/game"); } catch (_) { /* already present */ }
      const blobs = message.files.map((entry) => ({ name: entry.name, data: entry.file }));
      FS.mount(WorkerFS, { blobs }, "/game");
    }

    try { FS.mkdir("/home"); } catch (_) { /* already present */ }
    FS.mount(IDBFS, {}, "/home");
    try { FS.mkdirTree("/home/savedata"); } catch (_) { /* already present */ }

    await new Promise((resolve, reject) => {
      try {
        FS.syncfs(true, (error) => {
          if (error) reject(new Error(`IDBFS sync failed: ${describeError(error)}`));
          else resolve();
        });
      } catch (error) {
        reject(error);
      }
    });

    postStatus(
      "正在初始化 Artemis 核心并读取 PFS 索引…",
      "正在启动 Artemis 核心…",
      "即将打开 HENPRI.pfs 与补丁卷；首次索引需要数秒。"
    );

    const coreBootStartedAt = performance.now();
    const coreMissingBefore = syncMissingReads;
    const coreMissingMsBefore = syncMissingMs;
    const coreMissingLogStart = syncMissingLog.length;
    const result = Module.ccall(
      "web_start",
      "number",
      ["string", "string", "string"],
      ["/game", "/home/savedata", "windows"]
    );
    if (result !== 1) {
      throw new Error(`web_start 返回 ${result}；核心未进入可运行状态。`);
    }
    let coreMissingDetail = "";
    for (let i = coreMissingLogStart; i < syncMissingLog.length; i += 1) {
      const e = syncMissingLog[i];
      coreMissingDetail += (coreMissingDetail ? "、" : "")
        + e.path + " 第" + e.chunk + "块(" + e.ms + "ms)";
    }
    reportedMissingLogCount = syncMissingLog.length;
    self.postMessage({ type: "henpri-console", err: false,
      text: "Artemis 核心初始化耗时 " + Math.round(performance.now() - coreBootStartedAt)
        + " ms（期间同步缺块 " + (syncMissingReads - coreMissingBefore) + " 次 / "
        + Math.round(syncMissingMs - coreMissingMsBefore) + " ms）"
        + (coreMissingDetail ? "：" + coreMissingDetail : "。") });
    if (!unlockRequested) {
      try {
        const resetResult = Module.ccall("web_reset_legacy_auto_unlocks", "number", [], []);
        if (resetResult === 1) {
          self.postMessage({ type: "henpri-console", err: false,
            text: "检测到旧版本自动写入的全章节解锁，已清除（恢复为正常解锁进度）。" });
        }
      } catch (_) { /* migration is best-effort */ }
    }

    running = true;
    if (unlockRequested && !routesUnlocked) {
      try {
        const unlockResult = Module.ccall("web_unlock_routes", "number", [], []);
        if (unlockResult === 1) {
          routesUnlocked = true;
          self.postMessage({ type: "henpri-console", err: false,
            text: "全章节解锁完成（SCENARIOS 已开放）。" });
        }
      } catch (_) { /* pollScenarioLookahead retries once the table is loaded */ }
    }
    const width = Module.canvas && Module.canvas.width ? Module.canvas.width : 1600;
    const height = Module.canvas && Module.canvas.height ? Module.canvas.height : 900;
    self.postMessage({ type: "henpri-stage", w: width, h: height });
    // Do not fetch the 144 MiB scene look-ahead while the core is still
    // initialising.  Only start it once web_start() has returned and the
    // stage is live, so startup bandwidth is spent on the boot prefix alone.
    startCnTitlePrefetch();
    startRestPrefetch();
    if (hostedFiles.size > 0) loadScenarioLookahead();
    saveTimer = setInterval(syncSaves, 2500);
    tickerPaused = false;
    startTicker();
  } catch (error) {
    postFatal(error);
  }
}

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type === "init") {
    initialize(msg);
    return;
  }
  if (!Module || !running) return;

  try {
    switch (msg.type) {
      case "key": {
        const vk = msg.vk | 0;
        const down = !!msg.down;
        if (vk === 17) {
          if (!down) {
            if (ctrlForwarded) {
              ctrlForwarded = false;
              Module._web_push_key(17, 0);
            }
            ctrlBlockedNotified = false;
            break;
          }
          if (scenarioGatePending) {
            if (!currentUiName()) break;
            cancelScenarioGate();
          }
          if (!ctrlForwarded) {
            let allowed = true;
            try {
              allowed = Module.ccall("web_debug_read_state", "number", [], []) !== 0;
            } catch (_) { /* fail open */ }
            if (allowed) {
              ctrlForwarded = true;
              ctrlBlockedNotified = false;
              Module._web_push_key(17, 1);
            } else if (!ctrlBlockedNotified) {
              ctrlBlockedNotified = true;
              self.postMessage({ type: "henpri-console", err: false,
                text: "当前是未读文本，Ctrl 快进未开启（设置里可允许跳未读）。" });
            }
          }
          break;
        }
        if (scenarioGatePending) {
          if (!currentUiName()) break;
          cancelScenarioGate();
        }
        Module._web_push_key(vk, down ? 1 : 0);
        break;
      }
      case "keyUpAll":
        ctrlForwarded = false;
        ctrlBlockedNotified = false;
        Module._web_key_up_all();
        break;
      case "keyUpAllAfterTick":
        ctrlForwarded = false;
        ctrlBlockedNotified = false;
        releaseAllAfterTick = true;
        break;
      case "pointerMove":
        Module._web_pointer_move(msg.x | 0, msg.y | 0);
        break;
      case "pointerDown":
        if (scenarioGatePending) {
          if (!pointerBypassesScenarioGate(msg)) break;
          cancelScenarioGate();
        } else if (holdPointerForScenarioIfNeeded(msg)) {
          break;
        }
        Module._web_pointer_down(msg.x | 0, msg.y | 0);
        break;
      case "pointerUp":
        if (scenarioGatePending) break;
        Module._web_pointer_up(msg.x | 0, msg.y | 0);
        break;
      case "pause":
        tickerPaused = !!msg.paused;
        if (tickerPaused) stopTicker();
        Module._web_set_paused(tickerPaused ? 1 : 0);
        if (!tickerPaused) startTicker();
        break;
      case "halt":
        running = false;
        tickerPaused = true;
        stopTicker();
        syncSaves();
        break;
      case "fullscreen":
        Module._web_set_fullscreen(msg.on ? 1 : 0);
        break;
      case "flush":
        syncSaves();
        break;
      case "exportSaves":
        try {
          self.postMessage({ type: "henpri-save-data", id: msg.id, files: collectSaveFiles() });
        } catch (error) {
          self.postMessage({ type: "henpri-save-error", id: msg.id, message: describeError(error) });
        }
        break;
      case "importSaves":
        importSaveFiles(msg.files).then(
          (count) => self.postMessage({ type: "henpri-save-done", id: msg.id, count }),
          (error) => self.postMessage({ type: "henpri-save-error", id: msg.id, message: describeError(error) })
        );
        break;
      case "debugFastForward": {
        if (!running) break;
        const n = Math.max(1, Math.min(msg.ticks | 0, 20000));
        const t0 = performance.now();
        let done = 0;
        try {
          done = Module.ccall("web_debug_fastforward", "number", ["number"], [n]);
        } catch (error) {
          postFatal(error);
          break;
        }
        lastTickMs = performance.now();
        nextTickAt = lastTickMs + 1000 / 60;
        self.postMessage({ type: "henpri-console", err: false,
          text: "调试快进 " + done + " 帧，耗时 " + Math.round(performance.now() - t0) + "ms" });
        break;
      }
      case "debugSkip": {
        try {
          const skipped = Module.ccall("web_debug_skip", "number", [], []);
          self.postMessage({ type: "henpri-console", err: false,
            text: "调试跳过到下一个等待/选择（" + skipped + "）。" });
        } catch (error) {
          self.postMessage({ type: "henpri-console", err: true,
            text: "调试跳过失败：" + describeError(error) });
        }
        break;
      }
      case "debugText":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_text", "string", [], []) });
        break;
      case "debugScript":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_script", "string", [], []) });
        break;
      case "debugScenario":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_scenario", "string", [], []) });
        break;
      case "debugHit":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_hit", "string", ["number", "number"], [msg.x, msg.y]) });
        break;
      case "debugLayers":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_layers", "string", ["string"], [msg.prefix || ""]) });
        break;
      case "debugSaves":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: listSaveFiles() });
        break;
      case "debugInstallProbes":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_install_probes", "string", [], []) });
        break;
      case "debugProbeLog":
        self.postMessage({ type: "henpri-debug", id: msg.id, text: Module.ccall("web_debug_probe_log", "string", [], []) });
        break;
      case "debugStats":
        {
          let perf = null;
          try {
            perf = JSON.parse(Module.ccall("web_debug_perf", "string", [], []));
          } catch (_) { /* optional diagnostics */ }
        self.postMessage({
          type: "henpri-debug",
          id: msg.id,
          text: JSON.stringify({
            now: Math.round(performance.now()),
            ticks: tickCount,
            running,
            paused: tickerPaused,
            ticker: !!ticker,
            maxTickMs: Math.round(maxTickMs),
            longTickCount,
            recentSlowTicks,
            slowResources: resourceSummary(),
            bulkRead: {
              calls: bulkReadCalls,
              xhrMs: Math.round(bulkReadXhrMs),
              copyMs: Math.round(bulkReadCopyMs),
              missingReads: syncMissingReads,
              missingMs: Math.round(syncMissingMs),
              missingLog: syncMissingLog.slice(-40),
            },
            prefetch: {
              requests: prefetchRequests,
              bytes: prefetchBytes,
              loadedChunks: prefetchLoadedChunks,
              failed: prefetchFailed,
              queued: prefetchQueue.length,
              inFlight: prefetchInFlight,
              bootDone: prefetchBootDone,
              bootTotal: prefetchBootTotal,
              bootComplete: prefetchBootComplete,
              restDone: prefetchRestDone,
              restTotal: prefetchRestTotal,
              restComplete: prefetchRestComplete,
              restPaused: restPrefetchPaused,
              restConcurrency: prefetchBootComplete ? PREFETCH_REST_CONCURRENCY : PREFETCH_CONCURRENCY,
              scenarioLoaded: !!scenarioLookahead,
              scenarioFile,
              scenarioBlock,
              scenarioQueuedChunks: scenarioQueuedChunkIds.size,
              scenarioGateActive: !!scenarioGatePending,
              scenarioGateWaits,
            },
            perf,
          }),
        });
        }
        break;
      default:
        break;
    }
  } catch (error) {
    postFatal(error);
  }
};
