import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanForQQ,
  isAtSelf,
  segmentsToText,
  splitMessage,
  stripTriggerPrefix,
} from '../src/text.mjs';

test('segmentsToText flattens common OneBot segments', () => {
  const message = [
    { type: 'at', data: { qq: '999' } },
    { type: 'text', data: { text: ' 你好' } },
    { type: 'image', data: { file: 'a.png' } },
    { type: 'face', data: { id: '1' } },
    { type: 'reply', data: { id: '42' } },
  ];
  assert.equal(segmentsToText(message, { selfId: '999' }), '@你 你好[图片][表情][回复]');
});

test('segmentsToText handles CQ strings and escapes', () => {
  assert.equal(
    segmentsToText('[CQ:at,qq=999] 在吗 [CQ:image,file=x] &#91;test&#93;', { selfId: '999' }),
    '@你 在吗 [图片] [test]',
  );
});

test('isAtSelf only matches the configured account', () => {
  assert.equal(isAtSelf([{ type: 'at', data: { qq: 999 } }], '999'), true);
  assert.equal(isAtSelf([{ type: 'at', data: { qq: 1000 } }], '999'), false);
  assert.equal(isAtSelf('[CQ:at,qq=999] hi', '999'), true);
  assert.equal(isAtSelf([{ type: 'at', data: { qq: 'all' } }], '999'), false);
});

test('stripTriggerPrefix is case-insensitive and trims the result', () => {
  assert.deepEqual(stripTriggerPrefix('  /AI   你好 ', ['/ai ']), {
    matched: true,
    text: '你好',
  });
  assert.deepEqual(stripTriggerPrefix('普通消息', ['/ai ']), {
    matched: false,
    text: '普通消息',
  });
});

test('cleanForQQ removes Markdown markers but keeps content', () => {
  const input = '# 标题\n\n**加粗** 和 `代码`\n\n[链接](https://example.com)\n\n```js\nconsole.log(1)\n```';
  const output = cleanForQQ(input);
  assert.equal(
    output,
    '标题\n\n加粗 和 代码\n\n链接 (https://example.com)\n\nconsole.log(1)',
  );
});

test('splitMessage keeps every part within the limit', () => {
  const text = `${'第一段。'.repeat(30)}\n\n${'第二段。'.repeat(30)}`;
  const parts = splitMessage(text, 100);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Array.from(part).length <= 100, part.length);
  assert.equal(parts.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});

test('splitMessage does not split surrogate pairs', () => {
  const text = '🐟'.repeat(100);
  const parts = splitMessage(text, 30);
  for (const part of parts) {
    assert.ok(Array.from(part).length <= 30);
    assert.equal([...part].every((char) => char === '🐟'), true);
  }
});
