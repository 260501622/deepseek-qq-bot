# NapCat / OneBot 11 配置

本项目不内置 QQ 协议实现，而是通过 **OneBot 11** 与 NapCat（或 LLOneBot）通信。NapCat 负责登录 QQ、收发消息；本项目负责 DeepSeek 回复。

## 1. 安装 NapCat

NapCat 的安装方式随版本变化，建议从官方仓库获取最新版：

- <https://github.com/NapNeko/NapCatQQ>
- 需要与当前 QQNT 版本匹配；QQ 自动升级后可能需要更新 NapCat。

登录后确认 NapCat 的 WebUI 可访问，并且日志里出现 OneBot 服务启动成功。

## 2. 打开 OneBot 配置

NapCat 的配置文件通常位于：

```
<NapCat 安装目录>/config/onebot11_<QQ号>.json
```

如果使用 NapCat 的 WebUI，也可以在“网络配置”里添加 HTTP Server。

需要的关键项：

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
        "token": "换成一个随机长 token",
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

要点：

- `host` 必须是 `127.0.0.1`，不要 `0.0.0.0`。
- `enableWebsocket: true` 才会推送消息事件；只开 HTTP 无法及时收到消息。
- `messagePostFormat: "array"` 让消息以 segment 数组返回，本项目对数组和 CQ 字符串都兼容，但数组更稳定。
- `token` 必须是随机长字符串，并填入本项目的 `onebot.token`。

修改后重启 NapCat。

## 3. 验证 HTTP API

PowerShell：

```powershell
$token = "你的token"
curl.exe -s "http://127.0.0.1:3000/get_login_info?access_token=$token"
```

预期：

```json
{"status":"ok","retcode":0,"data":{"user_id":1234567890,"nickname":"..."}}
```

如果返回 401/403，检查 token；如果连接被拒绝，检查 NapCat 是否启动、端口是否被占用。

## 4. 验证 WebSocket

项目启动时会连接：

```
ws://127.0.0.1:3000/?access_token=你的token
```

如果 NapCat 的 WS 路径不是根路径，在 `config.local.json` 中显式设置：

```json
{
  "onebot": {
    "wsUrl": "ws://127.0.0.1:3000/ws?access_token=你的token"
  }
}
```

> 如果 `wsUrl` 里已经带 `access_token`，项目不会再重复添加。日志中的 token 会被脱敏。

运行：

```powershell
node src/index.mjs --check
```

看到 `"wsConnected": true` 即表示事件流已建立。

## 5. 常见坑

### 5.1 `enableWebsocket` 与 `websocketServers` 的区别

- `httpServers[].enableWebsocket: true`：在 HTTP 端口上同时提供正向 WS，这是本项目使用的模式。
- `websocketServers`：独立的反向/正向 WS 服务，配置方式不同。除非你明确知道自己在做什么，否则用上面的 HTTP + WS 模式即可。

### 5.2 端口被占用

```powershell
Get-NetTCPConnection -LocalPort 3000 -State Listen
Get-Process -Id (Get-NetTCPConnection -LocalPort 3000 -State Listen).OwningProcess
```

### 5.3 QQ 升级后 NapCat 失效

NapCat 注入依赖 QQ 版本偏移。QQ 自动升级后可能出现“PacketBackend 不支持当前 QQ 版本架构”，此时基础收发可能仍可用，但部分接口会失败。处理方式：

1. 更新 NapCat 到支持当前 QQ 的版本；
2. 或把 QQ 固定/降级到 NapCat 支持的构建；
3. 关闭 QQ 自动升级。

### 5.4 登录态失效

换设备、改密码、风控都会让登录态失效。 NapCat 日志会提示重新扫码；这一步只能由账号本人在手机 QQ 上完成。

### 5.5 不要把 OneBot 暴露到公网

OneBot 的权限等同于你的 QQ 账号。只监听 `127.0.0.1`，需要远程访问时用 SSH 隧道或内网穿透的访问控制，不要直接端口映射。
