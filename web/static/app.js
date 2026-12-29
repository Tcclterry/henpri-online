(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const MODE = new URLSearchParams(window.location.search).get("local") === "1" ? "local" : "hosted";
  const els = {
    setupView: $("#setup-view"),
    playerView: $("#player-view"),
    ageConfirm: $("#age-confirm"),
    pickButton: $("#pick-button"),
    startButton: $("#start-button"),
    folderInput: $("#folder-input"),
    fileSummary: $("#file-summary"),
    fileSummaryText: $("#file-summary-text"),
    heroLead: $("#hero-lead"),
    heroNoticeText: $("#hero-notice-text"),
    bootTitle: $("#boot-title"),
    step2Label: $("#step-2-label"),
    step2Text: $("#step-2-text"),
    step3Label: $("#step-3-label"),
    step3Text: $("#step-3-text"),
    ageText: $("#age-text"),
    unlockAll: $("#unlock-all"),
    startLabel: $("#start-label"),
    resourceFoot: $("#resource-foot"),
    modeSwitch: $("#mode-switch"),
    canvas: $("#game-canvas"),
    stageFrame: $("#stage-frame"),
    stageOverlay: $("#stage-overlay"),
    overlayTitle: $("#overlay-title"),
    overlayDetail: $("#overlay-detail"),
    overlayActions: $("#overlay-actions"),
    overlayBack: $("#overlay-back"),
    stageDim: $("#stage-dim"),
    audioDiag: $("#audio-diag"),
    pauseButton: $("#pause-button"),
    fullscreenButton: $("#fullscreen-button"),
    fullscreenExitButton: $("#fullscreen-exit-button"),
    restartButton: $("#restart-button"),
    saveExportButton: $("#save-export-button"),
    saveImportButton: $("#save-import-button"),
    saveImportInput: $("#save-import-input"),
    logPanel: $("#log-panel"),
    logOutput: $("#log-output"),
    logCount: $("#log-count"),
  };

  const state = {
    mode: MODE,
    selection: null,
    worker: null,
    running: false,
    starting: false,
    paused: false,
    stageW: 1600,
    stageH: 900,
    pseudoFullscreen: false,
    raf: 0,
    lastTs: 0,
    inFlight: false,
    pressedCodes: new Set(),
    pointer: { active: false, id: -1, x: 0, y: 0 },
    logs: [],
    totalLogs: 0,
    audio: null,
    debugPending: new Map(),
    debugSeq: 0,
    savePending: new Map(),
    saveSeq: 0,
    tickSends: 0,
    tickAcks: 0,
    workerTicks: 0,
    workerFps: 0,
    lastFrameTicks: 0,
    lastFrameAt: 0,
    pointerSends: 0,
    audioMessages: 0,
    audioBytes: 0,
    audioPeak: 0,
    audioRate: 0,
    audioStats: null,
  };

  // Windows virtual-key codes used by Artemis / the game's keyconfig tables.
  const VK = {
    Escape: 27,
    Backspace: 8,
    Tab: 9,
    Enter: 13,
    NumpadEnter: 13,
    Space: 32,
    Home: 36,
    End: 35,
    PageUp: 33,
    PageDown: 34,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40,
    ControlLeft: 17,
    ControlRight: 17,
    ShiftLeft: 16,
    ShiftRight: 16,
    AltLeft: 18,
    AltRight: 18,
  };

  function vkForCode(code) {
    if (Object.prototype.hasOwnProperty.call(VK, code)) return VK[code];
    if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
    if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
    if (/^Numpad[0-9]$/.test(code)) return 96 + Number(code.slice(6));
    const fn = /^F([1-9]|10)$/.exec(code);
    if (fn) return 111 + Number(fn[1]);
    if (code === "F11") return 122;
    return 0;
  }

  function appendLog(message, level = "INFO") {
    const clean = String(message == null ? "" : message).replace(/\r/g, "");
    if (!clean) return;
    const stamp = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const line = `[${stamp}] ${level.padEnd(5)} ${clean}`;
    state.totalLogs += 1;
    state.logs.push(line);
    if (state.logs.length > 600) state.logs.splice(0, state.logs.length - 600);
    els.logOutput.textContent = state.logs.join("\n");
    els.logCount.textContent = `${state.totalLogs} lines`;
    els.logOutput.scrollTop = els.logOutput.scrollHeight;
  }

  // ---------------------------------------------------------------------
  // WebAudio sink.  The worker decodes Vorbis and mixes PCM; this side only
  // keeps a bounded ring buffer and feeds AudioWorkletNode (audio thread) or,
  // on older browsers, ScriptProcessorNode.  Creating the context in the
  // "start" click handler preserves autoplay permission.
  // ---------------------------------------------------------------------
  const HENPRI_PCM_WORKLET_SOURCE = [
    "class HenpriPcmProcessor extends AudioWorkletProcessor {",
    "  constructor() {",
    "    super();",
    "    this.capacity = Math.max(8192, Math.round(sampleRate * 1.0));",
    "    this.ring = new Float32Array(this.capacity * 2);",
    "    this.readFrames = 0; this.writeFrames = 0; this.paused = false; this.started = false;",
    "    this.prebufferFrames = Math.round(sampleRate * 0.3); this.maxPrebufferFrames = Math.round(sampleRate * 0.6);",
    "    this.underrunFrames = 0; this.processCalls = 0;",
    "    this.maxLeadFrames = Math.max(4096, Math.round(sampleRate * 0.75));",
    "    this.trimToFrames = Math.max(2048, Math.round(sampleRate * 0.45));",
    "    this.port.onmessage = (event) => {",
    "      const msg = event.data; if (!msg) return;",
    "      if (msg.type === 'paused') { this.paused = !!msg.value; if (this.paused) { this.readFrames = this.writeFrames; this.started = false; } return; }",
    "      if (msg.type !== 'pcm' || !msg.samples) return;",
    "      const pcm = msg.samples; const frames = msg.frames | 0; if (!frames) return;",
    "      const after = this.writeFrames - this.readFrames + frames;",
    "      if (after > this.maxLeadFrames) this.readFrames = this.writeFrames + frames - this.trimToFrames;",
    "      for (let i = 0; i < frames; i++) {",
    "        const pos = (this.writeFrames % this.capacity) * 2;",
    "        this.writeFrames++;",
    "        this.ring[pos] = pcm[i * 2]; this.ring[pos + 1] = pcm[i * 2 + 1];",
    "      }",
    "    };",
    "  }",
    "  process(inputs, outputs) {",
    "    const out = outputs[0]; const left = out[0], right = out[1];",
    "    if (!left || !right) return true;",
    "    if (this.paused) { this.started = false; left.fill(0); right.fill(0); return true; }",
    "    const n = left.length; const avail = this.writeFrames - this.readFrames;",
    "    if (!this.started) {",
    "      if (avail < this.prebufferFrames) { left.fill(0); right.fill(0); return true; }",
    "      this.started = true;",
    "    }",
    "    const use = Math.min(n, Math.max(0, avail));",
    "    for (let i = 0; i < use; i++) {",
    "      const pos = (this.readFrames % this.capacity) * 2;",
    "      this.readFrames++; left[i] = this.ring[pos]; right[i] = this.ring[pos + 1];",
    "    }",
    "    if (use < n) {",
    "      this.underrunFrames += n - use; this.started = false;",
    "      this.prebufferFrames = Math.min(this.maxPrebufferFrames, this.prebufferFrames + Math.round(sampleRate * 0.1));",
    "      left.fill(0, use); right.fill(0, use);",
    "    }",
    "    this.processCalls++;",
    "    if (this.processCalls % 256 === 0) this.port.postMessage({ type: 'stats', underrunFrames: this.underrunFrames, queuedMs: Math.round(1000 * Math.max(0, this.writeFrames - this.readFrames) / sampleRate), prebufferMs: Math.round(1000 * this.prebufferFrames / sampleRate) });",
    "    return true;",
    "  }",
    "}",
    "registerProcessor('henpri-pcm', HenpriPcmProcessor);",
  ].join("\n");

  async function createWebAudioEngine() {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    let ctx;
    try {
      // Let the device use its native sample rate (Huawei phones commonly
      // use 48 kHz).  Forcing 44.1 kHz made their audio stack resample and
      // stutter.  Our PCM resampler below handles any ctx.sampleRate.
      const ua = navigator.userAgent + " "
        + (navigator.userAgentData ? JSON.stringify(navigator.userAgentData.brands || []) : "");
      const huawei = /HUAWEI|HarmonyOS|HuaweiBrowser/i.test(ua);
      ctx = new AudioCtor({ latencyHint: huawei ? "playback" : "interactive" });
    } catch (_) {
      try {
        ctx = new AudioCtor();
      } catch (error) {
        appendLog(`无法创建 AudioContext：${error && error.message ? error.message : error}`, "WARN");
        return null;
      }
    }
    // AudioWorklet runs the ring buffer on the audio thread.  This avoids the
    // Android ScriptProcessor callback jitter that makes PCM stutter.
    if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
      try {
        let loaded = false;
        let loadError = null;
        try {
          await Promise.race([
            ctx.audioWorklet.addModule(new URL("henpri-audio-worklet.js", window.location.href).href),
            new Promise((_, reject) => setTimeout(() => reject(new Error("加载超时")), 4000)),
          ]);
          loaded = true;
        } catch (error) {
          loadError = error;
        }
        if (!loaded) {
          const url = URL.createObjectURL(new Blob([HENPRI_PCM_WORKLET_SOURCE], { type: "application/javascript" }));
          try {
            await Promise.race([
              ctx.audioWorklet.addModule(url),
              new Promise((_, reject) => setTimeout(() => reject(new Error("加载超时")), 4000)),
            ]);
            loaded = true;
          } catch (error) {
            loadError = error;
          } finally {
            URL.revokeObjectURL(url);
          }
        }
        if (!loaded) throw loadError || new Error("AudioWorklet 加载失败");
        const node = new AudioWorkletNode(ctx, "henpri-pcm", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        node.connect(ctx.destination);
        node.port.onmessage = (event) => {
          const stats = event.data;
          if (!stats || stats.type !== "stats") return;
          state.audioStats = {
            underrunFrames: stats.underrunFrames | 0,
            queuedMs: stats.queuedMs | 0,
            prebufferMs: stats.prebufferMs | 0,
          };
        };
        try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ }
        let closed = false;
        const dstRate = ctx.sampleRate || 44100;
        let resamplePhase = 0;
        return {
          kind: "worklet",
          push(message) {
            if (closed || !message || !message.samples) return;
            let pcm;
            let frames;
            try {
              pcm = new Int16Array(message.samples);
              frames = Math.max(0, Number(message.frames) || 0);
            } catch (_) {
              return;
            }
            frames = Math.min(frames, pcm.length >> 1);
            if (!frames) return;
            const srcRate = Number(message.sampleRate) || 44100;
            let outFrames = frames;
            let out;
            if (srcRate === dstRate) {
              out = new Float32Array(frames * 2);
              for (let i = 0; i < outFrames * 2; i += 1) out[i] = pcm[i] / 32768;
            } else {
              // Streaming linear interpolation with phase carried across
              // chunks.  Nearest-neighbor (the old code) aliases badly and
              // made 44.1k -> 48k sound muffled on Huawei phones.
              const step = srcRate / dstRate;
              const maxOut = Math.ceil(frames / step) + 3;
              const linear = new Float32Array(maxOut * 2);
              let pos = resamplePhase;
              let k = 0;
              while (pos < frames) {
                const j = Math.floor(pos);
                const frac = pos - j;
                const j2 = Math.min(frames - 1, j + 1);
                const l0 = pcm[j * 2] / 32768;
                const r0 = pcm[j * 2 + 1] / 32768;
                const l1 = pcm[j2 * 2] / 32768;
                const r1 = pcm[j2 * 2 + 1] / 32768;
                linear[k * 2] = l0 + (l1 - l0) * frac;
                linear[k * 2 + 1] = r0 + (r1 - r0) * frac;
                k += 1;
                pos += step;
              }
              resamplePhase = pos - frames;
              outFrames = k;
              out = linear.subarray(0, k * 2);
            }
            node.port.postMessage({ type: "pcm", samples: out, frames: outFrames }, [out.buffer]);
          },
          setPaused(value) {
            node.port.postMessage({ type: "paused", value: !!value });
            if (!value) { try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ } }
          },
          resumeFromGesture() {
            try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ }
          },
          shutdown() {
            if (closed) return;
            closed = true;
            try { node.disconnect(); } catch (_) { /* ignore */ }
            try { ctx.close(); } catch (_) { /* ignore */ }
          },
          context: ctx,
        };
      } catch (error) {
        appendLog(`AudioWorklet 初始化失败，回退 ScriptProcessor：${error && error.message ? error.message : error}`, "WARN");
      }
    }
    // Android's ScriptProcessor callback can be jittery.  Keep a 1s ring and
    // only trim when the backlog exceeds 750ms, down to 450ms (hysteresis for
    // jittery Huawei audio stacks).  Normal steady state stays near 50ms.
    const capacityFrames = Math.max(8192, Math.round((ctx.sampleRate || 44100) * 1.0));
    const ring = new Float32Array(capacityFrames * 2);
    let readFrames = 0;
    let writeFrames = 0;
    let paused = false;
    let closed = false;
    let node;
    try {
      node = ctx.createScriptProcessor(/Android/i.test(navigator.userAgent) ? 4096 : 2048, 2, 2);
    } catch (error) {
      appendLog(`无法创建音频输出节点：${error && error.message ? error.message : error}`, "WARN");
      try { ctx.close(); } catch (_) { /* ignore */ }
      return null;
    }
    node.onaudioprocess = (event) => {
      const outL = event.outputBuffer.getChannelData(0);
      const outR = event.outputBuffer.getChannelData(1);
      const n = outL.length;
      if (paused || closed) {
        outL.fill(0);
        outR.fill(0);
        return;
      }
      const available = writeFrames - readFrames;
      const use = Math.max(0, Math.min(n, available));
      for (let i = 0; i < use; i += 1) {
        const pos = (readFrames % capacityFrames) * 2;
        readFrames += 1;
        outL[i] = ring[pos];
        outR[i] = ring[pos + 1];
      }
      if (use < n) {
        outL.fill(0, use);
        outR.fill(0, use);
      }
    };
    node.connect(ctx.destination);
    try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ }

    let scriptResamplePhase = 0;
    function push(message) {
      if (closed || !message || !message.samples) return;
      let pcm;
      let frames;
      try {
        pcm = new Int16Array(message.samples);
        frames = Math.max(0, Number(message.frames) || 0);
      } catch (_) {
        return;
      }
      const maxFrames = pcm.length >> 1;
      frames = Math.min(frames, maxFrames);
      if (!frames) return;

      const srcRate = Number(message.sampleRate) || 44100;
      const dstRate = ctx.sampleRate || 44100;
      const maxLeadFrames = Math.max(4096, Math.round(dstRate * 0.75));
      const trimToFrames = Math.max(2048, Math.round(dstRate * 0.45));
      let converted = null;
      let outFrames = frames;
      if (srcRate !== dstRate) {
        const step = srcRate / dstRate;
        const maxOut = Math.ceil(frames / step) + 3;
        const linear = new Float32Array(maxOut * 2);
        let pos = scriptResamplePhase;
        let k = 0;
        while (pos < frames) {
          const j = Math.floor(pos);
          const frac = pos - j;
          const j2 = Math.min(frames - 1, j + 1);
          const l0 = pcm[j * 2];
          const r0 = pcm[j * 2 + 1];
          const l1 = pcm[j2 * 2];
          const r1 = pcm[j2 * 2 + 1];
          linear[k * 2] = l0 + (l1 - l0) * frac;
          linear[k * 2 + 1] = r0 + (r1 - r0) * frac;
          k += 1;
          pos += step;
        }
        scriptResamplePhase = pos - frames;
        outFrames = k;
        converted = linear.subarray(0, k * 2);
      }
      const samples = converted || pcm;
      const availableAfterWrite = writeFrames - readFrames + outFrames;
      if (availableAfterWrite > maxLeadFrames) {
        readFrames = writeFrames + outFrames - trimToFrames;
      }
      for (let i = 0; i < outFrames; i += 1) {
        const pos = (writeFrames % capacityFrames) * 2;
        writeFrames += 1;
        ring[pos] = samples[i * 2] / 32768;
        ring[pos + 1] = samples[i * 2 + 1] / 32768;
      }
    }

    return {
      kind: "script",
      push,
      setPaused(value) {
        paused = !!value;
        if (paused) {
          readFrames = writeFrames;
        } else {
          try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ }
        }
      },
      resumeFromGesture() {
        try { ctx.resume().catch(() => {}); } catch (_) { /* ignore */ }
      },
      shutdown() {
        if (closed) return;
        closed = true;
        paused = true;
        try { node.onaudioprocess = null; } catch (_) { /* ignore */ }
        try { node.disconnect(); } catch (_) { /* ignore */ }
        try { ctx.close(); } catch (_) { /* ignore */ }
      },
      context: ctx,
    };
  }

  function setSummary(text, kind = "") {
    els.fileSummaryText.textContent = text;
    els.fileSummary.classList.toggle("valid", kind === "valid");
    els.fileSummary.classList.toggle("error", kind === "error");
  }

  function applyModeCopy() {
    const hosted = state.mode === "hosted";
    if (hosted) {
      els.heroLead.innerHTML =
        "<strong>本网站只用于学习，非商业盈利。</strong>游戏及相关素材的版权归原作者及权利方所有。";
      els.heroNoticeText.innerHTML =
        "本网站内容为成人向作品，仅限已满 18 岁的用户访问。首次进入请选择简体中文；如需跳过章节解锁进度，可勾选「全章节解锁」。";
      els.bootTitle.textContent = "开始前请确认";
      els.step2Label.textContent = "启动";
      els.step2Text.textContent = "浏览器按需读取在线资源并运行原生核心。";
      els.step3Label.textContent = "游玩";
      els.step3Text.textContent = "首次进入先选择简体中文。";
      els.ageText.textContent = "我已满 18 岁，并了解这是仅限成年人的在线试玩";
      els.startLabel.textContent = "进入在线试玩";
      els.resourceFoot.textContent = "资源读取：按需";
      els.pickButton.hidden = true;
      els.restartButton.textContent = "重新开始";
      els.modeSwitch.href = "?local=1";
      els.modeSwitch.textContent = "本地目录调试模式";
      setSummary("在线模式 · 资源按需加载", "valid");
    } else {
      els.heroLead.innerHTML =
        "<strong>本网站只用于学习，非商业盈利。</strong>游戏及相关素材的版权归原作者及权利方所有。";
      els.heroNoticeText.innerHTML =
        "当前为<strong>本地目录模式</strong>，请选择你合法拥有的游戏文件夹。本网站内容为成人向作品，仅限已满 18 岁的用户访问。";
      els.bootTitle.textContent = "开始前请确认";
      els.step2Label.textContent = "选择";
      els.step2Text.textContent = "游戏目录，并保持其原始结构。";
      els.step3Label.textContent = "启动";
      els.step3Text.textContent = "原生核心在浏览器内运行。";
      els.ageText.textContent = "我已满 18 岁，并仅在本机使用合法拥有的游戏文件";
      els.startLabel.textContent = "启动本地试玩";
      els.resourceFoot.textContent = "资源读取：仅本机";
      els.pickButton.hidden = false;
      els.restartButton.textContent = "重新选择";
      els.modeSwitch.href = "./";
      els.modeSwitch.textContent = "返回在线托管模式";
      setSummary("尚未选择文件夹");
    }
  }

  function updateReadyState() {
    const ageOk = els.ageConfirm.checked;
    const valid = state.mode === "hosted" || !!(state.selection && state.selection.entries.length);
    els.pickButton.disabled = !ageOk || state.starting;
    els.startButton.disabled = !(ageOk && valid && !state.starting);
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  }

  function analyzeSelection(fileList) {
    const all = Array.from(fileList || []);
    if (!all.length) return { error: "没有选择到任何文件。" };

    let marker = null;
    for (const file of all) {
      const raw = file.webkitRelativePath || file.name || "";
      const parts = raw.split("/").filter(Boolean);
      if (parts.length && parts[parts.length - 1].toLowerCase() === "henpri.pfs") {
        const dir = parts.slice(0, -1);
        if (!marker || dir.length < marker.length) marker = dir;
      }
    }
    if (!marker) {
      return { error: "没有找到 HENPRI.pfs。请选择 HENPRIVer1.0.2 文件夹（或包含它的上一级文件夹）。" };
    }

    const prefix = marker.length ? `${marker.join("/")}/` : "";
    const entries = [];
    let totalBytes = 0;
    let outside = 0;
    for (const file of all) {
      const raw = (file.webkitRelativePath || file.name || "").replace(/\\/g, "/");
      if (prefix && !raw.startsWith(prefix)) {
        outside += 1;
        continue;
      }
      const name = raw.slice(prefix.length);
      if (!name) continue;
      entries.push({ name, file });
      totalBytes += file.size || 0;
    }
    if (!entries.length) return { error: "未读取到游戏目录下的文件。" };
    return { folder: marker.join("/") || "(所选目录)", entries, totalBytes, outside };
  }

  function onFolderPicked() {
    if (state.mode !== "local") return;
    const analyzed = analyzeSelection(els.folderInput.files);
    state.selection = null;
    if (analyzed.error) {
      setSummary(analyzed.error, "error");
      appendLog(analyzed.error, "ERROR");
      updateReadyState();
      return;
    }
    state.selection = analyzed;
    setSummary(
      `已找到 HENPRI.pfs · ${analyzed.entries.length} 个文件 · ${formatBytes(analyzed.totalBytes)} · 根目录：${analyzed.folder}`,
      "valid"
    );
    appendLog(`已选择游戏目录 ${analyzed.folder}（${analyzed.entries.length} 个文件）`, "INFO");
    updateReadyState();
  }

  function showOverlay(title, detail = "", isError = false) {
    els.stageOverlay.hidden = false;
    els.stageOverlay.classList.toggle("is-error", isError);
    els.overlayTitle.textContent = title;
    els.overlayDetail.textContent = detail;
    els.overlayActions.hidden = !isError;
  }

  function hideOverlay() {
    els.stageOverlay.hidden = true;
    els.stageOverlay.classList.remove("is-error");
  }

  function stopLoop() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
    state.inFlight = false;
  }

  function failSession(title, detail = "") {
    if (state.starting || state.running) appendLog(`${title}${detail ? " — " + detail : ""}`, "ERROR");
    state.running = false;
    state.starting = false;
    stopLoop();
    state.audio?.shutdown();
    state.audio = null;
    if (state.worker) {
      try { state.worker.terminate(); } catch (_) { /* already gone */ }
      state.worker = null;
    }
    showOverlay(title, detail, true);
  }

  function sendPointer(kind, x, y) {
    if (!state.worker || !state.running) return;
    state.pointerSends += 1;
    state.worker.postMessage({ type: kind, x: Math.round(x), y: Math.round(y) });
  }

  function stagePoint(event) {
    let rect = els.canvas.getBoundingClientRect();
    let clientX = event.clientX;
    let clientY = event.clientY;
    const sourceW = Math.max(1, state.stageW);
    const sourceH = Math.max(1, state.stageH);
    // In fullscreen the stage is centred with black bars when the screen
    // aspect is not 16:9.  Map against the picture area, not the canvas box.
    if (els.stageFrame.classList.contains("is-rotated-fullscreen")) {
      // The whole stage is laid out as landscape and rotated clockwise 90deg.
      // Undo that rotation around the canvas centre before the normal mapping.
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const dx = clientX - centerX;
      const dy = clientY - centerY;
      const localW = rect.height;
      const localH = rect.width;
      const lx = dy;
      const ly = -dx;
      rect = {
        left: centerX - localW / 2,
        top: centerY - localH / 2,
        width: localW,
        height: localH,
      };
      clientX = centerX + lx;
      clientY = centerY + ly;
    }
    let drawW = rect.width;
    let drawH = rect.height;
    let offsetX = 0;
    let offsetY = 0;
    const sourceAspect = sourceW / sourceH;
    if (rect.height > 0 && rect.width / rect.height > sourceAspect) {
      drawW = rect.height * sourceAspect;
      offsetX = (rect.width - drawW) / 2;
    } else if (rect.width > 0 && rect.width / rect.height < sourceAspect) {
      drawH = rect.width / sourceAspect;
      offsetY = (rect.height - drawH) / 2;
    }
    const rx = drawW > 0 ? (clientX - rect.left - offsetX) / drawW : 0;
    const ry = drawH > 0 ? (clientY - rect.top - offsetY) / drawH : 0;
    const x = Math.max(0, Math.min(sourceW - 1, rx * sourceW));
    const y = Math.max(0, Math.min(sourceH - 1, ry * sourceH));
    return { x, y };
  }

  let touchCtrlActive = false;
  let touchLongPressTimer = 0;
  let touchLongPressPointerId = -1;
  let touchLongPressX = 0;
  let touchLongPressY = 0;

  function clearTouchLongPress() {
    if (touchLongPressTimer) {
      clearTimeout(touchLongPressTimer);
      touchLongPressTimer = 0;
    }
    touchLongPressPointerId = -1;
  }

  function setTouchCtrl(active) {
    if (touchCtrlActive === active) return;
    touchCtrlActive = active;
    if (state.worker && state.running) {
      state.worker.postMessage({ type: "key", vk: 17, down: active });
    }
  }

  function wireCanvasInput() {
    const canvas = els.canvas;
    const activePointers = new Map();

    canvas.addEventListener("pointermove", (event) => {
      if (!state.running) return;
      const tracked = activePointers.get(event.pointerId);
      if (tracked) {
        tracked.x = event.clientX;
        tracked.y = event.clientY;
        if (touchLongPressTimer && event.pointerId === touchLongPressPointerId) {
          if (Math.hypot(event.clientX - touchLongPressX, event.clientY - touchLongPressY) > 12) {
            clearTouchLongPress();
          }
        }
        if (activePointers.size > 1) return;
      }
      const p = stagePoint(event);
      if (state.pointer.active) {
        state.pointer.x = p.x;
        state.pointer.y = p.y;
      }
      sendPointer("pointerMove", p.x, p.y);
    });

    canvas.addEventListener("pointerdown", (event) => {
      if (!state.running || event.button !== 0) return;
      state.audio?.resumeFromGesture();
      event.preventDefault();
      canvas.focus({ preventScroll: true });
      const touch = event.pointerType === "touch";
      if (touch) {
        activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
        if (activePointers.size >= 2) {
          clearTouchLongPress();
          setTouchCtrl(false);
          return;
        }
      }
      if (state.pointer.active) return;
      state.pointer.active = true;
      state.pointer.id = event.pointerId;
      try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
      const p = stagePoint(event);
      state.pointer.x = p.x;
      state.pointer.y = p.y;
      sendPointer("pointerDown", p.x, p.y);
      if (touch) {
        touchLongPressPointerId = event.pointerId;
        touchLongPressX = event.clientX;
        touchLongPressY = event.clientY;
        touchLongPressTimer = window.setTimeout(() => {
          touchLongPressTimer = 0;
          if (state.running && state.pointer.active && activePointers.size === 1) {
            setTouchCtrl(true);
          }
        }, 550);
      }
    });

    const releaseTrackedPointer = (event) => {
      if (activePointers.has(event.pointerId)) {
        activePointers.delete(event.pointerId);
        try { canvas.releasePointerCapture(event.pointerId); } catch (_) { /* optional */ }
        if (event.pointerId === touchLongPressPointerId) {
          clearTouchLongPress();
          setTouchCtrl(false);
        }
      }
    };

    const finishPointer = (event) => {
      releaseTrackedPointer(event);
      if (!state.pointer.active || event.pointerId !== state.pointer.id) return;
      const p = stagePoint(event);
      state.pointer.active = false;
      state.pointer.id = -1;
      sendPointer("pointerMove", p.x, p.y);
      sendPointer("pointerUp", p.x, p.y);
    };
    canvas.addEventListener("pointerup", finishPointer);
    canvas.addEventListener("pointercancel", (event) => {
      releaseTrackedPointer(event);
      if (!state.pointer.active || event.pointerId !== state.pointer.id) return;
      state.pointer.active = false;
      state.pointer.id = -1;
      sendPointer("pointerUp", state.pointer.x, state.pointer.y);
    });
    const dismissTouchGestures = () => {
      activePointers.clear();
      clearTouchLongPress();
      setTouchCtrl(false);
      if (state.pointer.active) {
        state.pointer.active = false;
        state.pointer.id = -1;
      }
    };
    window.addEventListener("blur", dismissTouchGestures);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") dismissTouchGestures();
    });
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    canvas.addEventListener("dragstart", (event) => event.preventDefault());
  }

  function releaseAllKeys() {
    state.pressedCodes.clear();
    clearTouchLongPress();
    setTouchCtrl(false);
    if (state.worker && state.running) state.worker.postMessage({ type: "keyUpAll" });
  }

  function wireKeyboard() {
    window.addEventListener("keydown", (event) => {
      if (!event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.code !== "KeyH" && String(event.key || "").toLowerCase() !== "h") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || !els.logPanel) return;
      const show = els.logPanel.hidden;
      els.logPanel.hidden = !show;
      if (show) els.logPanel.open = true;
    }, { capture: true, passive: false });

    window.addEventListener("keydown", (event) => {
      if (event.altKey) return;
      if (!state.running) return;
      state.audio?.resumeFromGesture();
      const target = event.target;
      if (target instanceof HTMLElement && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const code = event.code;
      const vk = vkForCode(code);
      if (!vk) return;
      if (code === "F11") return; // keep the browser's fullscreen shortcut usable
      event.preventDefault();
      if (event.repeat || state.pressedCodes.has(code)) return;
      state.pressedCodes.add(code);
      state.worker.postMessage({ type: "key", vk, down: true });
    }, { passive: false });

    window.addEventListener("keyup", (event) => {
      const code = event.code;
      const vk = vkForCode(code);
      if (!vk) return;
      if (code === "F11") return;
      if (state.running && state.pressedCodes.has(code)) {
        event.preventDefault();
        state.pressedCodes.delete(code);
        state.worker.postMessage({ type: "key", vk, down: false });
      }
    });
    window.addEventListener("blur", releaseAllKeys);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") releaseAllKeys();
      else state.audio?.resumeFromGesture();
    });
  }

  function handleHostEvent(msg) {
    const kind = Number(msg.kind);
    if (kind === 1) {
      const level = Number(msg.level) >= 3 ? "ERROR" : Number(msg.level) >= 2 ? "WARN" : "INFO";
      appendLog(msg.text || "", level);
      return;
    }
    if (kind === 2) {
      failSession("浏览器原生核心报告错误", msg.text || "");
      return;
    }
    if (kind === 3) {
      appendLog("脚本请求退出游戏。", "INFO");
      state.running = false;
      stopLoop();
      state.worker?.postMessage({ type: "halt" });
      state.audio?.shutdown();
      state.audio = null;
      showOverlay("试玩已结束", "返回启动页即可重新选择目录或再次进入。", true);
      return;
    }
  }

  function handleWorkerMessage(event) {
    const msg = event.data || {};
    switch (msg.type) {
      case "henpri-status":
        if (state.starting) showOverlay(msg.title || msg.text || "正在准备…", msg.detail || "");
        if (msg.text) appendLog(msg.text, "INFO");
        break;
      case "henpri-stage":
        state.starting = false;
        state.running = true;
        state.paused = false;
        state.stageW = msg.w || 1600;
        state.stageH = msg.h || 900;
        els.stageDim.textContent = `${state.stageW}×${state.stageH}`;
        updatePauseButton();
        els.saveExportButton.disabled = false;
        els.saveImportButton.disabled = false;
        if (state.audio) state.audio.resumeFromGesture();
        appendLog(`WebGL2 舞台已建立：${state.stageW}×${state.stageH}，等待首帧…`, "INFO");
        break;
      case "henpri-first-frame":
        hideOverlay();
        appendLog("WebGL2 首帧已呈现。", "INFO");
        break;
      case "henpri-gate":
        if (msg.active) {
          showOverlay(msg.title || "正在预载下一场景…", msg.detail || "");
          els.stageOverlay.classList.add("is-gate");
        } else {
          els.stageOverlay.classList.remove("is-gate");
          hideOverlay();
        }
        break;
      case "henpri-tick-ack":
        state.inFlight = false;
        state.tickAcks += 1;
        break;
      case "henpri-frame": {
        const frameNow = performance.now();
        if (state.lastFrameAt && msg.ticks > state.lastFrameTicks) {
          state.workerFps = Math.round(
            (msg.ticks - state.lastFrameTicks) * 1000 / (frameNow - state.lastFrameAt) * 10
          ) / 10;
        }
        state.lastFrameTicks = msg.ticks;
        state.lastFrameAt = frameNow;
        state.workerTicks = Number(msg.ticks) || state.workerTicks;
        updateAudioDiag();
        break;
      }
      case "henpri-console":
        if (msg.text) {
          const languageClick = /button exec path id='500\.z\.bt\.([456])\.\d+' exec='language_click'/
            .exec(msg.text);
          if (languageClick) {
            try {
              window.localStorage.setItem("henpri-game-language",
                ({ 4: "en", 5: "cn", 6: "tw" })[languageClick[1]]);
            } catch (_) { /* private mode */ }
          }
          appendLog(msg.text, msg.level || (msg.err ? "WARN" : "INFO"));
        }
        break;
      case "henpri-fatal":
        failSession("WebAssembly 核心启动失败", msg.message || "");
        break;
      case "henpri-host-event":
        handleHostEvent(msg);
        break;
      case "henpri-pcm":
        state.audioMessages += 1;
        state.audioBytes += msg.samples ? msg.samples.byteLength : 0;
        state.audioRate = msg.sampleRate || 0;
        if (msg.samples && state.audioPeak < 30000) {
          const samples = new Int16Array(msg.samples);
          for (let i = 0; i < samples.length; i += 64) {
            const v = Math.abs(samples[i]);
            if (v > state.audioPeak) state.audioPeak = v;
          }
        }
        state.audio?.push(msg);
        break;
      case "henpri-debug": {
        const pending = state.debugPending.get(msg.id);
        if (pending) {
          state.debugPending.delete(msg.id);
          pending(String(msg.text == null ? "" : msg.text));
        }
        break;
      }
      case "henpri-save-data":
      case "henpri-save-done":
      case "henpri-save-error": {
        const pending = state.savePending.get(msg.id);
        if (pending) {
          state.savePending.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.type === "henpri-save-error") pending.reject(new Error(msg.message || "存档操作失败"));
          else pending.resolve(msg);
        }
        break;
      }
      default:
        break;
    }
  }

  const WEB_CORE_CACHE_VERSION = "1925158";
  const BOOT_PREFETCH_GROUP_COUNT = 16;
  const BOOT_CN_EXTRA_GROUP_COUNT = 3;
  function getLanguageHint() {
    try {
      const saved = window.localStorage.getItem("henpri-game-language");
      if (saved) return saved;
    } catch (_) { /* private mode */ }
    // Simplified Chinese is the primary audience: prefetch the CN boot set
    // even when the browser UI language is not zh-*.
    return "cn";
  }
  let coreModulePromise = null;
  let bootPrefetchWarmPromise = null;

  function beginCorePrewarm() {
    if (coreModulePromise) return coreModulePromise;
    const url = new URL(`./henpri.wasm?v=${WEB_CORE_CACHE_VERSION}`, window.location.href).href;
    coreModulePromise = fetch(url, { credentials: "same-origin" })
      .then((response) => {
        if (!response.ok) throw new Error(`wasm 预载 HTTP ${response.status}`);
        return response.arrayBuffer();
      })
      .then((bytes) => WebAssembly.compile(bytes))
      .then((module) => {
        appendLog("WebAssembly 核心已在后台预载并编译完成。", "INFO");
        return module;
      })
      .catch((error) => {
        coreModulePromise = null; // retry from startSession
        appendLog(`WebAssembly 核心后台预载失败，启动时重试：${error && error.message ? error.message : error}`, "WARN");
        throw error;
      });
    coreModulePromise.catch(() => {});
    return coreModulePromise;
  }

  function beginBootPrefetchWarm() {
    if (bootPrefetchWarmPromise) return bootPrefetchWarmPromise;
    if (typeof caches === "undefined") return Promise.resolve(false);
    const base = new URL("./prefetch/", window.location.href).href;
    const cacheName = "henpri-boot-prefetch-" + WEB_CORE_CACHE_VERSION;
    bootPrefetchWarmPromise = (async () => {
      const cache = await caches.open(cacheName);
      const jobs = [];
      const warmGroupCount = BOOT_PREFETCH_GROUP_COUNT
        + (getLanguageHint() === "cn" ? BOOT_CN_EXTRA_GROUP_COUNT : 0);
      for (let i = 0; i < warmGroupCount; i += 1) {
        const url = new URL(`p${String(i).padStart(2, "0")}.gz?v=5`, base).href;
        jobs.push(fetch(url, { credentials: "same-origin" }).then(async (response) => {
          if (!response.ok) throw new Error(`首屏资源 HTTP ${response.status}`);
          await cache.put(url, response);
        }));
      }
      await Promise.all(jobs);
      appendLog(`首屏资源已在后台预热（${warmGroupCount} 组）。`, "INFO");
      return true;
    })().catch((error) => {
      bootPrefetchWarmPromise = null; // let the worker fetch them directly
      appendLog(`首屏资源后台预热失败，启动时由 worker 直接下载：${error && error.message ? error.message : error}`, "WARN");
      throw error;
    });
    bootPrefetchWarmPromise.catch(() => {});
    return bootPrefetchWarmPromise;
  }

  async function startSession() {
    if (state.starting || state.running) return;
    if (!els.ageConfirm.checked) return;
    if (state.mode === "local" && !state.selection) return;

    state.starting = true;
    updateReadyState();
    appendLog(
      state.mode === "hosted"
        ? "开始创建浏览器内 Artemis 在线运行时…"
        : "开始创建浏览器内 Artemis 运行时…",
      "INFO"
    );
    if (!state.audio) {
      try {
        state.audio = await createWebAudioEngine();
      } catch (error) {
        state.audio = null;
        appendLog(`WebAudio 初始化失败：${error && error.message ? error.message : error}`, "WARN");
      }
      if (state.audio) appendLog(`WebAudio 输出已解锁（${Math.round(state.audio.context.sampleRate)} Hz 立体声混音，${state.audio.kind === "worklet" ? "AudioWorklet" : "ScriptProcessor"}）。`, "INFO");
      else appendLog("此浏览器不提供 WebAudio，本次将以静音运行。", "WARN");
    }

    els.setupView.hidden = true;
    els.playerView.hidden = false;
    showOverlay(
      state.mode === "hosted" ? "正在连接在线资源…" : "正在加载运行核心…",
      state.mode === "hosted"
        ? "首次启动需下载约 15–30 MB（运行核心 + 首屏资源，取决于界面语言，压缩后）；其余游戏数据会按需分段读取。"
        : "首次加载约 2 MB；游戏资源会直接从你选择的目录读取，不会上传。"
    );
    window.scrollTo({ top: 0, behavior: "instant" });

    try {
      // Bypass a phone's cached old worker after a deploy.
      const worker = new Worker(`./worker.js?v=${WEB_CORE_CACHE_VERSION}&w=7`);
      state.worker = worker;
      worker.onmessage = handleWorkerMessage;
      worker.onerror = (event) => {
        failSession("Web Worker 无法运行", event.message || "浏览器返回了未说明的 Worker 错误。");
      };
      worker.onmessageerror = () => failSession("浏览器消息通道错误", "Worker 返回了无法反序列化的消息。");

      const offscreen = els.canvas.transferControlToOffscreen();
      const initMessage = {
        type: "init",
        canvas: offscreen,
        mode: state.mode,
        unlockAll: !!els.unlockAll.checked,
        languageHint: getLanguageHint(),
      };
      if (state.mode === "local") {
        initMessage.files = state.selection.entries;
      } else {
        initMessage.assetBase = new URL("./assets/", window.location.href).href;
      }
      let coreModule = null;
      try {
        coreModule = await beginCorePrewarm();
      } catch (error) {
        appendLog("核心预载不可用，改由 worker 自行下载 wasm。", "WARN");
      }
      try {
        await beginBootPrefetchWarm();
      } catch (error) {
        appendLog("首屏资源预热不可用，改由 worker 自行下载。", "WARN");
      }
      if (coreModule) initMessage.coreModule = coreModule;
      worker.postMessage(initMessage, [offscreen]);
    } catch (error) {
      failSession("无法启动浏览器原生试玩", error && error.message ? error.message : String(error));
    }
  }

  function updatePauseButton() {
    els.pauseButton.textContent = state.paused ? "继续" : "暂停";
  }

  function updateAudioDiag() {
    if (!els.audioDiag) return;
    if (!state.audio) {
      els.audioDiag.textContent = "";
      return;
    }
    const rate = Math.round((state.audio.context.sampleRate || 0) / 100) / 10;
    const s = state.audioStats;
    let text = `音频 ${state.audio.kind === "worklet" ? "AudioWorklet" : "ScriptProcessor"} ${rate}kHz`;
    if (state.workerFps > 0) text += ` · ${Math.round(state.workerFps)}fps`;
    if (s) text += ` · 欠载 ${s.underrunFrames} · 缓冲 ${s.queuedMs}ms · 预缓冲 ${s.prebufferMs}ms`;
    els.audioDiag.textContent = text;
  }

  function togglePause() {
    if (!state.running) return;
    state.paused = !state.paused;
    updatePauseButton();
    state.worker?.postMessage({ type: "pause", paused: state.paused });
    state.audio?.setPaused(state.paused);
    appendLog(state.paused ? "已暂停。" : "已继续。", "INFO");
  }

  function setOrientationLock(active) {
    try {
      if (!screen.orientation) return;
      if (active && screen.orientation.lock) {
        const result = screen.orientation.lock("landscape");
        if (result && result.catch) result.catch(() => {});
      } else if (!active && screen.orientation.unlock) {
        screen.orientation.unlock();
      }
    } catch (_) { /* unsupported orientation lock */ }
  }

  function updateRotatedFullscreen() {
    const active = !!document.fullscreenElement || state.pseudoFullscreen;
    const portrait = !!(window.matchMedia &&
      window.matchMedia("(orientation: portrait)").matches);
    els.stageFrame.classList.toggle("is-rotated-fullscreen", active && portrait);
  }

  function enterPseudoFullscreen() {
    state.pseudoFullscreen = true;
    els.stageFrame.classList.add("is-pseudo-fullscreen");
    document.documentElement.classList.add("pseudo-fullscreen");
    els.fullscreenButton.textContent = "退出全屏";
    state.worker?.postMessage({ type: "fullscreen", on: true });
    setOrientationLock(true);
    updateRotatedFullscreen();
    appendLog("此浏览器不支持元素全屏，已启用页面内全屏；点右上角“退出全屏”返回。", "WARN");
  }

  function exitPseudoFullscreen() {
    state.pseudoFullscreen = false;
    els.stageFrame.classList.remove("is-pseudo-fullscreen");
    document.documentElement.classList.remove("pseudo-fullscreen");
    els.fullscreenButton.textContent = "全屏";
    state.worker?.postMessage({ type: "fullscreen", on: false });
    setOrientationLock(false);
    updateRotatedFullscreen();
  }

  async function toggleFullscreen() {
    if (state.pseudoFullscreen) {
      exitPseudoFullscreen();
      return;
    }
    if (!document.fullscreenElement) {
      try {
        await els.stageFrame.requestFullscreen();
      } catch (error) {
        if (!document.fullscreenElement) {
          enterPseudoFullscreen();
        } else {
          appendLog(`全屏切换失败：${error && error.message ? error.message : error}`, "WARN");
        }
      }
    } else {
      try {
        await document.exitFullscreen();
      } catch (error) {
        appendLog(`退出全屏失败：${error && error.message ? error.message : error}`, "WARN");
      }
    }
  }

  function requestRestart() {
    if (!state.running && !state.starting) {
      window.location.reload();
      return;
    }
    const ok = window.confirm(
      state.mode === "hosted"
        ? "重新开始会中断当前剧情。浏览器内已同步的存档会保留。继续？"
        : "重新选择会中断当前剧情。浏览器内已同步的存档会保留。继续？"
    );
    if (!ok) return;
    try {
      state.worker?.postMessage({ type: "flush" });
    } catch (_) { /* ignore */ }
    setTimeout(() => window.location.reload(), 350);
  }

  // The native core exposes read-only diagnostics used by the local browser
  // smoke test.  Keeping them behind this tiny bridge avoids a Node/native
  // runner and lets the test assert the narrative cursor, not just a bitmap.
  function requestDebug(type, args = {}) {
    return new Promise((resolve) => {
      if (!state.worker || !state.running) {
        resolve("");
        return;
      }
      const id = ++state.debugSeq;
      state.debugPending.set(id, resolve);
      state.worker.postMessage(Object.assign({ type, id }, args));
      setTimeout(() => {
        if (state.debugPending.has(id)) {
          state.debugPending.delete(id);
          resolve("timeout");
        }
      }, 4000);
    });
  }

  function requestSaveAction(type, args = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!state.worker || !state.running) {
        reject(new Error("游戏尚未运行，稍后再试。"));
        return;
      }
      const id = ++state.saveSeq;
      const timer = setTimeout(() => {
        if (state.savePending.has(id)) {
          state.savePending.delete(id);
          reject(new Error("存档操作超时。"));
        }
      }, timeoutMs);
      state.savePending.set(id, { resolve, reject, timer });
      state.worker.postMessage(Object.assign({ type, id }, args));
    });
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function exportSaves() {
    if (!state.running) {
      alert("游戏运行后才能导出存档。");
      return;
    }
    els.saveExportButton.disabled = true;
    try {
      const reply = await requestSaveAction("exportSaves");
      const files = Array.isArray(reply.files) ? reply.files : [];
      if (!files.length) {
        alert("浏览器里还没有存档可以导出。请先在游戏内保存（F1）。");
        return;
      }
      const bundle = {
        format: "henpri-save-bundle",
        version: 1,
        exportedAt: new Date().toISOString(),
        files: files.map((file) => ({
          name: file.name,
          bytes: bytesToBase64(new Uint8Array(file.bytes)),
        })),
      };
      const blob = new Blob([JSON.stringify(bundle)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `henpri-save-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      const total = files.reduce((sum, file) => sum + (file.bytes ? file.bytes.length : 0), 0);
      appendLog(`存档已导出：${files.length} 个文件，${total} 字节。`, "INFO");
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      appendLog(`导出存档失败：${message}`, "WARN");
      alert(`导出存档失败：${message}`);
    } finally {
      if (state.running) els.saveExportButton.disabled = false;
    }
  }

  async function importSavesFromFile(file) {
    if (!state.running) {
      alert("游戏运行后才能导入存档。");
      return;
    }
    let bundle;
    try {
      bundle = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    } catch (error) {
      alert("这不是有效的 HENPRI 存档 JSON 文件。");
      return;
    }
    if (!bundle || bundle.format !== "henpri-save-bundle" || bundle.version !== 1 || !Array.isArray(bundle.files)) {
      alert("这不是 HENPRI 导出的存档包（格式不符）。");
      return;
    }
    let files;
    try {
      files = bundle.files.map((item) => ({
        name: String(item.name || ""),
        bytes: base64ToBytes(String(item.bytes || "")),
      }));
    } catch (error) {
      alert("导入失败：存档 JSON 里的数据无法解码。");
      return;
    }
    if (!files.length) {
      alert("存档包里没有文件。");
      return;
    }
    if (!window.confirm(`将导入 ${files.length} 个存档文件。浏览器内同名文件会被覆盖，随后页面刷新。继续？`)) return;
    els.saveImportButton.disabled = true;
    try {
      const reply = await requestSaveAction("importSaves", { files }, 60000);
      appendLog(`存档导入成功：${reply.count} 个文件；页面即将刷新。`, "INFO");
      alert("导入成功。页面将刷新以读取导入的存档。");
      window.location.reload();
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      appendLog(`导入存档失败：${message}`, "WARN");
      alert(`导入存档失败：${message}`);
    } finally {
      els.saveImportButton.disabled = false;
    }
  }

  window.__henpriTest = Object.freeze({
    status: () => ({
      mode: state.mode,
      running: state.running,
      starting: state.starting,
      paused: state.paused,
      stageW: state.stageW,
      stageH: state.stageH,
      tickSends: state.tickSends,
      tickAcks: state.tickAcks,
      workerTicks: state.workerTicks,
      workerFps: state.workerFps,
      touchCtrl: touchCtrlActive,
      pointerSends: state.pointerSends,
      audioMessages: state.audioMessages,
      audioBytes: state.audioBytes,
      audioPeak: state.audioPeak,
      audioRate: state.audioRate,
      audioContextState: state.audio ? state.audio.context.state : "none",
      audioContextRate: state.audio ? state.audio.context.sampleRate : 0,
      audioEngine: state.audio ? state.audio.kind || "unknown" : "none",
      audioUnderrunFrames: state.audioStats ? state.audioStats.underrunFrames : null,
      audioQueuedMs: state.audioStats ? state.audioStats.queuedMs : null,
      audioPrebufferMs: state.audioStats ? state.audioStats.prebufferMs : null,
    }),
    debugText: () => requestDebug("debugText"),
    debugScript: () => requestDebug("debugScript"),
    debugScenario: () => requestDebug("debugScenario"),
    debugHit: (x, y) => requestDebug("debugHit", { x: Math.round(x), y: Math.round(y) }),
    stagePointClient: (x, y) => stagePoint({ clientX: x, clientY: y }),
    debugLayers: (prefix = "") => requestDebug("debugLayers", { prefix }),
    debugSaves: () => requestDebug("debugSaves"),
    debugStats: () => requestDebug("debugStats"),
    debugInstallProbes: () => requestDebug("debugInstallProbes"),
    debugProbeLog: () => requestDebug("debugProbeLog"),
    clickStage: (x, y) => {
      if (!state.worker || !state.running) return false;
      state.worker.postMessage({ type: "pointerMove", x: Math.round(x), y: Math.round(y) });
      state.worker.postMessage({ type: "pointerDown", x: Math.round(x), y: Math.round(y) });
      state.worker.postMessage({ type: "pointerUp", x: Math.round(x), y: Math.round(y) });
      return true;
    },
    keyStage: (vk, down) => {
      if (!state.worker || !state.running) return false;
      state.worker.postMessage({ type: "key", vk, down: !!down });
      return true;
    },
    fastForward: (ticks = 600) => {
      if (!state.worker || !state.running) return false;
      state.worker.postMessage({ type: "debugFastForward", ticks });
      return true;
    },
    debugSkip: () => {
      if (!state.worker || !state.running) return false;
      state.worker.postMessage({ type: "debugSkip" });
      return true;
    },
    logs: () => state.logs.slice(),
  });

  els.ageConfirm.addEventListener("change", updateReadyState);
  try {
    els.unlockAll.checked = window.localStorage.getItem("henpri-unlock-all") === "1";
  } catch (_) { /* private mode: keep the checkbox off */ }
  els.unlockAll.addEventListener("change", () => {
    try {
      window.localStorage.setItem("henpri-unlock-all", els.unlockAll.checked ? "1" : "0");
    } catch (_) { /* private mode: the setting applies to this session only */ }
  });
  els.pickButton.addEventListener("click", () => els.folderInput.click());
  els.folderInput.addEventListener("change", onFolderPicked);
  els.startButton.addEventListener("click", startSession);
  els.pauseButton.addEventListener("click", togglePause);
  els.fullscreenButton.addEventListener("click", toggleFullscreen);
  els.fullscreenExitButton.addEventListener("click", toggleFullscreen);
  els.restartButton.addEventListener("click", requestRestart);
  els.saveExportButton.addEventListener("click", () => { exportSaves(); });
  els.saveImportButton.addEventListener("click", () => els.saveImportInput.click());
  els.saveImportInput.addEventListener("change", async () => {
    const file = els.saveImportInput.files && els.saveImportInput.files[0];
    if (file) await importSavesFromFile(file);
    els.saveImportInput.value = "";
  });
  window.addEventListener("dragover", (event) => {
    if (!state.running || !event.dataTransfer) return;
    if (Array.from(event.dataTransfer.types || []).includes("Files")) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (!state.running || !event.dataTransfer) return;
    const file = event.dataTransfer.files && event.dataTransfer.files[0];
    if (!file) return;
    event.preventDefault();
    importSavesFromFile(file);
  });
  els.overlayBack.addEventListener("click", () => window.location.reload());

  document.addEventListener("fullscreenchange", () => {
    const active = !!document.fullscreenElement;
    els.fullscreenButton.textContent = active ? "退出全屏" : "全屏";
    state.worker?.postMessage({ type: "fullscreen", on: active });
    setOrientationLock(active);
    updateRotatedFullscreen();
    if (active) state.audio?.resumeFromGesture();
  });
  window.addEventListener("resize", updateRotatedFullscreen);
  if (screen.orientation && screen.orientation.addEventListener) {
    screen.orientation.addEventListener("change", updateRotatedFullscreen);
  }

  window.addEventListener("pagehide", () => {
    try { state.worker?.postMessage({ type: "flush" }); } catch (_) { /* ignore */ }
  });

  wireCanvasInput();
  wireKeyboard();
  applyModeCopy();
  updateReadyState();
  appendLog(
    state.mode === "hosted"
      ? "界面就绪。在线托管模式：确认年龄后即可直接进入。"
      : "界面就绪。请确认年龄并选择 HENPRIVer1.0.2 文件夹。",
    "INFO"
  );
  beginCorePrewarm();
  beginBootPrefetchWarm();
})();
