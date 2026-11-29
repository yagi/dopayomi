// 画面写真から本文を起こす。端末内（NDLOCR-Lite）と Claude API の2通り
(function () {
  'use strict';

  function loadImage(src) {
    return new Promise(function (res, rej) {
      var img = new Image();
      img.onload = function () { res(img); };
      img.onerror = function () { rej(new Error('画像を読み込めませんでした')); };
      img.src = src;
    });
  }

  // rect は画像に対する割合 {x, y, w, h}。なければ全体
  function crop(img, rect, maxLong) {
    var sx = 0, sy = 0, sw = img.naturalWidth, sh = img.naturalHeight;
    if (rect) { sx = Math.round(rect.x * sw); sy = Math.round(rect.y * sh); sw = Math.max(1, Math.round(rect.w * sw)); sh = Math.max(1, Math.round(rect.h * sh)); }
    var k = maxLong && Math.max(sw, sh) > maxLong ? maxLong / Math.max(sw, sh) : 1;
    var c = document.createElement('canvas');
    c.width = Math.round(sw * k); c.height = Math.round(sh * k);
    var g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c;
  }

  // ---------- 端末内: NDLOCR-Lite を別スレッドで ----------
  var worker = null, seq = 0, waiting = {};
  function getWorker() {
    if (worker) return worker;
    worker = new Worker(chrome.runtime.getURL('ndl-worker.js'), { type: 'module' });
    worker.onmessage = function (e) {
      var m = e.data, w = m.id != null ? waiting[m.id] : null;
      if (m.type === 'progress') { Object.keys(waiting).forEach(function (k) { waiting[k].progress(m); }); return; }
      if (!w) return;
      delete waiting[m.id];
      if (m.type === 'error') w.reject(new Error(m.message)); else w.resolve(m);
    };
    worker.onerror = function (e) {
      Object.keys(waiting).forEach(function (k) { waiting[k].reject(new Error('読み取りの処理が止まりました（' + (e.message || 'worker error') + '）')); delete waiting[k]; });
      worker = null;
    };
    return worker;
  }
  function call(msg, transfer, progress) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      waiting[id] = { resolve: resolve, reject: reject, progress: progress || function () {} };
      msg.id = id;
      getWorker().postMessage(msg, transfer || []);
    });
  }
  async function ndl(canvas, progress, base) {
    var bmp = await createImageBitmap(canvas);
    var r = await call({ type: 'read', bitmap: bmp, base: base || undefined }, [bmp], progress);
    return { text: r.text, startsPara: r.startsPara, vertical: r.vertical };
  }
  function warm(progress, base) { return call({ type: 'warm', base: base || undefined }, [], progress); }

  // ---------- Claude API ----------
  var PROMPT = [
    'これは電子書籍やウェブページを表示した画面の写真です。写っている本文を、読む順番どおりに書き起こしてください。',
    '- 縦書きなら右の行から左へ、横書きなら上から下へ読みます。段組みがあれば段の順に読みます。',
    '- 本文だけを書きます。メニュー、ボタン、ヘッダー、ページ番号、柱（欄外の書名や章題）、広告、画像の説明は書きません。',
    '- ルビ（ふりがな）は書きません。親文字だけを書きます。',
    '- 行の折り返しでは改行しません。段落の切れ目だけで改行します。',
    '- 縦書きのダッシュは「――」と書きます。',
    '- 最初の行が字下げされておらず、前のページから続く段落の途中だと思われるときは、本文の前に「〔続き〕」とだけ書いた行を置きます。',
    '- 誤字に見えても直さず、写っているとおりに書きます。',
    '- 書き起こした本文以外は何も書きません。読める本文がなければ、何も書かずに返します。'
  ].join('\n');

  async function claude(canvas, opt) {
    if (!opt.apiKey) throw new Error('Claude API のキーが設定されていません（設定から入れてください）');
    var c = canvas;
    if (Math.max(c.width, c.height) > 2576) {   // 高解像度対応モデルの上限に合わせて縮める
      var k = 2576 / Math.max(c.width, c.height), d = document.createElement('canvas');
      d.width = Math.round(c.width * k); d.height = Math.round(c.height * k);
      d.getContext('2d').drawImage(c, 0, 0, d.width, d.height); c = d;
    }
    var data = c.toDataURL('image/png').split(',')[1];
    if (data.length > 9.5e6) data = c.toDataURL('image/jpeg', 0.92).split(',')[1];
    var media = data.charAt(0) === '/' ? 'image/jpeg' : 'image/png';
    var res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': opt.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: opt.model || 'claude-sonnet-5-5',
        max_tokens: 4096,
        messages: [{ role: 'user', content: [
          { type: 'image', source: { type: 'base64', media_type: media, data: data } },
          { type: 'text', text: PROMPT }
        ] }]
      })
    });
    var j = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error('Claude API: ' + ((j.error && j.error.message) || res.status));
    var text = (j.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('').trim();
    var cont = /^〔続き〕\s*/.test(text);
    text = text.replace(/^〔続き〕\s*/, '').replace(/\n{2,}/g, '\n').trim();
    return { text: text, startsPara: !cont };
  }

  // 2つの文がほぼ同じか（めくれていないページを見分ける）
  function similar(a, b) {
    a = (a || '').replace(/\s/g, ''); b = (b || '').replace(/\s/g, '');
    if (!a || !b) return false;
    var grams = function (s) { var m = {}; for (var i = 0; i < s.length - 1; i++) m[s.substr(i, 2)] = 1; return m; };
    var A = grams(a), B = grams(b), inter = 0, na = 0, nb = 0, k;
    for (k in A) { na++; if (B[k]) inter++; }
    for (k in B) nb++;
    return inter / Math.max(1, Math.min(na, nb)) > 0.85 && Math.min(na, nb) / Math.max(na, nb) > 0.7;
  }

  window.LensOCR = { loadImage: loadImage, crop: crop, ndl: ndl, warm: warm, claude: claude, similar: similar };
})();
