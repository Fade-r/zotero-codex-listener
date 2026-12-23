/* global Zotero, Services, ChromeUtils, Components, rootURI, ListenerCore */
var Listener = (() => {
  const ID = 'zotero-codex-listener@fade-r.github.io';
  const PREF = 'extensions.zotero-codex-listener.';
  const { Subprocess } = ChromeUtils.importESModule('resource://gre/modules/Subprocess.sys.mjs');
  const { setTimeout, clearTimeout } = ChromeUtils.importESModule('resource://gre/modules/Timer.sys.mjs');
  const controls = new Map();
  const menus = new Set();
  let active = null, starting = null, epoch = 0, observer, timer, heartbeat, idleTimer, bridgeFile, rpc;
  let saving, notice;
  let idleStoppedItem = null;
  let lastError = '', errorItem = null;
  const pref = name => Zotero.Prefs.get(PREF + name, true) || '';
  const save = (name, value) => Zotero.Prefs.set(PREF + name, value, true);
  const key = item => `${item.libraryID}/${item.key}`;
  const targets = () => { try { return JSON.parse(pref('targets') || '{}'); } catch { return {}; } };
  const validDelay = seconds => Number.isFinite(seconds) && seconds >= 0.1 && seconds <= 3600;
  const sendDelay = () => { const seconds = Number(pref('sendDelay')); return validDelay(seconds) ? seconds : 1.5; };
  const fixedInterval = () => pref('timing') === 'fixed';
  const validIdle = minutes => Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440;
  const idleMinutes = () => { const minutes = Number(pref('idleMinutes')); return validIdle(minutes) ? minutes : 0; };

  async function nodeCommand() {
    if (pref('node')) return pref('node');
    const environment = Subprocess.getEnvironment();
    // Windows exposes Path, while Subprocess.pathSearch reads PATH case-sensitively.
    const path = Object.entries(environment).find(([name]) => name.toUpperCase() === 'PATH')?.[1] || '';
    try { return await Subprocess.pathSearch('node.exe', { ...environment, PATH: path }); }
    catch { throw new Error('找不到 Node.js。请安装 Node.js 22+，或在 ▾ → Node.js 路径中填写 node.exe 的完整路径。'); }
  }

  class Bridge {
    pending = new Map();
    sequence = 0;
    closed = false;
    async start() {
      const command = await nodeCommand();
      this.process = await Subprocess.call({ command, arguments: [bridgeFile.path], stderr: 'pipe' });
      if (this.closed) { await this.process.kill(); throw new Error('监听已停止'); }
      this.read().catch(error => this.close(error));
      (async () => { while (await this.process.stderr.readString()) {} })().catch(() => {});
      return this;
    }
    async read() {
      let buffer = '';
      while (!this.closed) {
        const chunk = await this.process.stdout.readString();
        if (!chunk) throw new Error('本地连接已退出');
        buffer += chunk;
        if (buffer.length > 300000) throw new Error('本地响应过大');
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          this.pending.delete(message.id); clearTimeout(pending.timer);
          message.error ? pending.reject(new Error(message.error)) : pending.resolve(message.result);
        }
      }
    }
    call(input) {
      if (this.closed) return Promise.reject(new Error('本地连接已关闭'));
      const id = ++this.sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error('连接超时；发送结果可能未知，请检查目标会话'));
        }, 20000);
        this.pending.set(id, { resolve, reject, timer });
        this.process.stdin.write(JSON.stringify({ ...input, id }) + '\n').catch(error => this.close(error));
      });
    }
    close(error = new Error('监听已停止')) {
      if (this.closed) return;
      this.closed = true;
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pending.clear();
      this.process?.kill().catch(() => {});
    }
  }

  function snapshot(itemID) {
    const attachment = Zotero.Items.get(itemID);
    if (!attachment || attachment.deleted) throw new Error('当前 PDF 已移除');
    const paper = attachment.parentItem || attachment;
    const library = Zotero.Libraries.get(attachment.libraryID);
    const libraryPath = library.libraryType === 'group' ? `groups/${library.groupID}` : 'library';
    const result = new Map();
    for (const item of attachment.getAnnotations()) {
      if (item.deleted) continue;
      result.set(item.key, {
        key: item.key, kind: 'annotation', type: item.annotationType,
        text: item.annotationText || '', comment: item.annotationComment || '',
        page: item.annotationPageLabel || '', color: item.annotationColor || '',
        position: item.annotationPosition || '',
        link: `zotero://open-pdf/${libraryPath}/items/${attachment.key}?annotation=${item.key}`
      });
    }
    for (const id of paper.isRegularItem() ? paper.getNotes() : []) {
      const item = Zotero.Items.get(id);
      if (item && !item.deleted) result.set(item.key, { key: item.key, kind: 'note', html: item.getNote() });
    }
    return result;
  }

  // The live baseline tracks this run. Only acknowledged changes enter the persistent record.
  async function historyFor(attachment, threadId) {
    const { IOUtils, PathUtils } = Zotero.getMainWindow();
    const dir = PathUtils.join(PathUtils.profileDir, 'zotero-codex-listener');
    const path = PathUtils.join(dir, `${attachment.libraryID}-${attachment.key}-${threadId}.json`);
    if (saving) await saving;
    await IOUtils.makeDirectory(dir, { ignoreExisting: true });
    const entries = await IOUtils.exists(path) ? await IOUtils.readJSON(path) : [];
    if (!Array.isArray(entries)) throw new Error('本地投递记录无效，已取消发送。');
    const sent = new Map(entries);
    return { sent, save: () => IOUtils.writeJSON(path, [...sent], { tmpPath: path + '.tmp' }) };
  }
  async function deliver(connection, current, changes) {
    const { history, paper, threadId } = current;
    for (const batch of ListenerCore.batches(paper, changes)) {
      await connection.call({ action: 'send', threadId, prompt: batch.text });
      for (const { before, after } of batch.changes) {
        if (after) history.sent.set(after.key, after);
        else history.sent.delete(before.key);
      }
      try { saving = history.save(); await saving; }
      catch { throw new Error('已投递，但未能保存本地记录。再次补发可能重复。'); }
      finally { saving = null; }
    }
  }
  function showResult(itemID, count) {
    const result = { itemID, label: count ? `已补发 ${count}` : '无待补发' };
    notice = result;
    render();
    setTimeout(() => { if (notice === result) { notice = null; render(); } }, 2200);
  }

  function occupied(itemID) {
    const owner = active || starting;
    return !!owner && owner.itemID !== itemID;
  }
  function connected(control) {
    try { return control.isConnected; }
    catch { return false; } // Zotero has destroyed the reader window.
  }
  function render() {
    for (const [control, itemID] of controls) {
      if (!connected(control)) { controls.delete(control); continue; }
      const [button, arrow] = control.children;
      button.disabled = arrow.disabled = occupied(itemID);
      button.style.opacity = arrow.style.opacity = button.disabled ? '0.78' : '';
      control.title = button.disabled ? '请先在另一份 PDF 中停止监听' : '';
      if (button.disabled) {
        button.textContent = '已占用';
        button.style.color = 'inherit';
        button.setAttribute('aria-pressed', 'false');
        button.title = arrow.title = control.title;
        continue;
      }
      arrow.title = '监听设置';
      const running = active?.itemID === itemID;
      const connecting = starting?.itemID === itemID;
      const error = errorItem === itemID && lastError;
      const timedOut = idleStoppedItem === itemID;
      button.textContent = connecting ? '◌ 连接中' : running ? (active.sending ? '● 发送中' : '● 监听中') : error ? '● 已停止' : timedOut ? '○ 超时停止' : '○ 监听';
      if (connecting && starting.once) button.textContent = '◌ 补发中';
      else if (!connecting && !active?.sending && notice?.itemID === itemID) button.textContent = (running ? '● ' : '') + notice.label;
      const accent = error ? 'var(--accent-red, #db2c3a)' : running ? 'var(--accent-green, #39bf68)' : '';
      button.style.color = accent ? `color-mix(in srgb, currentColor 45%, ${accent})` : 'inherit';
      button.setAttribute('aria-pressed', String(running));
      button.title = [error || (timedOut ? '无改动超时，点击重新开始监听' : connecting ? '点击取消连接' : running ? '点击停止监听；已投递消息可能仍在处理中' : '点击开始监听'),
        '点击旁边的箭头设置目标会话', running ? `目标：${active.threadId}` : ''].filter(Boolean).join('\n');
    }
  }

  function stop(timedOutItem = null) {
    epoch++;
    clearTimeout(timer); clearTimeout(heartbeat); clearTimeout(idleTimer);
    timer = null;
    idleStoppedItem = timedOutItem;
    active = null; starting = null; notice = null; rpc?.close(); rpc = null;
    render();
  }
  async function stopByUser() {
    const current = active;
    if (!current) { stop(); return; }
    if (current.stopping) return;
    const pending = ListenerCore.diff(current.inFlight || current.before, snapshot(current.itemID));
    if (!pending.length) { stop(); return; }
    current.stopping = true;
    clearTimeout(timer); clearTimeout(heartbeat); clearTimeout(idleTimer); timer = null;
    const prompt = Services.prompt;
    const choice = prompt.confirmEx(Zotero.getMainWindow(), '停止监听', '还有未发送的改动。是否发送后停止？',
      prompt.BUTTON_TITLE_IS_STRING * (prompt.BUTTON_POS_0 + prompt.BUTTON_POS_1),
      '发送并停止', '直接停止', null, null, {});
    if (choice === 0) {
      if (current.delivery) { try { await current.delivery; } catch { return; } }
      if (active !== current) return;
      await flush();
    }
    if (active === current) stop();
  }
  function resetIdle() {
    clearTimeout(idleTimer);
    if (active && !active.stopping && idleMinutes() > 0) {
      const current = active;
      idleTimer = setTimeout(() => { if (active === current) stop(current.itemID); }, Math.round(idleMinutes() * 60000));
    }
  }
  function fail(itemID, error) {
    stop(); errorItem = itemID; lastError = error.message || String(error); render();
    Zotero.logError(error);
    Services.prompt.alert(Zotero.getMainWindow(), 'Codex 监听已停止', lastError);
  }
  function ask(title, message, value = '') {
    const input = { value };
    return Services.prompt.prompt(Zotero.getMainWindow(), title, message, input, null, {}) ? input.value : null;
  }
  function configure(reader) {
    const attachment = Zotero.Items.get(reader.itemID), stored = targets();
    const value = ask('目标 Codex 会话', '粘贴 codex://threads/… 链接或会话 ID', stored[key(attachment)] || '');
    if (value === null) return false;
    const threadId = ListenerCore.parseThread(value);
    if (active?.itemID === reader.itemID || starting?.itemID === reader.itemID) stop();
    stored[key(attachment)] = threadId; save('targets', JSON.stringify(stored));
    errorItem = null; lastError = ''; render(); return true;
  }
  function configureDelay() {
    const value = ask('发送间隔', '等待或间隔秒数（0.1–3600，默认 1.5）', String(sendDelay()));
    if (value === null) return;
    const seconds = Number(value.trim());
    if (!validDelay(seconds)) {
      Services.prompt.alert(Zotero.getMainWindow(), '发送间隔', '请输入 0.1–3600 之间的秒数。');
      return;
    }
    save('sendDelay', String(seconds)); schedule(true);
  }
  function configureIdle() {
    const value = ask('无改动超时', '无批注或笔记改动多少分钟后停止（0 关闭，最长 1440）。超时不补发待发送改动。', String(idleMinutes()));
    if (value === null) return;
    const minutes = Number(value.trim());
    if (!value.trim() || !validIdle(minutes)) {
      Services.prompt.alert(Zotero.getMainWindow(), '无改动超时', '请输入 0–1440 之间的分钟数，0 表示关闭。'); return;
    }
    save('idleMinutes', String(minutes)); resetIdle();
  }
  function menu(event, reader) {
    event.preventDefault(); event.stopPropagation();
    if (occupied(reader.itemID)) return;
    const anchor = event.currentTarget, doc = anchor.ownerDocument;
    const wasOpen = anchor.getAttribute('aria-expanded') === 'true';
    for (const close of menus) close();
    if (wasOpen) return;
    const popup = doc.createElement('div'); popup.className = 'codex-listener-menu';
    popup.setAttribute('role', 'menu');
    const close = () => {
      popup.remove(); anchor.setAttribute('aria-expanded', 'false');
      doc.removeEventListener('pointerdown', dismiss, true); doc.removeEventListener('keydown', keydown, true); menus.delete(close);
    };
    const dismiss = event => { if (!popup.contains(event.target) && !anchor.contains(event.target)) close(); };
    const keydown = event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); anchor.focus(); } };
    const rect = anchor.getBoundingClientRect();
    popup.style.cssText = 'position:fixed;z-index:10000;padding:4px;border:1px solid #999;border-radius:5px;background:Canvas;color:CanvasText;box-shadow:0 2px 8px #0003;';
    popup.style.left = `${Math.max(4, Math.min(rect.left, doc.documentElement.clientWidth - 200))}px`;
    popup.style.top = `${rect.bottom + 4}px`;
    for (const [label, action] of [
      ['设置目标会话…', () => configure(reader)],
      ['一键补发', () => {
        if (!starting && !active?.sending && !active?.stopping) return active ? flush(true) : start(reader, true);
      }],
      [`计时方式：${fixedInterval() ? '固定间隔' : '修改后等待'}`, () => { save('timing', fixedInterval() ? 'idle' : 'fixed'); schedule(true); }],
      ['发送间隔…', configureDelay],
      ['无改动超时…', configureIdle],
      ['Node.js 路径…', () => { const value = ask('Node.js', '通常留空即可自动查找；也可填 node.exe 的完整路径', pref('node')); if (value !== null) { stop(); save('node', value.trim()); } }]
    ]) {
      const option = doc.createElement('button'); option.textContent = label;
      option.setAttribute('role', 'menuitem');
      option.style.cssText = 'display:block;border:0;background:transparent;color:inherit;padding:7px 12px;width:100%;text-align:left;cursor:pointer;';
      if (label === '一键补发') option.disabled = !!(starting || active?.sending || active?.stopping);
      option.onclick = async event => {
        event.preventDefault(); event.stopPropagation(); close();
        if (occupied(reader.itemID)) return;
        try { await action(); } catch (error) { fail(reader.itemID, error); }
      };
      popup.append(option);
    }
    doc.body.append(popup);
    anchor.setAttribute('aria-expanded', 'true');
    menus.add(close);
    doc.addEventListener('pointerdown', dismiss, true);
    doc.addEventListener('keydown', keydown, true);
  }
  function attach(reader, doc, append) {
    const existing = doc.querySelector('.codex-listener-control');
    if (existing) { controls.set(existing, reader.itemID); return; }
    const control = doc.createElement('div'); control.className = 'codex-listener-control';
    control.style.cssText = 'display:inline-flex;align-items:center;color:var(--fill-primary, CanvasText);';
    const button = doc.createElement('button'); button.className = 'toolbar-button codex-listener-button';
    button.style.cssText = 'width:auto;min-width:70px;padding:0 7px;font-size:12px;white-space:nowrap;';
    button.onclick = async () => {
      try {
        if (occupied(reader.itemID)) return;
        if (active || starting) await stopByUser();
        else await start(reader);
      } catch (error) { fail(reader.itemID, error); }
    };
    const arrow = doc.createElement('button'); arrow.className = 'toolbar-button codex-listener-settings';
    arrow.textContent = '▾'; arrow.title = '监听设置';
    arrow.setAttribute('aria-label', '监听设置'); arrow.setAttribute('aria-haspopup', 'menu'); arrow.setAttribute('aria-expanded', 'false');
    arrow.style.cssText = 'width:22px;min-width:22px;padding:0;font-size:12px;color:inherit;';
    arrow.onclick = event => menu(event, reader);
    control.append(button, arrow); append(control); controls.set(control, reader.itemID);
  }
  const toolbar = ({ reader, doc, append }) => { attach(reader, doc, append); render(); };
  function attachExisting() {
    for (const reader of Zotero.Reader._readers) {
      const doc = reader._iframeWindow?.document;
      const appearance = doc?.getElementById('appearance');
      if (appearance) attach(reader, doc, button => appearance.parentNode.insertBefore(button, appearance));
    }
    render();
  }

  async function start(reader, once = false) {
    const attachment = Zotero.Items.get(reader.itemID);
    if (!targets()[key(attachment)] && !configure(reader)) return;
    if (active || starting) return;
    for (const close of menus) close();
    lastError = ''; errorItem = null; idleStoppedItem = null; notice = null;
    const generation = ++epoch;
    starting = { itemID: reader.itemID, once }; render();
    const before = snapshot(reader.itemID), paper = attachment.parentItem || attachment;
    const threadId = ListenerCore.parseThread(targets()[key(attachment)]);
    const current = {
      itemID: reader.itemID, threadId, before, observed: before, sending: false,
      paper: { title: paper.getField('title'), libraryID: paper.libraryID, itemKey: paper.key, attachmentKey: attachment.key }
    };
    const connection = new Bridge();
    rpc = connection;
    try {
      current.history = await historyFor(attachment, threadId);
      if (generation !== epoch) return;
      if (once) {
        const changes = ListenerCore.diff(current.history.sent, before);
        if (changes.length) {
          await connection.start();
          await deliver(connection, current, changes);
        }
        if (generation === epoch) { stop(); showResult(reader.itemID, changes.length); }
        return;
      }
      await connection.start();
      if (generation !== epoch) { connection.close(); return; }
      await connection.call({ action: 'status' });
    } catch (error) { if (generation === epoch) fail(reader.itemID, error); return; }
    if (generation !== epoch) { connection.close(); return; }
    starting = null; active = current;
    render(); schedule(); pulse(generation); resetIdle();
  }
  function schedule(reset = false) {
    if (reset) { clearTimeout(timer); timer = null; }
    if (!active || active.stopping || timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      if (fixedInterval()) schedule();
      void flush();
    }, Math.round(sendDelay() * 1000));
  }
  async function flush(catchUp = false) {
    const current = active, connection = rpc;
    if (!current || current.sending) return;
    try {
      const after = snapshot(current.itemID);
      const changes = ListenerCore.diff(catchUp ? current.history.sent : current.before, after);
      if (!changes.length) {
        if (catchUp) { current.before = after; showResult(current.itemID, 0); }
        return;
      }
      current.sending = true; render();
      current.inFlight = after;
      current.delivery = deliver(connection, current, changes);
      await current.delivery;
      if (active !== current) return;
      current.before = after; current.sending = false; render(); schedule();
      if (catchUp) showResult(current.itemID, changes.length);
    } catch (error) { if (active === current) fail(current.itemID, error); }
    finally { current.inFlight = null; current.delivery = null; }
  }
  async function pulse(generation) {
    heartbeat = setTimeout(async () => {
      if (!active || generation !== epoch) return;
      const current = active;
      try {
        if (!Zotero.Reader._readers.some(reader => reader.itemID === current.itemID)) { stop(); return; }
        if (!current.sending) await rpc.call({ action: 'status' });
        if (active === current) pulse(generation);
      } catch (error) { if (active === current) fail(current.itemID, error); }
    }, 10000);
  }
  function checkReader() {
    const current = active || starting;
    if (current && !Zotero.Reader._readers.some(reader => reader.itemID === current.itemID)) stop();
  }
  async function startup() {
    const { NetUtil } = ChromeUtils.importESModule('resource://gre/modules/NetUtil.sys.mjs');
    const channel = NetUtil.newChannel({ uri: rootURI + 'content/bridge.mjs', loadUsingSystemPrincipal: true });
    const source = await Zotero.File.getContentsAsync(channel, 'UTF-8');
    const directory = Zotero.getTempDirectory(); directory.append('zotero-codex-listener');
    directory.createUnique(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o700);
    bridgeFile = directory.clone(); bridgeFile.append('bridge.mjs');
    await Zotero.File.putContentsAsync(bridgeFile.path, source);
    Zotero.Reader.registerEventListener('renderToolbar', toolbar, ID);
    observer = Zotero.Notifier.registerObserver({ notify(event, type) {
      if (type === 'tab') {
        setTimeout(() => {
          if (!observer) return;
          checkReader();
          if (event === 'select') attachExisting();
        }, 0);
        return;
      }
      if (active && !active.stopping && ['add', 'modify', 'delete', 'trash'].includes(event)) {
        try {
          const after = snapshot(active.itemID);
          if (!ListenerCore.diff(active.observed, after).length) return;
          active.observed = after; resetIdle(); schedule(!fixedInterval());
        } catch (error) { fail(active.itemID, error); }
      }
    } }, ['item', 'tab'], 'codex-listener');
    attachExisting();
  }
  async function shutdown() {
    stop();
    Zotero.Reader.unregisterEventListener('renderToolbar', toolbar);
    if (observer) Zotero.Notifier.unregisterObserver(observer);
    observer = null;
    for (const close of menus) close();
    for (const control of controls.keys()) if (connected(control)) control.remove();
    controls.clear();
    if (bridgeFile?.exists()) { const parent = bridgeFile.parent; bridgeFile.remove(false); parent.remove(false); }
  }
  return { startup, shutdown, attachExisting, checkReader };
})();
