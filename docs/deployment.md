# 长期运行部署

## Windows：任务计划程序

1. 确认 `node src/index.mjs --check` 能通过。
2. 创建 `start-bot.cmd`：

```bat
@echo off
cd /d C:\path\to\deepseek-qq-bot
"C:\Program Files\nodejs\node.exe" src\index.mjs >> logs\bot.log 2>&1
```

3. 任务计划程序 → 创建任务：
   - 触发器：登录时 / 开机时；
   - 操作：启动 `start-bot.cmd`；
   - 勾选“不管用户是否登录都要运行”时需要配置好用户环境变量；
   - “如果任务失败，每隔 1 分钟重启”可设 3 次。

建议把 `logs\` 加入 `.gitignore`（已包含 `*.log`）。

## Windows：NSSM 注册为服务

```powershell
nssm install DeepSeekQQBot "C:\Program Files\nodejs\node.exe" "C:\path\to\deepseek-qq-bot\src\index.mjs"
nssm set DeepSeekQQBot AppDirectory "C:\path\to\deepseek-qq-bot"
nssm set DeepSeekQQBot AppStdout "C:\path\to\deepseek-qq-bot\logs\bot.log"
nssm set DeepSeekQQBot AppStderr "C:\path\to\deepseek-qq-bot\logs\bot.log"
nssm start DeepSeekQQBot
```

服务账户需要能访问 NapCat 和配置文件；如果 NapCat 运行在当前用户会话里，服务账户可能看不到它，优先用“登录时启动”的任务计划。

## Linux：systemd

```ini
# /etc/systemd/system/deepseek-qq-bot.service
[Unit]
Description=DeepSeek QQ Bot
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=qqbot
WorkingDirectory=/opt/deepseek-qq-bot
EnvironmentFile=/opt/deepseek-qq-bot/.env
ExecStart=/usr/bin/node /opt/deepseek-qq-bot/src/index.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now deepseek-qq-bot
journalctl -u deepseek-qq-bot -f
```

## 反向代理 / 远程 NapCat

不要把 OneBot 端口直接暴露公网。若必须跨机器：

- 用 WireGuard / Tailscale 等私有网络；
- 或 SSH 本地端口转发：`ssh -L 3000:127.0.0.1:3000 user@host`；
- 仍然保留 token，并在防火墙限制来源。

## 日志与轮转

项目日志走 stderr；`data/inbox.jsonl` 自带按大小轮转。系统层日志建议用：

- Windows：NSSM 的 `AppRotateFiles` / 任务计划输出重定向；
- Linux：journald 自动轮转，或给 stdout 接 `logrotate`。

不要把 `logLevel` 长期设为 `debug`，否则每条消息的元数据都会增加日志量。

## 升级

```bash
git pull
npm test
# 重启进程 / 服务
```

升级后如果 QQ 客户端也升级了，先确认 NapCat 仍能正常收发，再重启机器人。
