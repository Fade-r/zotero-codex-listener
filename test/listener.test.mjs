import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const core = await readFile(new URL('../addon/content/core.js', import.meta.url), 'utf8');
const listener = await readFile(new URL('../addon/content/listener.js', import.meta.url), 'utf8');
const bridge = await readFile(new URL('../addon/content/bridge.mjs', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

function createDoc() {
  const events = new Map(), elements = [];
  const doc = {
    events,
    getElementById: id => id === 'appearance' ? { parentNode: { insertBefore() {} } } : null,
    documentElement: { clientWidth: 800 },
    addEventListener: (type, fn) => events.set(type, fn),
    removeEventListener: type => events.delete(type),
    querySelector: selector => elements.find(e => e.isConnected && e.className?.split(' ').includes(selector.slice(1))) || null,
    createElement: () => {
      const attrs = new Map();
      const element = { isConnected: true, children: [], style: {}, ownerDocument: doc,
        setAttribute: (key, value) => attrs.set(key, value), getAttribute: key => attrs.get(key),
        append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } },
        contains(child) { return child === this || this.children.some(c => c.contains(child)); },
        closest(selector) { return this.className?.split(' ').includes(selector.slice(1)) ? this : this.parentElement?.closest(selector); },
        getBoundingClientRect: () => ({ left: 760, bottom: 40 }), focus() {},
        remove() { this.isConnected = false; for (const child of this.children) child.remove(); }
      };
      elements.push(element); return element;
    }
  };
  doc.body = { append() {} };
  return doc;
}

// Exercise the actual listener with Zotero events, a delayed subprocess and a fake clock.
async function fixture(t, { delayedStart = false, delayedSend = false, group = false, environment = { Path: 'D:\\Apps\\nodejs' }, nodeMissing = false, files = new Map() } = {}) {
  const timers = new Map(), requests = [], processes = [];
  let timerID = 0, observer, handler, annotations = [], failSend = false, registrations = 0;
  const launch = deferred();
  const saved = new Map();
  const alerts = [], searches = [], commands = [], confirmations = [];
  let confirmResult = false, note = null;
  let promptValue = null;
  const launches = [];
  const doc = createDoc();
  const paper = { key: 'PAPER', libraryID: 1, isRegularItem: () => true, getNotes: () => note ? [2] : [], getField: () => 'Synthetic paper' };
  const attachment = { key: 'PDF', libraryID: 1, parentItem: paper, getAnnotations: () => annotations };
  const other = { ...attachment, key: 'OTHER', getAnnotations: () => [] };
  const IOUtils = {
    makeDirectory: async () => {},
    exists: async name => files.has(name),
    readJSON: async name => JSON.parse(files.get(name)),
    async writeJSON(name, data, { tmpPath }) {
      assert.equal(tmpPath, name + '.tmp');
      files.set(name, JSON.stringify(data));
    }
  };
  const reader = { itemID: 1 }, readers = [reader];
  const Subprocess = {
    getEnvironment: () => environment,
    pathSearch: async (name, env) => {
      searches.push({ name, environment: env });
      if (nodeMissing || !env.PATH) throw new Error('Executable not found: ' + name);
      return env.PATH + '\\' + name;
    },
    async call(options) {
      commands.push(options.command);
      launches.push([...options.arguments]);
      if (delayedStart) await launch.promise;
      let read;
      const process = {
        killed: false,
        stdout: { readString: () => new Promise(resolve => { read = resolve; }) },
        stderr: { readString: async () => '' },
        async kill() { this.killed = true; read?.(''); },
        reply(input, error) { read(JSON.stringify({ id: input.id, ...(error ? { error } : { result: { connected: true, sent: true } }) }) + '\n'); },
        stdin: { async write(line) {
          const input = JSON.parse(line); requests.push(input);
          if (input.action === 'status' || !delayedSend) queueMicrotask(() => process.reply(input, input.action === 'send' && failSend ? 'synthetic failure' : null));
        } }
      };
      processes.push(process); return process;
    }
  };
  const context = vm.createContext({
    Zotero: {
      Prefs: { get: name => saved.get(name) || (name.endsWith('targets') ? '{"1/PDF":"12345678-1234-1234-1234-123456789abc"}' : ''), set: (name, value) => saved.set(name, value) },
      getMainWindow: () => ({ IOUtils, PathUtils: { profileDir: 'profile', join: (...parts) => parts.join('/') } }),
      Items: { get: id => id === 2 ? note : id === 3 ? other : attachment }, Libraries: { get: () => group ? { libraryType: 'group', groupID: 42 } : { libraryType: 'user' } },
      Reader: { _readers: readers, registerEventListener: (_, fn) => { handler = fn; }, unregisterEventListener() {} },
      Notifier: { registerObserver: obj => { observer = obj; return ++registrations; }, unregisterObserver() {} },
      File: { getContentsAsync: async channel => {
        assert.equal(typeof channel, 'object', 'XPI resources must use a channel, not HTTP URL parsing');
        assert.equal(channel.loadUsingSystemPrincipal, true);
        assert.equal(channel.uri, 'jar:file:///plugin.xpi!/content/bridge.mjs');
        return bridge;
      } }, logError() {}
    },
    Services: { prompt: { BUTTON_TITLE_IS_STRING: 127, BUTTON_POS_0: 1, BUTTON_POS_1: 256,
      confirmEx(_win, title, message, _flags, yes, no) { confirmations.push({ title, message, yes, no }); return confirmResult ? 0 : 1; },
      alert(_win, title, message) { alerts.push({ title, message }); }, prompt(_win, _title, _message, input) { if (promptValue === null) return false; input.value = promptValue; return true; } } },
    rootURI: 'jar:file:///plugin.xpi!/',
    ChromeUtils: { importESModule: name => name.includes('NetUtil') ? { NetUtil: { newChannel: options => options } } : name.includes('Subprocess') ? { Subprocess } : {
      setTimeout: (fn, ms) => { timers.set(++timerID, { fn, ms }); return timerID; }, clearTimeout: id => timers.delete(id)
    } }
  });
  vm.runInContext(core, context); vm.runInContext(listener, context);
  await context.Listener.startup(); handler({ reader, doc, append() {} });
  reader._iframeWindow = { document: doc };
  t.after(() => context.Listener.shutdown());
  return {
    button: doc.querySelector('.codex-listener-button'), arrow: doc.querySelector('.codex-listener-settings'), doc, events: doc.events, saved,
    open(itemID = 3) {
      const doc = createDoc(), reader = { itemID, _iframeWindow: { document: doc } };
      readers.push(reader);
      handler({ reader, doc, append() {} });
      return { button: doc.querySelector('.codex-listener-button'), arrow: doc.querySelector('.codex-listener-settings'), doc };
    },
    closeFirst() { readers.shift(); observer.notify('close', 'tab'); },
    select() { observer.notify('select', 'tab'); },
    files, IOUtils, launches, get registrations() { return registrations; },
    shutdown: () => context.Listener.shutdown(), requests, processes, launch, readers, alerts, searches, commands, timers, confirmations,
    set confirmResult(value) { confirmResult = value; },
    set note(value) { note = value === null ? null : { key: 'NOTE', libraryID: 1, getNote: () => value }; },
    set promptValue(value) { promptValue = value; },
    set annotations(value) { annotations = value; }, set failSend(value) { failSend = value; },
    event: () => observer.notify('modify', 'item'), close: () => { readers.length = 0; observer.notify('close', 'tab'); },
    async run(ms) { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); } await tick(); },
    sends: () => requests.filter(r => r.action === 'send')
  };
}
const annotation = comment => ({ key: 'ANN', libraryID: 1, annotationType: 'highlight', annotationText: 'Synthetic quote', annotationComment: comment, annotationPageLabel: '2' });
const payload = request => JSON.parse(request.prompt.slice(request.prompt.indexOf('{')));

test('another PDF cannot take over a listener or drop pending edits, even via stale clicks', async t => {
  const f = await fixture(t), b = f.open();
  f.saved.set('extensions.zotero-codex-listener.targets', JSON.stringify({
    '1/PDF': '12345678-1234-1234-1234-123456789abc', '1/OTHER': '87654321-1234-1234-1234-123456789abc'
  }));
  await f.button.onclick();
  f.annotations = [annotation('pending')]; f.event();
  await b.button.onclick();
  assert.equal(f.processes[0].killed, false);
  assert.equal(f.processes.length, 1);
  assert.equal(f.button.textContent, '● 监听中');
  assert.equal(b.button.disabled, true);
  assert.match(b.button.textContent, /已占用/);
  f.confirmResult = true; await f.button.onclick();
  assert.equal(f.confirmations.length, 1);
  assert.equal(f.sends()[0].threadId, '12345678-1234-1234-1234-123456789abc');
  assert.equal(b.button.disabled, false);
  await b.button.onclick();
  assert.equal(f.button.disabled, true);
  await b.button.onclick(); await f.button.onclick();
  assert.equal(f.button.textContent, '● 监听中');
});

test('a second PDF opened while connecting unlocks after cancellation and close', async t => {
  const f = await fixture(t, { delayedStart: true });
  const starting = f.button.onclick(); await tick();
  const b = f.open();
  assert.equal(b.button.disabled, true);
  await f.button.onclick();
  assert.equal(b.button.disabled, false);
  f.launch.resolve(); await starting;
  await f.button.onclick();
  assert.equal(b.button.disabled, true);
  f.closeFirst(); await f.run(0);
  assert.equal(b.button.disabled, false);
  assert.equal(b.button.textContent, '○ 监听');
});

test('settings on another PDF cannot stop the active connection', async t => {
  const f = await fixture(t), b = f.open();
  b.arrow.onclick(click(b.arrow));
  const oldMenu = b.doc.querySelector('.codex-listener-menu');
  await f.button.onclick();
  f.promptValue = 'invalid';
  oldMenu.children[0].onclick(click(oldMenu.children[0]));
  b.arrow.onclick(click(b.arrow));
  assert.equal(b.doc.querySelector('.codex-listener-menu'), null);
  assert.equal(f.processes[0].killed, false);
  assert.equal(f.alerts.length, 0);
  assert.equal(b.arrow.disabled, true);
  await f.button.onclick();
  assert.equal(b.arrow.disabled, false);
});

test('switching back restores a detached toolbar and the original PDF can restart', async t => {
  const f = await fixture(t), b = f.open();
  await f.button.onclick();
  const otherControl = b.doc.querySelector('.codex-listener-control');
  otherControl.isConnected = false;
  await f.button.onclick();
  otherControl.isConnected = true;
  f.select(); await f.run(0);
  assert.equal(b.button.disabled, false);
  await f.button.onclick();
  const old = f.doc.querySelector('.codex-listener-control');
  old.remove(); f.select(); await f.run(0);
  const replacement = f.doc.querySelector('.codex-listener-button');
  assert.equal(replacement.textContent, '● 监听中');
  assert.equal(b.button.disabled, true);
  await replacement.onclick(); await replacement.onclick();
  assert.equal(replacement.textContent, '● 监听中');
  assert.equal(f.processes.length, 3);
});

test('timeout and failed delivery unlock other PDFs without leaving the owner stuck', async t => {
  const f = await fixture(t), b = f.open();
  setIdle(f, '1'); await f.button.onclick();
  await f.run(60000);
  assert.equal(b.button.disabled, false);
  await f.button.onclick(); f.failSend = true;
  f.annotations = [annotation('pending')]; f.event(); await f.run(1500);
  assert.equal(b.button.disabled, false);
  assert.equal(b.arrow.disabled, false);
  assert.equal(f.alerts.length, 1);
  await f.button.onclick();
  assert.equal(f.button.textContent, '● 监听中');
  assert.equal(b.button.disabled, true);
});

test('baseline is silent; changes and deleted text are delivered once', async t => {
  const f = await fixture(t); f.annotations = [annotation('old')];
  await f.button.onclick(); await f.run(1500); assert.equal(f.sends().length, 0);
  f.annotations = [annotation('new')]; f.event(); await f.run(1500);
  assert.equal(payload(f.sends()[0]).changes[0].after.comment, 'new');
  f.annotations = []; f.event(); await f.run(1500);
  assert.equal(payload(f.sends()[1]).changes[0].before.text, 'Synthetic quote');
  await f.run(1500); assert.equal(f.sends().length, 2);
  await f.button.onclick(); f.event(); await f.run(1500);
  assert.equal(f.processes[0].killed, true); assert.equal(f.sends().length, 2);
});
test('edits made during delivery are sent in the next batch', async t => {
  const f = await fixture(t, { delayedSend: true }); await f.button.onclick();
  f.annotations = [annotation('first')]; f.event(); await f.run(1500);
  f.annotations = [annotation('second')]; f.event(); await f.run(1500);
  assert.equal(f.sends().length, 1);
  f.processes[0].reply(f.sends()[0]); await tick(); await f.run(1500);
  assert.equal(payload(f.sends()[1]).changes[0].after.comment, 'second');
});
test('stopping during subprocess startup kills the late process', async t => {
  const f = await fixture(t, { delayedStart: true }); const starting = f.button.onclick();
  await tick(); await f.button.onclick(); f.launch.resolve(); await starting;
  assert.equal(f.processes[0].killed, true); assert.equal(f.requests.length, 0);
  assert.equal(f.button.textContent, '○ 监听');
  assert.equal(f.alerts.length, 0);
});
test('delivery failure stops listening without retrying', async t => {
  const f = await fixture(t); await f.button.onclick(); f.failSend = true;
  f.annotations = [annotation('new')]; f.event(); await f.run(1500); await f.run(1500);
  assert.equal(f.sends().length, 1); assert.equal(f.processes[0].killed, true);
  assert.equal(f.button.textContent, '● 已停止');
  assert.equal(f.alerts.length, 1); assert.equal(f.alerts[0].message, 'synthetic failure');
});
test('Windows Path casing resolves node.exe without modifying the process environment', async t => {
  for (const name of ['Path', 'PATH', 'path']) {
    const environment = { [name]: 'D:\\Apps\\nodejs' };
    const f = await fixture(t, { environment });
    await f.button.onclick();
    assert.equal(f.commands[0], 'D:\\Apps\\nodejs\\node.exe');
    assert.deepEqual(Object.keys(environment), [name]);
    assert.equal(f.alerts.length, 0);
  }
});
test('missing Node shows one actionable alert and stays stopped without retrying', async t => {
  const f = await fixture(t, { nodeMissing: true });
  await f.button.onclick(); await f.run(10000); await f.run(1500);
  assert.equal(f.processes.length, 0); assert.equal(f.searches.length, 1);
  assert.equal(f.button.textContent, '● 已停止');
  assert.equal(f.alerts.length, 1); assert.match(f.alerts[0].message, /Node.js 路径/);
});
test('an explicit Node path takes priority over automatic lookup', async t => {
  const f = await fixture(t, { nodeMissing: true });
  f.saved.set('extensions.zotero-codex-listener.node', 'E:\\Custom Node\\node.exe');
  await f.button.onclick();
  assert.equal(f.commands[0], 'E:\\Custom Node\\node.exe');
  assert.equal(f.searches.length, 0); assert.equal(f.alerts.length, 0);
});
test('closing the reader stops the helper', async t => {
  const f = await fixture(t); await f.button.onclick(); f.close(); await f.run(0);
  assert.equal(f.processes[0].killed, true); assert.equal(f.button.textContent, '○ 监听');
});
test('group annotations use a group PDF link', async t => {
  const f = await fixture(t, { group: true }); await f.button.onclick();
  f.annotations = [annotation('new')]; f.event(); await f.run(1500);
  assert.equal(payload(f.sends()[0]).changes[0].after.link, 'zotero://open-pdf/groups/42/items/PDF?annotation=ANN');
});

const click = target => ({ currentTarget: target, target, preventDefault() {}, stopPropagation() {} });
function catchUp(f) {
  f.arrow.onclick(click(f.arrow));
  const option = f.doc.querySelector('.codex-listener-menu').children.find(e => e.textContent === '一键补发');
  return option.onclick(click(option));
}

test('start, reconnect and catch-up run the packaged bridge without a temporary script', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 2; i++) {
    await f.button.onclick();
    assert.equal(f.button.textContent, '● 监听中');
    await f.button.onclick();
  }
  f.annotations = [annotation('private annotation')];
  await catchUp(f);
  assert.equal(f.sends().length, 1);
  assert.equal(f.launches.length, 3);
  for (const args of f.launches) {
    assert.deepEqual(args, ['--input-type=module', '--eval', bridge, '--', '--stdio']);
  }
  // An unknown action exercises real Node stdio without contacting Codex.
  const result = execFileSync(process.execPath, f.launches[0], {
    input: '{"id":42,"action":"probe"}\n', encoding: 'utf8', timeout: 5000,
    env: { ...process.env, TMP: 'missing-temp', TEMP: 'missing-temp', TMPDIR: 'missing-temp' }
  });
  assert.deepEqual(JSON.parse(result), { id: 42, error: '未知操作' });
});

test('one-shot catch-up works offline from the listener and persists only the latest successful state', async t => {
  const f = await fixture(t);
  f.annotations = [annotation('first')]; f.note = '<p>first</p>';
  await catchUp(f);
  assert.equal(f.files.size, 1);
  assert.equal(f.button.getAttribute('aria-pressed'), 'false');
  assert.equal(f.processes[0].killed, true);
  assert.equal(f.registrations, 1);
  assert.deepEqual(payload(f.sends()[0]).changes.map(c => c.action), ['add', 'add']);
  f.annotations = [annotation('next')]; f.note = null; f.event();
  await f.run(1500);
  assert.equal(f.sends().length, 1);
  const g = await fixture(t, { files: f.files });
  g.annotations = [annotation('next')];
  await catchUp(g);
  const [edit, removal] = payload(g.sends()[0]).changes;
  assert.equal(edit.action, 'modify'); assert.equal(edit.before.comment, 'first');
  assert.equal(edit.after.comment, 'next');
  assert.equal(removal.action, 'delete'); assert.equal(removal.before.html, '<p>first</p>');
  assert.equal(g.files.size, 1);
  assert.ok(![...g.files.values()][0].includes('first'));
  await catchUp(g);
  assert.equal(g.sends().length, 1);
  assert.equal(g.processes.length, 1);
  assert.equal(g.button.textContent, '无待补发');
  await g.run(2200); assert.equal(g.button.textContent, '○ 监听');
});

test('ordinary listening does not mark older unsent annotations delivered, including after restart', async t => {
  const f = await fixture(t);
  f.annotations = [annotation('offline')];
  await f.button.onclick();
  assert.equal(f.files.size, 0);
  f.note = '<p>live only</p>'; f.event(); await f.run(1500);
  assert.equal(f.files.size, 1);
  assert.equal(payload(f.sends()[0]).changes.length, 1);
  await f.button.onclick();
  const g = await fixture(t, { files: f.files });
  g.note = '<p>live only</p>'; g.annotations = [annotation('offline')];
  await catchUp(g);
  assert.deepEqual(payload(g.sends()[0]).changes.map(c => c.after.comment), ['offline']);
  g.annotations = [];
  await catchUp(g);
  assert.equal(payload(g.sends()[1]).changes[0].before.comment, 'offline');
});

test('catch-up during listening merges pending edits, never starts another observer or shifts fixed timers', async t => {
  for (const fixed of [false, true]) {
    const f = await fixture(t);
    if (fixed) toggleTiming(f);
    f.annotations = [annotation('offline')]; await f.button.onclick();
    f.note = '<p>pending</p>'; f.event();
    const timer = pendingSendTimer(f, 1500);
    await catchUp(f);
    assert.equal(payload(f.sends()[0]).changes.length, 2);
    assert.equal(f.button.getAttribute('aria-pressed'), 'true');
    assert.equal(f.processes.length, 1); assert.equal(f.registrations, 1);
    assert.equal(pendingSendTimer(f, 1500), timer);
    await f.run(1500); assert.equal(f.sends().length, 1);
    f.annotations = [annotation('live')]; f.event(); await f.run(1500);
    assert.equal(payload(f.sends()[1]).changes[0].before.comment, 'offline');
    await catchUp(f); assert.equal(f.sends().length, 2);
  }
});

test('catch-up honors deferrals, an offline revert and the target conversation', async t => {
  const f = await fixture(t);
  f.annotations = [annotation('a')]; await catchUp(f);
  await f.button.onclick(); f.annotations = [annotation('b')]; f.event();
  f.confirmResult = false; await f.button.onclick();
  await catchUp(f);
  assert.equal(payload(f.sends()[1]).changes[0].after.comment, 'b');
  f.annotations = [annotation('a')]; await f.button.onclick();
  f.annotations = [annotation('b')]; f.event(); await catchUp(f); await f.run(1500);
  assert.equal(f.sends().length, 2);
  await f.button.onclick();
  const name = 'extensions.zotero-codex-listener.targets';
  f.saved.set(name, '{"1/PDF":"87654321-1234-1234-1234-123456789abc"}');
  await catchUp(f);
  assert.equal(payload(f.sends()[2]).changes[0].action, 'add');
  assert.equal(f.files.size, 2);
  f.saved.delete(name); await catchUp(f);
  assert.equal(f.sends().length, 3);
});

test('failed catch-up stays pending and double clicks cannot send twice', async t => {
  const f = await fixture(t, { delayedSend: true });
  f.annotations = [annotation('retry')];
  const first = catchUp(f); await tick();
  await catchUp(f); assert.equal(f.sends().length, 1);
  f.processes[0].reply(f.sends()[0], 'failure'); await first;
  assert.equal(f.files.size, 0); assert.equal(f.alerts.length, 1);
  const retry = catchUp(f); await tick();
  assert.equal(f.sends().length, 2);
  f.processes[1].reply(f.sends()[1]); await retry;
  assert.equal(f.files.size, 1);
  await catchUp(f); assert.equal(f.sends().length, 2);
});

test('a partial large batch is resumed at the first unacknowledged change', async t => {
  const f = await fixture(t, { delayedSend: true });
  f.annotations = [annotation('a'.repeat(105000)), { ...annotation('b'.repeat(105000)), key: 'NEXT' }];
  const first = catchUp(f); await tick();
  f.processes[0].reply(f.sends()[0]); await tick();
  f.processes[0].reply(f.sends()[1], 'failure'); await first;
  const retry = catchUp(f); await tick();
  assert.deepEqual(payload(f.sends()[2]).changes.map(c => c.after.key), ['NEXT']);
  f.processes[1].reply(f.sends()[2]); await retry;
  await catchUp(f); assert.equal(f.sends().length, 3);
});

test('unreadable history does not cause a silent full resend; save failure reports possible duplicates', async t => {
  const f = await fixture(t);
  f.annotations = [annotation('once')]; await catchUp(f);
  const path = [...f.files.keys()][0];
  f.files.set(path, 'broken');
  await catchUp(f); assert.equal(f.sends().length, 1); assert.equal(f.alerts.length, 1);
  f.files.clear();
  f.IOUtils.writeJSON = async () => { throw new Error('disk full'); };
  await catchUp(f);
  assert.match(f.alerts[1].message, /已投递.*可能重复/);
});

function setDelay(f, value) {
  f.promptValue = value;
  f.arrow.onclick(click(f.arrow));
  const option = f.doc.querySelector('.codex-listener-menu').children.find(e => e.textContent === '发送间隔…');
  option.onclick(click(option));
}
function toggleTiming(f) {
  f.arrow.onclick(click(f.arrow));
  const option = f.doc.querySelector('.codex-listener-menu').children.find(e => e.textContent.startsWith('计时方式：'));
  option.onclick(click(option));
}
const pendingSendTimer = (f, ms) => [...f.timers].find(([, timer]) => timer.ms === ms)?.[0];
function setIdle(f, value) {
  f.promptValue = value; f.arrow.onclick(click(f.arrow));
  const option = f.doc.querySelector('.codex-listener-menu').children.find(e => e.textContent === '无改动超时…');
  option.onclick(click(option));
}
test('idle timeout stops both timing modes and discards unsent changes without prompting', async t => {
  for (const fixed of [false, true]) {
    const f = await fixture(t); if (fixed) toggleTiming(f);
    setIdle(f, '1'); await f.button.onclick();
    f.annotations = [annotation('pending')]; f.event();
    await f.run(60000); await f.run(1500); await f.run(10000);
    assert.equal(f.processes[0].killed, true); assert.equal(f.sends().length, 0);
    assert.equal(f.button.textContent, '○ 超时停止');
    assert.equal(f.confirmations.length, 0); assert.equal(f.alerts.length, 0);
    assert.equal(f.timers.size, 0);
    await f.button.onclick(); assert.ok(pendingSendTimer(f, 60000));
  }
});
test('only changes to watched annotations or notes reset idle timeout, including changes reverted later', async t => {
  const f = await fixture(t); setIdle(f, '1'); await f.button.onclick();
  let timer = pendingSendTimer(f, 60000); f.event();
  assert.equal(pendingSendTimer(f, 60000), timer);
  for (const comment of ['edit', 'revised']) {
    f.annotations = [annotation(comment)]; f.event();
    assert.equal(f.timers.has(timer), false); timer = pendingSendTimer(f, 60000);
  }
  f.annotations = []; f.event();
  assert.equal(f.timers.has(timer), false); timer = pendingSendTimer(f, 60000);
  for (const value of ['note', 'revised note', null]) {
    f.note = value; f.event();
    assert.equal(f.timers.has(timer), false); timer = pendingSendTimer(f, 60000);
  }
  await f.run(1500); assert.equal(f.sends().length, 0);
  assert.equal(pendingSendTimer(f, 60000), timer);
});
test('idle timeout defaults off and can be disabled; invalid or cancelled settings leave it unchanged', async t => {
  const f = await fixture(t); await f.button.onclick();
  assert.equal(pendingSendTimer(f, 60000), undefined);
  setIdle(f, '1'); const timer = pendingSendTimer(f, 60000);
  setIdle(f, null);
  for (const value of ['', '-1', 'abc', 'Infinity', '1441']) setIdle(f, value);
  assert.equal(pendingSendTimer(f, 60000), timer);
  assert.equal(f.alerts.length, 5);
  setIdle(f, '0'); assert.equal(f.timers.has(timer), false);
  assert.equal(f.saved.get('extensions.zotero-codex-listener.idleMinutes'), '0');
  assert.equal(f.processes[0].killed, false);
});
test('manual stop can send or discard pending net changes in either timing mode', async t => {
  for (const fixed of [false, true]) for (const send of [false, true]) {
    const f = await fixture(t); if (fixed) toggleTiming(f);
    await f.button.onclick(); f.annotations = [annotation('pending')]; f.event();
    f.confirmResult = send; await f.button.onclick();
    assert.equal(f.confirmations.length, 1); assert.equal(f.sends().length, Number(send));
    assert.equal(f.processes[0].killed, true); assert.equal(f.timers.size, 0);
  }
});
test('manual stop does not ask about changes that cancel out', async t => {
  const f = await fixture(t); f.annotations = [annotation('original')]; await f.button.onclick();
  f.annotations = [annotation('edited')]; f.event();
  f.annotations = [annotation('original')]; f.event();
  await f.button.onclick();
  assert.equal(f.confirmations.length, 0); assert.equal(f.sends().length, 0);
});
test('manual send-and-stop waits for in-flight delivery and sends only subsequent changes', async t => {
  const f = await fixture(t, { delayedSend: true }); setIdle(f, '1'); await f.button.onclick();
  f.annotations = [annotation('first')]; f.event(); await f.run(1500);
  const b = f.open();
  assert.equal(b.button.disabled, true);
  f.annotations = [annotation('second')]; f.event(); f.confirmResult = true;
  const stopping = f.button.onclick();
  await b.button.onclick(); await f.button.onclick(); assert.equal(f.confirmations.length, 1);
  await f.run(60000); assert.equal(f.processes[0].killed, false);
  f.processes[0].reply(f.sends()[0]); await tick();
  assert.equal(f.sends().length, 2);
  assert.equal(payload(f.sends()[1]).changes[0].before.comment, 'first');
  assert.equal(payload(f.sends()[1]).changes[0].after.comment, 'second');
  assert.equal(b.button.disabled, true);
  f.processes[0].reply(f.sends()[1]); await stopping;
  assert.equal(b.button.disabled, false);
  assert.equal(f.processes[0].killed, true); assert.equal(f.timers.size, 0);
});
test('manual send-and-stop reports a failed delivery once without retrying', async t => {
  const f = await fixture(t); await f.button.onclick(); f.failSend = true;
  f.annotations = [annotation('pending')]; f.event(); f.confirmResult = true;
  await f.button.onclick();
  assert.equal(f.sends().length, 1); assert.equal(f.alerts.length, 1);
  assert.equal(f.button.textContent, '● 已停止');
});
test('fixed intervals keep ticking without edits and edits do not reset the timer', async t => {
  const f = await fixture(t); setDelay(f, '3'); toggleTiming(f);
  assert.equal(f.saved.get('extensions.zotero-codex-listener.timing'), 'fixed');
  await f.button.onclick();
  await f.run(3000); await f.run(3000); assert.equal(f.sends().length, 0);
  const timer = pendingSendTimer(f, 3000);
  f.annotations = [annotation('first')]; f.event();
  f.annotations = [annotation('second')]; f.event();
  assert.equal(pendingSendTimer(f, 3000), timer);
  await f.run(3000); assert.equal(f.sends().length, 1);
  assert.equal(payload(f.sends()[0]).changes[0].after.comment, 'second');
  await f.run(3000); assert.equal(f.sends().length, 1);
  await f.button.onclick(); assert.equal(pendingSendTimer(f, 3000), undefined);
  await f.button.onclick(); assert.ok(pendingSendTimer(f, 3000));
  toggleTiming(f);
  const before = pendingSendTimer(f, 3000); f.annotations = [annotation('third')]; f.event();
  assert.notEqual(pendingSendTimer(f, 3000), before);
});
test('fixed intervals retain edits during delivery without overlapping sends or shifting the timer', async t => {
  const f = await fixture(t, { delayedSend: true }); setDelay(f, '3'); toggleTiming(f);
  await f.button.onclick(); f.annotations = [annotation('first')]; f.event(); await f.run(3000);
  f.annotations = [annotation('second')]; f.event(); await f.run(3000);
  assert.equal(f.sends().length, 1);
  const timer = pendingSendTimer(f, 3000);
  f.processes[0].reply(f.sends()[0]); await tick();
  assert.equal(pendingSendTimer(f, 3000), timer);
  await f.run(3000); assert.equal(f.sends().length, 2);
  assert.equal(payload(f.sends()[1]).changes[0].after.comment, 'second');
});
test('changing delay preserves pending edits and resets the debounce timer', async t => {
  const f = await fixture(t); await f.button.onclick();
  f.annotations = [annotation('first')]; f.event();
  setDelay(f, '5.5');
  assert.equal(f.saved.get('extensions.zotero-codex-listener.sendDelay'), '5.5');
  await f.run(1500); assert.equal(f.sends().length, 0);
  const pending = [...f.timers].find(([, timer]) => timer.ms === 5500)[0];
  f.annotations = [annotation('second')]; f.event();
  assert.equal(f.timers.has(pending), false);
  await f.run(5500);
  assert.equal(f.sends().length, 1);
  assert.equal(payload(f.sends()[0]).changes[0].after.comment, 'second');
  await f.button.onclick(); await f.button.onclick();
  f.annotations = [annotation('third')]; f.event();
  await f.run(1500); assert.equal(f.sends().length, 1);
  await f.run(5500); assert.equal(f.sends().length, 2);
});
test('cancelled and invalid delay settings preserve the current delay and listener', async t => {
  const f = await fixture(t); setDelay(f, '2'); await f.button.onclick();
  setDelay(f, null); assert.equal(f.alerts.length, 0);
  for (const value of ['', 'abc', '0', '-1', 'Infinity', '3601']) setDelay(f, value);
  assert.equal(f.alerts.length, 6);
  assert.equal(f.saved.get('extensions.zotero-codex-listener.sendDelay'), '2');
  assert.equal(f.processes[0].killed, false);
  f.annotations = [annotation('new')]; f.event(); await f.run(2000);
  assert.equal(f.sends().length, 1);
});
test('settings arrow opens a menu and saves the target without starting the listener', async t => {
  const f = await fixture(t);
  f.arrow.onclick(click(f.arrow));
  const menu = f.doc.querySelector('.codex-listener-menu');
  assert.ok(menu); assert.equal(f.arrow.getAttribute('aria-expanded'), 'true');
  assert.equal(menu.style.left, '600px'); assert.equal(menu.style.top, '44px');
  assert.deepEqual(menu.children.map(e => e.textContent), ['设置目标会话…', '一键补发', '计时方式：修改后等待', '发送间隔…', '无改动超时…', 'Node.js 路径…']);
  f.promptValue = 'codex://threads/87654321-1234-1234-1234-123456789abc';
  menu.children[0].onclick(click(menu.children[0]));
  assert.equal(f.arrow.getAttribute('aria-expanded'), 'false');
  assert.equal(JSON.parse(f.saved.get('extensions.zotero-codex-listener.targets'))['1/PDF'], '87654321-1234-1234-1234-123456789abc');
  assert.equal(f.processes.length, 0); assert.equal(f.events.size, 0);
});
test('arrow toggle, Escape, outside click and shutdown clean up the settings menu', async t => {
  const f = await fixture(t);
  f.arrow.onclick(click(f.arrow)); f.arrow.onclick(click(f.arrow));
  assert.equal(f.doc.querySelector('.codex-listener-menu'), null);
  f.arrow.onclick(click(f.arrow)); f.events.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(f.events.size, 0);
  f.arrow.onclick(click(f.arrow)); f.events.get('pointerdown')({ target: {} });
  assert.equal(f.doc.querySelector('.codex-listener-menu'), null);
  f.arrow.onclick(click(f.arrow)); await f.shutdown();
  assert.equal(f.events.size, 0); assert.equal(f.arrow.isConnected, false);
});
