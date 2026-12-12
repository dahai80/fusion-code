---
doc_id: fusion-code/outcome-capture
product: fusion-code
class: app
doc_type: guide
title: { zh: "结果捕获（Outcome Capture）", en: "Outcome capture" }
audience: engineer
entry: developer
status: draft
version: 0.1.0
updated: 2026-12-01
owner: "@dahai"
source_of_truth:
  - src/services/outcome/outcomeCapture.ts
---

# Outcome Capture（issue #431）

AI 编辑的结果信号层：accept / reject / revert / edit-after-accept。本地产出、默认关闭、schema 固定字段（永不包含 prompt/completion 内容）。

## 事件面

| 事件 | 触发点 | 来源 |
|---|---|---|
| `accepted` | 代码编辑类工具（Edit/Write/MultiEdit/NotebookEdit）权限判定为 allow | `permission` |
| `rejected` | 同上，判定为 deny（`ask` 不算，尚未定局） | `permission` |
| `reverted` | checkpoint rewind 恢复的每个文件 | `rewind` |
| `edited_after_accept` | accept 落盘后，同路径后续 track edit 检测到内容与 settle 基线不一致 | `track_edit` |

事件字段（固定 schema，JSONL）：`ts`、`session_id`、`edit_id`、`outcome`、`latency_from_proposal_ms`（accept/reject）、`correlation_id`（可选）、`source`、`path`（可选）。

## 开关与存储

- **Consent 解析顺序**（issue #442，多租户对齐）：
  1. **Gateway 租户配置**（gw#755 flag，由 admin/config 面下发）——`<configDir>/tenant-policy.json`，内容 `{"outcome_capture": "on"|"off"}`。租户显式 ON/OFF 均优先于机器 env。
  2. **机器 env** `FUSION_CODE_OUTCOME_CAPTURE=1`（严格 `"1"`，`"true"`/`"0"` 均视为关）——本地优先的 v1 面。
  3. **默认 OFF**。
  Fail-closed：策略文件缺失 → 落到 env；文件损坏或未知取值 → 直接 OFF（解析失败不落入 env）。
- **诊断**：`fusion-code outcome status` 单行输出生效的 consent 状态（on/off + source: tenant/env/default-off）。
- **存储**：`~/.fusion-code/outcomes/outcomes-YYYY-MM-DD.jsonl`（按 UTC 日期分文件，与审计日志同约定）。关时零事件写入，所有记录点为空操作。

## Correlation id（与 gateway 的关联）

LLM 响应头 `x-fusion-correlation-id`（由 fusion-gateway 下发，refs fusion#17）在 `postMessages` 统一捕获；后续事件自动携带最新值，用于与 gateway 元数据行做 round-trip 关联。测试可用 `FUSION_CODE_CORRELATION_ID` 覆盖。

## 导出钩子（fusion-bench 消费）

```bash
fusion-code outcome export [--out FILE|-] [--since ISO8601]
```

输出合并后的 JSONL（每行一个事件），供 fusion-bench 周期性挖掘任务按 gateway metadata 相同的读契约消费。

## 测试

`tests/services/outcome/outcomeCapture.test.ts` — 覆盖：默认关零事件、四类事件模拟会话、correlation id 透传（含 postMessages 集成）、schema 固定字段、export 过滤。
