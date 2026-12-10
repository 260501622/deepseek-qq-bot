import { EventEmitter } from 'node:events';
import { createLogger, errorFields } from './logger.mjs';
import { redactUrl, sleep } from './util.mjs';

export class OneBotError extends Error {
  constructor(message, { action, retcode, status, code } = {}) {
    super(message);
    this.name = 'OneBotError';
    this.action = action;
    this.retcode = retcode;
    this.status = status;
    this.code = code ?? 'ONEBOT_ERROR';
  }
}

/**
 * Minimal OneBot 11 client: HTTP API calls plus a forward WebSocket event
 * stream. Works with NapCat / LLOneBot and other OneBot 11 implementations.
 */
export class OneBotClient extends EventEmitter {
  constructor(options) {
    super();
    this.baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
    this.wsUrl = options.wsUrl || '';
    this.token = options.token || '';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.WebSocketImpl = options.WebSocketImpl ?? globalThis.WebSocket;
    this.logger = options.logger ?? createLogger('silent');
    this.reconnectMinMs = options.reconnectMinMs ?? 1000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 180_000;

    this.ws = null;
    this.connected = false;
    this.started = false;
    this.stopped = false;
    this.selfId = '';
    this.login = null;
    this.lastEventAt = 0;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.watchdogTimer = null;
    this.openWaiters = new Set();
  }

  async start() {
    if (this.started) return this.login;
    if (typeof this.fetchImpl !== 'function') throw new OneBotError('当前运行环境没有 fetch');
    this.stopped = false;
    this.login = await this.call('get_login_info');
    this.selfId = String(this.login?.user_id ?? this.selfId ?? '');
    this.started = true;
    this.lastEventAt = Date.now();
    this.emit('login', this.login);
    this.connect();
    return this.login;
  }

  /** Resolve when the event WebSocket is open, or reject after `timeoutMs`. */
  waitForOpen(timeoutMs = 5000) {
    if (this.connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer;
      const done = (value) => {
        clearTimeout(timer);
        this.openWaiters.delete(done);
        resolve(value);
      };
      timer = setTimeout(() => done(false), timeoutMs);
      this.openWaiters.add(done);
    });
  }

  connect() {
    if (this.stopped) return;
    if (typeof this.WebSocketImpl !== 'function') {
      this.logger.error('当前 Node.js 没有 WebSocket；请使用 Node.js 22 或更高版本');
      return;
    }
    if (this.ws) return;

    const url = this.buildWsUrl();
    this.logger.debug('连接 OneBot WebSocket', { url: redactUrl(url) });
    let ws;
    try {
      ws = new this.WebSocketImpl(url);
    } catch (error) {
      this.logger.warn('创建 WebSocket 失败', errorFields(error));
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this.reconnectAttempt = 0;
      this.lastEventAt = Date.now();
      this.startWatchdog();
      this.logger.info('OneBot WebSocket 已连接');
      this.emit('open');
      for (const done of this.openWaiters) done(true);
      this.openWaiters.clear();
    });

    ws.addEventListener('message', (event) => {
      this.lastEventAt = Date.now();
      this.handleRaw(event.data);
    });

    ws.addEventListener('error', () => {
      // The close event carries the actionable state; avoid noisy stack traces.
      this.logger.debug('OneBot WebSocket 错误');
    });

    ws.addEventListener('close', (event) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.ws = null;
      this.stopWatchdog();
      if (wasConnected) {
        this.logger.warn('OneBot WebSocket 已断开', { code: event.code, reason: event.reason || undefined });
        this.emit('close', { code: event.code, reason: event.reason });
      }
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  handleRaw(raw) {
    let event;
    try {
      const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      event = JSON.parse(text);
    } catch {
      this.logger.debug('忽略无法解析的 WebSocket 消息');
      return;
    }
    if (!event || typeof event !== 'object') return;

    if (event.post_type === 'message') {
      this.emit('message', event);
      return;
    }
    if (event.post_type === 'message_sent') {
      this.emit('message-sent', event);
      return;
    }
    if (event.post_type === 'meta_event') {
      if (event.meta_event_type === 'lifecycle') {
        this.logger.debug('OneBot 生命周期事件', { subType: event.sub_type });
      }
      this.emit('meta', event);
      return;
    }
    if (event.post_type === 'notice') {
      this.emit('notice', event);
      return;
    }
    if (event.post_type === 'request') {
      this.emit('request', event);
    }
  }

  buildWsUrl() {
    const base = this.wsUrl || `${this.baseUrl.replace(/^http/i, 'ws')}/`;
    const url = new URL(base);
    if (this.token && !url.searchParams.has('access_token')) {
      url.searchParams.set('access_token', this.token);
    }
    return url.toString();
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectMinMs * 2 ** Math.min(this.reconnectAttempt, 5),
    );
    const jittered = Math.round(delay * (0.75 + Math.random() * 0.5));
    this.reconnectAttempt += 1;
    this.logger.debug('安排 OneBot 重连', { delayMs: jittered, attempt: this.reconnectAttempt });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, jittered);
  }

  startWatchdog() {
    this.stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (!this.connected) return;
      if (Date.now() - this.lastEventAt <= this.heartbeatTimeoutMs) return;
      this.logger.warn('OneBot 长时间没有心跳，主动重连', {
        silentMs: Date.now() - this.lastEventAt,
      });
      try {
        this.ws?.close(4000, 'heartbeat timeout');
      } catch {
        // The close event handles reconnect.
      }
    }, 30_000);
    this.watchdogTimer.unref?.();
  }

  stopWatchdog() {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = null;
  }

  async stop() {
    this.stopped = true;
    this.started = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopWatchdog();
    for (const done of this.openWaiters) done(false);
    this.openWaiters.clear();
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    if (ws) {
      try {
        ws.close(1000, 'shutdown');
      } catch {
        // Best effort.
      }
      await sleep(200);
    }
    this.removeAllListeners();
  }

  /**
   * Call one OneBot HTTP API action.
   * @param {string} action
   * @param {Record<string, unknown>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async call(action, params = {}, options = {}) {
    if (!this.baseUrl) throw new OneBotError('onebot.baseUrl 未配置', { action, code: 'CONFIG' });
    const url = new URL(`${this.baseUrl}/${action}`);
    if (this.token) url.searchParams.set('access_token', this.token);

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    const onAbort = () => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    let response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify(params),
        signal: controller.signal,
      });
    } catch (error) {
      const timeout = controller.signal.aborted && !options.signal?.aborted;
      throw new OneBotError(
        timeout ? `OneBot API ${action} 超时` : `OneBot API ${action} 请求失败：${error.message}`,
        { action, code: timeout ? 'TIMEOUT' : 'NETWORK' },
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new OneBotError(`OneBot API ${action} 返回了非 JSON 内容`, {
        action,
        status: response.status,
        code: 'BAD_RESPONSE',
      });
    }

    if (!response.ok) {
      throw new OneBotError(
        `OneBot API ${action} HTTP ${response.status}${payload?.wording ? `：${payload.wording}` : ''}`,
        { action, status: response.status, retcode: payload?.retcode, code: 'HTTP' },
      );
    }
    if (payload?.status === 'failed' || (payload?.retcode !== undefined && payload.retcode !== 0)) {
      throw new OneBotError(
        `OneBot API ${action} 失败（retcode=${payload?.retcode ?? '?'}）${payload?.wording ? `：${payload.wording}` : ''}`,
        { action, retcode: payload?.retcode, status: payload?.status, code: 'RETCODE' },
      );
    }
    return payload?.data ?? payload;
  }

  async sendPrivate(userId, text, options = {}) {
    return this.send({ type: 'private', id: userId }, text, options);
  }

  async sendGroup(groupId, text, options = {}) {
    return this.send({ type: 'group', id: groupId }, text, options);
  }

  /**
   * Send text, optionally quoting a message.
   * @param {{ type: 'private'|'group', id: string|number }} target
   * @param {string} text
   * @param {{ quoteId?: string|number, timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async send(target, text, options = {}) {
    if (!text) return null;
    const message = [];
    if (options.quoteId) {
      message.push({ type: 'reply', data: { id: String(options.quoteId) } });
    }
    message.push({ type: 'text', data: { text } });
    const group = target.type === 'group';
    const data = await this.call(
      group ? 'send_group_msg' : 'send_private_msg',
      {
        [group ? 'group_id' : 'user_id']: String(target.id),
        message,
      },
      { timeoutMs: options.timeoutMs, signal: options.signal },
    );
    return data?.message_id ?? null;
  }

  /** @param {'private'|'group'} type @param {string|number} id @param {number} count */
  async getHistory(type, id, count = 20) {
    const group = type === 'group';
    const data = await this.call(group ? 'get_group_msg_history' : 'get_friend_msg_history', {
      [group ? 'group_id' : 'user_id']: String(id),
      count,
    });
    const messages = data?.messages ?? data;
    return Array.isArray(messages) ? messages : [];
  }

  async getMsg(messageId) {
    return this.call('get_msg', { message_id: String(messageId) });
  }

  async getFriendList() {
    const data = await this.call('get_friend_list');
    return Array.isArray(data) ? data : [];
  }

  async getGroupList() {
    const data = await this.call('get_group_list');
    return Array.isArray(data) ? data : [];
  }

  async getStatus() {
    return this.call('get_status');
  }
}
