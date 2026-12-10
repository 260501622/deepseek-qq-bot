import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OneBotClient, OneBotError } from '../src/onebot.mjs';

async function withServer(handler, run) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    requests.push({ request, body });
    await handler(request, response, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  try {
    await run({ baseUrl: `http://127.0.0.1:${address.port}`, requests });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function ok(response, data) {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
}

test('OneBotClient authenticates API calls and returns data', async () => {
  await withServer(
    (request, response) => {
      assert.equal(request.url, '/get_login_info?access_token=secret');
      assert.equal(request.headers.authorization, 'Bearer secret');
      ok(response, { user_id: 123456, nickname: 'bot' });
    },
    async ({ baseUrl }) => {
      const client = new OneBotClient({ baseUrl, token: 'secret' });
      const login = await client.call('get_login_info');
      assert.equal(login.user_id, 123456);
    },
  );
});

test('send builds a text segment and optional reply segment', async () => {
  await withServer(
    (_request, response, body) => {
      assert.deepEqual(body, {
        user_id: '10001',
        message: [
          { type: 'reply', data: { id: '88' } },
          { type: 'text', data: { text: '你好' } },
        ],
      });
      ok(response, { message_id: 99 });
    },
    async ({ baseUrl }) => {
      const client = new OneBotClient({ baseUrl, token: 'secret' });
      const id = await client.sendPrivate('10001', '你好', { quoteId: 88 });
      assert.equal(id, 99);
    },
  );
});

test('getHistory tolerates both common response shapes', async () => {
  let counter = 0;
  await withServer(
    (_request, response) => {
      counter += 1;
      ok(response, counter === 1 ? [{ message_id: 1 }] : { messages: [{ message_id: 2 }] });
    },
    async ({ baseUrl }) => {
      const client = new OneBotClient({ baseUrl });
      assert.deepEqual(await client.getHistory('private', '10001', 5), [{ message_id: 1 }]);
      assert.deepEqual(await client.getHistory('group', '20001', 5), [{ message_id: 2 }]);
    },
  );
});

test('a non-zero retcode becomes OneBotError', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'failed', retcode: 1400, wording: 'bad request' }));
    },
    async ({ baseUrl }) => {
      const client = new OneBotClient({ baseUrl });
      await assert.rejects(
        client.call('send_private_msg'),
        (error) => error instanceof OneBotError && error.retcode === 1400,
      );
    },
  );
});

test('an HTTP error becomes OneBotError', async () => {
  await withServer(
    (_request, response) => {
      response.writeHead(502, { 'content-type': 'text/plain' });
      response.end('bad gateway');
    },
    async ({ baseUrl }) => {
      const client = new OneBotClient({ baseUrl });
      await assert.rejects(
        client.call('get_login_info'),
        (error) => error instanceof OneBotError && error.status === 502,
      );
    },
  );
});

test('buildWsUrl adds the token as a query parameter', () => {
  const client = new OneBotClient({
    baseUrl: 'http://127.0.0.1:3000',
    wsUrl: 'ws://127.0.0.1:3000/ws',
    token: 'a b',
  });
  const url = new URL(client.buildWsUrl());
  assert.equal(url.searchParams.get('access_token'), 'a b');
  assert.equal(url.pathname, '/ws');

  const derived = new URL(
    new OneBotClient({ baseUrl: 'http://127.0.0.1:3000', token: 't' }).buildWsUrl(),
  );
  assert.equal(derived.protocol, 'ws:');
  assert.equal(derived.pathname, '/');
});
