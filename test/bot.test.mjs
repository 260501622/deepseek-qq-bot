import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { QqBot } from '../src/bot.mjs';
import { createLogger } from '../src/logger.mjs';
import {
  FRIEND_ID,
  GROUP_ID,
  OWNER_ID,
  FakeDeepSeek,
  FakeOneBot,
  atMessage,
  createTestConfig,
  makeEvent,
  waitFor,
} from './helpers.mjs';

const silent = createLogger('silent');

async function setup(overrides = {}, reply = '你好呀，我在。') {
  const loaded = await createTestConfig(overrides);
  const onebot = new FakeOneBot({ history: overrides.history });
  const deepseek = new FakeDeepSeek(reply);
  const store = new Store({
    dir: loaded.config.storage.dir,
    inboxMaxMb: 5,
    inboxMemoryItems: 100,
    logger: silent,
  });
  const bot = new QqBot({
    config: loaded.config,
    logger: silent,
    onebot,
    deepseek,
    store,
  });
  await bot.start();
  return { bot, onebot, deepseek, store, loaded };
}

function event(overrides = {}) {
  return makeEvent(overrides);
}

test('replies to an allowed private message and persists context', async () => {
  const context = await setup();
  try {
    await context.bot.handleEvent(event({ message_id: 'p-1', text: '在吗' }));
    await waitFor(() => context.onebot.sent.length === 1);
    assert.deepEqual(context.onebot.sent[0].target, { type: 'private', id: OWNER_ID });
    assert.equal(context.onebot.sent[0].text, '你好呀，我在。');
    const request = context.deepseek.calls[0];
    assert.equal(request.messages[0].role, 'system');
    assert.match(request.messages[0].content, /QQ 聊天助手/);
    assert.match(request.messages.at(-1).content, /在吗/);
    const chat = context.store.getChat(`private:${OWNER_ID}`);
    assert.equal(chat.context.at(-1).role, 'assistant');
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('deduplicates the same OneBot message id', async () => {
  const context = await setup();
  try {
    const message = event({ message_id: 'same-id', text: '你好' });
    await context.bot.handleEvent(message);
    await waitFor(() => context.onebot.sent.length === 1);
    await context.bot.handleEvent(message);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(context.onebot.sent.length, 1);
    assert.equal(context.deepseek.calls.length, 1);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('does not reply to a group message that does not mention the bot', async () => {
  const context = await setup();
  try {
    await context.bot.handleEvent(
      event({ message_type: 'group', group_id: GROUP_ID, user_id: FRIEND_ID, text: '大家好' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(context.onebot.sent.length, 0);
    const chat = context.store.getChat(`group:${GROUP_ID}`);
    assert.equal(chat.context.length, 1);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('replies to a group message that @s the bot', async () => {
  const context = await setup();
  try {
    await context.bot.handleEvent(
      event({
        message_type: 'group',
        group_id: GROUP_ID,
        user_id: FRIEND_ID,
        nickname: '小明',
        message: atMessage('帮我看一下这个'),
      }),
    );
    await waitFor(() => context.onebot.sent.length === 1);
    assert.equal(context.onebot.sent[0].target.type, 'group');
    assert.equal(context.onebot.sent[0].target.id, GROUP_ID);
    const latest = context.deepseek.calls[0].messages.at(-1).content;
    assert.match(latest, /小明/);
    assert.match(latest, /帮我看一下这个/);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('strips a configured group prefix before calling the model', async () => {
  const context = await setup({ access: { groupTrigger: 'prefix' } });
  try {
    await context.bot.handleEvent(
      event({ message_type: 'group', group_id: GROUP_ID, text: '/ai 今天吃什么' }),
    );
    await waitFor(() => context.onebot.sent.length === 1);
    const latest = context.deepseek.calls[0].messages.at(-1).content;
    assert.match(latest, /今天吃什么/);
    assert.doesNotMatch(latest, /\/ai/);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('owner commands are handled without calling DeepSeek', async () => {
  const context = await setup();
  try {
    await context.bot.handleEvent(event({ message_id: 'cmd-1', text: '/ping' }));
    await waitFor(() => context.onebot.sent.length === 1);
    assert.equal(context.onebot.sent[0].text, 'pong');
    assert.equal(context.deepseek.calls.length, 0);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('non-owner slash text is treated as normal chat', async () => {
  const context = await setup();
  try {
    await context.bot.handleEvent(
      event({ user_id: FRIEND_ID, message_id: 'cmd-2', text: '/ping' }),
    );
    await waitFor(() => context.deepseek.calls.length === 1);
    assert.equal(context.onebot.sent[0].text, '你好呀，我在。');
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('rate limiting prevents a second immediate reply', async () => {
  const context = await setup({ reply: { ratePerMinute: 1 } });
  try {
    await context.bot.handleEvent(event({ message_id: 'r-1', text: '第一条' }));
    await waitFor(() => context.onebot.sent.length === 1);
    await context.bot.handleEvent(event({ message_id: 'r-2', text: '第二条' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(context.onebot.sent.length, 1);
    assert.equal(context.deepseek.calls.length, 1);
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('dry-run generates a reply but does not send it', async () => {
  const context = await setup();
  context.bot.dryRun = true;
  try {
    await context.bot.handleEvent(event({ message_id: 'dry-1', text: '测试' }));
    await waitFor(() => context.deepseek.calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(context.onebot.sent.length, 0);
    const chat = context.store.getChat(`private:${OWNER_ID}`);
    assert.equal(chat.context.at(-1).role, 'assistant');
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('bootstrap history adds context and only replies to recent messages', async () => {
  const now = Date.now();
  const history = [
    {
      post_type: 'message',
      message_type: 'private',
      message_id: 'old-1',
      user_id: OWNER_ID,
      time: Math.floor((now - 10 * 60_000) / 1000),
      sender: { nickname: '主人' },
      message: [{ type: 'text', data: { text: '十分钟前' } }],
    },
    {
      post_type: 'message',
      message_type: 'private',
      message_id: 'new-1',
      user_id: OWNER_ID,
      time: Math.floor((now - 60_000) / 1000),
      sender: { nickname: '主人' },
      message: [{ type: 'text', data: { text: '一分钟前' } }],
    },
  ];
  const context = await setup({
    history,
    reply: { historyOnStart: true, debounceMs: 0, cooldownMs: 0 },
  });
  try {
    await waitFor(() => context.onebot.sent.length === 1, { timeoutMs: 4000 });
    const chat = context.store.getChat(`private:${OWNER_ID}`);
    const contents = chat.context.filter((item) => item.role === 'user').map((item) => item.content);
    assert.ok(contents.some((content) => content.includes('十分钟前')));
    assert.ok(contents.some((content) => content.includes('一分钟前')));
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});

test('manual send is restricted to configured chats', async () => {
  const context = await setup();
  try {
    await assert.rejects(
      context.bot.sendManual('private:30003', 'hello'),
      /不在允许列表/,
    );
    const id = await context.bot.sendManual(`private:${OWNER_ID}`, '手动消息');
    assert.equal(id, 'msg-1');
    assert.equal(context.onebot.sent[0].text, '手动消息');
  } finally {
    await context.bot.stop();
    await context.loaded.cleanup();
  }
});
