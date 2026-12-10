import { createHash } from 'node:crypto';
import { createLogger, errorFields } from './logger.mjs';
import { publicConfig } from './config.mjs';
import { cleanForQQ, displayName, isAtSelf, segmentsToText, splitMessage, stripTriggerPrefix } from './text.mjs';
import { RateLimiter, Semaphore, sleep, truncate } from './util.mjs';

/**
 * The message engine. It is deliberately transport-agnostic: OneBot, DeepSeek,
 * and storage are injected, which keeps the core testable without a real QQ
 * account or network access.
 */
export class QqBot {
  constructor(options) {
    this.config = options.config;
    this.logger = options.logger ?? createLogger('silent');
    this.onebot = options.onebot;
    this.deepseek = options.deepseek;
    this.store = options.store;
    this.dryRun = Boolean(options.dryRun);
    this.now = options.now ?? Date.now;

    this.selfId = String(this.config.onebot.selfId || '');
    this.started = false;
    this.stopped = false;
    this.startedAt = null;
    this.semaphore = new Semaphore(this.config.reply.maxConcurrency);
    this.rateLimiter = new RateLimiter(this.config.reply.ratePerMinute, this.now);
    this.pending = new Map();
    this.bootstrapPromise = null;
    this.lastBootstrapAt = 0;
    this.abortController = new AbortController();
    this.fallbackAt = new Map();
    this.inFlight = 0;

    this.onMessageBound = (event) => {
      this.handleEvent(event, { source: 'ws' }).catch((error) => {
        this.logger.error('处理 QQ 消息异常', errorFields(error));
      });
    };
    this.onOpenBound = () => {
      if (this.config.reply.historyOnStart) void this.bootstrapHistory('open');
    };
    this.onCloseBound = (event) => {
      this.logger.warn('QQ 事件流断开，等待自动重连', { code: event?.code });
    };
  }

  async start() {
    if (this.started) return this.status();
    this.stopped = false;
    await this.store.init();
    this.store.state.stats.startedAt ??= this.now();
    this.startedAt = this.now();

    this.onebot.on('message', this.onMessageBound);
    this.onebot.on('open', this.onOpenBound);
    this.onebot.on('close', this.onCloseBound);

    try {
      const login = await this.onebot.start();
      this.selfId = String(login?.user_id ?? this.onebot.selfId ?? this.selfId ?? '');
      this.store.state.selfId = this.selfId;
      this.started = true;
      await this.store.saveState();
      this.logger.info('QQ 机器人已启动', {
        selfId: this.selfId || '(未知)',
        model: this.config.deepseek.model,
        privateMode: this.config.access.privateMode,
        groupMode: this.config.access.groupMode,
        autoReply: this.config.reply.enabled,
        dryRun: this.dryRun,
      });
      if (this.config.reply.historyOnStart) {
        void this.bootstrapHistory('start');
      }
      return this.status();
    } catch (error) {
      this.onebot.off('message', this.onMessageBound);
      this.onebot.off('open', this.onOpenBound);
      this.onebot.off('close', this.onCloseBound);
      this.started = false;
      throw error;
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.abortController.abort(new Error('bot stopped'));
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.items.length = 0;
      pending.timer = null;
    }
    this.pending.clear();
    this.onebot.off?.('message', this.onMessageBound);
    this.onebot.off?.('open', this.onOpenBound);
    this.onebot.off?.('close', this.onCloseBound);
    await this.bootstrapPromise?.catch(() => {});
    await this.onebot.stop?.();
    await this.store.close?.();
    this.started = false;
    this.logger.info('QQ 机器人已停止');
  }

  /**
   * Process one OneBot event or a history entry.
   * @param {object} raw
   * @param {{ source?: string, suppressReply?: boolean }} [options]
   */
  async handleEvent(raw, options = {}) {
    if (this.stopped) return false;
    const msg = this.normalize(raw, options);
    if (!msg) return false;
    if (this.selfId && msg.userId === this.selfId) return false;
    if (!this.isObserved(msg)) return false;
    if (!this.store.rememberMessage(msg.id)) return false;

    this.store.countReceived(msg.time);
    this.store.touchChat(msg.chatKey, { messageId: msg.id, at: msg.time, name: msg.nickname });

    const trigger = this.triggerInfo(msg);
    const contextText = trigger.trigger ? trigger.text : msg.text;
    this.absorb(msg, contextText);
    await this.store.recordInbox({
      t: msg.time,
      type: msg.type,
      chatId: msg.chatId,
      userId: msg.userId,
      nickname: msg.nickname,
      text: msg.text,
      messageId: msg.id,
      groupId: msg.groupId,
    });

    if (options.suppressReply || this.store.paused || !trigger.trigger) return true;
    if (!trigger.text) {
      this.logger.debug('触发消息没有文本，跳过回复', { chat: msg.chatKey });
      return true;
    }

    if (this.isOwner(msg.userId) && trigger.text.startsWith('/')) {
      const handled = await this.handleCommand(msg, trigger.text);
      if (handled) return true;
    }

    if (!this.config.reply.enabled) return true;
    this.scheduleReply(msg.chatKey, msg);
    return true;
  }

  normalize(raw, options = {}) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.post_type && raw.post_type !== 'message') return null;

    const type = raw.message_type ?? options.expectedType ?? (raw.group_id ? 'group' : 'private');
    if (type !== 'private' && type !== 'group') return null;

    const groupId = type === 'group' ? String(raw.group_id ?? options.expectedId ?? '') : '';
    const userId = String(raw.user_id ?? raw.sender?.user_id ?? '');
    if (!userId) return null;
    if (type === 'group' && !groupId) return null;

    const chatId = type === 'group' ? groupId : userId;
    const chatKey = `${type}:${chatId}`;
    const message = raw.message ?? raw.raw_message ?? '';
    let text = segmentsToText(message, { selfId: this.selfId }).trim();
    const atSelf = isAtSelf(message, this.selfId);
    if (atSelf) text = text.replace(/^@你\s*/, '').trim();

    const time = normalizeTime(raw.time, this.now());
    const id = String(raw.message_id ?? raw.message_seq ?? fallbackId(type, chatId, userId, time, text));
    const nickname = displayName(raw.sender?.card || raw.sender?.nickname, `QQ ${userId}`);

    return {
      id,
      type,
      chatId,
      chatKey,
      groupId,
      userId,
      nickname,
      text,
      atSelf,
      time,
      raw,
    };
  }

  isObserved(msg) {
    const { access } = this.config;
    if (msg.type === 'private') {
      if (access.privateMode === 'none') return false;
      if (access.privateMode === 'all') return true;
      return access.privateUserIds.includes(msg.userId);
    }
    if (access.groupMode === 'none') return false;
    if (access.groupMode === 'all') return true;
    return access.groupIds.includes(msg.groupId);
  }

  triggerInfo(msg) {
    if (msg.type === 'private') {
      return { trigger: true, text: msg.text, reason: 'private' };
    }
    const prefix = stripTriggerPrefix(msg.text, this.config.access.prefixes);
    let trigger = false;
    let reason = '';
    switch (this.config.access.groupTrigger) {
      case 'at':
        trigger = msg.atSelf;
        reason = 'at';
        break;
      case 'prefix':
        trigger = prefix.matched;
        reason = 'prefix';
        break;
      case 'at_or_prefix':
        trigger = msg.atSelf || prefix.matched;
        reason = msg.atSelf ? 'at' : prefix.matched ? 'prefix' : '';
        break;
      case 'all':
        trigger = true;
        reason = 'all';
        break;
      default:
        trigger = false;
    }
    return {
      trigger,
      text: prefix.matched ? prefix.text : msg.text,
      reason,
    };
  }

  absorb(msg, text) {
    const chat = this.store.getChat(msg.chatKey);
    const label = msg.nickname ? `${msg.nickname}: ` : '';
    this.store.appendContext(msg.chatKey, {
      role: 'user',
      content: `${label}${text}`,
      at: msg.time,
      messageId: msg.id,
      userId: msg.userId,
    });
    if (!chat.name) chat.name = msg.nickname;
  }

  scheduleReply(chatKey, msg) {
    let pending = this.pending.get(chatKey);
    if (!pending) {
      pending = { timer: null, items: [], processing: false };
      this.pending.set(chatKey, pending);
    }
    pending.items.push(msg);
    if (pending.timer) clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      pending.timer = null;
      this.drain(chatKey).catch((error) => {
        this.logger.error('回复队列异常', { chat: chatKey, ...errorFields(error) });
      });
    }, this.config.reply.debounceMs);
    pending.timer.unref?.();
  }

  async drain(chatKey) {
    const pending = this.pending.get(chatKey);
    if (!pending || pending.processing || pending.items.length === 0) return;
    pending.processing = true;
    const batch = pending.items.splice(0);
    try {
      const chat = this.store.getChat(chatKey);
      const lastReply = chat.lastReplyAt ?? 0;
      const wait = Math.max(0, lastReply + this.config.reply.cooldownMs - this.now());
      if (wait > 0) {
        pending.items.unshift(...batch);
        pending.timer = setTimeout(() => {
          pending.timer = null;
          void this.drain(chatKey);
        }, wait);
        pending.timer.unref?.();
        return;
      }
      if (!this.rateLimiter.take(chatKey)) {
        this.logger.warn('触发频率限制，跳过本次回复', {
          chat: chatKey,
          retryAfterMs: this.rateLimiter.retryAfter(chatKey),
        });
        return;
      }
      const release = await this.semaphore.acquire();
      this.inFlight += 1;
      try {
        await this.respond(chatKey, chat, batch);
      } finally {
        this.inFlight = Math.max(0, this.inFlight - 1);
        release();
      }
    } catch (error) {
      this.store.countError();
      this.logger.error('生成或发送回复失败', { chat: chatKey, ...errorFields(error) });
      await this.maybeSendErrorNotice(chatKey, batch.at(-1), error);
    } finally {
      pending.processing = false;
      if (pending.items.length > 0 && !pending.timer && !this.stopped) {
        pending.timer = setTimeout(() => {
          pending.timer = null;
          void this.drain(chatKey);
        }, 0);
        pending.timer.unref?.();
      }
    }
  }

  async respond(chatKey, chat, batch) {
    const last = batch.at(-1);
    const messages = this.buildModelMessages(chat, last);
    const started = this.now();
    const result = await this.deepseek.chat({
      messages,
      signal: this.abortController.signal,
    });
    if (this.stopped) return;

    const cleaned = cleanForQQ(result.text);
    if (!cleaned) throw new Error('模型返回了空内容');
    const parts = splitMessage(cleaned, this.config.reply.maxChars);
    if (parts.length === 0) throw new Error('模型返回内容无法拆分');

    for (let index = 0; index < parts.length; index += 1) {
      if (this.stopped) return;
      if (this.dryRun) {
        this.logger.info('[dry-run] 将发送回复', {
          chat: chatKey,
          part: `${index + 1}/${parts.length}`,
          chars: parts[index].length,
          preview: truncate(parts[index], 80),
        });
      } else {
        await this.onebot.send(
          { type: last.type, id: last.chatId },
          parts[index],
          {
            quoteId: index === 0 && this.config.reply.replyToQuote ? last.id : undefined,
          },
        );
      }
      if (index < parts.length - 1) await sleep(250, this.abortController.signal);
    }

    const at = this.now();
    this.store.appendContext(chatKey, { role: 'assistant', content: cleaned, at });
    this.store.markReplied(chatKey, at);
    this.logger.info('已发送回复', {
      chat: chatKey,
      parts: parts.length,
      chars: cleaned.length,
      elapsedMs: at - started,
      tokens: result.usage?.total_tokens,
    });
  }

  buildModelMessages(chat, last) {
    const kind = last.type === 'group' ? `群聊（群号 ${last.groupId}）` : `私聊（QQ ${last.chatId}）`;
    let system = this.config.bot.systemPrompt.replaceAll('{chatKind}', kind);
    if (!system.includes('当前会话')) {
      system += `\n当前会话：${kind}。`;
    }
    system += `\n当前时间：${formatTime(this.now(), this.config.bot.timezone)}。`;
    system += `\n最新一条消息来自：${last.nickname}（QQ ${last.userId}）。`;

    const context = trimContext(chat.context, this.config.reply);
    const messages = [{ role: 'system', content: system }];
    for (const entry of context) {
      if (entry.role !== 'user' && entry.role !== 'assistant') continue;
      messages.push({ role: entry.role, content: entry.content });
    }
    if (messages.length === 1 || messages.at(-1).role === 'assistant') {
      messages.push({ role: 'user', content: `${last.nickname}: ${last.text}` });
    }
    return messages;
  }

  isOwner(userId) {
    return this.config.access.ownerIds.includes(String(userId));
  }

  async handleCommand(msg, text) {
    const [rawCommand, ...args] = text.trim().split(/\s+/);
    const command = rawCommand.toLowerCase();
    switch (command) {
      case '/ping':
        await this.sendText(msg, 'pong');
        return true;
      case '/status':
        await this.sendText(msg, this.commandStatusText(msg));
        return true;
      case '/reset':
        this.store.resetContext(msg.chatKey);
        await this.sendText(msg, '当前会话上下文已清空。');
        return true;
      case '/pause':
        this.store.setPaused(true);
        await this.sendText(msg, '已暂停自动回复。发送 /resume 恢复。');
        return true;
      case '/resume':
        this.store.setPaused(false);
        await this.sendText(msg, '已恢复自动回复。');
        return true;
      case '/help':
        await this.sendText(
          msg,
          [
            '可用指令：',
            '/ping 测试连接',
            '/status 查看运行状态',
            '/reset 清空当前会话上下文',
            '/pause 暂停自动回复',
            '/resume 恢复自动回复',
            '/help 显示帮助',
          ].join('\n'),
        );
        return true;
      default:
        return false;
    }
  }

  commandStatusText(msg) {
    if (msg.type === 'group') {
      return `运行中，模型 ${this.config.deepseek.model}，自动回复${this.store.paused ? '已暂停' : '正常'}。`;
    }
    const stats = this.store.state.stats;
    return [
      `运行中：${this.onebot.connected ? '事件流已连接' : '事件流未连接'}`,
      `账号：${this.selfId || '未知'}`,
      `模型：${this.config.deepseek.model}`,
      `累计收到：${stats.received} 条，回复：${stats.replied} 条，错误：${stats.errors} 次`,
      `自动回复：${this.store.paused ? '已暂停' : '正常'}`,
    ].join('\n');
  }

  async sendText(msg, text, options = {}) {
    if (!text) return null;
    if (this.dryRun) {
      this.logger.info('[dry-run] 将发送文本', { chat: msg.chatKey, preview: truncate(text, 80) });
      return null;
    }
    const id = await this.onebot.send(
      { type: msg.type, id: msg.chatId },
      text,
      { quoteId: options.quoteId },
    );
    this.store.markReplied(msg.chatKey, this.now());
    return id;
  }

  async maybeSendErrorNotice(chatKey, last, error) {
    if (this.stopped || !this.config.reply.sendErrorNotice || !last) return;
    const previous = this.fallbackAt.get(chatKey) ?? 0;
    if (this.now() - previous < 5 * 60_000) return;
    this.fallbackAt.set(chatKey, this.now());
    this.logger.debug('发送错误提示', { chat: chatKey, error: error?.message });
    try {
      await this.sendText(last, '我这会儿有点卡住了，稍后再试一次好吗？');
    } catch (sendError) {
      this.logger.warn('发送错误提示失败', errorFields(sendError));
    }
  }

  async bootstrapHistory(reason = 'manual') {
    if (this.stopped || !this.config.reply.historyOnStart) return;
    if (this.bootstrapPromise) return this.bootstrapPromise;
    if (this.now() - this.lastBootstrapAt < 30_000) return;
    this.lastBootstrapAt = this.now();
    this.bootstrapPromise = this.doBootstrapHistory(reason)
      .catch((error) => {
        this.logger.warn('补读历史消息失败', errorFields(error));
      })
      .finally(() => {
        this.bootstrapPromise = null;
      });
    return this.bootstrapPromise;
  }

  async doBootstrapHistory(reason) {
    const targets = [];
    if (this.config.access.privateMode === 'allowlist') {
      for (const id of this.config.access.privateUserIds) targets.push({ type: 'private', id });
    }
    if (this.config.access.groupMode === 'allowlist') {
      for (const id of this.config.access.groupIds) targets.push({ type: 'group', id });
    }
    if (targets.length === 0) return;

    const now = this.now();
    let loaded = 0;
    for (const target of targets) {
      let history;
      try {
        history = await this.onebot.getHistory(target.type, target.id, this.config.reply.historyCount);
      } catch (error) {
        this.logger.debug('历史接口不可用，跳过该会话', {
          target: `${target.type}:${target.id}`,
          error: error.message,
        });
        continue;
      }
      const sorted = [...history].sort((a, b) => normalizeTime(a?.time, now) - normalizeTime(b?.time, now));
      for (const raw of sorted) {
        const enriched = {
          ...raw,
          message_type: raw?.message_type ?? target.type,
          ...(target.type === 'private'
            ? { user_id: raw?.user_id ?? target.id }
            : { group_id: raw?.group_id ?? target.id }),
        };
        const msg = this.normalize(enriched, { expectedType: target.type, expectedId: target.id });
        if (!msg || this.store.hasSeen(msg.id)) continue;
        const age = Math.max(0, now - msg.time);
        if (age > this.config.reply.historyMaxAgeMinutes * 60_000) continue;
        await this.handleEvent(enriched, {
          source: `history:${reason}`,
          suppressReply: age > this.config.reply.replyMaxAgeMinutes * 60_000,
        });
        loaded += 1;
      }
    }
    if (loaded > 0) this.logger.info('已补读历史消息', { count: loaded, reason });
  }

  /** Send a message manually, restricted to configured chats. */
  async sendManual(target, text) {
    const parsed = parseTarget(target);
    if (!this.isTargetAllowed(parsed)) {
      throw new Error(`目标 ${parsed.type}:${parsed.id} 不在允许列表中`);
    }
    return this.onebot.send(parsed, text);
  }

  isTargetAllowed(target) {
    if (target.type === 'private') {
      return (
        this.config.access.privateMode === 'all' ||
        (this.config.access.privateMode === 'allowlist' && this.config.access.privateUserIds.includes(target.id))
      );
    }
    return (
      this.config.access.groupMode === 'all' ||
      (this.config.access.groupMode === 'allowlist' && this.config.access.groupIds.includes(target.id))
    );
  }

  async readHistory(target, count = 20) {
    const parsed = parseTarget(target);
    if (!this.isTargetAllowed(parsed)) {
      throw new Error(`目标 ${parsed.type}:${parsed.id} 不在允许列表中`);
    }
    return this.onebot.getHistory(parsed.type, parsed.id, Math.max(1, Math.min(100, count)));
  }

  resetContext(target) {
    const parsed = parseTarget(target);
    this.store.resetContext(`${parsed.type}:${parsed.id}`);
  }

  async setPaused(paused) {
    this.store.setPaused(Boolean(paused));
    await this.store.flush();
    return this.store.paused;
  }

  inbox(query = {}) {
    return this.store.readInbox(query);
  }

  status() {
    return {
      ok: true,
      selfId: this.selfId,
      connected: Boolean(this.onebot.connected),
      paused: this.store.paused,
      dryRun: this.dryRun,
      uptimeMs: this.startedAt ? this.now() - this.startedAt : 0,
      queue: {
        chats: this.pending.size,
        inFlight: this.inFlight,
      },
      stats: this.store.state.stats,
      config: publicConfig(this.config),
    };
  }
}

function normalizeTime(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return fallback;
  return number > 1_000_000_000_000 ? Math.round(number) : Math.round(number * 1000);
}

function fallbackId(type, chatId, userId, time, text) {
  const hash = createHash('sha1').update(`${type}:${chatId}:${userId}:${time}:${text}`).digest('hex').slice(0, 16);
  return `local-${hash}`;
}

function formatTime(now, timeZone) {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date(now));
  } catch {
    return new Date(now).toISOString();
  }
}

function trimContext(context, replyConfig) {
  const maxMessages = replyConfig.contextMessages;
  const maxChars = replyConfig.contextChars;
  let entries = context.slice(-maxMessages);
  let total = entries.reduce((sum, entry) => sum + String(entry.content ?? '').length, 0);
  while (entries.length > 1 && total > maxChars) {
    total -= String(entries[0].content ?? '').length;
    entries = entries.slice(1);
  }
  if (entries.length === 1 && total > maxChars) {
    entries = [{ ...entries[0], content: truncate(entries[0].content, maxChars) }];
  }
  return entries;
}

/** Parse `private:123`, `group:456`, or `{ type, id }`. */
export function parseTarget(target) {
  if (typeof target === 'string') {
    const match = /^(private|group):(\d{4,20})$/.exec(target.trim());
    if (!match) throw new Error('目标格式应为 private:QQ号 或 group:群号');
    return { type: match[1], id: match[2] };
  }
  if (target && typeof target === 'object') {
    const type = target.type;
    const id = String(target.id ?? '');
    if ((type === 'private' || type === 'group') && /^\d{4,20}$/.test(id)) return { type, id };
  }
  throw new Error('目标格式应为 private:QQ号 或 group:群号');
}
