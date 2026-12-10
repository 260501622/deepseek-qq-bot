/**
 * Resolve after `ms`, or reject early when `signal` aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function sleep(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** A counting semaphore with a small queue. */
export class Semaphore {
  /** @param {number} limit */
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    /** @type {Array<() => void>} */
    this.queue = [];
  }

  /** @returns {Promise<() => void>} */
  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return () => this.release();
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active += 1;
    return () => this.release();
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  get pending() {
    return this.queue.length;
  }
}

/** Sliding-window rate limiter keyed by chat. */
export class RateLimiter {
  /**
   * @param {number} limitPerMinute
   * @param {() => number} [now]
   */
  constructor(limitPerMinute, now = Date.now) {
    this.limit = Math.max(1, limitPerMinute);
    this.now = now;
    /** @type {Map<string, number[]>} */
    this.hits = new Map();
  }

  /**
   * Consume one token if available.
   * @param {string} key
   * @returns {boolean}
   */
  take(key) {
    const now = this.now();
    const cutoff = now - 60_000;
    const hits = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (hits.length >= this.limit) {
      this.hits.set(key, hits);
      return false;
    }
    hits.push(now);
    this.hits.set(key, hits);
    return true;
  }

  /** Milliseconds until a token is available. */
  retryAfter(key) {
    const hits = this.hits.get(key) ?? [];
    if (hits.length < this.limit) return 0;
    return Math.max(0, hits[0] + 60_000 - this.now());
  }
}

/** Keep a string under a character budget without splitting surrogate pairs. */
export function truncate(value, maxChars) {
  const chars = Array.from(String(value));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

/** ISO timestamp for logs and persisted records. */
export function isoNow(now = Date.now()) {
  return new Date(now).toISOString();
}

/** Return a copy of a URL with credentials/tokens redacted. */
export function redactUrl(raw) {
  try {
    const url = new URL(raw);
    for (const key of ['access_token', 'token', 'key', 'api_key']) {
      if (url.searchParams.has(key)) url.searchParams.set(key, '***');
    }
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return String(raw);
  }
}
