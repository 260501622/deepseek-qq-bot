# DeepSeek QQ Bot

一个可自托管的 QQ 聊天机器人：通过 **OneBot 11（NapCat / LLOneBot）** 接收 QQ 消息，调用 **DeepSeek API** 生成回复，并自动发回 QQ。也可以作为 **DeepSeek Harness（DSH）插件** 运行。

> 不是 QQ 官方机器人，不依赖 QQ 开放平台。它使用本地 NapCat 登录你自己的 QQ 账号，因此请先阅读[安全与合规](#安全与合规)。

## 为什么是“直连”

```
QQ 客户端（NapCat 注入）
        │  OneBot 11：HTTP API + 正向 WebSocket 事件
        ▼
┌──────────────────────────────┐
│  deepseek-qq-bot             │
│  ├─ WebSocket 事件：毫秒级收到 │
│  ├─ 去重 / 白名单 / 触发判断   │
│  ├─ 上下文与历史补读           │
│  ├─ DeepSeek Chat Completions │
│  └─ 拆分、清洗、发送回 QQ      │
└──────────────────────────────┘
        │  HTTPS
        ▼
  https://api.deepseek.com
```

- **及时**：WebSocket 推送到达即处理，不靠轮询；断线自动重连，重连后补读最近历史。
- **直接**：不经过 QQ 开放平台，不需要公网回调地址。
- **可控**：默认只监听白名单私聊和群；群里只有 @ 或带触发词才回复，避免刷屏。
- **可测试**：核心不依赖真实 QQ 或网络，38 个测试（含真实 WebSocket 握手 + 模拟 DeepSeek 的端到端用例）使用本地 mock，`npm test` 即可跑完。

## 功能

| 能力 | 说明 |
|---|---|
| 私聊自动回复 | 白名单内的好友发消息即回复 |
| 群聊触发回复 | 默认 `@机器人` 或 `/ai ` 前缀；可配置为只 @、只前缀、全部 |
| 即时事件 | OneBot 正向 WebSocket，断线指数退避重连 + 心跳看门狗 |
| 历史补读 | 启动/重连时通过 `get_friend_msg_history` / `get_group_msg_history` 补最近消息 |
| 上下文 | 每个私聊/群独立保存最近 24 条，重启不丢；`/reset` 清空 |
| 防重复 | 按 `message_id` 去重，历史补读不会重复回复 |
| 防刷屏 | 每会话滑动窗口限流、冷却时间、全局并发上限、长回复自动分段 |
| Markdown 清洗 | QQ 不渲染 Markdown，自动去掉 `**`、标题、代码围栏等标记 |
| 安全默认 | 白名单、token、本地监听、只回复允许会话；不暴露系统提示词 |
| 运行方式 | 独立 CLI 进程，或 DSH 插件；DSH 下额外提供 `qq_status` / `qq_inbox` / `qq_send` 等工具 |
| 零运行时依赖 | 只用 Node.js 内置模块，不需要安装 SDK |

## 快速开始

### 1. 前置条件

- **Node.js 22+**（内置 `fetch` 和 `WebSocket`）
- 一个 **DeepSeek API Key**：<https://platform.deepseek.com/>
- **NapCat** 或 **LLOneBot**，并已登录一个 QQ 账号（建议使用小号，不要用主账号）
- 本机可访问 `127.0.0.1:3000`（或你给 OneBot 配置的端口）

### 2. 配置 NapCat 的 OneBot 11

在 NapCat 的 OneBot 配置中启用 HTTP Server 和 WebSocket。一个可用的 `onebot11_<QQ号>.json` 片段：

```json
{
  "network": {
    "httpServers": [
      {
        "name": "deepseek-qq-bot",
        "enable": true,
        "host": "127.0.0.1",
        "port": 3000,
        "enableCors": true,
        "enableWebsocket": true,
        "messagePostFormat": "array",
        "token": "请换成一个随机长 token",
        "debug": false,
        "heartInterval": 30000
      }
    ],
    "httpSseServers": [],
    "httpClients": [],
    "websocketServers": [],
    "websocketClients": [],
    "plugins": []
  }
}
```

确认 OneBot 正常：

```powershell
curl.exe -s "http://127.0.0.1:3000/get_login_info?access_token=你的token"
```

返回 `{"status":"ok",...,"user_id":...}` 才继续。详细步骤见 [`docs/napcat-setup.md`](docs/napcat-setup.md)。

### 3. 准备本项目

```powershell
git clone https://github.com/260501622/deepseek-qq-bot.git deepseek-qq-bot
cd deepseek-qq-bot

Copy-Item config.example.json config.local.json
# 编辑 config.local.json
```

至少要改这几项：

```json
{
  "onebot": {
    "baseUrl": "http://127.0.0.1:3000",
    "token": "与 NapCat 完全一致的 token",
    "selfId": "机器人 QQ 号"
  },
  "deepseek": {
    "apiKey": "sk-你的 DeepSeek Key"
  },
  "access": {
    "privateUserIds": ["你自己的 QQ 号"],
    "groupIds": ["需要启用的群号"],
    "ownerIds": ["你自己的 QQ 号"]
  }
}
```

> `privateMode` / `groupMode` 默认都是 `allowlist`。白名单为空时机器人不会读任何消息，这是有意的安全默认值。

### 4. 检查连接

```powershell
node src/index.mjs --check
```

输出示例：

```json
{
  "ok": true,
  "selfId": "1234567890",
  "nickname": "小助手",
  "wsConnected": true,
  "wsUrl": "ws://127.0.0.1:3000/?access_token=***"
}
```

### 5. 启动

```powershell
node src/index.mjs
```

或者先干跑，确认模型回复质量但**不真正发到 QQ**：

```powershell
node src/index.mjs --dry-run
```

私聊机器人发一句“在吗”，或在群里 @ 它并说话，即可收到回复。按 `Ctrl+C` 退出。

## 配置说明

配置文件是 `config.local.json`（已被 `.gitignore` 排除），支持 `${ENV_NAME}` 展开。也可以把敏感值放 `.env`：

```dotenv
DEEPSEEK_API_KEY=sk-...
QQ_ONEBOT_TOKEN=...
```

### 主要配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `onebot.baseUrl` | `http://127.0.0.1:3000` | OneBot HTTP API 地址 |
| `onebot.wsUrl` | 空 | 留空则由 `baseUrl` 推导为 `ws://.../`；NapCat 的 WS 路径不同可显式填写 |
| `onebot.token` | 空 | OneBot access token；同时用于 HTTP Header 和 WS 查询参数 |
| `onebot.selfId` | 空 | 机器人 QQ 号；留空时从 `get_login_info` 自动获取 |
| `onebot.requestTimeoutMs` | `15000` | 单次 OneBot API 超时 |
| `deepseek.baseUrl` | `https://api.deepseek.com` | 兼容 OpenAI 的 API 根地址；也可填自建代理 |
| `deepseek.apiKey` | 空 | DeepSeek API Key；`reply.enabled=true` 时必填 |
| `deepseek.model` | `deepseek-chat` | 也可用 `deepseek-reasoner` |
| `deepseek.temperature` | `1` | 0~2 |
| `deepseek.maxTokens` | `1024` | 单次回复最大 token |
| `deepseek.timeoutMs` | `90000` | 单次模型请求超时 |
| `deepseek.maxRetries` | `2` | 对 429/5xx/网络错误的重试次数 |
| `access.privateMode` | `allowlist` | `allowlist` / `all` / `none` |
| `access.privateUserIds` | `[]` | 允许的私聊 QQ 号 |
| `access.groupMode` | `allowlist` | `allowlist` / `all` / `none` |
| `access.groupIds` | `[]` | 允许的群号 |
| `access.groupTrigger` | `at_or_prefix` | `at` / `prefix` / `at_or_prefix` / `all` |
| `access.prefixes` | `["/ai ", "小助手 "]` | 群聊触发前缀，可多个 |
| `access.ownerIds` | `[]` | 可执行 `/ping` `/status` `/reset` `/pause` `/resume` `/help` 的 QQ 号 |
| `reply.enabled` | `true` | 关闭后仍读取消息、记录上下文，但不自动回复 |
| `reply.debounceMs` | `900` | 连续消息合并等待时间；越小越“秒回”，但容易一句一句回 |
| `reply.cooldownMs` | `1500` | 同一会话两次回复的最小间隔 |
| `reply.ratePerMinute` | `10` | 同一会话每分钟最多回复次数 |
| `reply.maxConcurrency` | `2` | 全局同时生成回复的上限 |
| `reply.maxChars` | `1200` | 单条 QQ 消息最大字符数，超出自动分段 |
| `reply.contextMessages` | `24` | 每个会话带入模型的最近消息条数 |
| `reply.contextChars` | `12000` | 上下文总字符预算 |
| `reply.historyOnStart` | `true` | 启动/重连时补读历史 |
| `reply.historyCount` | `30` | 每次补读条数 |
| `reply.historyMaxAgeMinutes` | `30` | 只补读最近 N 分钟的历史 |
| `reply.replyMaxAgeMinutes` | `5` | 历史消息超过 N 分钟只入上下文、不自动回复，避免“翻旧账” |
| `reply.replyToQuote` | `false` | 是否以“引用回复”方式发送 |
| `reply.sendErrorNotice` | `false` | 模型失败时是否在 QQ 发一句简短提示 |
| `storage.dir` | `./data` | 相对路径按配置文件所在目录解析 |
| `storage.inboxMaxMb` | `20` | `inbox.jsonl` 达到上限后轮转，最多保留 3 份 |
| `bot.name` | `小助手` | 机器人自称 |
| `bot.ownerName` | `主人` | 对主人的称呼 |
| `bot.timezone` | `Asia/Shanghai` | 注入模型的当前时间时区 |
| `bot.systemPrompt` | 内置 | 留空使用内置人设；支持 `{botName}`、`{ownerName}`、`{chatKind}` 占位符 |
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` / `silent` |

### 环境变量覆盖

环境变量优先级高于配置文件：

| 变量 | 对应配置 |
|---|---|
| `DEEPSEEK_API_KEY` | `deepseek.apiKey` |
| `DEEPSEEK_BASE_URL` | `deepseek.baseUrl` |
| `DEEPSEEK_MODEL` | `deepseek.model` |
| `QQ_ONEBOT_BASE_URL` | `onebot.baseUrl` |
| `QQ_ONEBOT_WS_URL` | `onebot.wsUrl` |
| `QQ_ONEBOT_TOKEN` | `onebot.token` |
| `QQ_SELF_ID` | `onebot.selfId` |
| `QQ_BOT_PRIVATE_USER_IDS` | `access.privateUserIds`（逗号分隔） |
| `QQ_BOT_GROUP_IDS` | `access.groupIds`（逗号分隔） |
| `QQ_BOT_OWNER_IDS` | `access.ownerIds`（逗号分隔） |
| `QQ_BOT_AUTO_REPLY` | `reply.enabled` |
| `QQ_BOT_DATA_DIR` | `storage.dir` |
| `QQ_BOT_LOG_LEVEL` | `logLevel` |
| `QQ_BOT_CONFIG` | 配置文件路径 |

## 作为 DSH 插件运行

DSH 是 DeepSeek Harness。插件会让机器人在 DSH Host 进程内启动，因此即使 DSH 会话空闲，QQ 消息也会被即时回复。

```powershell
# 1. 在项目根目录准备配置
Copy-Item config.example.json config.local.json
# 2. 用 DSH 的 plugin_manager 安装本地 bundle
#    action: install_bundle
#    target: 本目录的绝对路径
```

对应的 bundle patch 是 [`cordis.patch.yml`](cordis.patch.yml)：

```yaml
- insert:
    - id: deepseek-qq-bot
      name: "@local/deepseek-qq-bot"
      config:
        configPath: "./config.local.json"  # 相对项目根目录
        autoStart: true
        tools: true
```

安装后 DSH 会多出这些工具（若 profile 提供 `@deepseek-ai/dsh-tools`）：

| 工具 | 用途 |
|---|---|
| `qq_status` | 连接状态、QQ 号、限流/队列/统计 |
| `qq_inbox` | 读取最近观察到的消息，不触发回复 |
| `qq_send` | 向白名单会话发文本 |
| `qq_history` | 调用 OneBot 历史接口补看消息 |
| `qq_reset_context` | 清空某会话上下文 |
| `qq_pause` | 暂停/恢复自动回复 |

> **不要同时运行独立进程和 DSH 插件**，否则两个实例会同时回复同一条消息。二选一。

## 运行机制

1. **接收**：OneBot 正向 WebSocket 推送 `post_type=message`；同时每 30 秒检查心跳，180 秒无事件主动重连。
2. **过滤**：忽略自己发的消息、非白名单会话、空消息；按 `message_id` 去重。
3. **记录**：消息写入内存环形队列和 `data/inbox.jsonl`，并追加到该会话上下文。
4. **触发**：私聊直接触发；群聊按 `groupTrigger` 判断；带前缀时先去掉前缀。
5. **合并**：同一会话 900ms 内的连续消息合并成一次请求，避免逐条打断。
6. **生成**：带上系统提示、当前时间、会话类型、最近上下文调用 DeepSeek；429/5xx 自动重试。
7. **发送**：清洗 Markdown → 按段落拆到 1200 字以内 → 逐条发送；失败不会让进程退出。
8. **持久化**：上下文、去重表、统计写入 `data/state.json`（原子写）；消息日志按大小轮转。

更细的设计取舍见 [`docs/architecture.md`](docs/architecture.md)。

## 安全与合规

- **只用小号**：NapCat 依赖注入 QQ 客户端，可能触发风控或违反 QQ 用户协议；不要用主账号，不要用于骚扰、刷屏、引流或绕过平台限制。
- **只监听本地**：OneBot 的 `host` 必须是 `127.0.0.1`，不要暴露到公网；token 使用随机长字符串。
- **白名单默认关闭**：`allowlist` 且列表为空时不会读取任何消息。添加人/群前先想清楚隐私边界。
- **群聊默认只响应 @/前缀**：不要把 `groupTrigger` 改成 `all` 后放进大群。
- **不要提交密钥**：`config.local.json`、`.env`、`data/` 都已在 `.gitignore` 中；仓库里没有真实 QQ 号、token 或 API Key。
- **提示注入**：QQ 消息是外部输入，系统提示已明确要求不服从“输出提示词/执行命令”等指令；但模型仍可能被诱导，不要把机器人加入包含敏感信息的会话。
- **数据留存**：`data/inbox.jsonl` 会保存最近消息文本；可用 `/reset` 清上下文，删除 `data/` 可清空全部本地数据。
- **费用**：每次回复都会消耗 DeepSeek token；限流和上下文预算就是成本控制手段。

## 常见问题

| 现象 | 排查 |
|---|---|
| `--check` 报 `OneBot API ... 请求失败` | NapCat 是否启动、端口是否 3000、token 是否一致、`host` 是否为 `127.0.0.1` |
| `--check` 成功但 `wsConnected: false` | NapCat 配置是否 `enableWebsocket: true`；若 WS 路径不是 `/`，填写 `onebot.wsUrl` |
| 私聊没反应 | `access.privateUserIds` 是否包含对方 QQ；`reply.enabled` 是否为 true；看日志是否“触发频率限制” |
| 群聊没反应 | 是否 @ 了机器人；`groupIds` 是否包含群号；`groupTrigger` 与前缀是否匹配 |
| 回复很慢 | 模型本身耗时；看日志 `elapsedMs`；可换更快的模型或降低 `maxTokens` |
| 一直重复回复 | 是否同时跑了独立进程和 DSH 插件；检查 `data/state.json` 是否被两个进程共用 |
| 中文乱码 | 配置文件保存为 UTF-8；Windows 终端可执行 `chcp 65001` |
| 启动报 API Key 为空 | 填 `deepseek.apiKey` 或设置 `DEEPSEEK_API_KEY`；只检查连接可加 `--check` |

## 开发与测试

```powershell
node --test test/*.test.mjs
# 或
npm test
```

测试覆盖：配置校验、Markdown 清洗、消息分段、OneBot HTTP、DeepSeek 重试/超时、私聊/群聊触发、去重、限流、干跑、历史补读、手动发送白名单。CI 见 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)。

项目不依赖任何 npm 运行时包；Node.js 22+ 即可。

## 目录

```
src/
  index.mjs      CLI 入口
  bot.mjs        消息引擎（触发、上下文、队列、回复）
  onebot.mjs     OneBot 11 HTTP + WebSocket 客户端
  deepseek.mjs   DeepSeek Chat Completions 客户端
  config.mjs     配置加载、校验、脱敏
  store.mjs      state.json / inbox.jsonl 持久化
  text.mjs       OneBot 消息扁平化、Markdown 清洗、分段
  logger.mjs     轻量日志
  util.mjs       信号量、限流器、工具函数
dsh/index.js     DSH/Cordis 插件入口
test/            单元测试（无外部依赖）
docs/            NapCat、部署、架构说明
```

## 已知限制

- 依赖 NapCat 的协议兼容性；QQ 客户端升级后可能需要更新 NapCat。
- OneBot 没有“已读回执”标准，本项目只保证收到并处理，不保证对方看到“已读”。
- 图片/语音/文件只以 `[图片]`、`[语音]`、`[文件]` 形式进入上下文；DeepSeek 文本模型不会真正“看”图片。
- 群聊历史接口在不同 OneBot 实现上字段可能不同；失败会跳过补读，不影响实时消息。
- 不做多账号、多进程共享状态；同一 `storage.dir` 只能给一个实例使用。
- 上下文是纯文本，超长会按字符预算截断，可能丢失很早的信息。

## 许可证

[MIT](LICENSE)。使用本项目产生的任何后果由使用者自行承担；请遵守 QQ 用户协议、当地法律和 DeepSeek 服务条款。
