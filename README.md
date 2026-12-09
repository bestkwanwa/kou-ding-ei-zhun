# kou-ding-ei-zhun

A coding agent CLI tool with multi-model support.

## Configuration

配置优先级：**CLI flags > `.kda/config.json` > 环境变量 > 代码默认值**。

首次使用运行交互引导（在 `<cwd>/.kda/` 下生成 `config.json`，该目录已 gitignore，可含明文密钥）：

```sh
kda init          # 交互式引导；`kda init --yes` 按默认值直接生成
```

也可以不手动执行：**首次运行自动判定** —— 启动时若无 `config.json` 且任何来源（env / .env）都拿不到
API key，`kda` 会自动进入 init 引导，完成后直接继续启动。仅交互终端（TTY）生效；脚本/管道环境下
保持原报错路径。已有 `.env` 可用的环境不会触发。

配置文件支持环境变量替换（`${VAR}` / `${VAR:-fallback}`，未设置的变量视为字段缺席，落回 env/默认值），
经 zod strictObject 校验（拼错的键名会报错）。**密钥只存 `.env`（唯一来源），config.json 中一律是
`${ENV_KEY}` 占位符** —— `kda init` 收集的密钥写入 `.env`，文件可安全查看/分享。示例：

```json
{
  "llm": { "provider": "zhipu", "model": "glm-5.1", "apiKey": "${ZHIPU_API_KEY}" },
  "channels": { "web": { "port": 8787 } },
  "agent": { "maxIterations": 50 },
  "subagents": { "maxRounds": 30 },
  "trace": { "enabled": true, "retentionDays": 7 }
}
```

不写配置文件时行为与纯 `.env` 时代完全一致。注意两处优先级变化：`channels.web.port` 高于
`KDA_CHANNEL_PORT`，`rag.*` 高于 `EMBEDDING_MODEL` / `EMBEDDING_ENDPOINT` / `DASHSCOPE_API_KEY`。

## Trace

一次顶层任务执行（一个终端 turn / 一条渠道消息 / 一次 cron run）= 一个 trace id + 一个 JSONL 文件，
写入 `<cwd>/.kda/traces/<traceId>.jsonl`；sub-agent 独立成文件并以 `parentTraceId` 回链父任务。
文件按时间顺序读就是完整对话：每行一个事件（`task_start` / `messages`（增量）/ `llm_request` /
`llm_response`（usage/finishReason/延迟）/ `tool_start` / `tool_end` / `compression` / `cron_*` /
`channel_*` / `task_end` 等），快速定位可用 `jq -c '{seq, type}' <file>`。

- **脱敏**：写入前统一过滤 —— env 与 config 里的密钥字面量、`sk-`/`Bearer`/JWT 形态、
  `api_key`/`token` 类敏感键名一律替换为 `[REDACTED]`；任务输入中出现过的凭证裸值也会被收割进
  字面量表（防模型复述）。规则是启发式的 best-effort，不构成机密泄露的完全保证。
- **保留**：启动时清理超过 `trace.retentionDays`（默认 7 天）的旧文件；`trace.enabled=false` 完全停写。
- **迁移**：原 `logging.logRequests`（`.kda/logs/request.log` 原始 HTTP 日志）已移除，由 trace 的
  结构化 `llm_request`/`llm_response` 取代；config 里残留的 `logging` 分节会因 strictObject 报错，删掉即可。

