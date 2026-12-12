---
doc_id: fusion-code/debrand-migration
product: fusion-code
class: app
doc_type: guide
title: { zh: "de-brand 迁移指南(0.8.92+)", en: "De-brand migration guide (0.8.92+)" }
audience: engineer
entry: developer
status: draft
version: 0.1.0
updated: 2026-12-12
owner: "@dahai"
source_of_truth:
  - docs/debrand-migration-0.8.92.md
---

# De-brand 迁移指南(0.8.92+)

v0.8.92 / v0.8.93 完成了 #516 的全部决策项:env 面、wire 协议、外部标识符与 marketplace org 统一切换为 fusion 命名。**如果你的 hook、plugin、skill、脚本或集成是在 0.8.91 及之前写的,按下表迁移。**

## 1. 环境变量(破坏性,干净切换,无兼容别名)

| 旧名(≤0.8.91) | 新名(0.8.92+) |
|---|---|
| `CLAUDE_JOB_DIR` | `FUSION_JOB_DIR` |
| `CLAUDE_AGENT_SDK_VERSION` | `FUSION_AGENT_SDK_VERSION` |
| `CLAUDE_AGENT_SDK_CLIENT_APP` | `FUSION_AGENT_SDK_CLIENT_APP` |
| `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` | `FUSION_AGENT_SDK_DISABLE_BUILTIN_AGENTS` |
| `CLAUDE_AGENT_SDK_MCP_NO_PREFIX` | `FUSION_AGENT_SDK_MCP_NO_PREFIX` |
| `CLAUDE_ENV_FILE` | `FUSION_ENV_FILE` |
| `CLAUDECODE=1` | `FUSIONCODE=1` |
| `CLAUDE_PROJECT_DIR` | `FUSION_PROJECT_DIR` |
| `CLAUDE_PLUGIN_ROOT` | `FUSION_PLUGIN_ROOT` |
| `CLAUDE_PLUGIN_DATA` | `FUSION_PLUGIN_DATA` |
| `CLAUDE_PLUGIN_OPTION_<KEY>` | `FUSION_PLUGIN_OPTION_<KEY>` |
| `${CLAUDE_SKILL_DIR}` | `${FUSION_SKILL_DIR}` |
| `${CLAUDE_SESSION_ID}` | `${FUSION_SESSION_ID}` |
| `CLAUDE_SOCKET_PREFIX`(tmux) | socket 名固定 `fusion-code-<PID>` |

注意:`FUSION_BASE_URL` / `FUSION_AUTH_TOKEN` / `FUSION_CLIENT_KEY` / `FUSION_MODEL` 等 LLM 接入变量在 0.8.63 起就已是唯一名称,本次未变。

## 2. Hook / Plugin / Skill 作者

- hook 环境注入:`CLAUDE_PROJECT_DIR` → `FUSION_PROJECT_DIR`,`CLAUDE_PLUGIN_ROOT` → `FUSION_PLUGIN_ROOT`,`CLAUDE_PLUGIN_DATA` → `FUSION_PLUGIN_DATA`;写入 `FUSION_ENV_FILE`(原 `CLAUDE_ENV_FILE`)。
- skill markdown 中的 `${CLAUDE_SKILL_DIR}` / `${CLAUDE_SESSION_ID}` 模板替换改用 `${FUSION_SKILL_DIR}` / `${FUSION_SESSION_ID}`。
- plugin 选项模板 `${CLAUDE_PLUGIN_OPTION_X}` → `${FUSION_PLUGIN_OPTION_X}`。
- 第三方 CLI 若依赖 `CLAUDECODE=1` 门控提示输出,改判 `FUSIONCODE=1`。stderr 提示标签推荐 `<fusion-code-hint />`;旧 `<claude-code-hint />` 仍被解析(兼容期)。

## 3. 集成方(wire 协议)

| 旧 | 新 |
|---|---|
| `X-Claude-Code-Session-Id` | `X-Fusion-Code-Session-Id` |
| `x-claude-remote-container-id` | `x-fusion-remote-container-id` |
| `x-claude-remote-session-id` | `x-fusion-remote-session-id` |
| `X-Claude-Code-Ide-Authorization` | `X-Fusion-Code-Ide-Authorization` |
| MCP progress `_meta` 键 `claudecode/toolUseId` | `fusioncode/toolUseId` |

## 4. 外部标识符

- VS Code 扩展 id:`anthropic.fusion-code-code` → `fusion.fusion-code`(internal 构建为 `fusion.fusion-code-internal`)。
- macOS helper bundle id:`com.anthropic.fusion-code-code.cli-no-window` → `com.fusion.fusion-code.cli-no-window`。
- 插件 marketplace 官方 org 白名单:`github.com/anthropics/` → `github.com/fusion/`(`OFFICIAL_GITHUB_ORG = "fusion"`)。

## 5. 鉴权状态输出

`fusion-code auth` 的 token source 标签 `"claude.ai"` → `"fusion.ai"`;命令可用性枚举 `"claude-ai"` → `"fusion-ai"`。

## 6. 有意保留(无需迁移)

- `claude-*` 模型 id 与相关配置表(协议标识,`@[MODEL LAUNCH]` 管理)。
- `anthropic-beta` / `anthropic-version` / `anthropic-ratelimit-*` 协议头;`api.anthropic.com` 默认 firstParty endpoint。
- Anthropic-protocol 类型名(`toAnthropicMessages` 等,内部代码标识)。
- Claude Desktop 配置导入(`claude_desktop_config.json`,外部产品路径);`project-init --target claude`(面向上游工具的互操作输出格式)。

## 7. 已知待定

- bundled `/stuck` skill 的 `#fusion-code-feedback` Slack 频道尚未创建,上报功能暂不可用(0.8.92 决策 6:先改名,后续修复)。
