const CQ_AT = /\[CQ:at,qq=([^,\]]+)(?:,[^\]]*)?\]/g;
const CQ_FACE = /\[CQ:(?:face|mface),[^\]]*\]/g;
const CQ_IMAGE = /\[CQ:image,[^\]]*\]/g;
const CQ_RECORD = /\[CQ:record,[^\]]*\]/g;
const CQ_VIDEO = /\[CQ:video,[^\]]*\]/g;
const CQ_REPLY = /\[CQ:reply,[^\]]*\]/g;
const CQ_FILE = /\[CQ:file,[^\]]*\]/g;
const CQ_OTHER = /\[CQ:[^\]]+\]/g;

/**
 * Flatten a OneBot message (array segments, CQ string, or plain text) into a
 * compact text representation suitable for logs and model context.
 *
 * @param {unknown} message
 * @param {{ selfId?: string | number }} [options]
 */
export function segmentsToText(message, options = {}) {
  const selfId = options.selfId === undefined ? '' : String(options.selfId);
  if (typeof message === 'string') return cqToText(message, selfId);
  if (!Array.isArray(message)) return message == null ? '' : String(message);

  const parts = [];
  for (const segment of message) {
    if (!segment || typeof segment !== 'object') continue;
    const type = segment.type;
    const data = segment.data ?? {};
    switch (type) {
      case 'text':
        parts.push(String(data.text ?? ''));
        break;
      case 'at': {
        const qq = String(data.qq ?? '');
        if (qq === 'all') parts.push('@全体成员');
        else if (selfId && qq === selfId) parts.push('@你');
        else parts.push(`@${qq}`);
        break;
      }
      case 'face':
      case 'mface':
        parts.push('[表情]');
        break;
      case 'image':
        parts.push('[图片]');
        break;
      case 'record':
        parts.push('[语音]');
        break;
      case 'video':
        parts.push('[视频]');
        break;
      case 'file':
        parts.push(`[文件${data.name ? `: ${data.name}` : ''}]`);
        break;
      case 'reply':
        parts.push('[回复]');
        break;
      case 'forward':
        parts.push('[聊天记录]');
        break;
      case 'json':
      case 'xml':
        parts.push('[卡片]');
        break;
      case 'poke':
        parts.push('[戳一戳]');
        break;
      case 'dice':
        parts.push('[骰子]');
        break;
      case 'rps':
        parts.push('[猜拳]');
        break;
      case 'markdown':
        parts.push(String(data.content ?? '[Markdown]'));
        break;
      default:
        if (data.text) parts.push(String(data.text));
        break;
    }
  }
  return parts.join('').trim();
}

function cqToText(raw, selfId) {
  return String(raw)
    .replace(CQ_AT, (_match, qq) => (qq === 'all' ? '@全体成员' : selfId && String(qq) === selfId ? '@你' : `@${qq}`))
    .replace(CQ_FACE, '[表情]')
    .replace(CQ_IMAGE, '[图片]')
    .replace(CQ_RECORD, '[语音]')
    .replace(CQ_VIDEO, '[视频]')
    .replace(CQ_REPLY, '[回复]')
    .replace(CQ_FILE, '[文件]')
    .replace(CQ_OTHER, '')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&amp;/g, '&')
    .trim();
}

/** True when the message contains an @ segment for this bot. */
export function isAtSelf(message, selfId) {
  if (!selfId) return false;
  const target = String(selfId);
  if (typeof message === 'string') {
    return new RegExp(`\\[CQ:at,qq=${escapeRegExp(target)}(?:,[^\\]]*)?\\]`).test(message);
  }
  if (!Array.isArray(message)) return false;
  return message.some(
    (segment) =>
      segment &&
      segment.type === 'at' &&
      segment.data &&
      String(segment.data.qq) === target,
  );
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remove one configured trigger prefix.
 * @param {string} text
 * @param {string[]} prefixes
 * @returns {{ matched: boolean, text: string }}
 */
export function stripTriggerPrefix(text, prefixes) {
  const source = String(text ?? '').trim();
  for (const prefix of prefixes) {
    if (!prefix) continue;
    if (source.toLowerCase().startsWith(prefix.toLowerCase())) {
      return { matched: true, text: source.slice(prefix.length).trim() };
    }
  }
  return { matched: false, text: source };
}

/**
 * Convert Markdown-ish model output into readable QQ plain text. QQ does not
 * render Markdown, so markers must be removed rather than left visible.
 * @param {string} input
 */
export function cleanForQQ(input) {
  let text = String(input ?? '').replace(/\r\n/g, '\n');
  text = text.replace(/```[a-zA-Z0-9_+-]*\n?/g, '').replace(/```/g, '');
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  text = text.replace(/^\s{0,3}>\s?/gm, '');
  text = text.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, alt, url) => `[图片: ${alt || url}]`);
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
  text = text.replace(/__([^_\n]+)__/g, '$1');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  text = text.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, '$1$2');
  text = text.replace(/~~([^~\n]+)~~/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

/**
 * Split a long reply on paragraph/line boundaries when possible, so each QQ
 * message stays under `maxChars`.
 * @param {string} input
 * @param {number} maxChars
 * @returns {string[]}
 */
export function splitMessage(input, maxChars) {
  const text = String(input ?? '').trim();
  if (!text) return [];
  const limit = Math.max(20, maxChars);
  const chars = Array.from(text);
  if (chars.length <= limit) return [text];

  const parts = [];
  let rest = chars;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const windowText = window.join('');
    let marker = windowText.lastIndexOf('\n\n');
    if (marker < limit * 0.5) marker = windowText.lastIndexOf('\n');
    if (marker < limit * 0.5) marker = windowText.lastIndexOf('。');
    if (marker < limit * 0.5) marker = windowText.lastIndexOf(' ');
    // `lastIndexOf` returns a UTF-16 offset while `rest` is a character array.
    // Convert the boundary so an emoji is never split in half.
    const cut = marker >= limit * 0.3
      ? Array.from(windowText.slice(0, marker)).length
      : limit;
    const piece = rest.slice(0, cut).join('').trim();
    if (piece) parts.push(piece);
    rest = rest.slice(cut);
    while (rest.length && /\s/.test(rest[0])) rest = rest.slice(1);
  }
  const tail = rest.join('').trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Normalize a display name for one-line context. */
export function displayName(value, fallback = '未知用户') {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  return name ? truncatePlain(name, 40) : fallback;
}

function truncatePlain(value, max) {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
