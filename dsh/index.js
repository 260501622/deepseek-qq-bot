import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createLogger, errorFields } from '../src/logger.mjs';
import { Store } from '../src/store.mjs';
import { OneBotClient } from '../src/onebot.mjs';
import { DeepSeekClient } from '../src/deepseek.mjs';
import { QqBot } from '../src/bot.mjs';

export const name = 'deepseek-qq-bot';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * DeepSeek Harness (Cordis) entry.
 *
 * The bot is intentionally started as an independent service inside the Host
 * process. It does not depend on a DSH model turn, so an incoming private
 * message is answered immediately even while the DSH session is idle.
 *
 * Tools are registered on a best-effort basis: a profile without
 * `@deepseek-ai/dsh-tools` still gets the auto-reply service.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ configPath?: string, autoStart?: boolean, tools?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const configPath = config.configPath
    ? isAbsolute(config.configPath)
      ? config.configPath
      : resolve(ROOT, config.configPath)
    : resolve(ROOT, 'config.local.json');
  const logger = createLogger(process.env.QQ_BOT_LOG_LEVEL ?? 'info');

  let bot;
  let starting;
  let disposed = false;

  const start = async () => {
    const loaded = await loadConfig({ configPath });
    for (const warning of loaded.warnings) logger.warn(warning);
    const store = new Store({
      dir: loaded.config.storage.dir,
      inboxMaxMb: loaded.config.storage.inboxMaxMb,
      inboxMemoryItems: loaded.config.storage.inboxMemoryItems,
      logger: logger.child('store'),
    });
    const onebot = new OneBotClient({
      ...loaded.config.onebot,
      logger: logger.child('onebot'),
    });
    const deepseek = new DeepSeekClient({
      ...loaded.config.deepseek,
      logger: logger.child('deepseek'),
    });
    bot = new QqBot({
      config: loaded.config,
      logger: logger.child('bot'),
      onebot,
      deepseek,
      store,
    });
    if (disposed) {
      await bot.stop();
      return null;
    }
    const status = await bot.start();
    logger.info('DSH 插件已启动 QQ 机器人', {
      configPath: loaded.configPath,
      selfId: status.selfId,
    });
    return bot;
  };

  ctx.effect(() => {
    return () => {
      disposed = true;
      if (bot) void bot.stop();
    };
  }, 'deepseek-qq-bot lifecycle');

  if (config.autoStart !== false) {
    starting = start().catch((error) => {
      logger.error('DSH 插件启动 QQ 机器人失败', {
        configPath,
        ...errorFields(error),
      });
    });
  }

  if (config.tools !== false) {
    void registerTools(ctx, () => bot ?? starting?.then(() => bot), logger);
  }
}

async function registerTools(ctx, getBot, logger) {
  const tools = ctx.get?.('tools') ?? ctx.tools;
  if (!tools || typeof tools.register !== 'function') return;
  let defineTool;
  try {
    ({ defineTool } = await import('@deepseek-ai/dsh-tools'));
  } catch {
    logger.debug('当前 DSH profile 没有提供 dsh-tools，使用内置工具定义');
  }

  const registered = [];
  const add = (definition) => {
    const tool = typeof defineTool === 'function' ? defineTool(definition) : rawTool(definition);
    try {
      registered.push(tools.register(tool));
    } catch (error) {
      logger.warn('注册 QQ 工具失败', { name: tool.name, ...errorFields(error) });
    }
  };
  const output = {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  };
  const resolveBot = async () => {
    const value = await getBot();
    if (!value) throw new Error('QQ 机器人尚未启动，请检查 DSH 插件配置和日志');
    return value;
  };

  add({
    name: 'qq_status',
    description: '查看 QQ 机器人是否已连接 OneBot、当前 QQ 号、自动回复状态和统计。只读。',
    parameters: {},
    output,
    async execute() {
      const value = await resolveBot();
      return JSON.stringify(value.status(), null, 2);
    },
  });

  add({
    name: 'qq_inbox',
    description: '读取 QQ 机器人最近观察到的消息（内存中的最近记录，默认 50 条）。不会标记已读，也不会触发回复。',
    parameters: {
      limit: { type: 'number', description: '返回条数，1~200，默认 50' },
      chatId: { type: 'string', description: '可选，只看某个私聊 QQ 号或群号' },
      sinceMinutes: { type: 'number', description: '可选，只看最近 N 分钟' },
    },
    output,
    async execute(args) {
      const value = await resolveBot();
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
      const since = args.sinceMinutes ? Date.now() - Number(args.sinceMinutes) * 60_000 : 0;
      const records = value.inbox({
        limit,
        ...(args.chatId ? { chatId: String(args.chatId) } : {}),
        ...(since ? { since } : {}),
      });
      return JSON.stringify(records, null, 2);
    },
  });

  add({
    name: 'qq_send',
    description: '向白名单内的 QQ 私聊或群发送一条文本。target 格式为 private:QQ号 或 group:群号。不要在群聊中发送未经请求的推广或刷屏内容。',
    parameters: {
      target: { type: 'string', required: true, description: 'private:QQ号 或 group:群号' },
      text: { type: 'string', required: true, description: '要发送的文本' },
    },
    output,
    async execute(args) {
      const value = await resolveBot();
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('text 不能为空');
      const messageId = await value.sendManual(String(args.target), text);
      return JSON.stringify({ ok: true, messageId });
    },
  });

  add({
    name: 'qq_history',
    description: '通过 OneBot 历史接口读取白名单会话的最近消息，用于补看机器人启动前或漏掉的内容。',
    parameters: {
      target: { type: 'string', required: true, description: 'private:QQ号 或 group:群号' },
      count: { type: 'number', description: '条数，1~100，默认 20' },
    },
    output,
    async execute(args) {
      const value = await resolveBot();
      const messages = await value.readHistory(String(args.target), Number(args.count) || 20);
      return JSON.stringify(messages, null, 2);
    },
  });

  add({
    name: 'qq_reset_context',
    description: '清空某个 QQ 私聊或群的对话上下文，不删除历史消息文件。',
    parameters: {
      target: { type: 'string', required: true, description: 'private:QQ号 或 group:群号' },
    },
    output,
    async execute(args) {
      const value = await resolveBot();
      value.resetContext(String(args.target));
      return JSON.stringify({ ok: true });
    },
  });

  add({
    name: 'qq_pause',
    description: '暂停或恢复 QQ 机器人的自动回复。暂停后仍会读取消息并记录上下文，但不会自动回复。',
    parameters: {
      paused: { type: 'boolean', required: true, description: 'true 暂停，false 恢复' },
    },
    output,
    async execute(args) {
      const value = await resolveBot();
      const paused = await value.setPaused(Boolean(args.paused));
      return JSON.stringify({ ok: true, paused });
    },
  });

  if (ctx.effect) {
    try {
      ctx.effect(() => () => {
        for (const dispose of registered.splice(0)) {
          try {
            dispose?.();
          } catch {
            // Best effort.
          }
        }
      }, 'deepseek-qq-bot tools');
    } catch (error) {
      logger.debug('插件已卸载，跳过 QQ 工具生命周期注册', errorFields(error));
    }
  }
}

/** Convert the small author-facing DSL into a registry-ready raw tool. */
function rawTool(definition) {
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(definition.parameters ?? {})) {
    const property = { ...spec };
    if (property.required) {
      required.push(name);
      delete property.required;
    }
    properties[name] = property;
  }
  return {
    name: definition.name,
    description: definition.description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    output: definition.output,
    async execute(args, exec) {
      return definition.execute(args, exec);
    },
  };
}
