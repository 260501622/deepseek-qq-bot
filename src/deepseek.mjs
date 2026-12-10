import { createLogger, errorFields } from './logger.mjs';
import { sleep } from './util.mjs';

export class DeepSeekError extends Error {
  constructor(message, { status, code, retryable = false } = {}) {
    super(message);
    this.name = 'DeepSeekError';
    this.status = status;
    this.code = code ?? 'DEEPSEEK_ERROR';
    this.retryable = retryable;
  }
}

/**
 * DeepSeek's OpenAI-compatible chat-completions client. No SDK dependency, so
 * the bot runs on a clean Node.js install.
 */
export class DeepSeekClient {
  constructor(options) {
    this.baseUrl = String(options.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
    this.apiKey = options.apiKey ?? '';
    this.model = options.model ?? 'deepseek-chat';
    this.temperature = options.temperature ?? 1;
    this.maxTokens = options.maxTokens ?? 1024;
    this.timeoutMs = options.timeoutMs ?? 90_000;
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger ?? createLogger('silent');
    this.lastUsage = null;
  }

  /**
   * @param {{ messages: Array<{role: string, content: string}>, signal?: AbortSignal, maxTokens?: number }} request
   * @returns {Promise<{ text: string, usage: object|null, model: string }>}
   */
  async chat(request) {
    if (!this.apiKey) throw new DeepSeekError('DeepSeek API Key 未配置', { code: 'NO_API_KEY' });
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new DeepSeekError('messages 不能为空', { code: 'BAD_REQUEST' });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new DeepSeekError('当前运行环境没有 fetch', { code: 'NO_FETCH' });
    }

    const url = new URL('chat/completions', `${this.baseUrl}/`);
    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      try {
        const result = await this.requestOnce(url, request);
        return result;
      } catch (error) {
        lastError = error;
        const retryable = error instanceof DeepSeekError ? error.retryable : false;
        if (!retryable || attempt >= this.maxRetries) break;
        const delay = retryDelay(error, attempt);
        this.logger.warn('DeepSeek 请求失败，准备重试', {
          ...errorFields(error),
          attempt: attempt + 1,
          delayMs: delay,
        });
        await sleep(delay, request.signal);
      }
    }
    throw lastError;
  }

  async requestOnce(url, request) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    const onAbort = () => controller.abort(request.signal?.reason);
    if (request.signal?.aborted) onAbort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });

    let response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          messages: request.messages,
          temperature: this.temperature,
          max_tokens: request.maxTokens ?? this.maxTokens,
          stream: false,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = controller.signal.aborted && !request.signal?.aborted;
      throw new DeepSeekError(
        timedOut ? `DeepSeek 请求超时（${this.timeoutMs}ms）` : `DeepSeek 网络错误：${error.message}`,
        { code: timedOut ? 'TIMEOUT' : 'NETWORK', retryable: true },
      );
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }

    const bodyText = await response.text();
    let payload = null;
    try {
      payload = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      // Keep the raw text for a useful error below.
    }

    if (!response.ok) {
      const message = payload?.error?.message ?? bodyText.slice(0, 300) ?? response.statusText;
      const retryable = response.status === 429 || response.status >= 500;
      const error = new DeepSeekError(`DeepSeek HTTP ${response.status}：${message}`, {
        status: response.status,
        code: `HTTP_${response.status}`,
        retryable,
      });
      error.retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      throw error;
    }

    if (!payload) {
      throw new DeepSeekError('DeepSeek 返回了空响应', { code: 'BAD_RESPONSE', retryable: true });
    }
    const choice = payload.choices?.[0];
    const content = normalizeContent(choice?.message?.content);
    if (!content) {
      throw new DeepSeekError('DeepSeek 返回内容为空', { code: 'EMPTY_CHOICE', retryable: false });
    }
    this.lastUsage = payload.usage ?? null;
    return {
      text: content,
      usage: payload.usage ?? null,
      model: payload.model ?? this.model,
    };
  }

  /** Cheap authenticated connectivity check; does not consume generation tokens. */
  async health(signal) {
    if (!this.apiKey) return { ok: false, error: 'no api key' };
    const url = new URL('models', `${this.baseUrl}/`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('timeout')), 15_000);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await this.fetchImpl(url, {
        headers: { authorization: `Bearer ${this.apiKey}` },
        signal: controller.signal,
      });
      return { ok: response.ok, status: response.status };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function normalizeContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .join('')
      .trim();
  }
  return '';
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(30_000, seconds * 1000));
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.min(30_000, date - Date.now()));
  return 0;
}

function retryDelay(error, attempt) {
  if (error?.retryAfterMs > 0) return error.retryAfterMs;
  const base = Math.min(8000, 500 * 2 ** attempt);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}
