# KaliCode Studio

> **Turn an Android + Kali NetHunter phone into a native mobile IDE powered by Claude Code CLI, live provider model/effort sync, offline local SenseVoice streaming voice input, and full workspace governance.**

KaliCode Studio 是一个面向 **Android + Kali NetHunter**（以及任意远程 Linux 宿主机）的开源移动端 AI 编程工作台。它用原生级移动端交互封装真实的 **Claude Code CLI** 进程，让你在手机上也能流畅完成语音下达需求、代码与 Diff 审查、文件编辑、本地 Web 预览联动与终端操作。

---

## 核心特性

### 1. 原生双层移动工作台
- **首页三栏原生导航**：
  - **项目**：受控工作区列表，支持新建、Git 克隆、导入目录、置顶、重命名（可选同步改磁盘目录并迁移历史会话）、移出列表（保留代码）与二次确认彻底删除。
  - **运行中**：集中管控手机后台活跃的 Claude CLI 进程、自动发现的本地 Web 服务端口与离线语音引擎内存（支持一键休眠 / 全部强停）。
  - **设置**：原生分组二级菜单，统一管理模型、语音词典、后台省电策略、外观与全屏沉浸、线性马达触感震动、安全白/黑名单与多宿主切换。
- **工作区内三段式切换（对话 / 代码 / 运行）**：
  - **对话（Agent）**：结构化工具调用步骤卡片（`读取文件` / `修改代码` / `执行命令`，点击文件名直跳 Diff 审查），支持 `/` 动态斜杠命令与图片多模态附件上传。
  - **代码（Files & Diff）**：完整的移动端文件管理器（增删改查、重命名、`ripgrep` 全文搜索、带行号代码编辑与软换行 Unified Git Diff 审查/撤销）。
  - **运行（Preview & Shell）**：本地开发服务器一键浏览器预览 + 报错采集代理 + Termius 风格快捷符号栏终端（`Esc / Tab / Ctrl+C / / / - / | / ↑ / ↓`）。

### 2. 真实 API 模型同步 + 推理质量档位（`--effort`）
- Daemon 直接调用所配置模型提供商的 `/models` 接口动态拉取真实模型、上下文窗口、多模态支持能力及 `effort` 思考质量档位（例如 DeepSeek API 的 `deepseek-flash` / `deepseek-v4-pro` 及 `low / high / max`）。
- 底层通过双向 `claude -p --input-format stream-json --output-format stream-json --model <id> --effort <level> --permission-mode <mode>` 热池进程运行，并支持断线事件日志重放（Event-Sourced Turn Log）与 `--resume` 断点恢复。

### 3. 现代「按住说话 + 本地流式转写 + 语义后处理矫正」
- **独立离线 ASR 进程**：`packages/asr-worker/worker.py` 基于 `sherpa-onnx` + `SenseVoice-Small (int8)` 运行，闲置达到 TTL 自动卸载模型释放手机内存。
- **现代交互**：无需弹窗，长按输入框麦克风或切换微信式「按住 说话」长条，原生 Android `AudioRecord` 16kHz PCM 实时分片送本地引擎流式出字；上滑取消；松手后自动进行**语义后处理矫正**（去口癖停顿、合并重复、保留改口后的最终意图与个人术语词典纠偏），并支持一键还原原文。

### 4. 移动端安全隔离与后台防发烫管控
- **非 root 隔离运行**：通过 `setpriv --reuid=20000 --regid=20000 --groups=20000,3003` 以非 root 用户运行（避开 Android 0–9999 系统 UID 保留区并保留 FBE 密钥环）。
- **工作区路径安全引擎**：白名单根目录 + 系统硬黑名单 + 自定义黑名单 + `realpath` 符号链接防逃逸 + `/proc/mounts` `noexec`/`sdcardfs` 检测。
- **后台进程防失控**：单工作区单热进程 + 全局 LRU 上限 + 3 档后台策略（`安全省电` / `划掉即停` / `长任务常驻`）+ Android 前台保活通知栏「停止全部任务」快捷操作。

---

## 仓库结构

```text
kalicode-studio/
├── packages/
│   ├── shared/          # 前后端共享 TypeScript 协议与类型定义
│   ├── daemon/          # Fastify + WebSocket 宿主机守护服务（Claude CLI 调度、文件/Git、模型同步、安全策略）
│   ├── mobile/          # React + Vite + Tailwind v3 + Capacitor Android 移动端 App（兼容 Android 10 WebView Chromium 85+）
│   ├── asr-worker/      # 独立 Python 本地离线语音识别服务 (sherpa-onnx SenseVoice-Small int8)
│   └── android-mcp/     # 可扩展 Android 系统桥接 MCP 框架骨架
└── scripts/
    ├── start-kali.sh    # Kali NetHunter 守护进程启动脚本（setpriv uid=20000）
    ├── deploy-kali.ps1  # 通过 ADB 打包部署 Daemon 与 ASR Worker 到手机 Kali
    └── deploy-apk.ps1   # 同步 Capacitor、Gradle 编译并 ADB 安装 APK
```

---

## 快速开始

### 前置依赖
- **开发机**：Node.js 20+、JDK 21、Android SDK（API 35+）、ADB
- **目标设备（Android + Kali NetHunter，或任意 Linux 宿主机）**：
  - Node.js 22+、`ripgrep`、`tmux`、`git`
  - 已安装 `@anthropic-ai/claude-code` 并在 `~/.claude/settings.json` 配置好兼容 Anthropic Messages API 的环境变量（如 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`）
  - （可选）本地离线语音：Python 3 + `sherpa-onnx` + `numpy` + `SenseVoice-Small int8` 模型置于 `/opt/kalicode-asr/models/sense-voice-int8/`

### 1. 安装依赖并全量构建

```bash
npm install
npm run build
```

### 2. 部署后端到手机 Kali NetHunter

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-kali.ps1
```

或在普通 Linux 宿主机本地启动：

```bash
KALICODE_HOST=127.0.0.1 KALICODE_PORT=8787 node packages/daemon/dist/server.js
```

### 3. 编译并安装 Android APK

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\deploy-apk.ps1
```

---

## 技术栈

- **Mobile App**: React 18, TypeScript, Vite 6, Tailwind CSS v3 (Chrome 85+ WebView safe), Lucide Icons, Capacitor Android (Java Native `KaliBridgePlugin` & `KaliKeepAliveService`)
- **Daemon**: Node.js 22, Fastify 5, `ws`, Claude Code CLI (`stream-json`)
- **Offline ASR**: Python 3, `sherpa-onnx`, `SenseVoice-Small (int8)`
- **Extensible MCP**: `@kalicode/android-mcp` (JSON-RPC stdio skeleton)

---

## 安全提示

- 切勿将 `~/.claude/settings.json` 或任何 API Key 提交到代码仓库。
- 远程连接宿主机时请务必使用受信任局域网 / Tailscale / WireGuard 并配置强 Bearer Token。

## License

[MIT](./LICENSE)
