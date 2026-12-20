// Dopayomi 端末に送る: 本を区切って端末用のデータ（book.bin）を作り、USB（Web Serial）で送る。読んだ位置も同期する。
// 区切りは Dopayomi 本体と同じ seg.js を使い、設定（localStorage の rsvp-ja-2）と読んだ位置（dopayomi-progress）も本体と共有する。
// データの形と通信は FORMAT.md を参照。
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };

  // ================= 本体と共有しているもの =================
  // 本体の index.html と同じ既定値・同じ保存先。本体側を変えたらここも合わせる
  var ST_DEFAULT = { mode: 'bunsetsu', cpm: 1300, maxLen: 5, wordMax: 12, latinMax: 12, pause: 1.2, sfont: 'auto', skin: 'dopa', fsKanji: 70, fsKana: 65, merge: true, terms: '', auto: true };
  var st = Object.assign({}, ST_DEFAULT);
  try { Object.assign(st, JSON.parse(localStorage.getItem('rsvp-ja-2') || 'null') || {}); } catch (e) {}
  var PROG_KEY = 'dopayomi-progress';
  function loadProgress() { try { return JSON.parse(localStorage.getItem(PROG_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveProgressOf(id, p) {   // 本体が開いていると、本体の保存で上書きされることがある
    var all = loadProgress(); all[id] = p;
    try { localStorage.setItem(PROG_KEY, JSON.stringify(all)); } catch (e) {}
  }
  function assignStarts(chunks, text) {   // 本体の assignStarts() と同じ
    var p = 0;
    chunks.forEach(function (c) {
      while (p < text.length && /\s/.test(text[p])) p++;
      c.start = p;
      for (var k = 0; k < c.t.length - (c.add || 0) && p < text.length; k++) {   // 区切りの末尾に足したハイフン（add 字）は本文にない
        while (p < text.length && /\s/.test(text[p]) && !/\s/.test(c.t[k])) p++;
        p++;
      }
    });
  }
  function rubyBases(text, ruby) {   // 本体の rubyBases() と同じ
    var seen = {}, out = [];
    (ruby || []).forEach(function (r) {
      var t = text.slice(r[0], r[1]);
      if (t.length >= 2 && !seen[t]) { seen[t] = 1; out.push(t); }
    });
    return out;
  }

  // ================= 書棚 =================
  var books = [], sel = null;
  function dbOpen() {
    return new Promise(function (res) {
      try {
        var r = indexedDB.open('dopayomi', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('books', { keyPath: 'id' }); };
        r.onsuccess = function () { res(r.result); };
        r.onerror = function () { res(null); };
      } catch (e) { res(null); }
    });
  }
  function userBooks() {
    return dbOpen().then(function (db) {
      if (!db) return [];
      return new Promise(function (res) {
        try {
          var q = db.transaction('books', 'readonly').objectStore('books').getAll();
          q.onsuccess = function () { res(q.result || []); };
          q.onerror = function () { res([]); };
        } catch (e) { res([]); }
      });
    });
  }
  var shelfReady = Promise.resolve();
  function loadShelf() {
    return shelfReady = loadShelfNow();
  }
  function loadShelfNow() {
    var bundled = fetch('../books/index.json').then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    return Promise.all([bundled, userBooks()]).then(function (r) {
      // rev は本文の版（自分で追加した本は本体で本文を直すたびに1増える。同梱の本は0）
      books = r[1].map(function (b) { return { id: b.id, title: b.title, author: b.author, kind: 'user', rev: b.rev || 0, text: b.text, ruby: b.ruby || [] }; })
        .concat(r[0].map(function (b) { return { id: b.id, title: b.title, author: b.author, kind: 'aozora', rev: 0 }; }));
      renderShelf();
      pruneSizes();
      queueSizes();
    });
  }
  function loadText(b) {
    if (typeof b.text === 'string') return Promise.resolve(b);
    var ruby = fetch('../books/' + b.id + '.ruby.json').then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    return fetch('../books/' + b.id + '.txt').then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.text();
    }).then(function (t) {
      return ruby.then(function (rb) { b.ruby = rb; b.text = t.replace(/\n+$/, ''); return b; });
    });
  }
  function pctText(p) { return !p ? '未読' : p.done ? '読了' : Math.max(1, Math.round((p.pct || 0) * 100)) + '%'; }
  function kb(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB'; }
  // 端末に入っている本の一覧（大きさ・位置・消すボタン）
  function renderDevice() {
    var box = $('devBox'), ul = $('devList'), list = devBooks();
    box.hidden = !link || !dev;
    if (box.hidden) { $('logBox').hidden = true; $('logNote').textContent = ''; return; }
    ul.textContent = '';
    $('devUsage').textContent = list.length + '冊' + (dev.fs ? '・' + kb(dev.fs.used) + '／' + kb(dev.fs.total) + ' 使用' : '');
    if (!list.length) { var e = document.createElement('li'); e.className = 'muted'; e.textContent = '本は入っていません'; ul.appendChild(e); }
    list.forEach(function (d) {
      var b = books.filter(function (x) { return x.id === d.id; })[0];
      var li = document.createElement('li');
      var t = document.createElement('span'); t.className = 't';
      t.textContent = (b ? b.title : d.title || d.id) + (b ? '' : '（書棚にない本）');
      var st = document.createElement('span'); st.className = 's';
      var pct = b && b.text ? Math.round((d.offset || 0) * 100 / Math.max(1, b.text.length)) + '%' : '';
      st.textContent = [d.cur ? '開いている' : '', d.done ? '読了' : pct, d.size ? kb(d.size) : ''].filter(Boolean).join('・');
      var del = document.createElement('button'); del.className = 'sub'; del.textContent = '消す';
      del.addEventListener('click', function () { deleteBook(d, t.textContent); });
      li.appendChild(t); li.appendChild(st); li.appendChild(del);
      ul.appendChild(li);
    });
  }
  // ---- 電池の記録 ----
  // 端末の LOG: { now, log: [[内部時計の秒, 電圧mV, 種類, flags], …] }。種類 1 起動 2 起床 3 就寝 4 USB つながる 5 USB 切れる 6 定期（5分）
  var EV = { 1: '起動', 2: '起床', 3: '就寝', 4: 'USB 接続', 5: 'USB 切断', 6: '定期' };
  function dur(sec) {
    sec = Math.max(0, Math.round(sec));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    return h ? h + '時間' + m + '分' : m ? m + '分' : sec + '秒';
  }
  // 端末の記録は256件で流れるので、つなぐたびにブラウザ（localStorage）へ溜めていく。
  // 端末の内部時計は電源を切ると0に戻るので、記録を「区間」（起動から次の起動まで）に分けて持つ。
  // 区間には、内部時計の0がいつだったか（epoch、ブラウザの時計のミリ秒）を付ける。今続いている区間だけは、
  // 端末の now とブラウザの時計から求められる。内部時計は数%ずれうるので、epoch は突き合わせにはゆるく使い、
  // 区間の最初の記録（秒・電圧・種類）が同じなら同じ区間とみなす
  var BATT_KEY = 'dopayomi-device-battery', BATT_MAX = 20000;
  function loadBatt() { try { var v = JSON.parse(localStorage.getItem(BATT_KEY) || 'null'); return v && v.segs ? v : { segs: [] }; } catch (e) { return { segs: [] }; } }
  function saveBatt(v) {
    var n = 0;
    for (var i = v.segs.length - 1; i >= 0; i--) { n += v.segs[i].e.length; if (n > BATT_MAX) { v.segs = v.segs.slice(i + 1); break; } }
    try { localStorage.setItem(BATT_KEY, JSON.stringify(v)); } catch (e) {}
  }
  function splitSegs(raw) {   // 端末の記録 [[t,mv,ev,flags],…] を区間に分ける
    var segs = [];
    raw.forEach(function (e, i) {
      var p = raw[i - 1];
      if (!p || e[2] === 1 || e[0] < p[0]) segs.push([]);
      segs[segs.length - 1].push(e);
    });
    return segs;
  }
  function mergeBatt(r) {
    var B = loadBatt(), segs = splitSegs(r.log), nowMs = Date.now(), added = 0;
    segs.forEach(function (es, k) {
      var isLast = k === segs.length - 1;
      var epoch = isLast ? nowMs - r.now * 1000 : null;
      var head = es[0].join(',');
      var m = B.segs.filter(function (sg) { return sg.e.some(function (x) { return x.join(',') === head; }); })[0];
      if (!m) { m = { epoch: epoch, e: [] }; B.segs.push(m); }
      if (epoch != null) m.epoch = epoch;
      var have = {};
      m.e.forEach(function (x) { have[x.join(',')] = 1; });
      es.forEach(function (x) { if (!have[x.join(',')]) { m.e.push(x); added++; } });
      m.e.sort(function (a, b) { return a[0] - b[0]; });
    });
    // 時刻のわかる区間は時刻順、わからない区間は前に置く
    B.segs.sort(function (a, b) { return (a.epoch == null ? -Infinity : a.epoch) - (b.epoch == null ? -Infinity : b.epoch); });
    saveBatt(B);
    return added;
  }
  function battList() {   // 溜めた記録を、区切りの印つきの一列にする
    var L = [];
    loadBatt().segs.forEach(function (sg) {
      sg.e.forEach(function (x, i) { L.push({ t: x[0], mv: x[1], ev: x[2], usb: !!(x[3] & 1), bright: [1, 2, 3, 4, 5, 10, 20, 64][((x[3] >> 1) & 3) | ((x[3] >> 5) & 4)], playing: !!(x[3] & 8), cpm: 600 + ((x[3] >> 4) & 7) * 300, brk: i === 0, at: sg.epoch != null ? sg.epoch + x[0] * 1000 : null }); });
    });
    return L;
  }
  function fetchBatt() {
    return command('LOG', 5000).then(function (l) { return mergeBatt(JSON.parse(l)); });
  }
  function exportLog() {   // 溜めた記録をそのまま JSON で保存する（分析用）
    var v = loadBatt(), d = new Date();
    v.exported = d.toISOString();
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(v)], { type: 'application/json' }));
    a.download = 'dopayomi-battery-' + d.getFullYear() + ('0' + (d.getMonth() + 1)).slice(-2) + ('0' + d.getDate()).slice(-2) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }
  function showLog() {
    if (!link) return;
    fetchBatt().then(function () {
      var L = battList();
      $('logBox').hidden = false;
      $('logNote').textContent = 'ブラウザに ' + L.length + '件';
      drawLog(L);
      tableLog(L);
    }).catch(function (e) { log('電池の記録を読めませんでした: ' + (e.message || e)); });
  }
  // 起動で区切りながら、横軸を通しの時間にならべる
  function layoutLog(L) {
    var x = 0, out = [];
    L.forEach(function (e, i) {
      var p = L[i - 1], brk = !p || e.brk || e.ev === 1 || e.t < p.t;
      if (p) x += brk ? 600 : e.t - p.t;   // 区切りは10分ぶん空ける
      out.push({ e: e, x: x, brk: brk });
    });
    return out;
  }
  function drawLog(L) {
    var svg = $('logChart'), W = 640, H = 220, P = 34, NS = 'http://www.w3.org/2000/svg';
    svg.textContent = '';
    if (L.length < 2) return;
    var pts = layoutLog(L), X = pts[pts.length - 1].x || 1;
    var mvs = L.map(function (e) { return e.mv; }).filter(function (v) { return v > 0; });
    var lo = Math.floor((Math.min.apply(null, mvs) - 20) / 50) * 50, hi = Math.ceil((Math.max.apply(null, mvs) + 20) / 50) * 50;
    function sx(x) { return P + (W - P - 6) * x / X; }
    function sy(v) { return H - 18 - (H - 26) * (v - lo) / Math.max(1, hi - lo); }
    function el(n, a) { var e = document.createElementNS(NS, n); for (var k in a) e.setAttribute(k, a[k]); svg.appendChild(e); return e; }
    // 帯: 眠っていた間（就寝→次）、USB の間
    pts.forEach(function (p, i) {
      var q = pts[i + 1];
      if (!q || q.brk) return;
      if (p.e.ev === 3) el('rect', { x: sx(p.x), y: 4, width: Math.max(1, sx(q.x) - sx(p.x)), height: H - 22, fill: '#4a2766', opacity: .55 });
      else if (p.e.usb) el('rect', { x: sx(p.x), y: 4, width: Math.max(1, sx(q.x) - sx(p.x)), height: H - 22, fill: '#22e6ff', opacity: .15 });
    });
    for (var v = lo; v <= hi; v += 50) {
      el('line', { x1: P, x2: W - 6, y1: sy(v), y2: sy(v), stroke: '#4a2766', 'stroke-width': .5 });
      if ((v - lo) % 100 === 0) { var t = el('text', { x: 2, y: sy(v) + 4, fill: '#b9a6c9', 'font-size': 10 }); t.textContent = (v / 1000).toFixed(2) + 'V'; }
    }
    var d = '';
    pts.forEach(function (p) { if (p.e.mv > 0) d += (p.brk || !d ? 'M' : 'L') + sx(p.x).toFixed(1) + ' ' + sy(p.e.mv).toFixed(1) + ' '; });
    el('path', { d: d, fill: 'none', stroke: '#ff2e88', 'stroke-width': 1.6, 'vector-effect': 'non-scaling-stroke' });
    var tt = el('text', { x: W - 6, y: H - 4, fill: '#b9a6c9', 'font-size': 10, 'text-anchor': 'end' }); tt.textContent = '通しで ' + dur(X);
  }
  // 区間ごとの表: 眠っていた間と、電池で起きていた間の電圧の変化
  function tableLog(L) {
    var tb = $('logTable'), rows = [];
    for (var i = 1; i < L.length; i++) {
      var a = L[i - 1], b = L[i];
      if (b.brk || b.ev === 1 || b.t < a.t) continue;
      var kind = a.ev === 3 ? '眠っていた' : a.usb ? 'USB でつながっていた' : '電池で起きていた';
      var last = rows[rows.length - 1];
      if (last && last.kind === kind && kind !== '眠っていた' && last.end === a) { last.end = b; continue; }   // 起きている間の定期記録はまとめる
      rows.push({ kind: kind, start: a, end: b });
    }
    tb.textContent = '';
    var head = tb.insertRow();
    ['', 'いつ', '長さ', '電圧', '差', '1時間あたり'].forEach(function (h) { var c = document.createElement('th'); c.textContent = h; head.appendChild(c); });
    rows.slice(-30).reverse().forEach(function (r) {
      var sec = r.end.t - r.start.t, dmv = r.end.mv - r.start.mv;
      var tr = tb.insertRow();
      var at = r.start.at != null ? new Date(r.start.at) : null;
      var when = at ? (at.getMonth() + 1) + '/' + at.getDate() + ' ' + at.getHours() + ':' + ('0' + at.getMinutes()).slice(-2) : '—';
      [r.kind, when, dur(sec), r.start.mv + ' → ' + r.end.mv + 'mV', (dmv > 0 ? '+' : '') + dmv + 'mV', sec >= 600 ? (dmv * 3600 / sec).toFixed(1) + 'mV' : '—']
        .forEach(function (v) { tr.insertCell().textContent = v; });
    });
  }

  function deleteBook(d, name) {
    if (!link) return;
    if (!confirm('端末から「' + name + '」を消しますか？\n書棚の本と、ブラウザ側の読んだ位置はそのまま残ります（端末の方が先まで読んでいた分は、つないだときに書棚へ取り込み済みです）。')) return;
    command('DEL ' + d.id).then(function (r) {
      if (r !== 'OK') throw new Error('端末の返事: ' + r);
      return command('INFO');
    }).then(function (l) {
      dev = JSON.parse(l); setStatus(devSummary()); renderShelf();
      log('端末から「' + name + '」を消しました。');
    }).catch(function (e) { log('消せませんでした: ' + (e.message || e)); });
  }
  function renderShelf() {
    renderDevice();
    var prog = loadProgress(), ul = $('shelf');
    ul.textContent = '';
    books.forEach(function (b) {
      var li = document.createElement('li');
      if (sel && sel.id === b.id) li.className = 'sel';
      var t = document.createElement('span'); t.className = 't';
      t.textContent = (b.title || '（無題）') + (b.author ? '　' + b.author : '');
      var s = document.createElement('span'); s.className = 's';
      var marks = (b.kind === 'user' ? ['追加'] : []).concat(pctText(prog[b.id]));
      var db = devBook(b.id);
      if (db) marks.push(db.cur ? '端末で開いている' : '端末に入っている');
      var z = sizeCache[b.id + '|' + sizeSettings()];   // 今の書体・大きさ・区切り方で作ったときの大きさ（送る形式で）
      if (z) marks.push(kb(dev && !dev.dpy2 ? z.d1 : z.d2));
      s.textContent = marks.join('・');
      li.appendChild(t); li.appendChild(s);
      li.addEventListener('click', function () { select(b); });
      ul.appendChild(li);
    });
  }

  // 書棚の本の大きさ：送るときと同じ作り方で、裏で 1 冊ずつ作って測る（書体・大きさ・区切り方を変えたら測り直す）。
  // 測った結果は本ごとに localStorage に残し、本文と設定が同じなら次からは測らない。書棚にない本の分は消す
  var SIZES_KEY = 'dopayomi-device-sizes';
  var sizeCache = {}, sizeQueue = [], sizeBusy = false, sizeTimer = 0;
  function sizeSettings() {   // 大きさを変える設定
    return [view.font, view.size, st.fsKanji, st.fsKana, st.mode, st.maxLen, st.merge, st.auto, st.terms, st.wordMax, st.latinMax].join('|');
  }
  function textHash(s) {   // 本文が変わったかを見るため（FNV-1a と長さ）
    var h = 2166136261;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36) + '.' + s.length;
  }
  function loadSizes() { try { return JSON.parse(localStorage.getItem(SIZES_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveSizes(all) { try { localStorage.setItem(SIZES_KEY, JSON.stringify(all)); } catch (e) {} }
  function pruneSizes() {   // もう書棚にない本の分を消す
    var all = loadSizes(), ids = {}, changed = false;
    books.forEach(function (b) { ids[b.id] = 1; });
    Object.keys(all).forEach(function (id) { if (!ids[id]) { delete all[id]; changed = true; } });
    if (changed) saveSizes(all);
  }
  function queueSizes() {
    clearTimeout(sizeTimer);
    sizeTimer = setTimeout(function () { sizeQueue = books.slice(); if (!sizeBusy) nextSize(); }, 600);
  }
  function nextSize() {
    var b = sizeQueue.shift();
    if (!b) { sizeBusy = false; return; }
    sizeBusy = true;
    var set = sizeSettings(), k = b.id + '|' + set;
    if (sizeCache[k]) { nextSize(); return; }
    loadText(b).then(function () {
      var key = set + '|' + textHash(b.text), saved = loadSizes()[b.id];
      if (saved && saved.key === key) { sizeCache[k] = saved; renderShelf(); return; }   // 前に測ったまま
      return new Promise(function (res) { setTimeout(res, 30); })   // 1 冊ごとに画面へ戻す
        .then(function () { return segmentBook(b); }).then(function (chunks) {
          var bin = encodeBook(b, chunks), z = { key: key, d1: bin.bytes.length, d2: toDpy2(bin.bytes).length };
          sizeCache[k] = z;
          var all = loadSizes(); all[b.id] = z; saveSizes(all);
          renderShelf();
        });
    }).catch(function () {}).then(nextSize);
  }

  // ================= 区切り =================
  var kuro = null;
  function loadKuromoji() {   // 品詞モードのときだけ
    if (kuro) return kuro;
    kuro = new Promise(function (res) {
      var s = document.createElement('script');
      s.src = '../kuromoji.js';
      s.onload = function () {
        window.kuromoji.builder({ dicPath: '../dict/' }).build(function (err, tk) { res(err ? null : tk); });
      };
      s.onerror = function () { res(null); };
      document.head.appendChild(s);
    });
    return kuro;
  }
  function segmentBook(b) {
    var pre = st.mode === 'pos' ? loadKuromoji() : Promise.resolve(null);
    return pre.then(function (tk) {
      var mode = st.mode === 'pos' && !tk ? 'bunsetsu' : st.mode;
      var parser = st.mode === 'pos' && tk ? { parse: function (s) { return posPhrases(tk.tokenize(s)); } } : window.BudouXJa;
      var terms = (st.terms || '').split(/[\s、,，]+/).filter(Boolean).concat(rubyBases(b.text, b.ruby));
      var chunks = segment(b.text, mode, st.maxLen, { merge: st.merge, parser: parser, auto: st.auto, terms: terms, wordMax: st.wordMax, latinMax: st.latinMax >= 21 ? Infinity : st.latinMax });
      assignStarts(chunks, b.text);
      return chunks;
    });
  }

  // ================= 文字の画像 =================
  var COLORS = [   // 本体の見た目の「表示窓」の色
    { id: 'dopa', name: 'ドパ（黒地に白）', fg: '#fbf6ff', bg: '#000000' },
    { id: 'tachisto', name: '計器', fg: '#f1eee2', bg: '#121211' },
    { id: 'night', name: '夜', fg: '#e2ddd2', bg: '#0c0c0d' },
    { id: 'paper', name: '紙（白地に黒）', fg: '#1e1d1a', bg: '#f6f4ef' },
    { id: 'classic', name: '標準', fg: '#1b2330', bg: '#ffffff' }
  ];
  var FONTS = {
    gothic: '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic", YuGothic, Meiryo, "Noto Sans JP", "Noto Sans CJK JP", sans-serif',
    mincho: '"Hiragino Mincho ProN", "Yu Mincho", YuMincho, "Noto Serif JP", "Noto Serif CJK JP", serif'
  };
  var RE_KANA = /[ぁ-ヿ、。，．！？!?…‥「」『』（）()\[\]【】〈〉《》“”‘’:：・,.;；]/;   // 本体でかなの大きさを使う文字
  var RE_LEAD = /^[「『（(\[【〈《“‘、。，．！？!?…‥,.;；:：・\s]+/;   // 本体の show() と同じ
  var RE_TRAIL = /[」』）)\]】〉》”’、。，．！？!?…‥,.;；:：・\s]+$/;
  var view = { color: null, font: 'gothic', size: 40 };
  var SIZE_KEY = 'dopayomi-device-size';   // このページで選んだ文字の大きさを覚えておく
  function defaultSize() {
    var v = +localStorage.getItem(SIZE_KEY);
    return v >= 24 && v <= 64 ? v : 36;
  }

  function glyphMaker() {
    var H = Math.round(view.size * 1.25), cache = {}, list = [];
    var cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
    function get(ch) {
      if (cache[ch] !== undefined) return cache[ch];
      var px = RE_KANA.test(ch) ? view.size * st.fsKana / st.fsKanji : view.size;
      var font = '700 ' + px.toFixed(1) + 'px ' + FONTS[view.font];
      ctx.font = font;
      var w = Math.max(1, Math.ceil(ctx.measureText(ch).width));
      if (/\s/.test(ch)) w = Math.round(view.size / 3);
      cv.width = w; cv.height = H;
      ctx.font = font; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = '#fff';
      ctx.clearRect(0, 0, w, H);
      if (!/\s/.test(ch)) ctx.fillText(ch, 0, Math.round(H * 0.8));
      var a = ctx.getImageData(0, 0, w, H).data, rb = (w + 3) >> 2, bits = new Uint8Array(rb * H);
      for (var y = 0; y < H; y++) for (var x = 0; x < w; x++) {
        var v = a[(y * w + x) * 4 + 3] >> 6;   // 濃さを 0〜3 に
        if (v) bits[y * rb + (x >> 2)] |= v << (6 - 2 * (x & 3));
      }
      cache[ch] = list.length;
      list.push({ w: w, bits: bits });
      return cache[ch];
    }
    return { H: H, get: get, list: list };
  }

  // メニューに出す題名の画像（本と同じ書体で、画面の幅に収まる大きさ）
  function titleImage(title) {
    var cv = document.createElement('canvas'), ctx = cv.getContext('2d', { willReadFrequently: true });
    var px = 20, font, w;
    for (; px >= 12; px -= 2) {
      font = '700 ' + px + 'px ' + FONTS[view.font];
      ctx.font = font;
      w = Math.ceil(ctx.measureText(title).width);
      if (w <= 228) break;
    }
    w = Math.max(1, Math.min(228, w));
    var H = Math.round(px * 1.3);
    cv.width = w; cv.height = H;
    ctx.font = font; ctx.fillStyle = '#fff'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, 0, Math.round(H * 0.82), 228);
    var a = ctx.getImageData(0, 0, w, H).data, rb = (w + 3) >> 2, out = new Uint8Array(4 + rb * H);
    out[0] = w & 255; out[1] = w >> 8; out[2] = H & 255; out[3] = H >> 8;
    for (var y = 0; y < H; y++) for (var x = 0; x < w; x++) {
      var v = a[(y * w + x) * 4 + 3] >> 6;
      if (v) out[4 + y * rb + (x >> 2)] |= v << (6 - 2 * (x & 3));
    }
    return out;
  }

  function unitParts(t) {
    var lead = (t.match(RE_LEAD) || [''])[0], rest = t.slice(lead.length);
    var trail = (rest.match(RE_TRAIL) || [''])[0];
    if (lead.length + trail.length >= t.length) lead = trail = '';
    return { lead: lead.length, trail: trail.length };
  }
  function pauseKind(c) {   // seg.js の duration() と同じ判定
    if (c.para) return 3;
    if (/[。．！？!?…]/.test(c.t.slice(-2))) return 2;
    if (/[、，,;；]$/.test(c.t)) return 1;
    return 0;
  }
  function rgb565(hex) {
    var n = parseInt(hex.slice(1), 16);
    return ((n >> 19) & 31) << 11 | ((n >> 10) & 63) << 5 | ((n >> 3) & 31);
  }
  function encodeBook(b, chunks) {
    var g = glyphMaker(), units = [];
    chunks.forEach(function (c, i) {
      var ids = Array.from(c.t).map(g.get);
      var prev = chunks[i - 1];
      var first = i === 0 || prev.para || /[。．！？!?…]/.test(prev.t.slice(-2));
      var pp = unitParts(c.t);
      units.push({ flags: (first ? 1 : 0) | (c.para ? 2 : 0), pause: pauseKind(c), n: plainLen(c.t), start: c.start, ids: ids,
                   lead: Array.from(c.t.slice(0, pp.lead)).length, trail: Array.from(c.t.slice(c.t.length - pp.trail)).length });
    });
    var gIdx = 8 * g.list.length, gData = 0;
    g.list.forEach(function (x) { gData += x.bits.length; });
    var uIdx = 4 * units.length, uData = 0;
    units.forEach(function (u) { uData += 12 + 2 * u.ids.length; });
    var timg = titleImage(b.title || '');
    var HDR = 256, total = HDR + gIdx + gData + uIdx + uData + timg.length;
    var buf = new ArrayBuffer(total), dv = new DataView(buf), u8 = new Uint8Array(buf);
    var o = { gi: HDR, gd: HDR + gIdx, ui: HDR + gIdx + gData, ud: HDR + gIdx + gData + uIdx };
    function str(at, s, max) { var e = new TextEncoder().encode(s); u8.set(e.slice(0, max - 1), at); }
    u8.set([68, 80, 89, 49], 0);   // DPY1
    dv.setUint16(4, 1, true); dv.setUint16(6, g.H, true);
    dv.setUint32(8, g.list.length, true); dv.setUint32(12, units.length, true);
    dv.setUint32(16, o.gi, true); dv.setUint32(20, o.gd, true); dv.setUint32(24, o.ui, true); dv.setUint32(28, o.ud, true);
    dv.setUint32(32, b.text.length, true);
    dv.setUint16(36, Math.round(st.pause * 100), true); dv.setUint16(38, st.cpm, true);
    dv.setUint16(40, rgb565(view.color.fg), true); dv.setUint16(42, rgb565(view.color.bg), true);
    str(56, b.id, 64); str(120, String(b.rev || 0), 24); str(144, b.title || '', 112);
    dv.setUint32(44, total - timg.length, true);   // 題名の画像は末尾に置く
    u8.set(timg, total - timg.length);
    var p = 0;
    g.list.forEach(function (x, i) {
      dv.setUint16(o.gi + 8 * i, x.w, true); dv.setUint32(o.gi + 8 * i + 4, p, true);
      u8.set(x.bits, o.gd + p); p += x.bits.length;
    });
    p = 0;
    units.forEach(function (u, i) {
      dv.setUint32(o.ui + 4 * i, p, true);
      var at = o.ud + p;
      u8[at] = u.flags; u8[at + 1] = u.pause; dv.setUint16(at + 2, u.n, true); dv.setUint32(at + 4, u.start, true);
      dv.setUint16(at + 8, u.ids.length, true); u8[at + 10] = u.lead; u8[at + 11] = u.trail;
      u.ids.forEach(function (id, k) { dv.setUint16(at + 12 + 2 * k, id, true); });
      p += 12 + 2 * u.ids.length;
    });
    return { bytes: u8, glyphs: g.list.length, units: units.length, H: g.H };
  }

  // DPY1 → DPY2（FORMAT.md の「DPY2」）。中身は同じで小さい。端末が INFO で dpy2 を返すときだけ使う
  function toDpy2(b1) {
    var dv1 = new DataView(b1.buffer, b1.byteOffset, b1.byteLength);
    function r16(p) { return dv1.getUint16(p, true); }
    function r32(p) { return dv1.getUint32(p, true); }
    var H = r16(6), ng = r32(8), nu = r32(12), gi = r32(16), gd = r32(20), ui = r32(24), ud = r32(28), tl = r32(32);
    var tOff = r32(44), pause = r16(36), BLK = 64, P100 = [0, 125, 250, 400];
    var U = [], use = new Uint32Array(ng);
    for (var i = 0; i < nu; i++) {
      var at = ud + r32(ui + 4 * i), cnt = r16(at + 8), ids = [];
      for (var k = 0; k < cnt; k++) { var g = r16(at + 12 + 2 * k); ids.push(g); use[g]++; }
      U.push({ flags: b1[at], pause: b1[at + 1], n: r16(at + 2), start: r32(at + 4), lead: b1[at + 10], trail: b1[at + 11], ids: ids });
    }
    var order = []; for (i = 0; i < ng; i++) order.push(i);
    order.sort(function (a, c) { return use[c] - use[a] || a - c; });
    var newId = new Uint32Array(ng); order.forEach(function (g, k) { newId[g] = k; });
    var K = 255, best = -1;
    for (var t = 1; t < 256; t++) {
      if ((256 - t) * 256 < ng - t) continue;
      var s = 0; for (i = 0; i < ng; i++) s += use[i] * (newId[i] < t ? 1 : 2);
      if (best < 0 || s < best) { best = s; K = t; }
    }
    var heads = U.map(function (u, k) {
      var nxt = k + 1 < nu ? U[k + 1].start : tl;
      return [u.ids.length, u.flags, u.pause, u.n, u.lead, u.trail, nxt - u.start - u.ids.length];
    });
    var cntH = {}, firstAt = {};
    heads.forEach(function (h, k) {
      // gap は負にもなる（長い語を割って足したハイフンは本文にないので、次の start が字数より近い）
      if (h[0] < 1 || h[0] > 64 || h[6] < -32768 || h[6] > 32767) throw new Error('DPY2: 区切り ' + k + ' が変');
      if (Math.max.apply(null, h.slice(0, 6)) < 256 && h[6] >= -128 && h[6] <= 127) { var key = h.join(','); if (!cntH[key]) { cntH[key] = 0; firstAt[key] = k; } cntH[key]++; }
    });
    var common = Object.keys(cntH).sort(function (a, c) { return cntH[c] - cntH[a] || firstAt[a] - firstAt[c]; }).slice(0, 255);
    var cid = {}; common.forEach(function (key, k) { cid[key] = k; });
    var udat = [], idx = [];
    function p32(arr, v) { arr.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); }
    function weight(u) { return Math.max(Math.floor(u.n * 60000 * 85 / 100), 250 * 900) + Math.floor((u.pause < 4 ? P100[u.pause] : 0) * 60000 * pause / 10000); }
    U.forEach(function (u, k) {
      if (k % BLK === 0) {
        var w = 0; for (var j = k; j < Math.min(nu, k + BLK); j++) w += weight(U[j]);
        p32(idx, udat.length); p32(idx, u.start); p32(idx, w);
      }
      var h = heads[k], key = h.join(',');
      if (key in cid) udat.push(cid[key]);
      else {
        if (h[3] > 65535) throw new Error('DPY2: 区切り ' + k + ' が大きすぎる');
        udat.push(255, h[0], h[1], h[2], h[3] & 255, h[3] >> 8, h[4], h[5], h[6] & 255, (h[6] >> 8) & 255);
      }
      u.ids.forEach(function (g) {
        var r = newId[g];
        if (r < K) udat.push(r); else { r -= K; udat.push(K + (r >> 8), r & 255); }
      });
    });
    var ctab = []; common.forEach(function (key) { key.split(',').forEach(function (v) { ctab.push(+v & 255); }); });   // gap は符号つき 1 バイト
    // 字形：2 ビットの画素を 4 ビットの符号で詰める（0 と 3 の連続をまとめる）
    var gtab = [], gdat = [];
    order.forEach(function (g) {
      var w = r16(gi + 8 * g), off = gd + r32(gi + 8 * g + 4), rb = (w + 3) >> 2, px = [];
      if (w > 255) throw new Error('DPY2: 字の幅が 255 を超える');
      for (var y = 0; y < H; y++) for (var x = 0; x < w; x++) px.push((b1[off + y * rb + (x >> 2)] >> (6 - 2 * (x & 3))) & 3);
      var last = px.length - 1; while (last >= 0 && !px[last]) last--;
      var nib = [], q = 0;
      while (q <= last) {
        var v = px[q], e = q; while (e <= last && px[e] === v) e++;
        var r = e - q; q = e;
        if (v === 0) {
          while (r) {
            if (r <= 7) { nib.push(r - 1); r = 0; }
            else if (r <= 23) { nib.push(7, r - 8); r = 0; }
            else { var m = Math.min(r, 279); nib.push(8, (m - 24) >> 4, (m - 24) & 15); r -= m; }
          }
        } else if (v === 3) {
          while (r) {
            if (r <= 4) { nib.push(8 + r); r = 0; }
            else { var m2 = Math.min(r, 20); nib.push(13, m2 - 5); r -= m2; }
          }
        } else { while (r--) nib.push(13 + v); }
      }
      if (nib.length & 1) nib.push(0);
      p32(gtab, w | (gdat.length << 8));
      for (var z = 0; z < nib.length; z += 2) gdat.push((nib[z] << 4) | nib[z + 1]);
    });
    p32(gtab, gdat.length << 8);
    var title = tOff ? b1.subarray(tOff) : new Uint8Array(0);
    var HDR = 256, ngi = HDR, ngd = ngi + gtab.length, nui = ngd + gdat.length, nci = nui + idx.length, nud = nci + ctab.length;
    var nto = nud + udat.length, total = nto + title.length;
    var out = new Uint8Array(total), dv = new DataView(out.buffer);
    out.set(b1.subarray(0, HDR), 0);
    out.set([68, 80, 89, 50], 0);   // DPY2
    dv.setUint32(16, ngi, true); dv.setUint32(20, ngd, true); dv.setUint32(24, nui, true); dv.setUint32(28, nud, true);
    dv.setUint32(44, title.length ? nto : 0, true);
    out[51] = K; out[52] = common.length; out[53] = BLK; out[54] = 0; out[55] = 0;
    out.set(gtab, ngi); out.set(gdat, ngd); out.set(idx, nui); out.set(ctab, nci); out.set(udat, nud); out.set(title, nto);
    return out;
  }

  // 端末と同じ置き方で 1 区切りを描く（プレビュー用）
  function drawPreview(t) {
    var cv = $('preview'), ctx = cv.getContext('2d');
    var g = glyphMaker(), chars = Array.from(t), ids = chars.map(g.get), pp = unitParts(t);
    var leadN = Array.from(t.slice(0, pp.lead)).length, trailN = Array.from(t.slice(t.length - pp.trail)).length;
    var total = 0, leadW = 0, coreW = 0;
    ids.forEach(function (id, k) { var w = g.list[id].w; total += w; if (k < leadN) leadW += w; else if (k < ids.length - trailN) coreW += w; });
    var x0 = Math.floor((240 - coreW) / 2) - leadW, scale = 1, M = 4;
    if (x0 < M || x0 + total > 240 - M) { scale = total > 232 ? 232 / total : 1; x0 = Math.floor((240 - total * scale) / 2); }
    var y0 = Math.floor((135 - g.H) / 2), img = ctx.createImageData(240, 135), fg = view.color.fg, bg = view.color.bg;
    function c(hex, i) { return parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16); }
    for (var i = 0; i < 240 * 135; i++) { img.data[i * 4] = c(bg, 0); img.data[i * 4 + 1] = c(bg, 1); img.data[i * 4 + 2] = c(bg, 2); img.data[i * 4 + 3] = 255; }
    var gx = 0;
    ids.forEach(function (id) {
      var gl = g.list[id], rb = (gl.w + 3) >> 2;
      for (var sx = Math.floor(gx * scale); sx < Math.floor((gx + gl.w) * scale); sx++) {
        var xx = Math.floor(sx / scale) - gx;
        if (xx < 0 || xx >= gl.w) continue;
        for (var yy = 0; yy < g.H; yy++) {
          var v = (gl.bits[yy * rb + (xx >> 2)] >> (6 - 2 * (xx & 3))) & 3;
          if (!v) continue;
          var X = x0 + sx, Y = y0 + yy;
          if (X < 0 || X >= 240 || Y < 0 || Y >= 135) continue;
          var q = (Y * 240 + X) * 4;
          for (var ch = 0; ch < 3; ch++) img.data[q + ch] = Math.round((c(bg, ch) * (3 - v) + c(fg, ch) * v) / 3);
        }
      }
      gx += gl.w;
    });
    ctx.putImageData(img, 0, 0);
  }
  var previewChunks = null;
  function refreshPreview() {
    $('sizeOut').textContent = view.size + 'px';
    queueSizes();   // 書体・大きさで本の大きさが変わる
    var list = previewChunks || [{ t: 'はっきりと' }, { t: '感じることができる。' }];
    var longest = list.slice(0, 400).reduce(function (a, c) { return c.t.length > a.length ? c.t : a; }, '');
    var sample = list.length > 3 ? list[Math.min(3, list.length - 1)].t : list[0].t;
    drawPreview(sample);
    $('previewNote').textContent = '端末と同じピクセル数（240×135）で表示。収まらない区切りは横に縮めて出します（例: 「' + longest + '」）。';
  }

  // ================= 端末とのつなぎ（USB / Bluetooth） =================
  // どちらでも同じ「1行のコマンド＋本のバイト列」をやり取りする。link は { kind, write(bytes), close() }
  var link = null, lines = [], waiters = [], rxBuf = '', dev = null, dec = new TextDecoder();
  function setStatus(s) { $('status').innerHTML = s; }
  function log(s) { $('log').textContent = s; }
  function onBytes(u8) {   // 端末から届いたバイト列を行に分ける
    rxBuf += dec.decode(u8, { stream: true });
    var i;
    while ((i = rxBuf.indexOf('\n')) >= 0) {
      var line = rxBuf.slice(0, i).replace(/\r$/, ''); rxBuf = rxBuf.slice(i + 1);
      if (!/^(\{|READY$|A$|OK$|ERR)/.test(line)) { if (line) console.log('端末:', line); continue; }   // 起動時のログなどは捨てる
      if (waiters.length) waiters.shift()(line); else lines.push(line);
    }
  }
  function readLine(ms) {
    if (lines.length) return Promise.resolve(lines.shift());
    return new Promise(function (res, rej) {
      var w = function (l) { clearTimeout(t); res(l); };
      var t = setTimeout(function () { var k = waiters.indexOf(w); if (k >= 0) waiters.splice(k, 1); rej(new Error('端末から返事がありません')); }, ms || 3000);
      waiters.push(w);
    });
  }
  function write(data) {
    if (!link) return Promise.reject(new Error('端末との接続が切れました'));
    return link.write(typeof data === 'string' ? new TextEncoder().encode(data) : data);
  }
  function command(s, ms) { lines = []; return write(s + '\n').then(function () { return readLine(ms); }); }
  function opened(l, label) {
    link = l; lines = []; waiters = []; rxBuf = '';
    $('connect').textContent = 'USB を切る'; $('connectBt').textContent = 'Bluetooth を切る';
    $('connect').disabled = l.kind !== 'usb'; $('connectBt').disabled = l.kind !== 'ble';
    setStatus(label + 'でつないでいます…');
  }
  function disconnect() {
    var l = link; link = null;
    if (l) l.close();
    disconnected();
  }
  function disconnected() {
    link = null; dev = null;
    $('connect').textContent = 'USB でつなぐ'; $('connectBt').textContent = 'Bluetooth でつなぐ';
    $('connect').disabled = false; $('connectBt').disabled = false;
    setStatus('つながっていません');
    updateSend(); renderShelf();
  }

  // ---- USB（Web Serial） ----
  function connectUsb() {
    if (!('serial' in navigator)) { log('このブラウザは USB での接続に対応していません。PC の Chrome か Edge で開いてください。'); return; }
    var port = null, reader = null;
    navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] }).then(function (p) {
      port = p;
      return p.open({ baudRate: 115200 });
    }).then(function () {
      reader = port.readable.getReader();
      var l = {
        kind: 'usb', port: port,
        write: function (u8) {
          if (!port || !port.writable) return Promise.reject(new Error('端末との接続が切れました'));
          var w = port.writable.getWriter();
          return w.write(u8).then(function () { w.releaseLock(); }, function (e) { w.releaseLock(); throw e; });
        },
        close: function () {
          if (reader) { reader.cancel().catch(function () {}); reader = null; }
          var p = port; port = null;
          if (p) p.close().catch(function () {});
        }
      };
      (function pump() {
        if (!reader) return;
        reader.read().then(function (r) {
          if (r.done) return;
          onBytes(r.value);
          pump();
        }, function () { if (link === l) disconnected(); });
      })();
      opened(l, 'USB ');
      // 端末（TinyUSB の CDC）は DTR が立つと「つながった」とみなして返事をする。
      // RTS は立てない（RTS→両方→DTR→なし の順に変えると書き込みモードに入る作りなので、それを避ける）
      return port.setSignals({ dataTerminalReady: true, requestToSend: false })
        .then(function () { return new Promise(function (r) { setTimeout(r, 300); }); });
    }).then(sync).catch(function (e) {
      if (e && e.name === 'NotFoundError') return;   // 選ぶ画面を閉じた
      if (e && e.name === 'InvalidStateError') {   // 別のタブ（書き込みページなど）が端末をつかんでいる
        log('端末はほかのタブが使っています。ファームの書き込みページなど、端末につないだタブを閉じてから、このページを再読み込みしてください。');
        return;
      }
      log('つなげませんでした: ' + (e.message || e) + '\n端末の画面が消えている（眠っている）ときは、正面のボタンで起こしてから、もう一度押してください。');
    });
  }

  // ---- Bluetooth（Web Bluetooth） ----
  // 端末側はメニューで側面のボタンを長押しすると受付を始める。UUID は firmware/src/reader/main.cpp と同じ
  // 端末はコア付属の BLEStream（Nordic UART Service）。UUID は NUS の決まりのもの
  var BLE_ENABLED = true;   // 端末側はメニューで正面と側面を同時に長押しすると受付に入る
  var BLE_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  var BLE_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';   // ページ → 端末（write）
  var BLE_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';   // 端末 → ページ（notify）
  function connectBle() {
    if (!navigator.bluetooth) { log('このブラウザは Bluetooth での接続に対応していません。PC か Android の Chrome / Edge で開いてください。'); return; }
    var device = null, rx = null, chunk = 240;
    navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'Dopayomi' }, { services: [BLE_SERVICE] }], optionalServices: [BLE_SERVICE] }).then(function (d) {
      device = d;
      setStatus('Bluetooth でつないでいます…');
      log('Bluetooth: 接続中…');
      return d.gatt.connect();
    }).then(function (server) {
      log('Bluetooth: サービスを探しています…');
      return server.getPrimaryService(BLE_SERVICE);
    }).then(function (svc) {
      log('Bluetooth: 読み書きの口を探しています…');
      return Promise.all([svc.getCharacteristic(BLE_RX), svc.getCharacteristic(BLE_TX)]);
    }).then(function (c) {
      rx = c[0];
      var tx = c[1];
      tx.addEventListener('characteristicvaluechanged', function (ev) {
        var v = ev.target.value;
        onBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      });
      var l = {
        kind: 'ble',
        write: function (u8) {   // 一度に送れる大きさは環境で違うので、失敗したら半分にして送り直す
          var at = 0;
          function next() {
            if (at >= u8.length) return Promise.resolve();
            if (!device || !device.gatt.connected) return Promise.reject(new Error('端末との接続が切れました'));
            var part = u8.subarray(at, Math.min(at + chunk, u8.length));
            var w = rx.writeValueWithoutResponse ? rx.writeValueWithoutResponse(part) : rx.writeValue(part);
            return w.then(function () { at += part.length; return next(); }, function (e) {
              if (chunk > 20 && device.gatt.connected) { chunk = Math.max(20, chunk >> 1); return next(); }
              throw e;
            });
          }
          return next();
        },
        close: function () { var d = device; device = null; if (d && d.gatt.connected) d.gatt.disconnect(); }
      };
      device.addEventListener('gattserverdisconnected', function () { if (link === l) { disconnected(); log('Bluetooth の接続が切れました。'); } });
      opened(l, 'Bluetooth ');
      log('Bluetooth: 通知を受け取る設定をしています…');
      return Promise.race([tx.startNotifications(), new Promise(function (_, rej) {
        setTimeout(function () { rej(new Error('通知の設定が終わりません')); }, 8000);
      })]);
    }).then(function () { log('Bluetooth: 端末に問い合わせています…'); }).then(sync).catch(function (e) {
      if (e && e.name === 'NotFoundError') { if (!link) log(''); return; }   // 選ぶ画面を閉じた
      if (device && device.gatt.connected) device.gatt.disconnect();
      if (link) disconnected();
      log('Bluetooth でつなげませんでした: ' + (e.message || e) + '\n端末のメニューで正面と側面のボタンを同時に長押しして「Bluetooth 受付中」にしてから、もう一度押してください。');
    });
  }

  function devBooks() { return dev && dev.books || []; }   // 端末に入っている本（送られた順）
  function devBook(id) { return devBooks().filter(function (x) { return x.id === id; })[0] || null; }

  // 読んだ位置の同期: 先まで読んでいる方を採る
  function waitInfo(tries) {   // つないだ直後は端末が再起動していることがあるので、返事が来るまで何度か聞く
    return command('INFO', 1000).catch(function (e) {
      if (tries <= 1 || !link) throw e;
      return new Promise(function (r) { setTimeout(r, 500); }).then(function () { return waitInfo(tries - 1); });
    });
  }
  // 前回の同期で揃えた位置（本ごと）。「前回から動いたか」をブラウザ側で見分けるのに使う
  var SYNCED_KEY = 'dopayomi-device-synced';
  function loadSynced() { try { return JSON.parse(localStorage.getItem(SYNCED_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function saveSynced(id, v) { var all = loadSynced(); all[id] = v; try { localStorage.setItem(SYNCED_KEY, JSON.stringify(all)); } catch (e) {} }
  function shelfPos(id) {   // 本文の版が違っても文字位置はそのまま使う
    var p = loadProgress()[id];
    return p ? { offset: p.offset || 0, done: !!p.done } : { offset: 0, done: false };
  }
  // 2026-12-03（#28）より前に送った本は、book.bin の版の欄に版番号ではなく本文のハッシュ（「字数:16進」）が入っている。
  // その本は版番号と比べず、いまの本文のハッシュと比べる（同じなら直されていない）
  function legacyHash(s) {   // 以前の本体の hashText() と同じ（FNV-1a 32bit）
    var x = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 0x01000193) >>> 0; }
    return s.length + ':' + x.toString(16);
  }
  function isEdited(b, d) {
    var r = String(d.rev == null ? '' : d.rev);
    if (r.indexOf(':') >= 0) return legacyHash(b.text || '') !== r;
    return String(b.rev || 0) !== r;
  }
  // 端末の1冊（d）と書棚の位置を合わせる。前回の同期から動いた方に合わせ、両方動いていたらブラウザを採る
  // （端末には位置を選ぶ操作がないので、ブラウザで動かしたのは意図したものとみなす）。
  // 前回の記録がない本は端末に合わせる。返り値は 'dev'（書棚を端末に合わせた）/ 'shelf'（端末を書棚に合わせた）/ 'same'。
  // 本文の版が端末と違っても（本体で本文を直した）位置は文字位置のまま合わせ、b.edited を立てる
  function syncOne(b, d) {
    return loadText(b).then(function () {
      b.edited = isEdited(b, d);
      var sh = shelfPos(b.id), last = loadSynced()[b.id];
      var brMoved = !!last && (sh.offset !== last.offset || sh.done !== !!last.done);
      var devMoved = !last || !!d.moved;
      var dv = { offset: d.offset, done: !!d.done };
      var same = dv.done === sh.done && (dv.done || dv.offset === sh.offset);
      var mark = function (pos) { saveSynced(b.id, { offset: pos.offset, done: pos.done }); };
      if (brMoved) {
        if (same) return command('SYNCED ' + b.id).then(function () { mark(sh); return 'same'; });
        return (sh.done ? command('DONE ' + b.id) : command('SEEK ' + sh.offset + ' ' + b.id)).then(function (r) {
          if (r !== 'OK') throw new Error('端末の返事: ' + r);
          d.offset = sh.offset; d.done = sh.done ? 1 : 0; d.moved = 0;
          mark(sh);
          return 'shelf';
        });
      }
      if (devMoved && !same) {
        saveProgressOf(b.id, { rev: b.rev || 0, offset: dv.done ? 0 : dv.offset, pct: dv.done ? 1 : dv.offset / Math.max(1, b.text.length), done: dv.done });
        var got = shelfPos(b.id);
        return command('SYNCED ' + b.id).then(function () { d.moved = 0; mark(got); return 'dev'; });
      }
      return (d.moved ? command('SYNCED ' + b.id) : Promise.resolve()).then(function () { d.moved = 0; mark(sh); return 'same'; });
    });
  }
  function devSummary() {
    var list = devBooks();
    if (!list.length) return '<b>つながりました</b>（本は入っていません）';
    var c = list.filter(function (x) { return x.cur; })[0] || list[0];
    var b = books.filter(function (x) { return x.id === c.id; })[0];
    var name = '「' + (b ? b.title : c.title || c.id) + '」' + (b ? '' : '（書棚にない本）');
    return '<b>つながりました</b>　' + name + (c.done ? ' 読了' : '') + (list.length > 1 ? '（ほか ' + (list.length - 1) + ' 冊）' : '');
  }
  function sync() {
    return shelfReady.then(function () { return waitInfo(8); }).then(function (l) {
      dev = JSON.parse(l);
      $('fw').textContent = dev.fw ? '端末のファーム: ' + dev.fw : '';
      setStatus(devSummary()); log(''); updateSend(); renderShelf();
      var list = devBooks(), res = { dev: [], shelf: [], same: 0, skip: [], edited: [] };
      return list.reduce(function (pr, d) {
        return pr.then(function () {
          var b = books.filter(function (x) { return x.id === d.id; })[0];
          if (!b) { res.skip.push('「' + (d.title || d.id) + '」（書棚にない。ID ' + d.id + '）'); return; }
          return syncOne(b, d).then(function (r) {
            if (r === 'same') res.same++; else res[r].push('「' + b.title + '」');
            if (b.edited) res.edited.push('「' + b.title + '」');
          });
        });
      }, Promise.resolve()).then(function () {
        if (!list.length) return;
        renderShelf();
        var m = [];
        if (res.dev.length) m.push('端末で読み進めていたので、書棚の位置を端末に合わせました: ' + res.dev.join('') + '。Dopayomi を開いている場合は、再読み込みすると反映されます。');
        if (res.shelf.length) m.push('ブラウザで位置が変わっていたので、端末の位置を書棚に合わせました: ' + res.shelf.join(''));
        if (res.edited.length) m.push('本文が直されています（位置は文字位置で合わせました。送り直すと本文も揃います）: ' + res.edited.join(''));
        if (res.skip.length) m.push('書棚にないので同期しなかった本（位置はどちらも変えていません。上の一覧から消せます）: ' + res.skip.join(''));
        if (!m.length) m.push('読んだ位置は揃っています。');
        log(m.join('\n'));
      }).then(function () {
        return fetchBatt().catch(function () {});   // 電池の記録も溜めておく（失敗しても同期には響かせない）
      });
    }).catch(function (e) { log('同期できませんでした: ' + (e.message || e)); });
  }

  function sendBook() {
    if (!sel || !link) return;
    var b = sel, bin;
    $('send').disabled = true;
    log('区切っています…');
    loadText(b).then(function () {
      // 端末に同じ本が入っていれば、送る前に位置を同期しておく（送り直しで端末で読んだ分を失わないように）
      return command('INFO').then(function (l) {
        dev = JSON.parse(l);
        var d = devBook(b.id);
        if (d) return syncOne(b, d);
      });
    }).then(function () { return segmentBook(b); }).then(function (chunks) {
      bin = encodeBook(b, chunks);
      if (dev && dev.dpy2) bin.bytes = toDpy2(bin.bytes);   // 対応する端末には小さい形式で送る（中身は同じ）
      log('送っています… 0%（' + bin.units + '区切り・' + bin.glyphs + '字種・' + Math.round(bin.bytes.length / 1024) + 'KB）');
      // 端末は同じ ID の本を置き換え、無ければ足す（入らなければ、最後に読んだのが古い本から消す）
      return command('PUT ' + bin.bytes.length + ' ' + b.id);
    }).then(function (l) {
      if (l !== 'READY') throw new Error('端末の返事: ' + l);
      var at = 0, BLOCK = 4096;
      function next() {
        if (at >= bin.bytes.length) return readLine(10000);
        var part = bin.bytes.subarray(at, Math.min(at + BLOCK, bin.bytes.length));
        at += part.length;
        return write(part).then(function () { return readLine(10000); }).then(function (a) {
          if (a !== 'A') throw new Error('端末の返事: ' + a);
          log('送っています… ' + Math.round(at * 100 / bin.bytes.length) + '%');
          return next();
        });
      }
      return next();
    }).then(function (l) {
      if (l !== 'OK') throw new Error('端末の返事: ' + l);
      var sh = shelfPos(b.id);   // 書棚で読んだ位置から始め、同期済みとして記録する
      saveSynced(b.id, { offset: sh.offset, done: sh.done });
      return sh.done ? command('DONE ' + b.id) : command('SEEK ' + sh.offset + ' ' + b.id);
    }).then(function () {
      return command('INFO').then(function (l) { dev = JSON.parse(l); setStatus(devSummary()); renderShelf(); });
    }).then(function () {
      if (link && link.kind === 'ble') {   // 送り終えたら Bluetooth はつないでおく理由がないので切る（端末はメニューに戻る）
        disconnect();
        log('送りました。Bluetooth は切りました。端末の正面のボタンで読み始められます。');
      } else {
        log('送りました。端末の正面のボタンで読み始められます。');
      }
    }).catch(function (e) {
      log('送れませんでした: ' + (e.message || e));
    }).then(updateSend);
  }

  // ================= 画面 =================
  function select(b) {
    sel = b; renderShelf(); updateSend();
    loadText(b).then(segmentBook).then(function (chunks) { if (sel === b) { previewChunks = chunks; refreshPreview(); } });
  }
  function updateSend() {
    $('send').disabled = !(sel && link);
    $('sendNote').textContent = !sel ? '書棚から本を選んでください' : !link ? '先に端末につないでください' : '';
  }
  function init() {
    var sc = $('color');
    COLORS.forEach(function (c) { var o = document.createElement('option'); o.value = c.id; o.textContent = c.name; sc.appendChild(o); });
    view.color = COLORS.filter(function (c) { return c.id === st.skin; })[0] || COLORS[0];
    sc.value = view.color.id;
    var FONT_KEY = 'dopayomi-device-font';   // 書体は本体の見た目に関わらず明朝が既定。このページで選んだものを覚えておく
    view.font = localStorage.getItem(FONT_KEY) === 'gothic' ? 'gothic' : 'mincho';
    $('font').value = view.font;
    view.size = defaultSize(); $('size').value = view.size;
    sc.addEventListener('change', function () { view.color = COLORS.filter(function (c) { return c.id === sc.value; })[0]; refreshPreview(); });
    $('font').addEventListener('change', function () {
      view.font = $('font').value; refreshPreview();
      try { localStorage.setItem(FONT_KEY, view.font); } catch (e) {}
    });
    $('size').addEventListener('input', function () {
      view.size = +$('size').value; refreshPreview();
      try { localStorage.setItem(SIZE_KEY, view.size); } catch (e) {}
    });
    $('connect').addEventListener('click', function () { if (link) disconnect(); else connectUsb(); });
    $('connectBt').addEventListener('click', function () { if (link) disconnect(); else connectBle(); });
    if (!navigator.bluetooth || !BLE_ENABLED) $('connectBt').hidden = true;
    $('send').addEventListener('click', sendBook);
    $('showLog').addEventListener('click', showLog);
    $('exportLog').addEventListener('click', exportLog);
    if ('serial' in navigator) navigator.serial.addEventListener('disconnect', function (e) { if (link && link.port === e.target) disconnected(); });
    else log('このブラウザは USB での接続に対応していません。PC の Chrome か Edge で開いてください。');
    refreshPreview(); updateSend();
    loadShelf();
  }
  init();

  // 検証用（Node やブラウザのコンソールから使う）
  window.DopayomiDevice = { drawLog: drawLog, tableLog: tableLog, mergeBatt: mergeBatt, battList: battList, encodeBook: encodeBook, toDpy2: toDpy2, segmentBook: segmentBook, loadText: loadText, view: view, st: st, books: function () { return books; } };
})();
