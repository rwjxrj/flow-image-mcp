[English](README.md) | [中文](README.zh-CN.md)

# flow-image-mcp

[![CI](https://github.com/rwjxrj/flow-image-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/rwjxrj/flow-image-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rwjxrj/flow-image-mcp.svg)](https://www.npmjs.com/package/@rwjxrj/flow-image-mcp)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

专注于 **Google Flow 生图能力** 的轻量本地 MCP Server：通过独立 Chrome Profile + CDP + Playwright 驱动 Google Flow 网页端生图，直接复用你自己的 Google Flow 账号额度，生成后自动保存至当前项目下的 `flow_image_output/`。

## 架构概览

```
 AI Agent (Claude Code / Codex / Cursor / OpenCode / T3 Code)
        │  MCP (stdio) — 3 个精简工具
        ▼
 flow-image-mcp ── 串行队列 · 实时选项发现 · 额度拦截
        ├──▶ 按需静默 --headless=new Chrome（CDP 9334，10 分钟空闲自动回收）
        ├──▶ https://flow.google.com/?hl=en（自动复用或新建项目）
        ├──▶ 原生 FIFE =s0 直链并行拉取 / 4K-8K 放大下载
        └──▶ 自动落盘至 <workspace>/flow_image_output/
```

## 核心特性

- **精简 3 工具覆盖全部能力**：
  - `flow_image_generate`：支持最新非 Lite Nano Banana 自动/手动选模、14 种画幅比例、`1k`/`2k` 分辨率、`Low`/`Medium`/`High` 思考深度、1–4 变体、最多 3 张参考图（本地路径或 `asset:<名称>`）与 `max_credits` 额度上限拦截。
  - `flow_image_status`：统一支持 `status`（登录态/积分/实时自发现可用 `options`）、`wait`、`cancel`、`retry`（下载失败后复用 `generatedIds` 断点续下，绝不重复生图扣费）。
  - `flow_image_assets`：统一支持 `list`、`download`（`original`/`upscaled`/`4k`/`8k`）与 `trash`，支持 `id` 精确消歧。
- **自动输出至当前项目 `flow_image_output`**：优先通过 MCP `roots/list` 识别工作区根目录（回退到 `process.cwd()`），直接保存到 `<workspace>/flow_image_output/`。
- **极速直链下载**：原图通过同源会话以 FIFE `=s0` 并行拉取原生全分辨率图像（约 100ms），跳过菜单悬停与磁盘轮询；`upscaled`（`4k`/`8k`）自动使用隔离 CDP 下载目录并支持跨盘安全移动。
- **无感静默生命周期**：仅 `npm run login` 打开可见窗口完成登录；平时默认 `--headless=new` 后台静默运行，10 分钟无调用自动关闭，MCP 退出时联动清理。

## 快速上手

### 让 AI Agent 一键帮你安装（推荐）

直接把下面这段提示词发给 Claude Code、Codex、Cursor、OpenCode 或 T3 Code / Antigravity，让 Agent 自动完成部署与体检：

```text
请你参考 https://github.com/rwjxrj/flow-image-mcp 的说明，帮我安装并配置这个 MCP 服务：
1. 检查本机是否已安装 Node.js >= 22 与 Google Chrome；
2. 将名为 `flow-image` 的 MCP 服务（启动命令为 `npx -y @rwjxrj/flow-image-mcp`）添加到我当前使用的 MCP 客户端配置中（如果使用 Magpie，则添加到「资源库 → MCP 服务器」）；
3. 检查 `~/.flow-image-mcp/chrome-profile` 是否已有登录态；如果尚未登录，请以 `FLOW_IMAGE_HEADLESS=0` 启动或引导我运行一次 `npm run login` 打开窗口完成 Google Flow 登录；
4. 安装完成后调用 `flow_image_status(detailed=true)` 验证连接、当前可用模型与剩余积分。
```

### 通过 `npx` 一行接入（推荐用于 Magpie 资源库或任意 MCP 客户端）

在 **Magpie → 资源库 → MCP 服务器** 中直接添加命令：

```sh
npx -y @rwjxrj/flow-image-mcp
```

或在通用 MCP 客户端配置文件中写入：

```json
{
  "mcpServers": {
    "flow-image": {
      "command": "npx",
      "args": ["-y", "@rwjxrj/flow-image-mcp"]
    }
  }
}
```

首次使用需完成一次 Google 登录（若本机已通过 `magpie-flow-image` 登录过，会自动复用 `~/.flow-image-mcp/chrome-profile` 无需重登）：

```sh
git clone https://github.com/rwjxrj/flow-image-mcp.git
cd flow-image-mcp && npm install && npm run build && npm run login
```

## 环境变量（可选）

| 变量名 | 说明 | 默认值 |
|---|---|---|
| `FLOW_IMAGE_PROJECT_URL` | 目标 Flow 入口或指定项目地址 | `https://flow.google.com/` |
| `FLOW_IMAGE_OUT` | 覆盖默认输出目录 | `<workspace>/flow_image_output` |
| `FLOW_IMAGE_HOME` | 配置与 Chrome Profile 存储目录 | `~/.flow-image-mcp` |
| `FLOW_IMAGE_CDP_PORT` | Chrome CDP 调试端口 | `9334` |
| `FLOW_IMAGE_CHROME` | 自定义 Chrome 可执行文件路径 | 自动探测 |
| `FLOW_IMAGE_HEADLESS` | 是否静默无头运行（`0` 显示窗口） | `1` |
| `FLOW_IMAGE_IDLE_MIN` | 浏览器空闲自动关闭分钟数（`0` 不关闭） | `10` |
| `FLOW_IMAGE_PAUSE_MIN_S` | 任务间最小等待秒数 | `0` |
| `FLOW_IMAGE_PAUSE_MAX_S` | 任务间最大等待秒数 | `0` |

## 开发与测试

```sh
npm test
```

## 开源协议

[MIT](LICENSE)
