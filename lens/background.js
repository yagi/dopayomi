// Dopayomi Lens: 表示中のタブを撮って、読み画面（reader.html）へ渡す
const READER = chrome.runtime.getURL('reader.html');
let attached = null;         // デバッガを付けているタブID（自動ページめくり用）

async function getState() { return (await chrome.storage.session.get('src')).src || null; }
async function setState(src) { await chrome.storage.session.set({ src }); }

async function readerTab() {
  const tabs = await chrome.tabs.query({ url: READER });
  return tabs[0] || null;
}

async function openReader() {
  const t = await readerTab();
  if (t) {
    await chrome.windows.update(t.windowId, { focused: true });
    return t;
  }
  const { readerBounds } = await chrome.storage.local.get('readerBounds');
  const w = await chrome.windows.create(Object.assign({ url: READER, type: 'popup', width: 900, height: 640 }, readerBounds || {}));
  return w.tabs[0];
}


async function cdp(tabId, method, params) {
  if (attached !== tabId) {
    if (attached != null) { try { await chrome.debugger.detach({ tabId: attached }); } catch (e) {} }
    await chrome.debugger.attach({ tabId }, '1.3');
    attached = tabId;
  }
  return chrome.debugger.sendCommand({ tabId }, method, params || {});
}
chrome.debugger && chrome.debugger.onDetach && chrome.debugger.onDetach.addListener((src) => { if (src.tabId === attached) attached = null; });

const KEYS = {
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }
};

async function pressKey(tabId, name) {
  const k = KEYS[name] || KEYS.ArrowLeft;
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, k));
  await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, k, { text: undefined }));
}

// 撮影。デバッガが使えるならそれで撮る（窓が隠れていても、元のタブにフォーカスがなくても撮れる）
async function shoot(src, useCdp) {
  if (useCdp) {
    const r = await cdp(src.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 95 });
    return 'data:image/jpeg;base64,' + r.data;
  }
  return chrome.tabs.captureVisibleTab(src.windowId, { format: 'jpeg', quality: 95 });
}

// 撮影結果は storage.session に置き、読み画面がそれを拾う（読み画面が開く前でも後でも同じ経路で渡せる）
async function deliver(msg) {
  msg.id = Date.now() + Math.random();
  await chrome.storage.session.set({ pending: msg });
  await openReader();
}

// ショートカットかアイコンから: 表示中のタブを撮る
async function captureActive(tab) {
  if (!tab || tab.url === READER || (tab.url || '').startsWith(chrome.runtime.getURL(''))) {
    // 読み画面から押された: 元のタブの続きを撮る
    if (await readerTab()) await deliver({ type: 'more-request' });
    return;
  }
  const prev = await getState();
  let origin = '';
  try { origin = new URL(tab.url).origin; } catch (e) {}
  const src = { tabId: tab.id, windowId: tab.windowId, origin, title: tab.title || '' };
  const same = prev && prev.tabId === src.tabId && prev.origin === src.origin;
  await setState(src);
  let image;
  try { image = await shoot(src, false); }
  catch (e) {
    await deliver({ type: 'error', message: 'このページは撮影できませんでした（' + (e.message || e) + '）。Chromeの設定ページやウェブストアなどは撮れません。' });
    return;
  }
  await deliver({ type: 'capture', image, src, append: !!same });
}

chrome.action.onClicked.addListener((tab) => captureActive(tab));
chrome.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd !== 'capture') return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  captureActive(tab);
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  (async () => {
    if (msg.type === 'more') {
      // 読み画面から: （必要ならページをめくって）元のタブを撮り直す
      const src = await getState();
      if (!src) throw new Error('元のページがわかりません。読みたいページでショートカットを押してください。');
      // 自動ページめくりを使うときだけデバッガ経由で操作・撮影する（使わないときは元のページに帯を出さない）
      const dbg = !!(msg.turn || msg.cdp);
      if (msg.turn) {
        try { await pressKey(src.tabId, msg.key); }
        catch (e) { throw new Error('元のページにキーを送れませんでした（' + (e.message || e) + '）。元のタブを閉じたり、別のページへ移ったりしていないか確かめてください。'); }
        await new Promise((r) => setTimeout(r, msg.wait || 1200));
      }
      try {
        return { image: await shoot(src, dbg), src };
      } catch (e) {
        if (dbg) throw new Error('元のページを撮れませんでした（' + (e.message || e) + '）。');
        throw new Error('元のページを撮れませんでした。元のページを前面に出してショートカット（⌥⇧D / Alt+Shift+D）を押すか、自動ページめくりを有効にしてください。');
      }
    }
    if (msg.type === 'detach') {
      if (attached != null) { try { await chrome.debugger.detach({ tabId: attached }); } catch (e) {} attached = null; }
      return true;
    }
    if (msg.type === 'bounds') { await chrome.storage.local.set({ readerBounds: msg.bounds }); return true; }
  })().then((r) => reply({ ok: true, r }), (e) => reply({ ok: false, error: e.message || String(e) }));
  return true;
});

// 読み画面を閉じたらデバッガを外す
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId === attached) { attached = null; return; }
  const t = await readerTab();
  if (!t && attached != null) { try { await chrome.debugger.detach({ tabId: attached }); } catch (e) {} attached = null; }
});
