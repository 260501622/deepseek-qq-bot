import {
  appendFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createLogger, errorFields } from './logger.mjs';
import { redactUrl } from './util.mjs';

const STATE_VERSION = 1;
const MAX_CONTEXT_ENTRIES = 60;
const MAX_SEEN = 3000;

/**
 * Durable, dependency-free storage:
 *  - state.json: cursors, per-chat context, counters
 *  - inbox.jsonl: append-only recent message log, rotated by size
 *
 * Nothing here stores tokens, API keys, or config secrets.
 */
export class Store {
  constructor(options) {
    this.dir = options.dir;
    this.logger = options.logger ?? createLogger('silent');
    this.maxInboxBytes = Math.max(1, options.inboxMaxMb ?? 20) * 1024 * 1024;
    this.memoryItems = Math.max(20, options.inboxMemoryItems ?? 500);
    this.statePath = join(this.dir, 'state.json');
    this.inboxPath = join(this.dir, 'inbox.jsonl');
    this.state = defaultState();
    this.inbox = [];
    this.inboxBytes = 0;
    this.saveTimer = null;
    this.saveChain = Promise.resolve();
    this.closed = false;
  }

  async init() {
    await mkdir(this.dir, { recursive: true });
    await this.loadState();
    await this.loadInboxTail();
  }

  async loadState() {
    try {
      const text = await readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object') throw new Error('state is not an object');
      this.state = {
        ...defaultState(),
        ...parsed,
        version: STATE_VERSION,
        chats: parsed.chats && typeof parsed.chats === 'object' ? parsed.chats : {},
        seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
        stats: { ...defaultState().stats, ...(parsed.stats ?? {}) },
      };
      this.pruneSeen();
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.state = defaultState();
        return;
      }
      this.logger.warn('读取 state.json 失败，已备份并重建', errorFields(error));
      try {
        await rename(this.statePath, `${this.statePath}.corrupt-${Date.now()}`);
      } catch {
        // If backup fails, continue with an empty state.
      }
      this.state = defaultState();
    }
  }

  async loadInboxTail() {
    try {
      const info = await stat(this.inboxPath);
      this.inboxBytes = info.size;
      if (info.size === 0) return;
      const maxRead = 4 * 1024 * 1024;
      const handle = await readFile(this.inboxPath, { encoding: 'utf8' });
      const text = handle.length > maxRead ? handle.slice(-maxRead) : handle;
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (handle.length > maxRead && lines.length > 0) lines.shift();
      const records = [];
      for (const line of lines.slice(-this.memoryItems)) {
        try {
          records.push(JSON.parse(line));
        } catch {
          // Ignore a partial trailing line after a crash.
        }
      }
      this.inbox = records;
    } catch (error) {
      if (error.code !== 'ENOENT') this.logger.warn('读取 inbox.jsonl 失败', errorFields(error));
    }
  }

  defaultChat(type, id) {
    return {
      type,
      id: String(id),
      name: '',
      context: [],
      lastMessageId: null,
      lastAt: null,
      lastReplyAt: null,
      createdAt: Date.now(),
    };
  }

  getChat(key) {
    if (!this.state.chats[key]) {
      const [type, ...rest] = String(key).split(':');
      this.state.chats[key] = this.defaultChat(type || 'private', rest.join(':'));
    }
    const chat = this.state.chats[key];
    if (!Array.isArray(chat.context)) chat.context = [];
    return chat;
  }

  resetContext(key) {
    const chat = this.getChat(key);
    chat.context = [];
    this.scheduleSave();
  }

  /**
   * @param {string} key
   * @param {{ role: 'user'|'assistant', content: string, at?: number, messageId?: string, userId?: string }} entry
   */
  appendContext(key, entry) {
    const chat = this.getChat(key);
    chat.context.push({
      role: entry.role,
      content: String(entry.content ?? '').slice(0, 4000),
      at: entry.at ?? Date.now(),
      ...(entry.messageId ? { messageId: String(entry.messageId) } : {}),
      ...(entry.userId ? { userId: String(entry.userId) } : {}),
    });
    if (chat.context.length > MAX_CONTEXT_ENTRIES) {
      chat.context = chat.context.slice(-MAX_CONTEXT_ENTRIES);
    }
    this.scheduleSave();
  }

  /**
   * Return true when the message is new, false when already processed.
   * The seen map is bounded so state.json cannot grow without limit.
   */
  rememberMessage(messageId) {
    const id = String(messageId);
    if (this.state.seen[id]) return false;
    this.state.seen[id] = Date.now();
    if (Object.keys(this.state.seen).length > MAX_SEEN) this.pruneSeen();
    return true;
  }

  hasSeen(messageId) {
    return Boolean(this.state.seen[String(messageId)]);
  }

  pruneSeen() {
    const entries = Object.entries(this.state.seen);
    if (entries.length <= MAX_SEEN) return;
    entries.sort((a, b) => a[1] - b[1]);
    const remove = entries.slice(0, entries.length - MAX_SEEN + 500);
    for (const [id] of remove) delete this.state.seen[id];
  }

  touchChat(key, { messageId, at, name } = {}) {
    const chat = this.getChat(key);
    if (messageId) chat.lastMessageId = String(messageId);
    if (at) chat.lastAt = at;
    if (name) chat.name = String(name).slice(0, 80);
    this.scheduleSave();
  }

  markReplied(key, at = Date.now()) {
    const chat = this.getChat(key);
    chat.lastReplyAt = at;
    this.state.stats.replied += 1;
    this.state.stats.lastReplyAt = at;
    this.scheduleSave();
  }

  countReceived(at = Date.now()) {
    this.state.stats.received += 1;
    this.state.stats.lastMessageAt = at;
  }

  countError() {
    this.state.stats.errors += 1;
    this.scheduleSave();
  }

  setPaused(paused) {
    this.state.paused = Boolean(paused);
    this.scheduleSave();
  }

  get paused() {
    return Boolean(this.state.paused);
  }

  /**
   * Append one observed message to the in-memory ring and JSONL file.
   * @param {{ t: number, type: string, chatId: string, userId: string, nickname: string, text: string, messageId: string, groupId?: string }} record
   */
  async recordInbox(record) {
    const safe = {
      t: record.t,
      type: record.type,
      chatId: String(record.chatId),
      userId: String(record.userId ?? ''),
      nickname: String(record.nickname ?? '').slice(0, 80),
      text: String(record.text ?? '').slice(0, 4000),
      messageId: String(record.messageId ?? ''),
      ...(record.groupId ? { groupId: String(record.groupId) } : {}),
    };
    this.inbox.push(safe);
    if (this.inbox.length > this.memoryItems) {
      this.inbox = this.inbox.slice(-this.memoryItems);
    }
    try {
      await this.rotateIfNeeded(safe);
    } catch (error) {
      this.logger.debug('写入 inbox 失败', errorFields(error));
    }
  }

  async rotateIfNeeded(record) {
    const line = `${JSON.stringify(record)}\n`;
    if (this.inboxBytes + Buffer.byteLength(line) > this.maxInboxBytes) {
      await this.rotateInbox();
    }
    await appendFile(this.inboxPath, line, 'utf8');
    this.inboxBytes += Buffer.byteLength(line);
  }

  async rotateInbox() {
    await rm(`${this.inboxPath}.3`, { force: true }).catch(() => {});
    for (const [source, target] of [
      [`${this.inboxPath}.2`, `${this.inboxPath}.3`],
      [`${this.inboxPath}.1`, `${this.inboxPath}.2`],
      [this.inboxPath, `${this.inboxPath}.1`],
    ]) {
      try {
        await rename(source, target);
      } catch (error) {
        if (error.code !== 'ENOENT') this.logger.debug('轮转 inbox 失败', errorFields(error));
      }
    }
    this.inboxBytes = 0;
  }

  /**
   * @param {{ limit?: number, since?: number, chatId?: string, type?: string }} [query]
   */
  readInbox(query = {}) {
    const limit = Math.max(1, Math.min(500, query.limit ?? 50));
    const since = Number(query.since ?? 0);
    const filtered = this.inbox.filter((record) => {
      if (since && record.t < since) return false;
      if (query.chatId && record.chatId !== String(query.chatId)) return false;
      if (query.type && record.type !== query.type) return false;
      return true;
    });
    return filtered.slice(-limit);
  }

  scheduleSave() {
    if (this.closed || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveState().catch((error) => this.logger.warn('保存 state 失败', errorFields(error)));
    }, 400);
    this.saveTimer.unref?.();
  }

  async saveState() {
    if (this.closed) return;
    const snapshot = JSON.stringify(
      {
        ...this.state,
        version: STATE_VERSION,
        selfId: this.state.selfId ? String(this.state.selfId) : '',
        savedAt: Date.now(),
      },
      null,
      2,
    );
    this.saveChain = this.saveChain
      .catch(() => {
        // A previous failed write must not poison every later save.
      })
      .then(async () => {
        if (this.closed) return;
        await writeAtomic(this.statePath, snapshot);
      });
    return this.saveChain;
  }

  async flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.saveState();
    await this.saveChain;
  }

  async close() {
    await this.flush();
    this.closed = true;
  }
}

function defaultState() {
  return {
    version: STATE_VERSION,
    selfId: '',
    paused: false,
    chats: {},
    seen: {},
    stats: {
      received: 0,
      replied: 0,
      errors: 0,
      startedAt: Date.now(),
      lastMessageAt: null,
      lastReplyAt: null,
    },
  };
}

async function writeAtomic(file, text) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text, 'utf8');
  try {
    await rename(tmp, file);
  } catch (error) {
    // Windows can refuse to replace an existing file; fall back to remove+rename.
    if (error.code !== 'EPERM' && error.code !== 'EEXIST') throw error;
    await rm(file, { force: true });
    await rename(tmp, file);
  }
}

/** Utility for logs without leaking the token embedded in a WebSocket URL. */
export function safeStorePath(path) {
  return redactUrl(path);
}
