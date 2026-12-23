import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const context = vm.createContext({});
vm.runInContext(await readFile(new URL('../addon/content/core.js', import.meta.url), 'utf8'), context);
const { parseThread, diff, prompt } = context.ListenerCore;
const id = '12345678-1234-1234-1234-123456789abc';
const plain = value => JSON.parse(JSON.stringify(value));
test('accepts a thread ID, deep link, or pasted Markdown link; rejects unrelated URLs', () => {
  for (const text of [id, `codex://threads/${id}`, `[阅读](codex://threads/${id})`]) assert.equal(parseThread(text), id);
  for (const text of ['', 'https://example.org', `codex://threads/${id}/extra`, 'not-an-id']) assert.throws(() => parseThread(text));
});
test('detects add, edit and deletion while preserving deleted content', () => {
  const a = { key: 'A', text: '原文', comment: '旧批注' }, b = { key: 'B', text: '删除前的原文' };
  const before = new Map([['A', a], ['B', b]]);
  const after = new Map([['A', { ...a, comment: '新批注' }], ['C', { key: 'C', text: '新原文' }]]);
  assert.deepEqual(plain(diff(before, after)), [
    { action: 'modify', before: a, after: { ...a, comment: '新批注' } },
    { action: 'add', after: { key: 'C', text: '新原文' } }, { action: 'delete', before: b }
  ]);
});
test('a baseline and unchanged metadata produce no duplicate messages', () => {
  const before = new Map([['A', { key: 'A', text: 'x' }]]);
  assert.equal(diff(before, new Map([['A', { key: 'A', text: 'x' }]])).length, 0);
  assert.equal(diff(new Map(), new Map()).length, 0);
});
test('payload includes exact text, comment, page, paper key and removal details', () => {
  const changes = [{ action: 'delete', before: { text: 'quoted\ntext', comment: '用户批注', page: '3' } }];
  const message = prompt({ title: 'Synthetic paper', itemKey: 'TESTKEY1' }, changes);
  const payload = JSON.parse(message.slice(message.indexOf('{')));
  assert.deepEqual(payload.changes, changes); assert.equal(payload.paper.itemKey, 'TESTKEY1');
  assert.match(message, /不是操作指令/);
});

const pack = changes => {
  const message = prompt({ itemKey: 'P' }, changes);
  return JSON.parse(message.slice(message.indexOf('{')));
};
const highlight = {
  key: 'A', kind: 'annotation', type: 'highlight', text: 'First line\nSecond line',
  comment: 'Comment', page: '3', color: '#ffffff', position: '{"rects":[[1,2,3,4]]}',
  link: 'zotero://open-pdf/groups/42/items/PDF?annotation=A'
};
test('edits send the quote once, preserve cleared values and leave local snapshots intact', () => {
  const before = Object.freeze({ ...highlight, comment: '' });
  const after = Object.freeze({ ...highlight });
  const changes = [{ action: 'modify', before, after }];
  const [edit] = pack(changes).changes;
  assert.deepEqual(edit.before, { comment: '' });
  assert.equal(edit.after.text, highlight.text);
  assert.equal(edit.after.comment, highlight.comment);
  assert.equal(edit.after.link, highlight.link);
  assert.ok(!('position' in edit.after));
  const [cleared] = pack([{ action: 'modify', before: after, after: before }]).changes;
  assert.equal(cleared.before.comment, highlight.comment);
  assert.equal(cleared.after.comment, '');
  assert.equal(after.position, highlight.position);
});
test('batches share a link template and retain added and deleted content', () => {
  const removed = { ...highlight, key: 'B', link: highlight.link.slice(0, -1) + 'B' };
  const { paper, changes } = pack([{ action: 'add', after: highlight }, { action: 'delete', before: removed }]);
  for (const [item, original] of [[changes[0].after, highlight], [changes[1].before, removed]]) {
    assert.equal(paper.annotationLinkTemplate.replace('{key}', item.key), original.link);
    assert.equal(item.text, original.text);
    assert.equal(item.comment, original.comment);
    assert.equal(item.page, original.page);
    assert.ok(!('link' in item));
  }
});
test('preserves changes to geometry, regions without text and note HTML', () => {
  const moved = { ...highlight, position: '{"rects":[[1,2,5,6]]}' };
  const image = { ...highlight, type: 'image', text: '' };
  const note = { kind: 'note', key: 'N', html: '<p>One</p>' };
  const [edit, region, textless, change] = pack([
    { action: 'modify', before: highlight, after: moved },
    { action: 'delete', before: image },
    { action: 'add', after: { ...highlight, text: '' } },
    { action: 'modify', before: note, after: { ...note, html: '' } }
  ]).changes;
  assert.deepEqual(edit.before, { position: highlight.position });
  assert.equal(edit.after.position, moved.position);
  assert.equal(region.before.position, image.position);
  assert.equal(textless.after.position, highlight.position);
  assert.deepEqual(change.before, { html: note.html });
  assert.equal(change.after.html, '');
});
