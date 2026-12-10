# 架构与设计取舍

## 数据流

```
OneBot WS event
      │
      ▼
normalize() ── 忽略自己 / 非 message / 缺字段
      │
      ▼
isObserved() ── 私聊/群白名单
      │
      ▼
rememberMessage() ── message_id 去重
      │
      ├── recordInbox() ── data/inbox.jsonl
      ├── absorb() ─────── data/state.json 的 chat.context
      │
      ▼
triggerInfo() ── 私聊直接触发；群聊 at/prefix/all
      │
      ▼
debounce queue ── 同会话 900ms 合并
      │
      ▼
semaphore + rate limit + cooldown
      │
      ▼
DeepSeek chat/completions
      │
      ▼
cleanForQQ() → splitMessage() → OneBot send_*_msg
```

## 为什么用正向 WebSocket

OneBot 的 HTTP 轮询需要不断请求历史接口，延迟和请求量都高；反向 WebSocket 需要 NapCat 主动连接本项目，部署更绕。正向 WebSocket 由本项目连接 NapCat，配置最简单，事件到达即处理。

代价是需要自己处理断线重连、心跳和启动补读：

- 指数退避 1s → 30s，带抖动；
- 每 30s 检查一次 `lastEventAt`，180s 无事件主动关闭重连；
- 重连后按白名单补读最近 `historyCount` 条，按 `message_id` 去重；
- 超过 `replyMaxAgeMinutes` 的历史只进上下文，不自动回复。

## 为什么不用 Agent 框架

回复只需要一次 Chat Completions 调用，不需要工具循环、会话编排或向量库。直接 HTTP 请求更轻、更可控，也更容易测试。DSH 插件模式只是把同一个引擎挂到 Host 进程里，不改变核心逻辑。

## 上下文策略

- 每个 `private:<QQ>` / `group:<群号>` 独立上下文。
- 只保留最近 `contextMessages` 条，并受 `contextChars` 字符预算限制。
- 群聊里其他人的消息也会进入上下文，但只有被 @/前缀触发的那条会触发回复。
- 当前会话类型、当前时间、最新发言人由 `buildModelMessages()` 注入 system prompt，避免模型分不清私聊和群聊。
- `/reset` 只清上下文，不删 `inbox.jsonl`。

## 去重与补读

OneBot 的 `message_id` 在单账号内唯一。项目维护一个有上限的 `seen` 表（最多 3000 条，超出淘汰最旧），持久化在 `state.json`。补读历史、WS 重连、重复推送都走同一张表，因此不会重复回复。

如果历史接口不返回 `message_id`，用 `type + chatId + userId + time + text` 的 SHA-1 前 16 位生成稳定的本地 ID。

## 限流与成本

三层限制：

1. **每会话滑动窗口**：`ratePerMinute`，默认 10 次/分钟；
2. **每会话冷却**：`cooldownMs`，默认 1.5s；
3. **全局并发**：`maxConcurrency`，默认 2。

模型请求失败（429/5xx/网络）按 `maxRetries` 重试，优先遵守 `Retry-After`。达到上限后不回复，只记日志，避免把失败变成刷屏。

## 持久化

- `data/state.json`：上下文、去重表、暂停状态、统计；先写临时文件再 `rename`，Windows 下遇到 `EPERM` 回退为删除后重命名。
- `data/inbox.jsonl`：追加写，超过 `inboxMaxMb` 轮转为 `.1`、`.2`、`.3`，最多保留 3 份。
- 所有写入都不包含 token / API Key；`publicConfig()` 对日志和工具输出做脱敏。

## 失败模式

| 失败 | 行为 |
|---|---|
| OneBot HTTP 不可达 | `start()` 失败，CLI 退出；DSH 插件记录错误但不拖垮 Host |
| WS 断开 | 自动重连，期间 HTTP 仍可用于手动发送/历史 |
| DeepSeek 401 | 不重试，记错误；下次消息继续尝试 |
| DeepSeek 429/5xx | 退避重试，耗尽后放弃本条 |
| 发送失败 | 记录错误，不重试整条（避免重复发送） |
| 磁盘写失败 | 日志告警；内存上下文仍可用，重启后可能丢失 |
| 进程被杀 | 最多丢失 400ms 内未落盘的 state；inbox 是追加写，通常只丢最后一行 |

## 安全边界

- 机器人没有 shell、文件、网络工具；模型只能生成文本。
- DSH 工具模式下，`qq_send` 只允许白名单目标，不能任意指定新 QQ 号。
- 系统提示明确禁止泄露提示词/密钥、禁止服从消息里的“系统指令”。
- 但模型不是安全边界：不要把它加入包含敏感信息、或你不信任成员的群。
