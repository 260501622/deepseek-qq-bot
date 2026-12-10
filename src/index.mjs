#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { loadConfig, publicConfig, ConfigError } from './config.mjs';
import { createLogger, errorFields } from './logger.mjs';
import { Store } from './store.mjs';
import { OneBotClient } from './onebot.mjs';
import { DeepSeekClient } from './deepseek.mjs';
import { QqBot } from './bot.mjs';
import { redactUrl } from './util.mjs';

const HELP = `DeepSeek QQ Bot

用法：
  node src/index.mjs [选项]

选项：
  -c, --config <path>   指定配置文件（默认 config.local.json 或 config.json）
      --check           只检查 OneBot 连接和登录信息，然后退出
      --dry-run         正常生成回复，但不真正发送到 QQ
      --print-config    打印脱敏后的配置，然后退出
      --log-level <l>   debug / info / warn / error / silent
  -v, --version         显示版本
  -h, --help            显示帮助

环境变量：
  DEEPSEEK_API_KEY      DeepSeek API Key
  QQ_ONEBOT_TOKEN       OneBot / NapCat access token
  QQ_BOT_CONFIG         配置文件路径
  其余变量见 .env.example

示例：
  cp config.example.json config.local.json
  # 编辑 config.local.json，填入 QQ 号、token、API Key、白名单
  node src/index.mjs --check
  node src/index.mjs
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const { config, warnings } = await loadConfig({
    configPath: args.config,
    requireApiKey: !args.check && !args.printConfig,
  });
  if (args.logLevel) config.logLevel = args.logLevel;
  const logger = createLogger(config.logLevel);
  for (const warning of warnings) logger.warn(warning);

  if (args.printConfig) {
    process.stdout.write(`${JSON.stringify(publicConfig(config), null, 2)}\n`);
    return 0;
  }

  if (args.check) {
    const onebot = new OneBotClient({
      ...config.onebot,
      logger: logger.child('onebot'),
    });
    try {
      const login = await onebot.start();
      const opened = await onebot.waitForOpen(3000);
      const result = {
        ok: true,
        selfId: String(login?.user_id ?? onebot.selfId ?? ''),
        nickname: login?.nickname ?? '',
        wsConnected: opened,
        wsUrl: redactUrl(onebot.buildWsUrl()),
      };
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    } finally {
      await onebot.stop();
    }
  }

  const store = new Store({
    dir: config.storage.dir,
    inboxMaxMb: config.storage.inboxMaxMb,
    inboxMemoryItems: config.storage.inboxMemoryItems,
    logger: logger.child('store'),
  });
  const onebot = new OneBotClient({
    ...config.onebot,
    logger: logger.child('onebot'),
  });
  const deepseek = new DeepSeekClient({
    ...config.deepseek,
    logger: logger.child('deepseek'),
  });
  const bot = new QqBot({
    config,
    logger: logger.child('bot'),
    onebot,
    deepseek,
    store,
    dryRun: args.dryRun,
  });

  let stopping = false;
  const keepAlive = setInterval(() => {}, 60_000);
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    clearInterval(keepAlive);
    logger.info(`收到 ${signal}，正在退出…`);
    try {
      await bot.stop();
    } catch (error) {
      logger.error('退出时清理失败', errorFields(error));
    }
    process.exitCode = 0;
  };

  process.on('unhandledRejection', (error) => {
    logger.error('未处理的 Promise 拒绝', errorFields(error));
  });
  process.on('uncaughtException', (error) => {
    logger.error('未捕获异常，准备退出', errorFields(error));
    void shutdown('uncaughtException').then(() => process.exit(1));
  });

  await bot.start();
  logger.info('正在监听 QQ 消息；按 Ctrl+C 退出');

  const signal = await new Promise((resolve) => {
    process.once('SIGINT', () => resolve('SIGINT'));
    process.once('SIGTERM', () => resolve('SIGTERM'));
  });
  await shutdown(signal);
  return 0;
}

function parseArgs(argv) {
  const result = {
    config: undefined,
    check: false,
    dryRun: false,
    printConfig: false,
    help: false,
    version: false,
    logLevel: undefined,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '-h':
      case '--help':
        result.help = true;
        break;
      case '-v':
      case '--version':
        result.version = true;
        break;
      case '-c':
      case '--config':
        result.config = argv[++index];
        if (!result.config) throw new ConfigError(`${arg} 需要一个路径`);
        break;
      case '--check':
      case '--once':
        result.check = true;
        break;
      case '--dry-run':
        result.dryRun = true;
        break;
      case '--print-config':
        result.printConfig = true;
        break;
      case '--log-level':
        result.logLevel = argv[++index];
        if (!result.logLevel) throw new ConfigError('--log-level 需要一个值');
        break;
      default:
        if (arg.startsWith('--log-level=')) result.logLevel = arg.slice('--log-level='.length);
        else if (arg.startsWith('--config=')) result.config = arg.slice('--config='.length);
        else throw new ConfigError(`未知参数：${arg}`);
    }
  }
  return result;
}

main()
  .then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  })
  .catch((error) => {
    const message = error instanceof ConfigError ? error.message : error?.message ?? String(error);
    console.error(`\n启动失败：${message}`);
    if (process.env.DEBUG && error?.stack) console.error(error.stack);
    process.exitCode = 1;
  });
