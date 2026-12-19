(function () {
  if (typeof document === 'undefined') return;
  var SAMPLE = [
    'RSVPは「高速逐次視覚提示」と訳される読み方で、文章を小さなまとまりに切り、画面の同じ場所へ次々に映していきます。目を左右へ動かす必要がないので、視線は中央の印に置いたままで構いません。',
    '英語なら単語ごとに区切れば済みますが、日本語には分かち書きがありません。そこでこのリーダーでは、名詞や動詞に助詞や活用語尾がついた「文節」を基本の単位にしています。たとえば「私は昨日、友達と映画を見に行きました。」は、五つか六つほどのまとまりになるはずです。',
    '区切りが短すぎると意味がつかみにくく、長すぎると一目で読めません。2026年の今でも、ちょうどよい長さは人によって違います。上限の字数や速度を変えながら、自分に合う設定を探してみてください。'
  ].join('\n\n');
  var HINTS = {
    pos: '形態素解析（kuromoji）で品詞を判定して文節を作り、目安の長さまでつなげます。初回は辞書（約17MB）を読み込みます。',
    bunsetsu: (window.BudouXJa ? '文節（BudouX）を、切れ目の弱いところから目安の長さまでつなげます。かなは漢字より軽く数えます。' : '分割モデルを読み込めなかったため、簡易ルールで文節を作っています。'),
    word: '辞書ベースの単語分割そのままです。細かく刻まれるので、区切りの癖を確かめたいとき向きです。',
    fixed: '意味を無視して一定の字数で切ります。文節区切りとの違いを比べる用です。'
  };
  var MAXLEN_HINTS = {
    pos: '漢字を1、かなを0.8、英数字を0.5として足し、合計がこの値に収まるあいだ文節をつなげます。句読点と括弧は数えません。3字以下の短い区切りを隣に寄せるときだけ、1.25倍まで超えます。',
    bunsetsu: '漢字を1、かなを0.8、英数字を0.5として足し、合計がこの値に収まるあいだ文節をつなげます。句読点と括弧は数えません。3字以下の短い区切りを隣に寄せるときだけ、1.25倍まで超えます。',
    word: '1語がこの字数を超えたときだけ、途中で割ります。',
    fixed: '句読点と括弧を除いて、この字数ごとに切ります。'
  };
  var $ = function (id) { return document.getElementById(id); };
  var el = { chunk: $('chunk'), stage: $('stage'), seek: $('seek'), pos: $('pos'), remain: $('remain'), play: $('play'),
    text: $('text'), preview: $('preview'), cpm: $('cpm'), cpmOut: $('cpmOut'), maxLen: $('maxLen'), maxLenOut: $('maxLenOut'),
    maxLenLabel: $('maxLenLabel'), wordMax: $('wordMax'), wordMaxOut: $('wordMaxOut'), latinMax: $('latinMax'), latinMaxOut: $('latinMaxOut'), maxLenHint: $('maxLenHint'), pause: $('pause'), pauseOut: $('pauseOut'), merge: $('merge'), ruby: $('ruby'), autofull: $('autofull'), autofullBox: $('autofullBox'), immersive: $('immersive'), follow: $('follow'), fsKanji: $('fsKanji'), fsKanjiOut: $('fsKanjiOut'), fsKana: $('fsKana'), fsKanaOut: $('fsKanaOut'), terms: $('terms'), auto: $('auto'), detected: $('detected'), modeHint: $('modeHint') };

  // スマホ（指で操作する小さな画面）では文字を大きめに始める
  var isPhone = false;
  try { isPhone = window.matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 760; } catch (e) {}
  var st = { v3: true, v4: true, v5: true, mode: 'bunsetsu', cpm: 1300, maxLen: 5, wordMax: 12, latinMax: 12, pause: 1.2, sfont: 'auto', dir: 'h', immersive: true, autofull: false, skin: 'dopa', ruby: true, follow: true, fsKanji: 70, fsKana: 65, merge: true, terms: '', auto: true, book: 'sample' };
  if (isPhone) { st.fsKanji = 100; st.fsKana = 90; }
  var legacyText = null;   // 書棚ができる前に保存していた本文（あれば「前回の本文」として書棚に移す）
  try {
    var saved = JSON.parse(localStorage.getItem('rsvp-ja-2') || 'null');
    if (!saved) {   // 旧設定からは速度と間を引き継がない（目盛りが変わったため）
      saved = JSON.parse(localStorage.getItem('rsvp-ja') || 'null');
      if (saved) { delete saved.cpm; delete saved.pause; }
    if (saved && !saved.v3) { delete saved.maxLen; }
    }
    if (saved && saved.smallkana) { saved.fsKana = 90; }
    if (saved && !saved.v4) { saved.immersive = true; saved.v4 = true; }   // UI消去を既定でオンにした版への移行
    if (saved && !saved.v5) {   // スマホの文字サイズの既定を変えた版への移行。前の既定のままなら新しい既定にする
      if (isPhone && saved.fsKanji === 70 && saved.fsKana === 65) { delete saved.fsKanji; delete saved.fsKana; }
      saved.v5 = true;
    }
    if (saved && typeof saved.text === 'string') { if (saved.text.trim() && saved.text !== SAMPLE) legacyText = saved.text; delete saved.text; }
    if (saved && 'gothic' in saved) { if (!saved.sfont) saved.sfont = saved.gothic ? 'gothic' : 'auto'; delete saved.gothic; }   // 旧「ゴシック体で表示する」からの移行
    if (saved) { delete saved.smallkana; Object.assign(st, saved); }
  } catch (e) {}
  function save() { try { localStorage.setItem('rsvp-ja-2', JSON.stringify(st)); } catch (e) {} }

  var chunks = [], idx = 0, playing = false, timer = null, spans = [], waiting = false;
  var cur = { id: 'sample', title: 'Dopayomiの使い方', author: 'Claude', kind: 'sample', text: SAMPLE, ruby: [] };   // 読んでいる本

  // ---- 読んだ位置の記憶 ----
  // 位置は「本文の何文字目か」で持つ。区切りの番号は設定で変わるため使わない
  function assignStarts() {   // 各区切りが本文の何文字目から始まるかを求める（区切りは空白・改行を除いて本文と同じ順に並ぶ）
    var text = cur.text, p = 0;
    chunks.forEach(function (c) {
      while (p < text.length && /\s/.test(text[p])) p++;
      c.start = p;
      for (var k = 0; k < c.t.length - (c.add || 0) && p < text.length; k++) {   // 区切りの末尾に足したハイフン（add 字）は本文にない
        while (p < text.length && /\s/.test(text[p]) && !/\s/.test(c.t[k])) p++;
        p++;
      }
    });
  }
  function indexAt(off) {
    var i = 0;
    while (i < chunks.length - 1 && chunks[i + 1].start <= off) i++;
    return i;
  }
  function sentenceStartOf(i) {   // その区切りを含む文の頭
    while (i > 0 && !/[。．！？!?…]/.test(chunks[i - 1].t.slice(-2)) && !chunks[i - 1].para) i--;
    return i;
  }
  // 本ごとの読んだ位置: { 本のid: { rev, offset, pct, done } }。rev は本文の版（自分で追加した本は本文を直すたびに1増える。ほかは0）。
  // 版が違っても位置（文字位置）はそのまま使う。以前の記録（hash を持つもの）は版0とみなす
  var PROG_KEY = 'dopayomi-progress';
  var progress = {};
  try { progress = JSON.parse(localStorage.getItem(PROG_KEY) || '{}') || {}; } catch (e) {}
  try {   // 書棚ができる前の読んだ位置を引き継ぐ
    var oldPos = JSON.parse(localStorage.getItem('rsvp-ja-pos') || 'null');
    if (oldPos && legacyText) progress.legacy = { rev: 0, offset: oldPos.offset, pct: 0 };
    localStorage.removeItem('rsvp-ja-pos');
  } catch (e) {}
  function saveProgress() { try { localStorage.setItem(PROG_KEY, JSON.stringify(progress)); } catch (e) {} }
  function savePos() {
    if (!chunks.length) return;
    progress[cur.id] = { rev: cur.rev || 0, offset: chunks[idx].start, pct: chunks.length > 1 ? idx / (chunks.length - 1) : 0 };
    saveProgress(); renderShelf();
  }
  function markDone() {   // 読み終えたら、次は冒頭から始める
    progress[cur.id] = { rev: cur.rev || 0, offset: 0, pct: 1, done: true };
    saveProgress(); renderShelf();
  }
  function restorePos() {
    var p = progress[cur.id];
    if (!p || p.done) return;
    idx = sentenceStartOf(indexAt(p.offset));
    show();
  }

  // ---- 品詞モード用の辞書は、品詞モードを選んだときに初めて読み込む ----
  var kuro = { state: 'idle', tokenizer: null, loaded: 0, error: '' };
  var KURO_FILES = 12;
  function loadKuromoji() {
    if (kuro.state !== 'idle') return;
    if (!window.kuromoji) { kuro.state = 'error'; kuro.error = '解析器を読み込めませんでした。'; syncUI(); return; }
    kuro.state = 'loading'; syncUI();
    window.KuromojiProgress = function () { kuro.loaded++; syncUI(); };
    window.kuromoji.builder({ dicPath: 'dict/' }).build(function (err, tokenizer) {
      if (err) { kuro.state = 'error'; kuro.error = '辞書を読み込めませんでした（' + (err.message || err) + '）。'; syncUI(); return; }
      kuro.state = 'ready'; kuro.tokenizer = tokenizer;
      syncUI(); rebuild(true);
    });
  }
  var posParser = { parse: function (s) { return posPhrases(kuro.tokenizer.tokenize(s)); } };
  function phraseMode() { return st.mode === 'bunsetsu' || st.mode === 'pos'; }
  function currentParser() {
    if (st.mode === 'pos' && kuro.state === 'ready') return posParser;
    return window.BudouXJa;   // 品詞モードでも辞書を読み込むまではこちらで代用する
  }

  function rubyBases() {
    var seen = {}, out = [];
    (cur.ruby || []).forEach(function (r) {
      var t = cur.text.slice(r[0], r[1]);
      if (t.length >= 2 && !seen[t]) { seen[t] = 1; out.push(t); }
    });
    return out;
  }

  function rebuild(keep) {
    var keepOff = keep && chunks[idx] ? chunks[idx].start : 0;
    if (st.mode === 'pos') loadKuromoji();
    var mode = st.mode === 'pos' && !window.BudouXJa && kuro.state !== 'ready' ? 'bunsetsu' : st.mode;
    var terms = st.terms.split(/[\s、,，]+/).filter(Boolean);
    rubyBases().forEach(function (t) { terms.push(t); });   // ルビの付いた語は区切りの途中で割らない
    var opts = { merge: st.merge, parser: currentParser(), auto: st.auto, terms: terms, wordMax: st.wordMax, latinMax: st.latinMax >= 21 ? Infinity : st.latinMax };
    chunks = segment(cur.text, mode, st.maxLen, opts);
    assignStarts();
    var det = opts.detected || [];
    el.detected.textContent = !phraseMode() || !opts.parser ? '文節・品詞モードでのみ使えます。'
      : !st.auto ? '' : det.length ? '自動で見つけた並び: ' + det.slice(0, 12).join('、') + (det.length > 12 ? ' ほか' + (det.length - 12) + '件' : '')
      : '自動で見つけた並びはありません（同じ並びが3回以上で対象）。';
    idx = keep ? indexAt(keepOff) : 0;
    el.seek.max = Math.max(0, chunks.length - 1);
    el.preview.textContent = '';
    spans = chunks.map(function (c, i) {
      var s = document.createElement('span');
      s.textContent = c.t;
      s.dataset.i = i;
      el.preview.appendChild(s);
      if (c.para) { el.preview.appendChild(document.createElement('br')); }
      return s;
    });
    show();
  }

  // 区切り c の本体（先頭 from 文字目から len 文字）に収まるルビを、本体の中の位置で返す
  function rubiesIn(c, from, len) {
    var R = cur.ruby;
    if (!R || !R.length || c.start == null) return [];
    var text = cur.text, off = [], p = c.start;
    for (var k = 0; k < c.t.length - (c.add || 0); k++) {   // 区切りの各文字が本文の何文字目か（空白は区切りに含まれない）
      while (p < text.length && /\s/.test(text[p]) && !/\s/.test(c.t[k])) p++;
      off.push(p); p++;
    }
    if (from + len > off.length || !len) return [];
    var lo = off[from], hi = off[from + len - 1] + 1, out = [];
    var a = 0, b = R.length;
    while (a < b) { var m = (a + b) >> 1; if (R[m][0] < lo) a = m + 1; else b = m; }   // 開始位置で二分探索
    for (var i = a; i < R.length && R[i][0] < hi; i++) {
      if (R[i][1] > hi) continue;   // 区切りからはみ出すルビは付けない
      var s = off.indexOf(R[i][0], from), e = off.indexOf(R[i][1] - 1, from);
      if (s < 0 || e < 0) continue;
      out.push([s - from, e - from + 1, R[i][2]]);
    }
    return out;
  }

  function show() {
    var c = chunks[idx];
    var t = c ? c.t : (cur.loading ? '読み込み中…' : '本文がありません');
    var lead = (t.match(/^[「『（(\[【〈《“‘、。，．！？!?…‥,.;；:：・\s]+/) || [''])[0];
    var rest = t.slice(lead.length);
    var trail = (rest.match(/[」』）)\]】〉》”’、。，．！？!?…‥,.;；:：・\s]+$/) || [''])[0];
    var core = trail ? rest.slice(0, -trail.length) : rest;
    if (!core) { core = t; lead = trail = ''; }
    el.chunk.children[0].textContent = lead;
    el.chunk.children[2].textContent = trail;
    var coreEl = document.createElement('span');   // 中身を消して入れ直すのではなく、要素ごと差し替える（描き残し対策）
    coreEl.className = 'core';
    el.chunk.replaceChild(coreEl, el.chunk.children[1]);
    function putText(parent, s) {   // かな・句読点の連続だけ別の span にする（大きさを別に指定するため）
      s.split(/([\u3041-\u30ff、。，．！？!?…‥「」『』（）()\[\]【】〈〉《》“”‘’:：・,.;；]+)/).forEach(function (part, n) {
        if (!part) return;
        if (n % 2) { var sp = document.createElement('span'); sp.className = 'kana'; sp.textContent = part; parent.appendChild(sp); }
        else parent.appendChild(document.createTextNode(part));
      });
    }
    var rubies = c && core === rest.slice(0, core.length) ? rubiesIn(c, lead.length, core.length) : [];
    var pos = 0;
    rubies.forEach(function (r) {   // r: [本体の中での開始, 終了, 読み]
      putText(coreEl, core.slice(pos, r[0]));
      var rb = document.createElement('span'); rb.className = 'rb';
      putText(rb, core.slice(r[0], r[1]));
      var rt = document.createElement('span'); rt.className = 'rt'; rt.textContent = r[2];
      rb.appendChild(rt); coreEl.appendChild(rb);
      pos = r[1];
    });
    putText(coreEl, core.slice(pos));
    el.seek.value = idx;
    if (window.DopayomiHooks && DopayomiHooks.onPos && c && cur.kind === 'screen') DopayomiHooks.onPos(c.start || 0, cur.text.length, playing);
    spans.forEach(function (s, i) { s.classList.toggle('now', i === idx); });
    var curSpan = spans[idx];
    if (curSpan && st.follow) {
      // #preview は position: relative なので、offsetTop は枠の内側からの距離になる
      var p = el.preview, top = curSpan.offsetTop, line = curSpan.offsetHeight;
      if (top < p.scrollTop + line || top > p.scrollTop + p.clientHeight - line * 2) p.scrollTop = Math.max(0, top - p.clientHeight / 3);
    }
    var rest = 0, total = 0;
    for (var i = 0; i < chunks.length; i++) {
      var d = duration(chunks[i], st.cpm, st.pause);
      total += d;
      if (i >= idx) rest += d;
    }
    var sec = Math.round(rest / 1000), h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60);
    var pct = total ? Math.round(rest / total * 100) : 0;
    el.pos.textContent = chunks.length ? (idx + 1) + ' / ' + chunks.length : '';
    el.remain.textContent = chunks.length ? '残り ' + (h ? h + '時間' : '') + (h || m ? m + '分' : '') + (sec % 60) + '秒 (' + pct + '%)' : '';
  }

  function tick() {
    if (!playing) return;
    timer = setTimeout(function () {
      if (idx >= chunks.length - 1) {
        if (window.DopayomiHooks && DopayomiHooks.onEnd && cur.kind === 'screen' && DopayomiHooks.onEnd()) { waiting = true; return; }   // 続きのページを取り込み中なので、止めずに待つ
        setPlaying(false); markDone(); return;
      }
      idx++; show(); tick();
    }, duration(chunks[idx], st.cpm, st.pause));
  }
  // 再生中は操作部品を隠す。キー入力か、あそびを超えるカーソルの動きで、再生を止めて操作部品を戻す
  var anchor = null, PLAY_SLACK = 40;   // カーソルのあそび（px）
  function setImmersive(on) {
    document.body.classList.toggle('immersive', on);
    anchor = null;
  }
  // 再生中は、画面のどこを押しても停止する。止めるための押下なので、その押下で別のボタンなどは動かさない
  var swallowUntil = 0;
  document.addEventListener('pointerdown', function (e) {
    if (!playing) return;
    setPlaying(false);
    swallowUntil = Date.now() + 700;
    e.preventDefault(); e.stopPropagation();
  }, true);
  document.addEventListener('click', function (e) {
    if (Date.now() < swallowUntil) { swallowUntil = 0; e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener('mousemove', function (e) {
    if (!playing || !document.body.classList.contains('immersive')) return;
    if (!anchor) { anchor = { x: e.clientX, y: e.clientY }; return; }
    if (Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > PLAY_SLACK) setPlaying(false);
  });

  function setPlaying(on) {
    clearTimeout(timer); waiting = false;
    playing = on && chunks.length > 0;
    setImmersive(playing && st.immersive);
    el.play.textContent = playing ? '一時停止' : '再生';
    if (playing) enterFull(); else savePos();
    if (playing) { if (idx >= chunks.length - 1) idx = 0; show(); tick(); }
  }
  function go(i) {
    idx = Math.max(0, Math.min(chunks.length - 1, i));
    show();
    if (playing) { clearTimeout(timer); tick(); } else savePos();
  }
  function syncUI() {
    el.cpm.value = st.cpm; el.cpmOut.textContent = '毎分' + st.cpm + '字';
    el.maxLen.value = st.maxLen; el.maxLenOut.textContent = phraseMode() ? st.maxLen : st.maxLen + '字';
    el.maxLenLabel.textContent = st.mode === 'fixed' ? '1区切りの字数' : phraseMode() ? '1区切りの目安' : '1区切りの上限';
    el.maxLenHint.textContent = MAXLEN_HINTS[st.mode];
    el.wordMax.value = st.wordMax; el.wordMaxOut.textContent = st.wordMax + '字'; el.wordMax.disabled = !phraseMode();
    el.latinMax.value = st.latinMax; el.latinMaxOut.textContent = st.latinMax >= 21 ? '割らない' : st.latinMax + '字'; el.latinMax.disabled = !phraseMode();
    el.pause.value = st.pause; el.pauseOut.textContent = st.pause === 0 ? 'なし' : '×' + st.pause.toFixed(1);
    el.ruby.checked = st.ruby; el.stage.classList.toggle('noruby', !st.ruby); el.immersive.checked = st.immersive; el.autofull.checked = st.autofull; el.follow.checked = st.follow; el.merge.checked = st.merge; el.merge.disabled = !phraseMode(); el.auto.checked = st.auto; el.auto.disabled = el.terms.disabled = !phraseMode(); if (el.terms.value !== st.terms) el.terms.value = st.terms; el.stage.classList.toggle('f-mincho', st.sfont === 'mincho'); el.stage.classList.toggle('f-gothic', st.sfont === 'gothic'); el.stage.classList.toggle('vert', st.dir === 'v');
    var dr = document.querySelector('input[name="dir"][value="' + st.dir + '"]'); if (dr) dr.checked = true;
    var sf = document.querySelector('input[name="sfont"][value="' + st.sfont + '"]'); if (sf) sf.checked = true; el.fsKanji.value = st.fsKanji; el.fsKanjiOut.textContent = st.fsKanji + '%';
    el.fsKana.value = st.fsKana; el.fsKanaOut.textContent = st.fsKana + '%';
    el.stage.style.setProperty('--fs-kanji', st.fsKanji / 100); el.stage.style.setProperty('--fs-kana', st.fsKana / 100);
    el.modeHint.textContent = st.mode !== 'pos' ? HINTS[st.mode]
      : kuro.state === 'loading' ? '辞書を読み込み中です（' + kuro.loaded + ' / ' + KURO_FILES + '）。読み込むまでは文節モードの区切りで表示します。'
      : kuro.state === 'error' ? kuro.error + ' 文節モードの区切りで表示しています。'
      : HINTS.pos;
    var r = document.querySelector('input[name="mode"][value="' + st.mode + '"]'); if (r) r.checked = true;
    document.documentElement.dataset.skin = st.skin;
    var k = document.querySelector('input[name="skin"][value="' + st.skin + '"]'); if (k) k.checked = true;
  }

  el.play.addEventListener('click', function () { setPlaying(!playing); });
  el.stage.addEventListener('click', function () { setPlaying(!playing); });
  $('restart').addEventListener('click', function () { go(0); });
  // 再生時に全画面化: 再生はクリックかキー操作から始まるので、その場で全画面を要求できる。停止しても解除はしない
  // 全画面にできない環境（iPhone の Safari、全画面を許していない埋め込み先など）では、スイッチごと隠す
  var fullOK = !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  function enterFull() {
    if (!st.autofull || !fullOK || document.fullscreenElement || document.webkitFullscreenElement) return;
    try {
      var de = document.documentElement;
      var p = de.requestFullscreen ? de.requestFullscreen() : de.webkitRequestFullscreen();
      if (p && p.catch) p.catch(fullFailed);
    } catch (e) { fullFailed(); }
  }
  function fullFailed() { fullOK = false; el.autofullBox.hidden = true; }
  el.autofullBox.hidden = !fullOK;
  $('prevBtn').addEventListener('click', function () { go(idx - 1); });
  $('nextBtn').addEventListener('click', function () { go(idx + 1); });
  el.seek.addEventListener('input', function () { go(+el.seek.value); });
  el.preview.addEventListener('click', function (e) { if (e.target.dataset && e.target.dataset.i) go(+e.target.dataset.i); });
  el.cpm.addEventListener('input', function () { st.cpm = +el.cpm.value; syncUI(); show(); save(); });
  el.pause.addEventListener('input', function () { st.pause = +el.pause.value; syncUI(); show(); save(); });
  var rebuildTimer = null;
  function rebuildSoon() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(function () { rebuild(true); }, 200); }   // 長い本でスライダーが重くならないように
  el.maxLen.addEventListener('input', function () { st.maxLen = +el.maxLen.value; syncUI(); rebuildSoon(); save(); });
  el.wordMax.addEventListener('input', function () { st.wordMax = +el.wordMax.value; syncUI(); rebuildSoon(); save(); });
  el.latinMax.addEventListener('input', function () { st.latinMax = +el.latinMax.value; syncUI(); rebuildSoon(); save(); });
  el.merge.addEventListener('change', function () { st.merge = el.merge.checked; rebuild(true); save(); });
  el.auto.addEventListener('change', function () { st.auto = el.auto.checked; rebuild(true); save(); });
  el.terms.addEventListener('input', function () { st.terms = el.terms.value; rebuildSoon(); save(); });
  el.fsKanji.addEventListener('input', function () { st.fsKanji = +el.fsKanji.value; syncUI(); save(); });
  el.fsKana.addEventListener('input', function () { st.fsKana = +el.fsKana.value; syncUI(); save(); });
  el.follow.addEventListener('change', function () { st.follow = el.follow.checked; show(); save(); });
  el.immersive.addEventListener('change', function () { st.immersive = el.immersive.checked; setImmersive(playing && st.immersive); save(); });
  el.autofull.addEventListener('change', function () { st.autofull = el.autofull.checked; save(); });
  $('copySettings').addEventListener('click', function () {   // 本文を除いた設定を文字列にしてコピーする
    var out = {};
    Object.keys(st).forEach(function (k) { if (!/^(text|v3|v4|v5|book)$/.test(k)) out[k] = st[k]; });
    var s = JSON.stringify(out);
    var box = $('settingsOut'), note = $('copyNote');
    box.value = s; box.hidden = false; box.select();
    try {
      navigator.clipboard.writeText(s).then(function () { note.textContent = 'コピーしました'; }, function () { note.textContent = '下の文字列を手でコピーしてください'; });
    } catch (e) { note.textContent = '下の文字列を手でコピーしてください'; }
  });
  el.ruby.addEventListener('change', function () { st.ruby = el.ruby.checked; syncUI(); save(); });
  document.querySelectorAll('input[name="sfont"]').forEach(function (r) {
    r.addEventListener('change', function () { st.sfont = r.value; syncUI(); save(); });
  });
  document.querySelectorAll('input[name="dir"]').forEach(function (r) {
    r.addEventListener('change', function () { st.dir = r.value; syncUI(); show(); save(); });
  });
  document.querySelectorAll('input[name="skin"]').forEach(function (r) {
    r.addEventListener('change', function () { st.skin = r.value; syncUI(); show(); save(); });
  });
  document.querySelectorAll('input[name="mode"]').forEach(function (r) {
    r.addEventListener('change', function () { st.mode = r.value; syncUI(); rebuild(true); save(); });
  });

  // ================= 書棚 =================
  // 同梱の本: サンプルと青空文庫（books/ から必要なときに読む）。追加した本: IndexedDB に保存
  var books = [{ id: 'sample', title: 'Dopayomiの使い方', author: 'Claude', kind: 'sample', text: SAMPLE, chars: SAMPLE.replace(/\s/g, '').length }];
  var db = null, dbFailed = false;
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
  function dbReq(mode, fn) {
    return new Promise(function (res) {
      if (!db) { res(null); return; }
      try {
        var tx = db.transaction('books', mode), q = fn(tx.objectStore('books'));
        tx.oncomplete = function () { res(q && q.result); };
        tx.onerror = tx.onabort = function () { res(null); };
      } catch (e) { res(null); }
    });
  }
  function userBookRecord(b) { return { id: b.id, title: b.title, author: b.author, rev: b.rev || 0, text: b.text, ruby: b.ruby || [], colophon: b.colophon || '', added: b.added }; }

  function fmtChars(n) { return n.toLocaleString('ja-JP') + '字'; }
  function renderShelf() {
    var ul = $('shelf');
    ul.textContent = '';
    books.forEach(function (b) {
      var li = document.createElement('li');
      li.className = 'book' + (b.id === cur.id ? ' current' : '');
      var open = document.createElement('button');
      open.type = 'button'; open.className = 'open';
      var p = progress[b.id], pct = p ? Math.round((p.pct || 0) * 100) : 0;
      var kind = b.kind === 'user' ? '追加' : b.kind === 'screen' ? '画面' : '';
      [['title', b.title || '（無題）'], ['author', b.author], ['leader', ''],
       ['meta', [b.chars ? fmtChars(b.chars) : '', kind].filter(Boolean).join('　')],
       ['state', p && p.done ? '読了' : p && p.pct > 0 ? Math.max(1, pct) + '%' : '未読']].forEach(function (x) {
        if (!x[1] && x[0] !== 'leader') return;
        var s = document.createElement('span'); s.className = x[0]; s.textContent = x[1]; open.appendChild(s);
      });
      open.addEventListener('click', function () { openBook(b.id, true); });
      li.appendChild(open);
      if (b.kind === 'user') {   // 削除は2回押しで確定する（確認ダイアログは使えないため）
        var del = document.createElement('button');
        del.type = 'button'; del.className = 'del'; del.textContent = '削除';
        del.addEventListener('click', function () {
          if (!del.classList.contains('confirm')) {
            del.classList.add('confirm'); del.textContent = 'もう一度押すと削除';
            setTimeout(function () { del.classList.remove('confirm'); del.textContent = '削除'; }, 3000);
            return;
          }
          removeBook(b.id);
        });
        li.appendChild(del);
      }
      ul.appendChild(li);
    });
    $('shelfNote').textContent = dbFailed ? 'この環境では追加した本を保存できないため、ページを閉じると消えます。' : '';
  }

  function loadText(b) {
    if (typeof b.text === 'string') return Promise.resolve(b.text);
    var ruby = fetch('books/' + b.id + '.ruby.json').then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
    return fetch('books/' + b.id + '.txt').then(function (r) {
      if (!r.ok) throw new Error(r.status);
      return r.text();
    }).then(function (t) {
      return ruby.then(function (rb) { b.ruby = rb; b.text = t.replace(/\n+$/, ''); return b.text; });
    });
  }
  function openBook(id, fromUser, at) {
    var b = books.filter(function (x) { return x.id === id; })[0] || books[0];
    if (playing) setPlaying(false); else if (cur.id !== b.id && chunks.length) savePos();
    cur = { id: b.id, aid: b.aid || '', title: b.title, author: b.author, kind: b.kind, rev: b.rev || 0, text: '', ruby: [], loading: true };
    $('share').hidden = !b.aid;
    st.book = b.id; save();
    chunks = []; rebuild(false); renderShelf();
    loadText(b).then(function (text) {
      if (cur.id !== b.id) return;
      cur.text = text; cur.ruby = b.ruby || []; cur.loading = false;
      showText(b);
      rebuild(false); renderShelf();
      if (at) jumpTo(at); else restorePos();   // 共有リンクから開いたときは、その位置で止めておく（自分の続きは上書きしない）
      if ((fromUser || at) && window.matchMedia('(max-width: 760px)').matches) {   // スマホでは、書棚から選んだら表示窓まで戻す
        var still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: still ? 'auto' : 'smooth' });
      }
    }, function () {
      if (cur.id !== b.id) return;
      cur.loading = false;
      $('shelfNote').textContent = '「' + b.title + '」を読み込めませんでした。';
      showText(b); rebuild(false);
    });
  }
  // ================= 位置の共有（permalink） =================
  // 形: https://yagi.github.io/dopayomi/#a{青空文庫の作品ID}-{本文の文字位置}-{表示していた区切り}
  // 区切りの文字列は、本文が変わって位置がずれたときに探し直すための手がかり
  var SHARE_BASE = 'https://yagi.github.io/dopayomi/';
  function parseLink(hash) {
    var m = /^#a(\d+)-(\d+)(?:-(.+))?$/.exec(hash || '');
    if (!m) return null;
    var snippet = '';
    try { snippet = m[3] ? decodeURIComponent(m[3]) : ''; } catch (e) {}
    return { aid: m[1], offset: +m[2], snippet: snippet };
  }
  function resolveOffset(at) {
    var text = cur.text, off = Math.min(at.offset, Math.max(0, text.length - 1)), s = at.snippet.replace(/\s/g, '');
    if (!s) return off;
    var flat = function (from) {   // 空白を除いて比べる（区切りの文字列は空白を含まないため）
      var out = '', p = from;
      while (p < text.length && out.length < s.length) { if (!/\s/.test(text[p])) out += text[p]; p++; }
      return out;
    };
    if (flat(off) === s) return off;
    var key = s.slice(0, Math.min(s.length, 8)), best = -1;
    for (var i = text.indexOf(key); i >= 0; i = text.indexOf(key, i + 1)) {   // ずれていたら、近い出現を探す
      if (best < 0 || Math.abs(i - off) < Math.abs(best - off)) best = i;
    }
    return best >= 0 ? best : off;
  }
  function jumpTo(at) {
    if (!chunks.length) return;
    idx = sentenceStartOf(indexAt(resolveOffset(at)));
    show();
  }
  function shareText() {
    var c = chunks[idx];
    if (!c || !cur.aid) return null;
    var url = SHARE_BASE + '#a' + cur.aid + '-' + c.start + '-' + encodeURIComponent(c.t.replace(/\s/g, ''));
    var q = cur.text.slice(chunks[sentenceStartOf(idx)].start).replace(/\s+/g, '');   // 引用は、受け取った側が開く位置（その文の頭）から
    var quote = q.length > 64 ? q.slice(0, 64) + '…' : q;
    return { title: cur.title, url: url, text: '『' + cur.title + '』' + (cur.author ? cur.author : '') + '「' + quote + '」' };
  }
  $('share').addEventListener('click', function () {
    var s = shareText(), btn = this;
    if (!s) return;
    var all = s.text + ' ' + s.url;
    function done(msg) { btn.textContent = msg; setTimeout(function () { btn.textContent = 'この位置を共有'; }, 2000); }
    function copy() {
      try { navigator.clipboard.writeText(all).then(function () { done('コピーしました'); }, function () { done('コピーできませんでした'); }); }
      catch (e) { done('コピーできませんでした'); }
    }
    // スマホなど共有メニューがある環境ではそれを開き、なければクリップボードにコピーする
    if (navigator.share && window.matchMedia('(pointer: coarse)').matches) {
      navigator.share({ title: s.title, text: s.text, url: s.url }).catch(function (e) { if (e && e.name !== 'AbortError') copy(); });
    } else copy();
  });
  function openFromHash() {
    var at = parseLink(location.hash);
    if (!at) return false;
    var b = books.filter(function (x) { return x.aid === at.aid; })[0];
    if (!b) return false;
    openBook(b.id, true, at);
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}   // 再読み込みで同じ位置に戻されないよう、ハッシュは消す
    return true;
  }
  window.addEventListener('hashchange', openFromHash);

  function showText(b) {
    el.text.value = cur.text;
    setTextEditing(false);
    $('editText').hidden = b.kind !== 'user';
    $('bookMeta').hidden = b.kind !== 'user';   // 自分で追加した本だけ、題名と著者も直せる
    $('editTitle').value = b.kind === 'user' ? b.title || '' : '';
    $('editAuthor').value = b.kind === 'user' ? b.author || '' : '';
    $('textNote').textContent = b.kind === 'user' ? '題名・著者は書き換えると保存されます。本文は「本文を直す」を押してから直せます（読んだ位置はそのまま）。'
      : b.kind === 'aozora' ? ''
      : b.kind === 'screen' ? '画面から取り込んだ文です。直すときは「書棚に保存」してから書き換えてください。'
      : 'サンプルは書き換えられません。';
    if (b.kind === 'aozora' && b.card) {
      var a = document.createElement('a'); a.href = b.card; a.textContent = '図書カード：' + b.title + '（青空文庫）'; a.target = '_blank'; a.rel = 'noopener';
      $('textNote').appendChild(a);
    }
  }
  // 本文はふだん読み取り専用。「本文を直す」を押している間だけ書き換えられ、そのあいだに書き換えたら版を1つ上げる
  var textEditing = false, textEdited = false;
  function setTextEditing(on) {
    textEditing = on && cur.kind === 'user'; textEdited = false;
    el.text.readOnly = !textEditing;
    $('editText').textContent = textEditing ? '直し終える' : '本文を直す';
  }
  $('editText').addEventListener('click', function () {
    setTextEditing(!textEditing);
    if (textEditing) el.text.focus();
  });
  var editTimer = null;
  el.text.addEventListener('input', function () {
    if (cur.kind !== 'user' || !textEditing) return;
    cur.text = el.text.value; cur.ruby = [];   // 書き換えるとルビの位置が合わなくなるので外す
    setPlaying(false); clearTimeout(rebuildTimer); rebuildTimer = setTimeout(function () { rebuild(false); }, 300);
    var b = books.filter(function (x) { return x.id === cur.id; })[0];
    if (b) {
      if (!textEdited) { textEdited = true; b.rev = cur.rev = (b.rev || 0) + 1; }
      b.text = cur.text; b.ruby = []; b.chars = cur.text.replace(/\s/g, '').length;
      clearTimeout(editTimer);
      editTimer = setTimeout(function () { dbReq('readwrite', function (s) { return s.put(userBookRecord(b)); }); renderShelf(); }, 500);
    }
  });

  var metaTimer = null;
  function editMeta() {
    if (cur.kind !== 'user') return;
    var b = books.filter(function (x) { return x.id === cur.id; })[0];
    if (!b) return;
    b.title = cur.title = $('editTitle').value.trim();
    b.author = cur.author = $('editAuthor').value.trim();
    renderShelf();
    clearTimeout(metaTimer);
    metaTimer = setTimeout(function () { dbReq('readwrite', function (s) { return s.put(userBookRecord(b)); }); }, 500);
  }
  $('editTitle').addEventListener('input', editMeta);
  $('editAuthor').addEventListener('input', editMeta);

  function addBook(title, author, text, colophon, ruby) {
    var b = { id: 'u' + Date.now().toString(36), title: title, author: author, kind: 'user', rev: 0, text: text, ruby: ruby || [], colophon: colophon || '', chars: text.replace(/\s/g, '').length, added: Date.now() };
    books.push(b);
    dbReq('readwrite', function (s) { return s.put(userBookRecord(b)); });
    return b;
  }
  function removeBook(id) {
    books = books.filter(function (x) { return x.id !== id; });
    delete progress[id]; saveProgress();
    dbReq('readwrite', function (s) { return s.delete(id); });
    if (cur.id === id) openBook('sample'); else renderShelf();
  }

  // ---- 本の追加フォーム ----
  var form = $('addForm'), pendingColophon = '', pendingRuby = null, loadedText = null;   // ファイルから読んだ本文とそのルビ
  function resetForm() { form.reset(); pendingColophon = ''; pendingRuby = null; loadedText = null; $('addNote').textContent = ''; }
  $('addBook').addEventListener('click', function () { form.hidden = !form.hidden; if (!form.hidden) $('newTitle').focus(); });
  $('addCancel').addEventListener('click', function () { resetForm(); form.hidden = true; });
  $('newFile').addEventListener('change', function () {
    var f = this.files && this.files[0];
    if (!f) return;
    f.arrayBuffer().then(function (buf) {
      var raw;
      try { raw = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
      catch (e) { raw = new TextDecoder('shift_jis').decode(buf); }   // UTF-8 として読めなければ Shift_JIS とみなす
      raw = raw.replace(/^\uFEFF/, '');
      var title = f.name.replace(/\.[^.]+$/, ''), author = '';
      pendingRuby = null;
      if (isAozora(raw)) { var a = aozoraClean(raw); raw = a.text; title = a.title || title; author = a.author; pendingColophon = a.colophon; pendingRuby = a.ruby; }
      $('newText').value = raw; loadedText = raw;
      if (!$('newTitle').value) $('newTitle').value = title;
      if (!$('newAuthor').value) $('newAuthor').value = author;
      $('addNote').textContent = '読み込みました（' + fmtChars(raw.replace(/\s/g, '').length) + '）。';
    }, function () { $('addNote').textContent = 'ファイルを読めませんでした。'; });
  });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var raw = $('newText').value, title = $('newTitle').value.trim(), author = $('newAuthor').value.trim();
    if (!raw.trim()) { $('addNote').textContent = '本文が空です。'; return; }
    var ruby = raw === loadedText ? pendingRuby : null;   // 読み込んだあと手で直したら、ルビは位置が合わないので使わない
    if (isAozora(raw)) {   // 貼り付けた青空文庫のテキストも整形する
      var a = aozoraClean(raw); raw = a.text; title = title || a.title; author = author || a.author; pendingColophon = pendingColophon || a.colophon; ruby = a.ruby;
    }
    if (!ruby || !ruby.length) { raw = raw.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, ''); ruby = []; }
    var b = addBook(title || raw.trim().slice(0, 12), author, raw, pendingColophon, ruby);
    resetForm(); form.hidden = true;
    openBook(b.id, true);
  });

  document.addEventListener('keydown', function (e) {
    if (playing && document.body.classList.contains('immersive')) { e.preventDefault(); setPlaying(false); return; }   // 没入モードの再生中はどのキーでも止めて戻す
    var tag = (e.target.tagName || '').toLowerCase();
    if ((tag === 'textarea' && !e.target.readOnly) || (tag === 'input' && e.target.type !== 'range' && e.target.type !== 'radio' && e.target.type !== 'checkbox')) return;
    if (tag === 'textarea' && e.key !== ' ') return;   // 読み取り専用の本文欄ではスペースだけ再生・一時停止に使う
    if (e.key === ' ') { if (tag === 'button') return; e.preventDefault(); setPlaying(!playing); }
    else if (tag === 'input') return;
    else if (e.key === 'ArrowLeft') { e.preventDefault(); go(idx - 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); go(idx + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); st.cpm = Math.min(2400, st.cpm + 50); syncUI(); show(); save(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); st.cpm = Math.max(300, st.cpm - 50); syncUI(); show(); save(); }
  });

  // 再生したままタブを閉じたり切り替えたりしたときも保存する
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') savePos(); });
  window.addEventListener('pagehide', savePos);

  // ================= 画面から取り込んだ文を流し込む口（拡張用） =================
  function screenBook() {
    var b = books.filter(function (x) { return x.id === 'screen'; })[0];
    if (!b) { b = { id: 'screen', title: '画面から', author: '', kind: 'screen', text: '', ruby: [], chars: 0 }; books.splice(1, 0, b); }
    return b;
  }
  window.Dopayomi = {
    // text を「画面から」の本にする。append なら今の本文の後ろにつなげ、読む位置はそのまま保つ
    readScreen: function (text, o) {
      o = o || {};
      var b = screenBook();
      if (o.append && cur.id === 'screen' && b.text) {
        var oldLen = b.text.length, wasWaiting = waiting;
        b.text = b.text + (o.joiner == null ? '\n' : o.joiner) + text;
        b.chars = b.text.replace(/\s/g, '').length;
        cur.text = b.text; el.text.value = cur.text;
        rebuild(true); renderShelf();
        if (wasWaiting && playing) {   // 末尾で待っていたなら、つなげた所から続ける
          waiting = false;
          idx = Math.min(chunks.length - 1, Math.max(idx + 1, indexAt(oldLen)));
          show(); tick();
        }
        return;
      }
      if (playing) setPlaying(false); else if (chunks.length && cur.id !== 'screen') savePos();
      b.text = text; b.title = o.title || '画面から'; b.chars = text.replace(/\s/g, '').length;
      delete progress.screen; saveProgress();
      openBook('screen');
      if (o.play) setTimeout(function () { if (cur.id === 'screen' && !cur.loading) setPlaying(true); }, 50);
    },
    isPlaying: function () { return playing; },
    isWaiting: function () { return waiting; },
    stopWaiting: function () { if (waiting) { setPlaying(false); markDone(); } },
    current: function () { return { id: cur.id, text: cur.text, title: cur.title }; },
    saveToShelf: function () {   // 「画面から」の本を、追加した本として書棚に保存する
      if (cur.id !== 'screen' || !cur.text) return null;
      var b = addBook(cur.title + '（' + new Date().toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + '）', '', cur.text);
      openBook(b.id);
      return b;
    }
  };

  syncUI();
  renderShelf();
  dbOpen().then(function (d) {
    db = d; dbFailed = !d;
    return dbReq('readonly', function (s) { return s.getAll(); });
  }).then(function (list) {
    (list || []).sort(function (a, b) { return a.added - b.added; }).forEach(function (r) {
      books.push({ id: r.id, title: r.title, author: r.author, kind: 'user', rev: r.rev || 0, text: r.text, ruby: r.ruby || [], colophon: r.colophon, chars: r.text.replace(/\s/g, '').length, added: r.added });
    });
    if (legacyText) {   // 書棚ができる前の本文を移す
      var b = addBook('前回の本文', '', legacyText);
      if (progress.legacy) { progress[b.id] = progress.legacy; delete progress.legacy; saveProgress(); }
      st.book = b.id; legacyText = null; save();
    }
    return fetch('books/index.json').then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
  }).then(function (list) {
    var aoz = (list || []).map(function (x) { var m = /card(\d+)\.html/.exec(x.card || ''); return { id: x.id, aid: m ? m[1] : '', title: x.title, author: x.author, kind: 'aozora', chars: x.chars, card: x.card, colophon: x.colophon }; });
    for (var i = aoz.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = aoz[i]; aoz[i] = aoz[j]; aoz[j] = t; }   // 青空文庫の本は開くたびに並びを混ぜる
    books.splice.apply(books, [1, 0].concat(aoz));   // サンプルの次に青空文庫の本を並べる
    if (!openFromHash()) openBook(books.some(function (x) { return x.id === st.book; }) ? st.book : 'sample');
  });
})();
