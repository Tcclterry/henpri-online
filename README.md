# HENPRI · 浏览器移植

[![在线试玩](https://img.shields.io/badge/ONLINE%20PLAY-henpri--online.pages.dev-e75d47?style=for-the-badge&labelColor=0b0d0f)](https://henpri-online.pages.dev/)
[![GitHub stars](https://img.shields.io/github/stars/Tcclterry/henpri-online?style=flat-square&logo=github&label=Star)](https://github.com/Tcclterry/henpri-online/stargazers)

**在线试玩：https://henpri-online.pages.dev/**

HENPRI v1.0.2 的**非官方浏览器移植原型**：用 artemis-compat 兼容核心（C++ → WebAssembly）在浏览器里运行原游戏逻辑，由 Cloudflare Pages 提供网页与资源分块。

![HENPRI 启动页](docs/landing.png)

> **18+ 成人向作品。** 本网站只用于学习，非商业盈利。游戏本体与相关素材的版权归原作者及权利方所有；本仓库**不包含**游戏数据。

## 特性

- **无需安装**：桌面 Chrome / Edge（Chromium）；Android Chrome 有基本适配
- **WebGL2** 1600×900 舞台 / **WebAudio** BGM、SE、语音混音
- **按需读取**：游戏卷按 1 MiB 分块，通过 Cloudflare Pages Function 以 Range/206 提供；首屏资源会并行预载
- **本地目录模式**：直接读取你电脑上合法拥有的游戏文件夹，不上传
- **浏览器存档**：IndexedDB 本地存档，支持导出 / 导入 JSON
- 启动页只保留 **免责声明 + 18 岁确认 + 全章节解锁**；引擎/实现说明在独立的「技术说明」页面
- 运行日志默认隐藏，`Alt+H` 显示/隐藏

## 目录

```
engine/                    artemis-compat 引擎源码（C++17 / CMake）
  src/                     核心：script、render、audio、pack、save、util…
  third_party/             Lua 5.1.5、stb 等（附带 LICENSE / THIRD_PARTY_NOTICES）
  tests/                   合成数据回归测试
web/
  CMakeLists.txt            Web 宿主（web_main.cpp）构建
  web_main.cpp              Emscripten 宿主胶水
  static/                   网页外壳源码：index/about/app/style/worker
  cloudflare/               Cloudflare Pages Function 与分块/预取生成脚本
  prebuilt/                 henpri.js + henpri.wasm 的预构建产物（可选）
  cmake/                    构建辅助
  *.py / *.ps1              本地服务与测试脚本
docs/landing.png            启动页截图
```

## 本地运行

网页壳必须要有游戏数据才能运行，**数据不随仓库分发**。把合法拥有的 HENPRI v1.0.2 数据放到 `web/assets/`（参考 `web/serve.py` 和 `web/assets/manifest.json` 的布局）后：

```powershell
# 需要 Python 3
python -X utf8 web\serve.py --port 8765
# 浏览器打开 http://127.0.0.1:8765/
```

或直接运行 `web\run.ps1`。页面上的「本地目录调试模式」可以在浏览器内选择游戏文件夹。

## 构建

需要本地 Emscripten SDK，**不随仓库提供**。已有 `web/build.ps1`：

```powershell
powershell -ExecutionPolicy Bypass -File web\build.ps1
```

构建会把 Wasm 产物放到 `web/site/`。Cloudflare Pages 的部署与分块/预取生成见 [`web/cloudflare/README.md`](web/cloudflare/README.md)（`build_assets.py`、`build_prefetch_gz.py`、`src/index.js`）。
注意：`web/site`、`web/assets`、`web/build`、`web/test-output` 等大目录/生成物已用 `.gitignore` 排除。

## 说明与限制

- 视频层未启用：游戏内的 `.ogv` 视频会被跳过
- `prebuilt/` 里是构建产物，仍需要游戏数据；建议以自己的构建结果为准
- 无官方支持；部分浏览器/设备可能有兼容问题
- 在线版从中国大陆访问 Cloudflare 的速度会受时段线路影响

## License / 版权

- `engine/` 使用 **GPLv3**，见 [`engine/LICENSE`](engine/LICENSE) 与 [`engine/THIRD_PARTY_NOTICES.md`](engine/THIRD_PARTY_NOTICES.md)
- 网页外壳与移植胶水代码为本仓库的学习交流用途提供；未另行声明额外许可
- 游戏本体、文本、图片、音频等原始素材版权归原作者及权利方所有，本仓库不包含也不授予其权利

如果这个移植原型对你有帮助，欢迎在仓库右上角点个 **Star ★**。
