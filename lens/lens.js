// 読み画面側: 撮影結果を受け取り、OCR して Dopayomi に流す。続きのページの先読みも受け持つ
(function () {
  'use strict';
  var D = function () { return window.Dopayomi; };
  var DEF = { engine: 'ndl', apiKey: '', model: 'claude-sonnet-5-5', autoTurn: false, key: 'ArrowLeft', wait: 1200, autoplay: true, crops: {}, modelBase: '' };
  var cfg = Object.assign({}, DEF);
  var src = null, lastImage = null, lastPage = '', lastPageStart = 0, busy = false, ended = false, seq = 0;

  // ---------- 帯 ----------
  var bar = document.getElementById('lensbar');
  bar.innerHTML =
    '<span class="lens-status" id="lensStatus" role="status">読みたいページで <kbd>⌥⇧D</kbd>（Alt+Shift+D）を押すか、ツールバーのアイコンを押すと、見えている文をここで流します。</span>' +
    '<span class="lens-btns">' +
    '<button type="button" id="lensMore" title="元のページを撮り直して、続きとしてつなげます">続きを取り込む</button>' +
    '<button type="button" id="lensCrop" title="撮った画面のうち、本文のある範囲だけを読むようにします（サイトごとに覚えます）">範囲</button>' +
    '<button type="button" id="lensSave" title="取り込んだ文を書棚に保存します">書棚に保存</button>' +
    '<button type="button" id="lensSet">取り込みの設定</button>' +
    '</span>';
  var $ = function (id) { return document.getElementById(id); };
  function status(t, kind) { var s = $('lensStatus'); s.textContent = t; s.dataset.kind = kind || ''; }

  function save() { chrome.storage.local.set({ lens: cfg }); }
  var cfgReady = chrome.storage.local.get('lens').then(function (o) {
    cfg = Object.assign({}, DEF, o.lens || {});
    if (cfg.engine !== 'claude') cfg.engine = 'ndl';   // 0.1 の「端末内（Tesseract）」は NDLOCR-Lite に置き換えた
  });

  // 端末内の読み取りの進み具合（初回はモデルの取得を含む）
  var dl = {};
  function ndlProgress(m) {
    if (m.stage === 'download') {
      dl[m.name] = [m.got, m.total];
      var got = 0, total = 0;
      Object.keys(dl).forEach(function (k) { got += dl[k][0]; total += dl[k][1]; });
      status('初回のみ: 文字認識のモデルを取得中 ' + Math.round(got / 1048576) + ' / ' + (total ? Math.round(total / 1048576) : '?') + 'MB（4つのうち' + Object.keys(dl).length + 'つ目まで）', 'busy');
    } else if (m.stage === 'init') status('文字認識の準備中…', 'busy');
    else if (m.stage === 'layout') status('読み取り中（レイアウトを解析）…', 'busy');
    else if (m.stage === 'lines') status('読み取り中 ' + (m.i + 1) + ' / ' + m.total + '行', 'busy');
  }

  // ---------- OCR ----------
  async function ocr(image, origin) {
    var img = await LensOCR.loadImage(image);
    var rect = cfg.crops[origin] || null;
    var canvas = LensOCR.crop(img, rect);
    if (cfg.engine === 'claude') {
      status('Claude で読み取り中…', 'busy');
      return LensOCR.claude(canvas, cfg);
    }
    status('読み取り中…', 'busy');
    return LensOCR.ndl(canvas, ndlProgress, cfg.modelBase);
  }

  function joinerFor(prev, page) {
    if (page.startsPara) return '\n';
    return /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(page.text) ? ' ' : '';
  }

  // 撮った画面を読み、本として流す（append なら続きとしてつなげる）
  async function handle(image, s, append) {
    var my = ++seq;
    src = s; lastImage = image;
    busy = true;
    try {
      var page = await ocr(image, s.origin);
      if (my !== seq) return;
      if (!page.text) { status('文字を読み取れませんでした。「範囲」で本文のある所を指定すると読めることがあります。', 'warn'); return 'empty'; }
      var cur = D().current();
      if (append && cur.id === 'screen' && LensOCR.similar(page.text, lastPage)) {
        status('前と同じページでした。ページがめくれていないか、本の終わりです。', 'warn');
        return 'same';
      }
      lastPage = page.text;
      var chars = page.text.replace(/\s/g, '').length;
      if (append && cur.id === 'screen') {
        var j = joinerFor(cur.text, page);
        lastPageStart = cur.text.length + j.length;
        D().readScreen(page.text, { append: true, joiner: j });
        status('続きを取り込みました（' + chars + '字）。' + (cfg.autoTurn ? '' : ' 元のページをめくって、もう一度 ⌥⇧D で次へ。'), 'ok');
      } else {
        lastPageStart = 0; ended = false;
        D().readScreen(page.text, { title: (s.title || '画面から').slice(0, 40), play: cfg.autoplay });
        status('取り込みました（' + chars + '字）。' + (cfg.autoTurn ? '読み進めると次のページを自動でめくって取り込みます。' : '続きは元のページをめくって、もう一度 ⌥⇧D を押します。'), 'ok');
      }
      return 'ok';
    } catch (e) {
      status(e.message || String(e), 'error');
      return 'error';
    } finally {
      if (my === seq) busy = false;
    }
  }

  function send(msg) {
    return chrome.runtime.sendMessage(msg).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.error) || '拡張の裏側と通信できませんでした');
      return r.r;
    });
  }

  // 元のページの続きを取り込む（turn ならページをめくってから）
  async function more(turn) {
    if (busy) return;
    busy = true;
    status(turn ? '次のページへめくって撮影中…' : '撮影中…', 'busy');
    var r;
    try { r = await send({ type: 'more', turn: turn, cdp: cfg.autoTurn, key: cfg.key, wait: cfg.wait }); }
    catch (e) { busy = false; status(e.message, 'error'); return 'error'; }
    busy = false;
    var res = await handle(r.image, r.src, true);
    if (res === 'same' || res === 'empty') { ended = true; if (D().isWaiting()) D().stopWaiting(); }
    else if (res === 'error' && D().isWaiting()) D().stopWaiting();
    return res;
  }

  // ---------- 先読み（自動ページめくり） ----------
  window.DopayomiHooks = {
    onPos: function (offset, len, playing) {
      if (!cfg.autoTurn || !playing || busy || ended || !src) return;
      if (offset >= lastPageStart) more(true);   // 最後のページを読み始めたら、次のページを取りにいく
    },
    onEnd: function () {
      if (!cfg.autoTurn || ended || !src) return false;
      if (!busy) more(true);
      status('次のページを待っています…', 'busy');
      return true;
    }
  };

  $('lensMore').addEventListener('click', function () { ended = false; more(cfg.autoTurn); });
  $('lensSave').addEventListener('click', function () {
    var b = D().saveToShelf();
    status(b ? '書棚に「' + b.title + '」として保存しました。' : '保存できるのは「画面から」の本だけです。', b ? 'ok' : 'warn');
  });

  // ---------- 受信 ----------
  // 端末内の読み取りなら、開いた時点でモデルの準備を始めておく
  cfgReady.then(function () { if (cfg.engine === 'ndl') LensOCR.warm(ndlProgress, cfg.modelBase).catch(function (e) { status(e.message, 'error'); }); });

  // 裏側は撮影結果を storage.session の pending に置く。開いたときと、置かれたときに拾う
  var doneId = null;
  function take(p) {
    if (!p || p.id === doneId) return;
    doneId = p.id;
    chrome.storage.session.remove('pending');
    if (p.type === 'capture') { ended = false; handle(p.image, p.src, p.append); }
    else if (p.type === 'error') status(p.message, 'error');
    else if (p.type === 'more-request') { ended = false; more(cfg.autoTurn); }
  }
  chrome.storage.onChanged.addListener(function (ch, area) { if (area === 'session' && ch.pending && ch.pending.newValue) cfgReady.then(function () { take(ch.pending.newValue); }); });
  cfgReady.then(function () { return chrome.storage.session.get('pending'); }).then(function (o) { take(o.pending); });

  window.addEventListener('beforeunload', function () {
    chrome.runtime.sendMessage({ type: 'bounds', bounds: { left: window.screenX, top: window.screenY, width: window.outerWidth, height: window.outerHeight } });
    chrome.runtime.sendMessage({ type: 'detach' });
  });

  // 小窓を開いている間は、Dopayomi のキー操作（スペースで再生など）を止める
  window.addEventListener('keydown', function (e) {   // window の捕捉段階で止めれば document の処理まで届かない
    var m = document.querySelector('.lens-modal');
    if (!m) return;
    e.stopPropagation();
    if (e.key === 'Escape') m.remove();
  }, true);

  // ---------- 設定 ----------
  function modal(html) {
    var m = document.createElement('div');
    m.className = 'lens-modal';
    m.innerHTML = '<div class="lens-dialog" role="dialog" aria-modal="true" tabindex="-1">' + html + '</div>';
    document.body.appendChild(m);
    m.firstChild.focus();
    m.addEventListener('click', function (e) { if (e.target === m) m.remove(); });
    return m;
  }

  $('lensSet').addEventListener('click', function () {
    var origin = src && src.origin;
    var m = modal(
      '<h2>取り込みの設定</h2>' +
      '<fieldset><legend>読み取り方</legend>' +
      '<label><input type="radio" name="eng" value="ndl"> 端末内（NDLOCR-Lite。無料で、画像は外に送りません。初回だけモデル約150MBを取得します）</label>' +
      '<label><input type="radio" name="eng" value="claude"> Claude API（画像を Anthropic に送って読みます。1枚ごとにAPI料金がかかります）</label>' +
      '</fieldset>' +
      '<div class="lens-claude">' +
      '<label>APIキー <input type="password" id="lsKey" autocomplete="off" placeholder="sk-ant-..."></label>' +
      '<label>モデル <select id="lsModel"><option value="claude-sonnet-5-5">Sonnet 5.5（標準）</option><option value="claude-haiku-5-5">Haiku 5.5（速い・安い）</option><option value="claude-opus-5-5">Opus 5.5（最も正確）</option></select></label>' +
      '<p class="hint">キーはこのブラウザの中にだけ保存し、画面の画像と一緒に Anthropic にだけ送ります。</p>' +
      '</div>' +
      '<p class="hint lens-local">端末内の読み取りは、国立国会図書館の <a href="https://github.com/ndl-lab/ndlocr-lite" target="_blank" rel="noopener">NDLOCR-Lite</a>（CC BY 4.0）のモデルを使います。ルビ・柱・ページ番号はレイアウトの段階で見分けて読みません。</p>' +
      '<fieldset><legend>続きのページ</legend>' +
      '<label><input type="checkbox" id="lsAuto"> 読み進めたら元のページを自動でめくって取り込む</label>' +
      '<p class="hint">Chromeの「デバッガ」の機能で元のページにキーを送ります。使っている間は、元のページの上に「デバッグしています」という帯が出ます。</p>' +
      '<p class="hint lens-err" id="lsErr" role="alert"></p>' +
      '<label>めくるキー <select id="lsKeyName"><option value="ArrowLeft">←（縦書きの本）</option><option value="ArrowRight">→（横書きの本）</option><option value="PageDown">Page Down</option><option value="Space">スペース</option><option value="ArrowDown">↓</option></select></label>' +
      '<label>めくってから撮るまで <input type="number" id="lsWait" min="200" max="5000" step="100"> ミリ秒</label>' +
      '</fieldset>' +
      '<label><input type="checkbox" id="lsPlay"> 取り込んだらすぐ再生する</label>' +
      '<div class="lens-row"><button type="button" class="primary" id="lsOk">閉じる</button></div>');
    var q = function (s) { return m.querySelector(s); };
    m.querySelectorAll('input[name="eng"]').forEach(function (r) { r.checked = r.value === cfg.engine; });
    q('#lsKey').value = cfg.apiKey; q('#lsModel').value = cfg.model;
    q('#lsAuto').checked = cfg.autoTurn; q('#lsKeyName').value = cfg.key; q('#lsWait').value = cfg.wait; q('#lsPlay').checked = cfg.autoplay;
    function vis() { q('.lens-claude').hidden = cfg.engine !== 'claude'; q('.lens-local').hidden = cfg.engine === 'claude'; }
    vis();
    m.addEventListener('change', function (e) {
      var t = e.target;
      if (t.name === 'eng') cfg.engine = t.value;
      else if (t.id === 'lsKey') cfg.apiKey = t.value.trim();
      else if (t.id === 'lsModel') cfg.model = t.value;
      else if (t.id === 'lsKeyName') cfg.key = t.value;
      else if (t.id === 'lsWait') cfg.wait = Math.max(200, Math.min(5000, +t.value || 1200));
      else if (t.id === 'lsPlay') cfg.autoplay = t.checked;
      else if (t.id === 'lsAuto') {
        cfg.autoTurn = t.checked;
        q('#lsErr').textContent = '';
        if (!t.checked) send({ type: 'detach' }).catch(function () {});
        else if (!chrome.debugger) {   // 古い版（0.2.0 以前）から更新して、まだ再読み込みしていないとき
          cfg.autoTurn = false; t.checked = false;
          q('#lsErr').textContent = 'デバッガの機能が使えません。chrome://extensions で Dopayomi Lens を再読み込みしてから、もう一度オンにしてください。';
        }
      }
      vis(); save();
    });
    q('#lsOk').addEventListener('click', function () { m.remove(); });
  });

  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

  // ---------- 範囲の指定 ----------
  $('lensCrop').addEventListener('click', function () {
    if (!lastImage || !src) { status('先に読みたいページで ⌥⇧D を押して、画面を撮ってください。', 'warn'); return; }
    var origin = src.origin, rect = cfg.crops[origin] || null;
    var m = modal(
      '<h2>読む範囲</h2><p class="hint">本文のある所をドラッグで囲みます。' + escapeHtml(origin) + ' では次からこの範囲だけを読みます。</p>' +
      '<div class="lens-cropwrap"><img alt="撮った画面"><div class="lens-rect" hidden></div></div>' +
      '<div class="lens-row"><button type="button" class="primary" id="lcOk">この範囲で読み直す</button><button type="button" id="lcClear">範囲を解除</button><button type="button" id="lcCancel">やめる</button></div>');
    var wrap = m.querySelector('.lens-cropwrap'), img = wrap.querySelector('img'), box = wrap.querySelector('.lens-rect');
    img.src = lastImage;
    function draw(r) {
      if (!r) { box.hidden = true; return; }
      box.hidden = false;
      box.style.left = r.x * 100 + '%'; box.style.top = r.y * 100 + '%'; box.style.width = r.w * 100 + '%'; box.style.height = r.h * 100 + '%';
    }
    draw(rect);
    var start = null;
    function pt(e) { var b = img.getBoundingClientRect(); return { x: Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)), y: Math.max(0, Math.min(1, (e.clientY - b.top) / b.height)) }; }
    wrap.addEventListener('pointerdown', function (e) { e.preventDefault(); start = pt(e); wrap.setPointerCapture(e.pointerId); });
    wrap.addEventListener('pointermove', function (e) {
      if (!start) return;
      var p = pt(e);
      rect = { x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) };
      draw(rect);
    });
    wrap.addEventListener('pointerup', function () { start = null; if (rect && (rect.w < 0.02 || rect.h < 0.02)) { rect = null; draw(null); } });
    m.querySelector('#lcOk').addEventListener('click', function () {
      if (rect) cfg.crops[origin] = rect; else delete cfg.crops[origin];
      save(); m.remove();
      handle(lastImage, src, false);
    });
    m.querySelector('#lcClear').addEventListener('click', function () { rect = null; draw(null); });
    m.querySelector('#lcCancel').addEventListener('click', function () { m.remove(); });
  });
})();
