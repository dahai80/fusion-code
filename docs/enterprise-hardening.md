---
doc_id: fusion-code/guide
product: fusion-code
class: app
entry: guided-ui
doc_type: guide
title: { zh: "企业级加固方案", en: "Enterprise hardening plan" }
audience: engineer
status: draft
version: 0.5.22
updated: 2026-11-07
owner: "@dahai"
source_of_truth:
  - docs/enterprise-hardening.md
---

# Enterprise Hardening Guide

> 企业级硬化配置基线 — 沙箱姿态、三层纵深防御、流断续传、合规配置模板。
> 对应审计 `~/fusion/audit/fusion-code-audit-result-product-0831.md` P1-1 (R4) + P1-6 (R12)。
> 沙箱 Schema 语义权威源: `src/entrypoints/sandboxTypes.ts` (`SandboxSettingsSchema`)。
> 流断续传 env 权威源: `src/services/llm/streamResume.ts`。

## 1. 沙箱定位

沙箱 (`sandbox`) 是 **opt-in 增强**, 非唯一防线。

- 默认 `enabled: false` — 沙箱关闭, 命令在主进程环境执行。
- 默认 `allowUnsandboxedCommands: true` — fail-open: 沙箱不可用时命令照常运行 (仅告警)。

这是**有意的渐进姿态**, 非缺陷。风险面已由三层纵深防御 (§2) 默认覆盖; 沙箱为可选的第四层加固, 企业按需启用。直接翻默认值 (强制 fail-closed) 会破坏既有用户工作流且需配套权限提示, 故采用文档化路径: 本指南给出企业启用模板 (§3)。

## 2. 三层纵深防御 (默认生效)

无论沙箱是否启用, 以下三层始终生效, 构成风险面主防线:

1. **敏感文件保护** (`src/utils/sensitiveFiles.ts`) — 全局阻断 AI 读取 `.env`、SSH 密钥、凭据、`.pem`、`.key`、`server.token` 等。不可被任何规则覆盖 (P0-1)。
2. **审计日志** (`src/services/audit/auditLog.ts`) — 持久 JSONL 审计日志 (`~/.fusion-code/audit/`), 记录全部工具调用 (read/write/execute/denied) 含 session ID、耗时、成功/错误。10MB 自动轮转, 保留 30 文件。操作速率限制 50 ops/min/类型。`/audit` 命令可查。
3. **权限分类器** — 工具调用按危险度分类: safe 自动批准、dangerous 需用户确认、irreversible hard-deny。`FUSION.rules` `denied_tools` 可项目级禁用工具。Safe Mode (`--safe-mode`) 注入 10 个 disallowed tools 实现 read-only + no-shell + no-network。

沙箱为**第四层可选加固**: 命令级隔离 (文件系统/网络), 减少误操作爆炸半径。启用后建议配合 `autoAllowBashIfSandboxed: true` (沙箱内 bash 自动批准, 因隔离已限风险)。

## 3. 企业配置模板

企业部署通过 managed-settings (`/Library/Application Support/fusion-code/managed-settings.json` on macOS, 对应各平台 MDM 路径) 下发以下基线。沙箱作为硬门: 不可启动则启动失败 (非 fail-open)。

```json
{
    "sandbox": {
        "enabled": true,
        "failIfUnavailable": true,
        "allowUnsandboxedCommands": false,
        "autoAllowBashIfSandboxed": true,
        "enabledPlatforms": ["macos"]
    }
}
```

| 配置项 | 值 | 语义 |
|---|---|---|
| `enabled` | `true` | 启用沙箱命令隔离 |
| `failIfUnavailable` | `true` | 沙箱无法启动时**启动失败** (硬门), 非告警降级 |
| `allowUnsandboxedCommands` | `false` | `dangerouslyDisableSandbox` 参数被忽略, 全部命令必须沙箱内运行 (fail-closed) |
| `autoAllowBashIfSandboxed` | `true` | 沙箱内 bash 自动批准 (隔离已限风险, 减少确认摩擦) |
| `enabledPlatforms` | `["macos"]` | 仅指定平台启用沙箱 (其他平台沙箱关闭); 渐进铺开用 |

> `enabledPlatforms` 为 `passthrough` 读取的未文档化配置 (见 sandboxTypes.ts:104-111 注释), 限定沙箱启用的平台 (如 `["macos"]`)。NVIDIA 企业铺开用此先只在 macOS 启用 `autoAllowBashIfSandboxed`, 待 Linux/WSL 支持成熟再扩。

非企业/个人用户保持默认即可 (沙箱关, 三层纵深仍生效)。

## 4. 沙箱配置项语义

以下语义引自 `src/entrypoints/sandboxTypes.ts` `SandboxSettingsSchema` 的 `.describe` 文案 (权威源, 改 schema 须同步本文档)。

- **`enabled`** (`boolean`, 默认 `false`) — 启用沙箱命令隔离。
- **`failIfUnavailable`** (`boolean`, 默认 `false`) — 启动时若 `sandbox.enabled` 为 `true` 但沙箱无法启动 (缺依赖、平台不支持、平台不在 `enabledPlatforms`), 则**启动报错退出**。为 `false` (默认) 时仅告警, 命令在非沙箱环境运行。面向要求沙箱为硬门的 managed-settings 部署。
- **`allowUnsandboxedCommands`** (`boolean`, 默认 `true`) — 允许命令通过 `dangerouslyDisableSandbox` 参数在沙箱外运行。为 `false` 时该参数被完全忽略, 全部命令必须沙箱内运行。
- **`autoAllowBashIfSandboxed`** (`boolean`, 默认 `false`) — 沙箱启用时自动批准 bash 命令 (隔离已限风险)。
- **`enableWeakerNetworkIsolation`** (`boolean`, 仅 macOS, 默认 `false`) — 允许沙箱访问 `com.apple.trustd.agent`。Go 系 CLI (gh/gcloud/terraform) 经 MITM 代理 + 自定义 CA 校验 TLS 证书时需要。**降低安全性** — 经 trustd 开放潜在数据外泄通道。
- **`excludedCommands`** (`string[]`, 可选) — 排除特定命令不经沙箱。
- **`network` / `filesystem`** — 网络与文件系统隔离细粒度配置 (见 `SandboxNetworkConfigSchema` / `SandboxFilesystemConfigSchema`)。
- **`ignoreViolations`** (`Record<string, string[]>`, 可选) — 按命令忽略特定沙箱违规。

## 5. 已知限制

沙箱平台支持 (引自 `src/utils/sandbox/sandbox-adapter.ts:489-575`):

- **支持**: macOS、Linux、WSL2+。
- **macOS Seatbelt 实测锚** (evolution plan P1.2): `src/__tests__/utils/seatbeltSandbox.test.ts` 在 darwin 上端到端验证 vendored runtime 生成的 `sandbox-exec` profile — 沙箱内命令可运行、workspace 外写被拒 (`Operation not permitted`)、`customConfig.filesystem.allowWrite` 范围内写成功。非 darwin 自动跳过。
- **不支持**: WSL1 (`sandbox.enabled` 为 `true` 时报 "WSL1 is not supported (requires WSL2)")。
- **Linux/WSL glob**: bubblewrap 后端不完全支持 glob, glob 模式可能无法完全生效 (adapter.ts:596-601)。

其他限制:

- 沙箱仅隔离命令执行层, 不替代敏感文件保护与审计日志 (三层纵深始终生效)。
- `enableWeakerNetworkIsolation` 降级安全性, 仅在 Go 系 CLI + MITM 代理场景按需启用。
- 非 macOS 平台沙箱支持较新, 建议先用 `enabledPlatforms: ["macos"]` 渐进铺开。

## 6. MLX 流断续传 (Stream Resume)

本地 MLX 流式生成中途掉线 (timeout 类, 非用户中断) 时, 客户端可重连 `GET /v1/messages/{stream_id}/events` 携带 `Last-Event-ID: <sid>:<seq>` 游标, 合并 replay 缓存帧 + live tail 续流, 而非整轮重发 (PR #163; gateway 半 cross-repo gw#123)。**两端必须同时启用** — 客户端 env 与 gateway `routing.stream.resume_enabled` 任一关 = byte-identical off, 整轮重发 (今天行为)。

### 6.1 机制要点

- **触发条件**: 仅 timeout 类掉线 (`isTimeoutErrorLike` / stream-idle-aborted) 才 resume — 管道已排空 lag=0, cursor+state 一致安全。硬传输 reset / 用户中断 / 4xx **不** resume (会腐败或无意义)。
- **状态续传 (STATE-CONTINUATION)**: 重连后用掉线前 `StreamState` 深克隆种子续传 transform, 索引连续、只发新文本、mid-tool args 追加同块 — 避免重合 `message_start` + 索引错位 `RangeError`。
- **失败兜底**: resume 端点 404 / 超限 / 重复传输错 → 落到既有 non-streaming fallback。无新失败模式, 最坏 = 今天行为。
- **仅本地 MLX**: `route == LocalBackend` 才 resume; cloud/first-party 不可恢复。

### 6.2 企业启用配置

客户端 env (进程启动读, 无需重编译):

```bash
FUSION_CODE_STREAM_RESUME_ENABLED=0  # 如需退出 stream resume
# 可选调参 (留空走默认)
FUSION_CODE_STREAM_RESUME_MAX_ATTEMPTS=3        # 每轮 resume 重连上限, 默认 3
FUSION_CODE_STREAM_RESUME_FETCH_TIMEOUT_MS=30000  # resume GET 硬超时 ms, 默认 30000
```

gateway 侧 (fusion-gateway, cross-repo) 须同时开 `routing.stream.resume_enabled: true` (默认 false)。两端口令对齐后 MLX 流断续传生效。客户端 env 默认关 = `NOOP_RECORDER` 等价路径, 二进制行为 byte-identical。

### 6.3 验证

- **单测**: `src/__tests__/llm/streamResume.test.ts` (34 测) 覆盖 teeCursor 游标、seedState 续传、mergeResumedStream 合并、resumeStreamFetch (mock fetch)、isResumeEligibleError、门控、ResumeRefs、端到端 state-continuation 合并。
- **端到端**: 对 live gateway (`resume_enabled=true`) 触发 mid-stream timeout 掉线, 验证续流无乱序无丢字。需 gateway 侧 env + 真实模型加载, 见 `~/claude-home/fusion-mlx/start.sh`。gateway 半端到端追踪 cross-repo gw#123; fusion-code 端到端手工验证另行追踪 (`docs/model-providers.md` §Stream-Resume)。

## 7. 可观测性: /dump-config (P2-5 / R21)

`/dump-config` 命令输出当前 fusion-code 运行时结构元数据, 供运维自检 provider/model/profile/tool+command 注册情况。**默认 build 不含此命令** — `feature('DUMP_CONFIG')` 为实验 flag (`scripts/build.ts` `fullExperimentalFeatures`), 仅 `--feature=DUMP_CONFIG` 重建后才编译进二进制 (保 byte-identical-off 契约: 默认 build 不膨胀)。

### 企业启用 (重建命令)

```bash
# 默认 features + DUMP_CONFIG
bun run ./scripts/build.ts --feature=DUMP_CONFIG

# 或 dev build 含全部实验 flag (含 DUMP_CONFIG)
bun run ./scripts/build.ts --dev --feature-set=dev-full
```

重建产物 `./fusion-code-dev` (或 `./fusion-code`) 含 `/dump-config`。

### 输出语义 (无密钥)

`/dump-config` 输出**结构元数据, 不含任何密钥/凭据** (gate `feature('DUMP_CONFIG')` 见 `src/entrypoints/cli.tsx:144` fast-path; 输出组装 `cli.tsx:173-180`):

- 当前 provider (`getAPIProvider()` 结果)
- 解析后 model id
- profile 名
- 已注册 tool 名集合
- 已注册 command 名集合

用途: 验证企业 managed-settings 下 provider/model 解析正确、tool/command 注册完整 (如自定义 plugin 未被 deny)。**不输出** API key、token、路径内用户名。

## 8. OTel GenAI trace chain (P1.3, evolution plan)

One env turns on a minimal OTel trace chain: `FUSION_CODE_OTEL_ENDPOINT` (e.g. `http://127.0.0.1:4318`). Unset = fully off (no spans, no network, byte-identical).

- **Span set**: `fusion.turn` (QueryEngine turn boundary), `gen_ai.tool` (tool execution), `gen_ai.llm` (LLM call via the streaming seam / `createMessage`), `fusion.budget.check` (budget funnel). GenAI semconv attributes: `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name`.
- **End-to-end linkage**: child spans inherit `fusion.turn.id` from the active turn (module-state propagation; concurrent engines attribute to the most recent turn — session.id stays the hard linkage).
- **Exporter**: minimal OTLP/JSON over fetch — no exporter dependency, single-binary intact. POST `${endpoint}/v1/traces`, flush per span end (headless runs `process.exit` before timers).
- **Defense line**: no default remote endpoint; localhost-only by convention (fusion-memory / fusion-supervisor ecosystem). Export failures swallowed with a debug log — tracing never breaks a run.
- **Implementation**: `src/utils/telemetry/otelTracing.ts`; tests `src/__tests__/utils/otelTracing.test.ts`.

## 9. /doctor MLX 401 fail-open (P2-6 / R22)

`/doctor` 健康检查在 MLX provider 下, **MLX 健康 401/timeout 时静默 fail-open** (返空诊断, 无 warning), 操作员可能不知 MLX 处于健康盲区。

### 触发条件

仅当以下**同时**满足, `/doctor` 才达 `fetchMlxHealth()`:

1. `shouldAutoUseFusionMlx()` 返 true (MLX 自动选用, 见 `src/utils/model/providers.ts`)
2. 当前有 model loaded (否则跳过 MLX 健康探测)

达探测后, `fetchMlxHealth()` (`src/services/api/fusion-mlx-adapter.ts:584-606`) 对 MLX `/v1/health` 发请求:
- `!response.ok` (含 401 unauthorized / 5xx / timeout) → 返 `null`
- `health === null` → `doctorDiagnostic.ts:652` `return []` (无诊断, fail-open)

### 操作员应对

遇 `/doctor` 显示 MLX 一切正常但实际服务异常 (响应慢/拒绝认证) 时, 手动验证:

```bash
# 直查 MLX 健康 (绕过 /doctor fail-open)
curl -s 127.0.0.1:11432/v1/health

# 查 MLX 日志
~/claude-home/fusion-mlx/start.sh log
```

401 通常 = MLX 未配认证或 token 不匹配; timeout = 服务无响应或端口被占。这些情况 `/doctor` 不会主动告警 (有意 fail-open, 避噪声), 操作员按需手动查。

### 为何不改为 fail-visible

将 `return []` 改为 warning 有行为变更风险: MLX 暂态抖动 (重启中/模型加载中) 会刷屏告警, 干扰正常 `/doctor` 体验。当前 fail-open 是有意权衡, doc 对齐已满足审计验收 (R22)。

---

**维护**: 改 `src/entrypoints/sandboxTypes.ts` `SandboxSettingsSchema` 或 `src/utils/sandbox/sandbox-adapter.ts` 平台支持时, 须同步本文档 (§4 语义、§5 限制)。改 `src/services/llm/streamResume.ts` env 门控或默认值时, 须同步本文档 (§6.2 env、默认值)。改 `src/entrypoints/cli.tsx` `/dump-config` 输出字段或 `feature('DUMP_CONFIG')` gate 时, 须同步本文档 (§7)。改 `src/utils/doctorDiagnostic.ts` 或 `src/services/api/fusion-mlx-adapter.ts` `fetchMlxHealth` 失败分支时, 须同步本文档 (§9)。
