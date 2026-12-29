// web_main.cpp — minimal Emscripten host for the HENPRI Artemis runtime.
//
// The heavy lifting (PFS mounting, Lua 5.1, 1600x900 stage, HENPRI-specific
// rendering fixes) stays in the vendored artemis-compat engine.  This file only
// owns the browser boundary: WebGL2 presentation, input enqueueing, the frame
// loop driven by the page, save syncing hooks and diagnostics.

#include <emscripten.h>
#include <emscripten/html5.h>
#include <GLES2/gl2.h>

#include "audio/audio.h"
#include "config/ini.h"
#include "core/engine_context.h"
#include "log/logger.h"
#include "pack/pack_manager.h"
#include "render/compositor.h"
#include "script/asb_parser.h"
#include "script/lua_engine.h"
#include "script/lua.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace {

#include "web_route_unlock.inc"

// Engine-to-page event kinds.  Kept in sync with web/worker.js and app.js.
enum HostEventKind {
    kHostLog = 1,
    kHostError = 2,
    kHostExit = 3,
    kHostStarted = 4,
    kHostPaused = 5,
};

EM_JS(void, jsPostHostEvent, (int kind, int level, int value, const char *text), {
    try {
        self.postMessage({
            type: 'henpri-host-event',
            kind: kind,
            level: level,
            value: value,
            text: text ? UTF8ToString(text) : ""
        });
    } catch (err) {
        // Nothing else is available if the worker is already shutting down.
    }
});

EM_JS(void, jsSetCanvasSize, (int w, int h), {
    try {
        if (Module['canvas']) {
            Module['canvas'].width = w;
            Module['canvas'].height = h;
        }
    } catch (err) {
        // The page reports a failure through web_start's return value.
    }
});

EM_JS(int, henpriWebPredecodeStart, (const char *key, const uint8_t *bytes, int len), {
    try {
        var fn = globalThis.henpriStartPredecode;
        if (!fn) return 0;
        fn(UTF8ToString(key), HEAPU8.slice(bytes, bytes + len));
        return 1;
    } catch (err) {
        return 0;
    }
});

EM_JS(void, jsPushPcm, (const int16_t *samples, int frames, int sampleRate), {
    try {
        var byteLength = frames * 4; // stereo, signed 16-bit
        var copy = HEAPU8.slice(samples, samples + byteLength);
        self.postMessage({ type: "henpri-pcm", samples: copy.buffer, frames: frames, sampleRate: sampleRate }, [copy.buffer]);
    } catch (err) {
        // If the page already disconnected its audio context there is nothing
        // useful to do from the worker; the game loop continues normally.
    }
});

struct QueuedInput {
    enum Kind { Move, Down, Up, KeyDown, KeyUp } kind;
    int key = 0;
    float x = 0.0f;
    float y = 0.0f;
};

std::unique_ptr<artc::EngineContext> g_ctx;
artc::LuaEngine *g_lua = nullptr;
artc::AsbRunner *g_runner = nullptr;
artc::Compositor *g_compositor = nullptr;

bool g_booted = false;
bool g_exit = false;
bool g_release_all = false;
bool g_fullscreen = false;
bool g_paused = false;
uint64_t g_last_drawn_revision = 0;
bool g_have_drawn_frame = false;
bool g_fastforwarding = false;

int g_stage_w = 1600;
int g_stage_h = 900;
EMSCRIPTEN_WEBGL_CONTEXT_HANDLE g_gl_context = 0;
std::deque<QueuedInput> g_input;

constexpr int kAudioRate = 44100;
constexpr int kAudioChunkFrames = 2048;
int16_t g_audio_chunk[kAudioChunkFrames * 2];
int g_audio_fill = 0;
double g_audio_carry = 0.0;

struct FramePerfSample {
    uint64_t frame = 0;
    double total = 0.0;
    double dt = 0.0;
    double clock_ms = 0.0;
    double input_ms = 0.0;
    double enter_ms = 0.0;
    double queue_ms = 0.0;
    double script_ms = 0.0;
    double update_ms = 0.0;
    double render_ms = 0.0;
    double end_ms = 0.0;
    double audio_ms = 0.0;
};

struct StepPerfSample {
    double exec_ms = 0.0;
    double drain_ms = 0.0;
    std::string command;
    std::string attrs;
};

std::deque<FramePerfSample> g_slow_frames;
std::deque<StepPerfSample> g_slow_steps;
std::vector<std::string> g_prefetch_attempted;
uint64_t g_slow_frame_count = 0;
uint64_t g_perf_frame_count = 0;
double g_perf_max_frame_ms = 0.0;

void PostLog(int level, const std::string &text) {
    jsPostHostEvent(kHostLog, level, 0, text.c_str());
}

void PostError(const std::string &text) {
    jsPostHostEvent(kHostError, artc::kLogError, 0, text.c_str());
}

void PostExit(int value) {
    jsPostHostEvent(kHostExit, 0, value, "");
}

void RefreshSessionPointers() {
    g_lua = (g_ctx && g_ctx->Started()) ? &g_ctx->lua() : nullptr;
    g_runner = (g_ctx && g_ctx->Started()) ? &g_ctx->runner() : nullptr;
    g_compositor = g_ctx ? &g_ctx->compositor() : nullptr;
}

void DrainQueued() {
    if (!g_lua) return;
    artc::LuaEngine &lua = *g_lua;
    artc::AsbRunner *runner = g_runner;
    while (!lua.IsWaiting() && lua.HasQueuedTag()) {
        std::string name;
        std::vector<std::pair<std::string, std::string>> attrs;
        if (!lua.PopQueuedTag(&name, &attrs)) break;
        if (name == "jump" || name == "call") {
            std::string file;
            std::string label;
            for (const auto &kv : attrs) {
                if (kv.first == "file") file = kv.second;
                else if (kv.first == "label") label = kv.second;
            }
            if (runner) {
                if (name == "call") runner->Call(file, label);
                else runner->Jump(file, label);
            }
        } else {
            lua.DispatchTag(name, attrs, false);
        }
    }
}

void StepScript() {
    if (!g_lua || !g_runner) return;
    artc::LuaEngine &lua = *g_lua;
    artc::AsbRunner &runner = *g_runner;
    if (runner.Loaded() && !runner.Halted() && !lua.IsWaiting()) {
        const int budget = lua.SkipActive() ? 32 : 4;
        for (int i = 0; i < budget && runner.Loaded() && !runner.Halted(); ++i) {
            const artc::AsbLine line = runner.Current();
            const double exec_start = emscripten_get_now();
            runner.ExecuteLine(lua);
            const double exec_ms = emscripten_get_now() - exec_start;
            const double drain_start = emscripten_get_now();
            DrainQueued();
            const double drain_ms = emscripten_get_now() - drain_start;
            if (exec_ms + drain_ms > 20.0) {
                StepPerfSample step;
                step.exec_ms = exec_ms;
                step.drain_ms = drain_ms;
                step.command = line.command;
                for (const auto &kv : line.attrs) {
                    if (kv.first == "file" || kv.first == "function" ||
                        kv.first == "name" || kv.first == "system" ||
                        kv.first == "label" || kv.first == "expr" ||
                        kv.first == "data" || kv.first == "id") {
                        if (!step.attrs.empty()) step.attrs += " ";
                        step.attrs += kv.first + "=" + kv.second.substr(0, 120);
                    }
                }
                g_slow_steps.push_back(std::move(step));
                if (g_slow_steps.size() > 16) g_slow_steps.pop_front();
            }
            if (lua.IsWaiting()) break;
        }
    } else if (!lua.IsWaiting() && lua.HasQueuedTag()) {
        DrainQueued();
    }
}

void FlushLiveSystemBank() {
    if (!g_lua) return;
    g_lua->DoString(
        "if type(saveWindowsSize)=='function' then pcall(saveWindowsSize) end\n"
        "if type(saveconv)=='function' and type(conf)=='table' and "
        "type(gscr)=='table' and type(sys)=='table' then pcall(saveconv, true) end",
        "web-live-saveconv");
    (void)g_lua->SaveSystemData();
}

bool Boot() {
    if (!g_ctx) return false;
    const auto startAt = std::chrono::steady_clock::now();
    if (!g_ctx->Start(true)) {
        PostError("EngineContext::Start failed");
        return false;
    }
    PostLog(artc::kLogInfo, "boot: EngineContext::Start "
        + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - startAt).count()) + " ms");

    artc::LuaEngine &lua = g_ctx->lua();
    artc::LuaEngine::WindowBridge wb;
    wb.is_fullscreen = []() -> bool { return g_fullscreen; };
    wb.set_fullscreen = [](bool want) -> bool {
        g_fullscreen = want;
        return true;
    };
    wb.minimize = []() {};
    wb.set_window_size = [](int w, int h) -> bool {
        if (w <= 0 || h <= 0) return false;
        PostLog(artc::kLogInfo, "host: window size request " + std::to_string(w) +
                                    "x" + std::to_string(h));
        return true;
    };
    wb.get_desktop_size = [](int *x, int *y, int *w, int *h) -> bool {
        if (x) *x = 0;
        if (y) *y = 0;
        if (w) *w = g_stage_w;
        if (h) *h = g_stage_h;
        return true;
    };
    wb.get_window_rect = [](int *x, int *y, int *w, int *h) -> bool {
        if (x) *x = 0;
        if (y) *y = 0;
        if (w) *w = g_stage_w;
        if (h) *h = g_stage_h;
        return true;
    };
    lua.SetWindowBridge(std::move(wb));

    // The page cannot block a worker for a modal dialog.  Accept simple
    // messages (the common "notice"/"confirm" case) and log the request so the
    // shell can be extended if a title requires an explicit answer.  Text-input
    // dialogs keep their prefilled text, which is the default for the game's
    // initial language/name fields.
    lua.SetDialogHandler([](artc::DialogRequest &req) -> bool {
        std::string line = "dialog: ";
        if (!req.title.empty()) line += "[" + req.title + "] ";
        if (!req.message.empty()) line += req.message;
        PostLog(artc::kLogWarn, line);
        req.accepted = true;
        return true;
    });

    const auto frameworkAt = std::chrono::steady_clock::now();
    if (!g_ctx->BootFramework(false)) {
        PostError("EngineContext::BootFramework failed");
        return false;
    }
    PostLog(artc::kLogInfo, "boot: BootFramework "
        + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - frameworkAt).count()) + " ms");
    g_booted = true;
    g_have_drawn_frame = false;
    RefreshSessionPointers();
    return true;
}

void DrainInput() {
    if (!g_lua) return;
    artc::LuaEngine &lua = *g_lua;
    if (g_release_all) {
        g_release_all = false;
        lua.ReleaseAllKeys();
    }

    int touch = 0;
    bool tapped = false;
    float tap_x = 0.0f;
    float tap_y = 0.0f;
    while (!g_input.empty()) {
        const QueuedInput ev = g_input.front();
        g_input.pop_front();
        if (ev.kind == QueuedInput::KeyDown) {
            lua.PushKeyDown(ev.key);
            continue;
        }
        if (ev.kind == QueuedInput::KeyUp) {
            lua.PushKeyUp(ev.key);
            continue;
        }
        if (ev.kind == QueuedInput::Move) {
            lua.SetMousePoint(ev.x, ev.y);
            lua.DragMove(ev.x, ev.y);
            continue;
        }
        lua.SetMousePoint(ev.x, ev.y);
        if (ev.kind == QueuedInput::Down) {
            lua.PushKeyDown(1);
            touch = 1;
            lua.BeginDrag(ev.x, ev.y);
        } else {
            lua.PushKeyUp(1);
            touch = 0;
            const bool dragging = lua.DragMoved();
            lua.EndDrag();
            if (!dragging) {
                tapped = true;
                tap_x = ev.x;
                tap_y = ev.y;
            }
        }
        lua.SetTouchCount(touch);
    }
    if (tapped) lua.ClickAt(tap_x, tap_y);
}

void Present() {
    if (!g_compositor) return;
    glBindFramebuffer(GL_FRAMEBUFFER, 0);
    glDisable(GL_SCISSOR_TEST);
    glDisable(GL_DEPTH_TEST);
    glDisable(GL_CULL_FACE);
    glViewport(0, 0, g_stage_w, g_stage_h);
    glClearColor(0.0f, 0.0f, 0.0f, 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    g_compositor->Draw();
}

void PumpAudio(double dt_ms) {
    if (!g_ctx || !g_ctx->Started() || dt_ms <= 0.0 || g_fastforwarding) return;
    g_audio_carry += dt_ms * static_cast<double>(kAudioRate) / 1000.0;
    int frames = static_cast<int>(std::floor(g_audio_carry));
    if (frames <= 0) return;
    g_audio_carry -= static_cast<double>(frames);

    // Clamp a pathological tab-resume gap.  Normal ticks are 8-17 ms.
    frames = std::min(frames, kAudioRate);
    while (frames > 0) {
        const int can = kAudioChunkFrames - g_audio_fill;
        const int n = std::min(frames, can);
        g_ctx->audio().RenderMix(g_audio_chunk + g_audio_fill * 2,
                                 static_cast<size_t>(n), kAudioRate);
        g_audio_fill += n;
        frames -= n;
        if (g_audio_fill == kAudioChunkFrames) {
            jsPushPcm(g_audio_chunk, kAudioChunkFrames, kAudioRate);
            g_audio_fill = 0;
        }
    }
}

void AdvanceOneFrame(double dt_ms) {
    if (g_exit || !g_ctx) return;
    if (!std::isfinite(dt_ms) || dt_ms < 0.0) dt_ms = 0.0;
    if (dt_ms > 100.0) dt_ms = 100.0;
    const double frame_start = emscripten_get_now();
    double phase_start = frame_start;
    FramePerfSample perf;
    perf.dt = dt_ms;
    const auto split_phase = [&phase_start]() {
        const double now = emscripten_get_now();
        const double elapsed = now - phase_start;
        phase_start = now;
        return elapsed;
    };

    if (g_ctx->Started()) {
        g_ctx->lua().AdvanceClockMs(dt_ms);
        perf.clock_ms = split_phase();
    }

    if (g_ctx->Started() && g_ctx->lua().ConsumeResetRequest()) {
        PostLog(artc::kLogInfo, "host: script [reset] requested; restarting session");
        g_ctx->ResetSession();
        g_booted = false;
        RefreshSessionPointers();
    }
    if (g_ctx->Started() && g_ctx->lua().ConsumeExitRequest()) {
        PostLog(artc::kLogInfo, "host: script requested exit");
        FlushLiveSystemBank();
        PostExit(0);
        g_exit = true;
        return;
    }
    if (!g_booted) {
        if (!Boot()) {
            PostExit(1);
            g_exit = true;
            return;
        }
    }
    if (!g_ctx->Started()) return;

    DrainInput();
    perf.input_ms = split_phase();
    artc::LuaEngine &lua = g_ctx->lua();
    lua.RunEnterFrame();
    perf.enter_ms = split_phase();
    DrainQueued();
    perf.queue_ms = split_phase();
    StepScript();
    perf.script_ms = split_phase();
    const double now_ms = lua.NowMs();
    g_compositor->Update(now_ms);
    perf.update_ms = split_phase();
    // Match the native host's redraw gate: idle dialogue screens do not need a
    // full 1600x900 WebGL pass every tick.  Ticking the story clock is cheap;
    // redrawing an unchanged scene is what costs GPU time and battery.
    const bool animating =
        g_compositor->PendingAnimationMs(now_ms) > 0 ||
        g_compositor->TransitionActive() ||
        g_compositor->PendingTextMs(now_ms) > 0;
    const uint64_t revision = g_compositor->Revision();
    if (!g_fastforwarding && (!g_have_drawn_frame || revision != g_last_drawn_revision || animating)) {
        Present();
        g_last_drawn_revision = revision;
        g_have_drawn_frame = true;
    }
    perf.render_ms = split_phase();
    lua.EndFrame();
    perf.end_ms = split_phase();
    PumpAudio(dt_ms);
    perf.audio_ms = split_phase();

    perf.total = emscripten_get_now() - frame_start;
    perf.frame = g_perf_frame_count++;
    if (perf.total > g_perf_max_frame_ms) g_perf_max_frame_ms = perf.total;
    if (perf.total > 25.0) {
        g_slow_frame_count += 1;
        g_slow_frames.push_back(perf);
        if (g_slow_frames.size() > 24) g_slow_frames.pop_front();
    }
}

}  // namespace

extern "C" {

EMSCRIPTEN_KEEPALIVE int web_start(const char *game_dir, const char *save_dir,
                                   const char *os_id) {
    if (g_ctx) return 2;
    g_ctx = std::make_unique<artc::EngineContext>();
    g_ctx->SetStageOverride(0, 0);
    g_audio_fill = 0;
    g_audio_carry = 0.0;

    const auto openAt = std::chrono::steady_clock::now();
    if (!g_ctx->Open(game_dir, os_id ? os_id : "windows", {}, save_dir ? save_dir : "")) {
        PostError("Could not open the HENPRI PFS pack chain");
        g_ctx.reset();
        return 0;
    }
    PostLog(artc::kLogInfo, "web_start: EngineContext::Open "
        + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - openAt).count()) + " ms");

    g_stage_w = g_ctx->stageW();
    g_stage_h = g_ctx->stageH();
    jsSetCanvasSize(g_stage_w, g_stage_h);

    EmscriptenWebGLContextAttributes attrs;
    emscripten_webgl_init_context_attributes(&attrs);
    attrs.majorVersion = 2;
    attrs.minorVersion = 0;
    attrs.alpha = 1;
    attrs.depth = 0;
    attrs.stencil = 0;
    attrs.antialias = 0;
    attrs.premultipliedAlpha = 1;
    attrs.preserveDrawingBuffer = 0;
    attrs.powerPreference = EM_WEBGL_POWER_PREFERENCE_HIGH_PERFORMANCE;

    const auto glAt = std::chrono::steady_clock::now();
    g_gl_context = emscripten_webgl_create_context("#canvas", &attrs);
    if (g_gl_context <= 0) {
        PostError("WebGL2 context creation failed in worker");
        g_ctx.reset();
        return 0;
    }
    if (emscripten_webgl_make_context_current(g_gl_context) != EMSCRIPTEN_RESULT_SUCCESS) {
        PostError("WebGL2 context could not be made current");
        g_ctx.reset();
        return 0;
    }
    PostLog(artc::kLogInfo, "web_start: WebGL2 context "
        + std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(
              std::chrono::steady_clock::now() - glAt).count()) + " ms");

    RefreshSessionPointers();
    if (!Boot()) {
        g_ctx.reset();
        return 0;
    }
    return 1;
}

static const char *const kLegacyAutoUnlockResetLua = R"lua(
if type(gscr) ~= "table" or type(gscr.vari) ~= "table" then return 0 end
local v = gscr.vari
if v.henpri_legacy_unlock_reset then return 0 end
local names = { "d01_c01_1", "d01_c02_1", "d01_c03_1", "d01_c04_1", "d01_c05_1", "d01_c06_1", "d01_c07_1", "d01_c08_1", "d02_ik01_1", "d02_ik02_1", "d02_ik03_1", "d02_ik04_1", "d02_ik05_1", "d02_ik06_1", "d02_ik07", "d02_ik08_1", "d02_ik09_1", "d02_ik10_1", "d02_ik11_1", "d02_ik12_1", "d02_ik13_1", "d03_th01_1", "d03_th02_1", "d03_th03_1", "d03_th04_1", "d03_th05_1", "d03_th06_1", "d03_th07_1", "d03_th08_1", "d03_th09_1", "d03_th10_1", "d03_th11_1", "d03_th12_1", "d03_th13_1", "d03_th14_1", "d03_th15_1", "d03_th16", "d03_th17_1", "d04_nk01_1", "d04_nk02_1", "d04_nk03_1", "d04_nk04_1", "d04_nk05_1", "d04_nk06_1", "d04_nk07_1", "d04_nk08_1", "d04_nk09_1", "d04_nk10_1", "d04_nk11_1", "d04_nk12_1", "d04_nk13_1", "d04_nk14_1", "d04_nk15_1", "d04_nk16_1", "d04_nk17_1", "d04_nk18_1", "d04_nk19_1", "d04_nk20", "d04_nk21_1", "d04_nk22_1", "d05_g01_1", "d05_g02_1_1", "d05_g03_1_1", "d05_g04_1_1", "d05_g05_1_1", "d05_g06_1", "d05_g07_1", "d05_g08", "d05_g09_1", "d05_g10", "d05_g11_1_1", "d05_g12_1_1", "d05_g13", "d09_hy01_1" }
local all = true
for _, n in ipairs(names) do if not v[n] then all = false break end end
if all then
  for _, n in ipairs(names) do v[n] = nil end
  v.scenariosopen = nil; v.chisatoclear = nil; v.noahclear = nil; v.taekaclear = nil; v.shuichiroescape = nil
  gscr.scenariosopen = false; gscr.chisatoclear = false; gscr.noahclear = false
  gscr.taekaclear = false; gscr.shuichiroescape = false
end
v.henpri_legacy_unlock_reset = 1
if all then return 1 end
return 2
)lua";

EMSCRIPTEN_KEEPALIVE int web_reset_legacy_auto_unlocks() {
    if (!g_lua || !g_ctx || !g_ctx->Started()) return 0;
    lua_State *L = g_lua->state();
    if (!L) return 0;
    const int top = lua_gettop(L);
    if (luaL_loadstring(L, kLegacyAutoUnlockResetLua) != 0) { lua_settop(L, top); return 0; }
    if (lua_pcall(L, 0, 1, 0) != 0) { lua_settop(L, top); return 0; }
    const int changed = static_cast<int>(lua_tointeger(L, -1));
    lua_settop(L, top);
    if (changed != 0) g_lua->SaveSystemData();
    return changed;
}

EMSCRIPTEN_KEEPALIVE int web_unlock_routes() {
    if (!g_lua || !g_ctx || !g_ctx->Started()) return 0;
    lua_State *L = g_lua->state();
    if (!L) return 0;
    lua_getglobal(L, "gscr");
    bool ready = lua_istable(L, -1);
    if (ready) {
        lua_getfield(L, -1, "vari");
        ready = lua_istable(L, -1);
        lua_pop(L, 1);
    }
    lua_pop(L, 1);
    if (!ready) return 0;
    return g_lua->DoString(kUnlockRoutesLua, "web_unlock_routes") ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int web_debug_fastforward(int frames) {
    if (!g_ctx || !g_ctx->Started() || frames <= 0) return 0;
    frames = std::min(frames, 200000);
    const bool prev = g_fastforwarding;
    g_fastforwarding = true;
    int done = 0;
    for (int i = 0; i < frames && !g_exit; ++i) {
        AdvanceOneFrame(1000.0 / 60.0);
        done += 1;
    }
    g_fastforwarding = prev;
    g_have_drawn_frame = false; // force a real present on the next normal tick
    g_audio_fill = 0;
    g_audio_carry = 0.0;
    return done;
}

EMSCRIPTEN_KEEPALIVE int web_debug_skip() {
    if (!g_lua || !g_ctx || !g_ctx->Started()) return 0;
    return g_lua->DoString(
        "if type(e) == 'table' and type(e.debugSkip) == 'function' then "
        "e:debugSkip{index=99999}; return 1 end return 0",
        "web_debug_skip") ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int web_debug_read_state() {
    if (!g_lua || !g_ctx || !g_ctx->Started()) return 1;
    lua_State *L = g_lua->state();
    if (!L) return 1;
    const int top = lua_gettop(L);
    bool hasScr = false;
    bool read = false;
    lua_getglobal(L, "scr");
    if (lua_istable(L, -1)) {
        hasScr = true;
        lua_getfield(L, -1, "areadflag");
        read = lua_toboolean(L, -1) != 0;
        lua_pop(L, 1);
    }
    lua_settop(L, top);
    if (!hasScr) return 1;
    int messkip = 0;
    lua_getglobal(L, "conf");
    if (lua_istable(L, -1)) {
        lua_getfield(L, -1, "messkip");
        messkip = static_cast<int>(lua_tonumber(L, -1));
        lua_pop(L, 1);
    }
    lua_settop(L, top);
    return (read || messkip == 1) ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE void web_frame(double dt_ms) {
    if (g_paused) return;
    AdvanceOneFrame(dt_ms);
}

EMSCRIPTEN_KEEPALIVE void web_push_key(int key, int down) {
    QueuedInput ev;
    ev.kind = down ? QueuedInput::KeyDown : QueuedInput::KeyUp;
    ev.key = key;
    g_input.push_back(ev);
}

EMSCRIPTEN_KEEPALIVE void web_key_up_all() {
    g_release_all = true;
}

EMSCRIPTEN_KEEPALIVE void web_pointer_move(int x, int y) {
    QueuedInput ev;
    ev.kind = QueuedInput::Move;
    ev.x = static_cast<float>(x);
    ev.y = static_cast<float>(y);
    g_input.push_back(ev);
}

EMSCRIPTEN_KEEPALIVE void web_pointer_down(int x, int y) {
    QueuedInput ev;
    ev.kind = QueuedInput::Down;
    ev.x = static_cast<float>(x);
    ev.y = static_cast<float>(y);
    g_input.push_back(ev);
}

EMSCRIPTEN_KEEPALIVE void web_pointer_up(int x, int y) {
    QueuedInput ev;
    ev.kind = QueuedInput::Up;
    ev.x = static_cast<float>(x);
    ev.y = static_cast<float>(y);
    g_input.push_back(ev);
}

EMSCRIPTEN_KEEPALIVE void web_set_fullscreen(int on) {
    g_fullscreen = on != 0;
}

EMSCRIPTEN_KEEPALIVE void web_set_paused(int paused) {
    g_paused = paused != 0;
    if (!g_ctx || !g_ctx->Started()) return;
    if (g_paused) {
        g_ctx->lua().PauseClock();
        g_ctx->lua().PauseAudio();
    } else {
        g_ctx->lua().ResumeClock();
        g_ctx->lua().ResumeAudio();
    }
}

EMSCRIPTEN_KEEPALIVE void web_shutdown() {
    if (!g_ctx) return;
    FlushLiveSystemBank();
    g_ctx->Shutdown();
    g_ctx.reset();
    g_lua = nullptr;
    g_runner = nullptr;
    g_compositor = nullptr;
    g_booted = false;
}

// Small, side-effect-free diagnostics for the local test harness.  They keep
// automated checks honest: a rendered screenshot alone cannot prove that the
// narrative cursor actually reached chapter one.
EMSCRIPTEN_KEEPALIVE const char *web_debug_text() {
    static std::string text;
    text = (g_lua && g_ctx && g_ctx->Started()) ? g_lua->ActiveMessageText() : "";
    return text.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_script() {
    static std::string state;
    if (g_runner && g_runner->Loaded() && g_runner->Size() > 0) {
        state = "file=" + g_runner->CurrentFile() +
                " line=" + std::to_string(g_runner->Current().lineno) +
                " index=" + std::to_string(g_runner->CurrentIndex()) +
                " halted=" + (g_runner->Halted() ? "1" : "0");
    } else {
        state = "runner=not-loaded";
    }
    return state.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_scenario() {
    static std::string state;
    state.clear();
    if (!g_lua) return state.c_str();
    lua_State *L = g_lua->state();
    if (!L) return state.c_str();
    const int top = lua_gettop(L);
    lua_getglobal(L, "scr");
    if (!lua_istable(L, -1)) {
        lua_settop(L, top);
        state = "scr=none";
        return state.c_str();
    }
    std::string ui;
    lua_getfield(L, -1, "uifunc");
    if (lua_type(L, -1) == LUA_TSTRING) ui = lua_tostring(L, -1);
    lua_pop(L, 1);
    lua_getfield(L, -1, "ip");
    if (!lua_istable(L, -1)) {
        lua_settop(L, top);
        state = "ip=none";
        return state.c_str();
    }
    auto field = [&](const char *name) -> std::string {
        lua_getfield(L, -1, name);
        const char *value = lua_tostring(L, -1);
        std::string out = value ? value : "";
        lua_pop(L, 1);
        return out;
    };
    const std::string file = field("file");
    const std::string block = field("block");
    // Never call lua_tostring on the numeric count: Lua 5.1 converts numbers
    // to strings in place, which would corrupt scr.ip.count for the game.
    lua_getfield(L, -1, "count");
    std::string count;
    if (lua_isnumber(L, -1)) {
        char buffer[32];
        std::snprintf(buffer, sizeof(buffer), "%lld", static_cast<long long>(lua_tonumber(L, -1)));
        count = buffer;
    } else {
        const char *value = lua_tostring(L, -1);
        count = value ? value : "";
    }
    lua_pop(L, 1);
    lua_settop(L, top);
    state = "file=" + file + " block=" + block + " count=" + count + " ui=" + ui;
    return state.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_hit(int x, int y) {
    static std::string hit;
    hit.clear();
    if (g_compositor && g_ctx && g_ctx->Started()) {
        const std::vector<std::string> layers =
            g_compositor->HitLayers(static_cast<float>(x), static_cast<float>(y));
        for (size_t i = 0; i < layers.size() && i < 24; ++i) {
            if (i) hit += "|";
            hit += layers[i];
            if (g_compositor->IsOpaqueStageBackdrop(layers[i])) hit += " [opaque]";
        }
    }
    return hit.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_layers(const char *prefix) {
    static std::string state;
    state.clear();
    if (!g_compositor || !g_ctx || !g_ctx->Started()) return state.c_str();
    const std::string needle = prefix ? prefix : "";
    int count = 0;
    char buf[512];
    for (const artc::Layer &layer : g_compositor->Layers()) {
        if (!needle.empty() && layer.id.compare(0, needle.size(), needle) != 0) continue;
        if (++count > 80) {
            state += "...\n";
            break;
        }
        float ex = 0, ey = 0, ew = 0, eh = 0, ea = 0;
        bool ev = false;
        g_compositor->EffectiveRect(layer, &ex, &ey, &ew, &eh, &ea, &ev);
        std::snprintf(buf, sizeof(buf),
                      "%s vis=%d ev=%d tex=%u gy=%zu alpha=%.2f rect=(%.0f,%.0f %.0fx%.0f) "
                      "local=(%.0f,%.0f %.0fx%.0f)\n",
                      layer.id.c_str(), layer.visible ? 1 : 0, ev ? 1 : 0,
                      layer.texture, layer.glyphs.size(), ea, ex, ey, ew, eh,
                      layer.x, layer.y, layer.w, layer.h);
        state += buf;
    }
    return state.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_perf() {
    static std::string state;
    state.clear();
    char buf[640];
    std::snprintf(buf, sizeof(buf),
                  "{\"frames\":%llu,\"slowCount\":%llu,\"maxMs\":%.1f,\"recent\":[",
                  static_cast<unsigned long long>(g_perf_frame_count),
                  static_cast<unsigned long long>(g_slow_frame_count),
                  g_perf_max_frame_ms);
    state = buf;
    bool first = true;
    for (const FramePerfSample &p : g_slow_frames) {
        std::snprintf(
            buf, sizeof(buf),
            "%s{\"frame\":%llu,\"total\":%.1f,\"dt\":%.1f,\"clock\":%.1f,"
            "\"input\":%.1f,\"enter\":%.1f,\"queue\":%.1f,\"script\":%.1f,"
            "\"update\":%.1f,\"render\":%.1f,\"end\":%.1f,\"audio\":%.1f}",
            first ? "" : ",", static_cast<unsigned long long>(p.frame),
            p.total, p.dt, p.clock_ms, p.input_ms, p.enter_ms, p.queue_ms,
            p.script_ms, p.update_ms, p.render_ms, p.end_ms, p.audio_ms);
        state += buf;
        first = false;
    }
    state += "],\"slowSteps\":[";
    first = true;
    const auto clean_json = [](std::string value) {
        for (char &c : value) {
            if (c == '\\') c = '/';
            else if (c == '"') c = '\'';
            else if (c == '\n' || c == '\r' || c == '\t') c = ' ';
        }
        return value;
    };
    for (const StepPerfSample &step : g_slow_steps) {
        const std::string command = clean_json(step.command);
        const std::string attrs = clean_json(step.attrs);
        std::snprintf(buf, sizeof(buf),
                      "%s{\"exec\":%.1f,\"drain\":%.1f,\"cmd\":\"%s\",\"attrs\":\"%s\"}",
                      first ? "" : ",", step.exec_ms, step.drain_ms,
                      command.c_str(), attrs.c_str());
        state += buf;
        first = false;
    }
    state += "]}";
    return state.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_install_probes() {
    static std::string result;
    if (!g_lua) return "no-lua";
    const bool ok = g_lua->DoString(R"LUA(
if not _web_orig_image_loop then
  _web_orig_image_loop = image_loop
  image_loop = function(...)
    local names = ""
    if scr and scr.img and scr.img.buff then
      for i, v in ipairs(scr.img.buff) do
        names = names .. tostring(v[1]) .. ","
      end
    end
    local t0 = e:now()
    local result = _web_orig_image_loop(...)
    local ms = e:now() - t0
    if ms > 20 then
      local old = e:var("t.webperf") or ""
      e:tag{"var", name="t.webperf",
            data=(old .. "image_loop(" .. names .. ")=" .. string.format("%.0f", ms) .. ";")}
    end
    return result
  end
end
_web_timed_wraps = _web_timed_wraps or {}
for _, name in ipairs({"image_view", "readImage", "cgact", "cgdel_main",
                       "bg", "fg", "image_postween", "tween", "trans"}) do
  local original = _G[name]
  if type(original) == "function" and not _web_timed_wraps[name] then
    _web_timed_wraps[name] = true
    local label = name
    _G[label] = function(...)
      local started = e:now()
      local result = original(...)
      local elapsed = e:now() - started
      if elapsed > 15 then
        local previous = e:var("t.webperf") or ""
        e:tag{"var", name="t.webperf",
              data=(previous .. label .. "=" .. string.format("%.0f", elapsed) .. ";")}
      end
      return result
    end
  end
end
)LUA", "web-probes");
    result = ok ? "ok" : "failed";
    return result.c_str();
}

EMSCRIPTEN_KEEPALIVE const char *web_debug_probe_log() {
    static std::string state;
    state = g_lua ? g_lua->GetVariable("t.webperf") : "";
    return state.c_str();
}

// While the player is reading the current line, upcoming background images are
// already sitting in scr.img.buff waiting for the next click (clickPrepare ->
// image_loop).  Start decoding one of them per short interval so the later
// LoadImage call can reuse the pixels instead of blocking the click frame in
// stb_image.  Only reads from the pack; visible game state is untouched.
EMSCRIPTEN_KEEPALIVE int web_prefetch_step() {
    if (!g_lua || !g_ctx || !g_ctx->Started()) return 0;
    const bool scanned = g_lua->DoString(R"LUA(
local out = {}
local buf = scr and scr.img and scr.img.buff
if buf then
  for i = 1, #buf do
    local item = buf[i]
    local name = item[1]
    local p = item[2]
    if name == "bg" and type(p) == "table" and p.file then
      local movie = tonumber(p.movie) or 0
      local file = tostring(p.file)
      local plain = not (type(p.any) == "string" and p.any ~= "")
      if movie == 0 and plain and not string.find(file, ",", 1, true) then
        out[#out + 1] = tostring(p.path or ":bg/") .. "\t" .. file
      end
    elseif name == "fg" and type(p) == "table" and p.file then
      local path = tostring(p.path or ":fg/")
      for k, v in pairs(p) do
        if k ~= "path" and k ~= "ch" and type(v) == "string" and v ~= "" and
           not string.find(v, ",", 1, true) then
          out[#out + 1] = path .. "\t" .. v
        end
      end
    end
  end
end
e:tag{"var", name="t.webpre", data=table.concat(out, "\n")}
return 1
)LUA", "web-prefetch-scan");
    if (!scanned) return 0;
    const std::string pending = g_lua->GetVariable("t.webpre");
    if (pending.empty()) return 0;

    static const char *kExtensions[] = {"", ".png", ".jpg", ".jpeg"};
    size_t pos = 0;
    while (pos < pending.size()) {
        size_t eol = pending.find('\n', pos);
        if (eol == std::string::npos) eol = pending.size();
        const std::string line = pending.substr(pos, eol - pos);
        pos = eol + 1;
        const size_t tab = line.find('\t');
        if (tab == std::string::npos) continue;
        const std::string path = line.substr(0, tab);
        const std::string file = line.substr(tab + 1);
        if (file.empty()) continue;

        std::vector<std::string> bases;
        bases.push_back(path + file);
        if (!file.empty() && file.find('/') != std::string::npos) bases.push_back(file);
        if (path.rfind(":", 0) == 0) {
            const std::string rest = path.substr(1);
            if (rest.rfind("bg/", 0) == 0 || rest.rfind("ev/", 0) == 0 ||
                rest.rfind("cg/", 0) == 0 || rest.rfind("fg/", 0) == 0 ||
                rest.rfind("sys/", 0) == 0 || rest.rfind("ch/", 0) == 0) {
                bases.push_back("image/" + rest + file);
            }
        }
        for (const std::string &base : bases) {
            for (const char *ext : kExtensions) {
                const std::string resolved = base + ext;
                if (std::find(g_prefetch_attempted.begin(), g_prefetch_attempted.end(),
                              resolved) != g_prefetch_attempted.end()) {
                    continue;
                }
                g_prefetch_attempted.push_back(resolved);
                std::vector<uint8_t> bytes;
                if (!g_ctx->packs().Read(resolved, bytes) || bytes.empty()) continue;
                if (henpriWebPredecodeStart(resolved.c_str(), bytes.data(),
                                             static_cast<int>(bytes.size())) != 0) {
                    return 1;
                }
                return 0;
            }
        }
    }
    return 0;
}

}  // extern "C"
