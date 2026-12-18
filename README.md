[English](README.md) | [中文](README.zh-CN.md)

# flow-image-mcp

[![CI](https://github.com/rwjxrj/flow-image-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/rwjxrj/flow-image-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rwjxrj/flow-image-mcp.svg)](https://www.npmjs.com/package/@rwjxrj/flow-image-mcp)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A lightweight local MCP server for **Google Flow** image generation (`Nano Banana 3`, `Nano Banana 2.1`, `Nano Banana 2 Lite`), driving an isolated Chrome profile via CDP + Playwright so AI agents (Claude Code, Codex, Cursor, OpenCode, Antigravity / T3 Code) can generate and edit images directly with your own Google Flow credits.

## Architecture

```
 AI Agent (Claude Code / Codex / Cursor / OpenCode / T3 Code)
        │  MCP (stdio) — 3 consolidated tools
        ▼
 flow-image-mcp ── serial queue · live option discovery · credit guard
        ├──▶ On-demand --headless=new Chrome (CDP 9334, 10m idle auto-close)
        ├──▶ https://flow.google.com/?hl=en   (auto-enter/create project)
        ├──▶ Direct FIFE =s0 parallel fetch / 4K-8K upscaled fallback
        └──▶ Auto-saves to <workspace>/flow_image_output/
```

## Key Features

- **3 Consolidated MCP Tools**:
  - `flow_image_generate` — Generate 1–4 variants with model selection, 14 aspect ratios, `1k`/`2k` resolution, `Low`/`Medium`/`High` Thinking level, up to 3 reference images (local path or `asset:<name>`), and `max_credits` guard.
  - `flow_image_status` — `status` (login/credits/live discovered `options`), `wait`, `cancel`, and smart `retry` (resumes downloading `generatedIds` without re-spending credits).
  - `flow_image_assets` — `list`, `download` (`original`, `upscaled`, `4k`, `8k`), and `trash` with `id` disambiguation.
- **Auto-Save to Workspace**: Automatically resolves the active project root via MCP `roots/list` (falling back to `process.cwd()`) and saves images to `<workspace>/flow_image_output/`.
- **Fast Direct Downloads**: Fetches native full-resolution images (`=s0`) in parallel directly inside the authenticated browser session (~100ms per image, skipping slow UI menus and disk polling), with menu fallback for 4K/8K upscales.
- **Silent On-Demand Headless Lifecycle**: Opens a visible window only for `npm run login`, runs silently in `--headless=new` during normal use, auto-closes after 10 minutes of idle, and cleans up on MCP exit.

## Quick Start

### One-Prompt Setup for AI Agents

Paste this prompt into Claude Code, Codex, Cursor, OpenCode, or T3 Code / Antigravity to let your agent install and configure it automatically:

```text
Please read https://github.com/rwjxrj/flow-image-mcp and install this MCP server for me:
1. Check that Node.js >= 22 and Google Chrome are installed on this machine.
2. Add the MCP server `"flow-image"` running `npx -y @rwjxrj/flow-image-mcp` to my current MCP client config (or Magpie Library → MCP Servers if I am using Magpie).
3. If `~/.flow-image-mcp/chrome-profile` does not exist yet, open Chrome once with `FLOW_IMAGE_HEADLESS=0` (or clone and run `npm run login`) so I can sign in to Google Flow, then wait for me to confirm.
4. Verify the setup by calling `flow_image_status(detailed=true)` and report the available models and remaining credits.
```

### Use via `npx` (Recommended for Magpie Library / Any MCP Client)

In Magpie (**Library → MCP Servers**), simply add the command:

```sh
npx -y @rwjxrj/flow-image-mcp
```

Or in standard MCP JSON config:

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

First-time Google sign-in (only needed once; reuses `~/.flow-image-mcp/chrome-profile` if you already signed in via `magpie-flow-image`):

```sh
git clone https://github.com/rwjxrj/flow-image-mcp.git
cd flow-image-mcp && npm install && npm run build && npm run login
```

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `FLOW_IMAGE_PROJECT_URL` | Flow entry URL or specific project | `https://flow.google.com/` |
| `FLOW_IMAGE_OUT` | Override default output directory | `<workspace>/flow_image_output` |
| `FLOW_IMAGE_HOME` | Chrome profile & downloads directory | `~/.flow-image-mcp` |
| `FLOW_IMAGE_CDP_PORT` | Chrome CDP debugging port | `9334` |
| `FLOW_IMAGE_CHROME` | Custom Chrome executable path | Auto-detected |
| `FLOW_IMAGE_HEADLESS` | Run silently in `--headless=new` (`0` for visible) | `1` |
| `FLOW_IMAGE_IDLE_MIN` | Idle minutes before auto-closing Chrome (`0` disables) | `10` |
| `FLOW_IMAGE_PAUSE_MIN_S` | Min seconds between queued jobs | `0` |
| `FLOW_IMAGE_PAUSE_MAX_S` | Max seconds between queued jobs | `0` |

## Development

```sh
npm test
```

## License

[MIT](LICENSE)
