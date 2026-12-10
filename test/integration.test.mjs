import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Store } from '../src/store.mjs';
import { OneBotClient } from '../src/onebot.mjs';
import { DeepSeekClient } from '../src/deepseek.mjs';
import { QqBot } from '../src/bot.mjs';
import { createLogger } from '../src/logger.mjs';
import { createTestConfig, waitFor } from './helpers.mjs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const silent = createLogger('silent');

test('end-to-end: WebSocket event -> DeepSeek -> OneBot send', async () => {
  const deepseekCalls = [];
  const deepseekServer = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    deepseekCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ message: { content: '这是集成测试回复。' } }],
        usage: { total_tokens: 10 },
      }),
    );
  });
  deepseekServer.listen(0, '127.0.0.1');
  await once(deepseekServer, 'listening');
  const deepseekPort = deepseekServer.address().port;

  const sent = [];
  let wsSocket;
  const onebotServer = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/get_login_info') {
      json(response, { user_id: 999999, nickname: '测试机器人' });
      return;
    }
    if (url.pathname === '/send_private_msg') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      sent.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      json(response, { message_id: 12345 });
      return;
    }
    if (url.pathname === '/get_friend_msg_history') {
      json(response, { messages: [] });
      return;
    }
    json(response, { retcode: 1404, wording: 'not found' }, 404);
  });
  onebotServer.on('upgrade', (request, socket) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.searchParams.get('access_token') !== 'integration-token') {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return;
    }
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}${GUID}`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    wsSocket = socket;
    socket.on('error', () => {});
    setTimeout(() => {
      sendFrame(socket, {
        post_type: 'message',
        message_type: 'private',
        message_id: 7001,
        user_id: 10001,
        time: Math.floor(Date.now() / 1000),
        sender: { nickname: '主人' },
        message: [{ type: 'text', data: { text: '集成测试' } }],
      });
    }, 80);
    socket.on('data', (chunk) => {
      const opcode = chunk[0] & 0x0f;
      if (opcode === 8) socket.end();
    });
  });
  onebotServer.listen(0, '127.0.0.1');
  await once(onebotServer, 'listening');
  const onebotPort = onebotServer.address().port;

  const loaded = await createTestConfig({
    onebot: { baseUrl: `http://127.0.0.1:${onebotPort}`, token: 'integration-token', selfId: '999999' },
    deepseek: { baseUrl: `http://127.0.0.1:${deepseekPort}`, apiKey: 'sk-test' },
    reply: { historyOnStart: false, debounceMs: 0, cooldownMs: 0 },
  });
  const onebot = new OneBotClient({
    ...loaded.config.onebot,
    logger: silent,
  });
  const deepseek = new DeepSeekClient({
    ...loaded.config.deepseek,
    logger: silent,
  });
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

  try {
    await bot.start();
    await waitFor(() => sent.length === 1, { timeoutMs: 5000 });
    assert.equal(sent[0].user_id, '10001');
    assert.equal(sent[0].message[0].data.text, '这是集成测试回复。');
    assert.equal(deepseekCalls.length, 1);
    assert.match(deepseekCalls[0].messages.at(-1).content, /集成测试/);
    assert.equal(store.getChat('private:10001').context.at(-1).role, 'assistant');
  } finally {
    await bot.stop();
    wsSocket?.destroy();
    deepseekServer.closeAllConnections?.();
    onebotServer.closeAllConnections?.();
    await new Promise((resolve) => deepseekServer.close(resolve));
    await new Promise((resolve) => onebotServer.close(resolve));
    await loaded.cleanup();
  }
});

function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ status: status < 400 ? 'ok' : 'failed', retcode: status < 400 ? 0 : payload.retcode, data: payload }));
}

function sendFrame(socket, payload) {
  const data = Buffer.from(JSON.stringify(payload));
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x81, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  socket.write(Buffer.concat([header, data]));
}
