# 贡献指南

## 开发环境

- Node.js 22+
- 无需安装依赖；`npm test` 直接运行 Node 内置测试器
- 真实联调需要 NapCat / OneBot 11 和一个测试 QQ 号（建议小号）

## 提交前

```bash
npm test
node src/index.mjs --help
```

请确保：

- 不提交任何真实 QQ 号、token、API Key、聊天记录或 `data/`；
- 新增配置项有默认值、校验和 README 说明；
- 修改消息处理逻辑时补对应测试；
- 不引入运行时 npm 依赖（保持零依赖是项目约束）；
- 不把 `groupTrigger` 默认改成 `all`，不降低白名单默认安全性。

## 代码风格

- ESM，2 空格缩进，单引号；
- 纯函数优先放在 `src/text.mjs` / `src/util.mjs`；
- I/O 通过注入的 `onebot` / `deepseek` / `store`，便于测试；
- 日志不打印消息正文和密钥。

## 提交信息

使用简短的英文祈使句，例如：

```
fix: avoid splitting surrogate pairs in replies
feat: add group prefix trigger
docs: document NapCat websocket setup
```
