import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigError,
  loadConfig,
  parseDotenv,
  publicConfig,
} from '../src/config.mjs';
import { createTestConfig } from './helpers.mjs';

test('loadConfig normalizes IDs and redacts secrets', async () => {
  const loaded = await createTestConfig();
  try {
    assert.equal(loaded.config.onebot.selfId, '999999');
    assert.deepEqual(loaded.config.access.privateUserIds, ['10001', '10002']);
    assert.equal(loaded.config.reply.debounceMs, 0);
    assert.equal(loaded.config.storage.dir.endsWith('data'), true);
    assert.equal(loaded.config.bot.systemPrompt.includes('{botName}'), false);
    assert.equal(loaded.config.bot.systemPrompt.includes('小助手'), true);

    const publicValue = publicConfig(loaded.config);
    assert.equal(publicValue.deepseek.apiKey, '***');
    assert.equal(publicValue.onebot.token, '***');
    assert.equal('paths' in publicValue, false);
  } finally {
    await loaded.cleanup();
  }
});

test('environment variables override file values', async () => {
  const loaded = await createTestConfig();
  try {
    const result = await loadConfig({
      configPath: loaded.configPath,
      skipDotenv: true,
      env: {
        ...process.env,
        DEEPSEEK_API_KEY: 'sk-env',
        QQ_ONEBOT_TOKEN: 'env-token',
        QQ_ONEBOT_BASE_URL: 'http://127.0.0.1:4000',
        QQ_BOT_PRIVATE_USER_IDS: '30001,30002',
        QQ_BOT_AUTO_REPLY: 'false',
        QQ_BOT_LOG_LEVEL: 'debug',
      },
    });
    assert.equal(result.config.deepseek.apiKey, 'sk-env');
    assert.equal(result.config.onebot.token, 'env-token');
    assert.equal(result.config.onebot.baseUrl, 'http://127.0.0.1:4000');
    assert.deepEqual(result.config.access.privateUserIds, ['30001', '30002']);
    assert.equal(result.config.reply.enabled, false);
    assert.equal(result.config.logLevel, 'debug');
  } finally {
    await loaded.cleanup();
  }
});

test('missing API key is rejected when replies are enabled', async () => {
  const loaded = await createTestConfig();
  try {
    await assert.rejects(
      loadConfig({
        configPath: loaded.configPath,
        skipDotenv: true,
        env: { ...process.env, DEEPSEEK_API_KEY: '' },
      }),
      (error) => error instanceof ConfigError && /apiKey/.test(error.message),
    );
  } finally {
    await loaded.cleanup();
  }
});

test('missing API key is allowed when requireApiKey is false', async () => {
  const loaded = await createTestConfig();
  try {
    const result = await loadConfig({
      configPath: loaded.configPath,
      skipDotenv: true,
      requireApiKey: false,
      env: { ...process.env, DEEPSEEK_API_KEY: '' },
    });
    assert.equal(result.config.deepseek.apiKey, '');
  } finally {
    await loaded.cleanup();
  }
});

test('config rejects malformed QQ IDs', async () => {
  const loaded = await createTestConfig();
  try {
    const bad = JSON.parse(JSON.stringify(loaded.config));
    bad.access.privateUserIds = ['not-a-qq'];
    bad.paths = undefined;
    delete bad.paths;
    await writeFile(loaded.configPath, JSON.stringify(bad));
    await assert.rejects(
      loadConfig({ configPath: loaded.configPath, skipDotenv: true }),
      (error) => error instanceof ConfigError && /4~20/.test(error.message),
    );
  } finally {
    await loaded.cleanup();
  }
});

test('${ENV} references expand and missing values become warnings', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qqbot-config-env-'));
  try {
    const path = join(dir, 'config.json');
    await writeFile(
      path,
      JSON.stringify({
        onebot: { baseUrl: 'http://127.0.0.1:3000', token: '${MY_QQ_TOKEN}', selfId: '999999' },
        deepseek: { apiKey: '${MY_DEEPSEEK_KEY}' },
        access: { privateUserIds: ['10001'], ownerIds: ['10001'] },
        storage: { dir: './data' },
      }),
    );
    const result = await loadConfig({
      configPath: path,
      skipDotenv: true,
      env: { MY_QQ_TOKEN: 'abc', MY_DEEPSEEK_KEY: 'sk-abc' },
    });
    assert.equal(result.config.onebot.token, 'abc');
    assert.equal(result.config.deepseek.apiKey, 'sk-abc');

    const missing = await loadConfig({
      configPath: path,
      skipDotenv: true,
      requireApiKey: false,
      env: {},
    });
    assert.ok(missing.warnings.some((warning) => warning.includes('MY_QQ_TOKEN')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseDotenv supports comments, export and quotes', () => {
  assert.deepEqual(
    parseDotenv(
      [
        '# comment',
        'A=1',
        'export B="two words"',
        "C='three'",
        'D=value # trailing',
      ].join('\n'),
    ),
    { A: '1', B: 'two words', C: 'three', D: 'value' },
  );
});

test('unknown enum values fail with a useful message', async () => {
  const loaded = await createTestConfig();
  try {
    const raw = JSON.parse(await readFile(loaded.configPath, 'utf8'));
    raw.access.groupTrigger = 'nope';
    await writeFile(loaded.configPath, JSON.stringify(raw));
    await assert.rejects(
      loadConfig({ configPath: loaded.configPath, skipDotenv: true }),
      (error) => error instanceof ConfigError && /groupTrigger/.test(error.message),
    );
  } finally {
    await loaded.cleanup();
  }
});
