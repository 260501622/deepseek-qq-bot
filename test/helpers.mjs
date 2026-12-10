import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deepMerge, loadConfig } from '../src/config.mjs';

export const SELF_ID = '999999';
export const OWNER_ID = '10001';
export const FRIEND_ID = '10002';
export const GROUP_ID = '20001';

/**
 * Create a real normalized config in a temp directory so tests exercise the
 * same validation path as production.
 */
export async function createTestConfig(overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'deepseek-qq-bot-test-'));
  const example = JSON.parse(
    await readFile(new URL('../config.example.json', import.meta.url), 'utf8'),
  );
  const base = deepMerge(example, {
    onebot: { selfId: SELF_ID, token: 'test-token' },
    deepseek: { apiKey: 'sk-test', maxRetries: 0, timeoutMs: 5000 },
    access: {
      privateUserIds: [OWNER_ID, FRIEND_ID],
      groupIds: [GROUP_ID],
      ownerIds: [OWNER_ID],
      groupTrigger: 'at_or_prefix',
      prefixes: ['/ai '],
    },
    reply: {
      debounceMs: 0,
      cooldownMs: 0,
      historyOnStart: false,
      historyCount: 5,
      replyToQuote: false,
    },
    storage: { dir: join(dir, 'data') },
    logLevel: 'silent',
  });
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(deepMerge(base, overrides), null, 2));
  const loaded = await loadConfig({ configPath, skipDotenv: true });
  return {
    ...loaded,
    dir,
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export class FakeOneBot extends EventEmitter {
  constructor(options = {}) {
    super();
    this.selfId = options.selfId ?? SELF_ID;
    this.connected = false;
    this.sent = [];
    this.history = options.history ?? [];
    this.historyCalls = [];
    this.started = false;
  }

  async start() {
    this.started = true;
    this.connected = true;
    this.emit('open');
    return { user_id: Number(this.selfId), nickname: '测试机器人' };
  }

  async stop() {
    this.started = false;
    this.connected = false;
  }

  async send(target, text, options = {}) {
    this.sent.push({ target, text, options });
    return `msg-${this.sent.length}`;
  }

  async getHistory(type, id, count) {
    this.historyCalls.push({ type, id, count });
    return this.history;
  }
}

export class FakeDeepSeek {
  constructor(reply = '你好呀，我在。') {
    this.reply = reply;
    this.calls = [];
  }

  async chat(request) {
    this.calls.push(request);
    const text = typeof this.reply === 'function' ? this.reply(request) : this.reply;
    if (text instanceof Error) throw text;
    return { text, usage: { total_tokens: 12 }, model: 'test-model' };
  }
}

export function makeEvent(overrides = {}) {
  const type = overrides.message_type ?? 'private';
  const userId = overrides.user_id ?? OWNER_ID;
  const groupId = overrides.group_id;
  const message = overrides.message ?? [{ type: 'text', data: { text: overrides.text ?? '你好' } }];
  return {
    post_type: 'message',
    message_type: type,
    message_id: overrides.message_id ?? `${Date.now()}-${Math.random()}`,
    user_id: userId,
    ...(type === 'group' ? { group_id: groupId ?? GROUP_ID } : {}),
    time: overrides.time ?? Math.floor(Date.now() / 1000),
    sender: {
      user_id: userId,
      nickname: overrides.nickname ?? (type === 'group' ? '群友' : '主人'),
      ...(type === 'group' ? { card: overrides.card ?? overrides.nickname ?? '群友' } : {}),
    },
    message,
    raw_message: overrides.raw_message ?? (overrides.text ?? '你好'),
    ...overrides,
  };
}

export function atMessage(text, selfId = SELF_ID) {
  return [
    { type: 'at', data: { qq: selfId } },
    { type: 'text', data: { text: ` ${text}` } },
  ];
}

export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}
