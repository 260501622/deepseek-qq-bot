import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DeepSeekClient, DeepSeekError } from '../src/deepseek.mjs';

async function withServer(handler, run) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    requests.push({ request, body });
    await handler(request, response, body, requests.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await run({ baseUrl, requests, server });
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

function json(response, status, payload, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(payload));
}

test('DeepSeekClient sends the expected request and parses the answer', async () => {
  await withServer(
    (request, response) => {
      assert.equal(request.url, '/chat/completions');
      assert.equal(request.headers.authorization, 'Bearer sk-test');
      json(response, 200, {
        model: 'deepseek-chat',
        choices: [{ message: { content: '  你好  ' } }],
        usage: { total_tokens: 42 },
      });
    },
    async ({ baseUrl }) => {
      const client = new DeepSeekClient({
        baseUrl,
        apiKey: 'sk-test',
        model: 'deepseek-chat',
        temperature: 0.7,
        maxTokens: 200,
      });
      const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(result.text, '你好');
      assert.equal(result.usage.total_tokens, 42);
    },
  );
});

test('DeepSeekClient retries 429 and then succeeds', async () => {
  await withServer(
    (_request, response, _body, count) => {
      if (count === 1) {
        json(response, 429, { error: { message: 'rate limited' } }, { 'retry-after': '0' });
      } else {
        json(response, 200, { choices: [{ message: { content: 'ok' } }] });
      }
    },
    async ({ baseUrl }) => {
      const client = new DeepSeekClient({
        baseUrl,
        apiKey: 'sk-test',
        maxRetries: 1,
      });
      const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(result.text, 'ok');
    },
  );
});

test('DeepSeekClient rejects a non-retryable 401 without another request', async () => {
  await withServer(
    (_request, response) => json(response, 401, { error: { message: 'bad key' } }),
    async ({ baseUrl, requests }) => {
      const client = new DeepSeekClient({ baseUrl, apiKey: 'bad', maxRetries: 3 });
      await assert.rejects(
        client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (error) => error instanceof DeepSeekError && error.status === 401 && !error.retryable,
      );
      assert.equal(requests.length, 1);
    },
  );
});

test('DeepSeekClient reports a timeout', async () => {
  await withServer(
    async (_request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      json(response, 200, { choices: [{ message: { content: 'late' } }] });
    },
    async ({ baseUrl }) => {
      const client = new DeepSeekClient({
        baseUrl,
        apiKey: 'sk-test',
        timeoutMs: 30,
        maxRetries: 0,
      });
      await assert.rejects(
        client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (error) => error instanceof DeepSeekError && error.code === 'TIMEOUT',
      );
    },
  );
});

test('DeepSeekClient rejects an empty choice', async () => {
  await withServer(
    (_request, response) => json(response, 200, { choices: [{ message: { content: '' } }] }),
    async ({ baseUrl }) => {
      const client = new DeepSeekClient({ baseUrl, apiKey: 'sk-test', maxRetries: 0 });
      await assert.rejects(
        client.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (error) => error instanceof DeepSeekError && error.code === 'EMPTY_CHOICE',
      );
    },
  );
});
