// NDLOCR-Lite（国立国会図書館, CC BY 4.0）のモデルをブラウザで動かす。
// レイアウト検出（DEIMv2）で本文の行・ルビ・柱・ノンブルを見分け、本文の行だけを文字認識（PARSeq）にかける。
// 元の Python 実装（ndl-lab/ndlocr-lite の deim.py / parseq.py / ocr.py）の前処理・後処理に合わせている。
(function (root) {
  'use strict';

  var CLASSES = ['text_block', 'line_main', 'line_caption', 'line_ad', 'line_note', 'line_note_tochu', 'block_fig', 'block_ad',
    'block_pillar', 'block_folio', 'block_rubi', 'block_chart', 'block_eqn', 'block_cfm', 'block_eng', 'block_table', 'line_title'];
  var READ_LINES = { line_main: 1, line_caption: 1, line_note: 1, line_note_tochu: 1, line_title: 1 };   // 読む行（広告・ルビ・柱・ノンブルは読まない）
  var MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
  var CONF = 0.25;

  function NDL(opt) {
    // opt: { ort, load(name) -> Promise<Uint8Array>, canvas(w, h) -> canvas, charset: string, progress(msg) }
    this.o = opt;
    this.chars = Array.from(opt.charset);
    this.sess = {};
  }

  NDL.MODELS = {
    det: 'deim-s-1024x1024.onnx',
    r30: 'parseq-ndl-24x256-30-tiny-189epoch-tegaki3-r8data-202604.onnx',
    r50: 'parseq-ndl-24x384-50-tiny-300epoch-tegaki3-r8data-202604.onnx',
    r100: 'parseq-ndl-24x768-100-tiny-153epoch-tegaki3-r8data-202604.onnx'
  };

  NDL.prototype.session = function (key) {
    var self = this;
    if (!this.sess[key]) {
      this.sess[key] = this.o.load(NDL.MODELS[key]).then(function (buf) {
        return self.o.ort.InferenceSession.create(buf, { graphOptimizationLevel: 'all' });
      });
    }
    return this.sess[key];
  };

  NDL.prototype.warm = function () {
    var self = this;
    return Promise.all(['det', 'r30', 'r50', 'r100'].map(function (k) { return self.session(k); }));
  };

  // ---------- レイアウト検出 ----------
  NDL.prototype.detect = async function (src) {
    var W = src.width, H = src.height, S = Math.max(W, H), N = 800;
    var c = this.o.canvas(N, N), g = c.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, N, N);   // 元の実装は右下を黒で埋めて正方形にしてから縮める
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(src, 0, 0, W, H, 0, 0, W * N / S, H * N / S);
    var px = g.getImageData(0, 0, N, N).data, plane = N * N, t = new Float32Array(3 * plane);
    for (var i = 0; i < plane; i++) {
      for (var k = 0; k < 3; k++) t[k * plane + i] = (px[i * 4 + k] / 255 - MEAN[k]) / STD[k];
    }
    var ort = this.o.ort, s = await this.session('det');
    var out = await s.run({ images: new ort.Tensor('float32', t, [1, 3, N, N]), orig_target_sizes: new ort.Tensor('int64', BigInt64Array.from([BigInt(N), BigInt(N)]), [1, 2]) });
    var labels = out.labels.data, boxes = out.boxes.data, scores = out.scores.data, cc = out.char_count ? out.char_count.data : null;
    var k2 = S / N, dets = [];
    for (var j = 0; j < scores.length; j++) {
      if (scores[j] <= CONF) continue;
      var x1 = Math.max(0, Math.min(W, Math.round(boxes[j * 4] * k2))), y1 = Math.max(0, Math.min(H, Math.round(boxes[j * 4 + 1] * k2)));
      var x2 = Math.max(0, Math.min(W, Math.round(boxes[j * 4 + 2] * k2))), y2 = Math.max(0, Math.min(H, Math.round(boxes[j * 4 + 3] * k2)));
      if (x2 - x1 < 2 || y2 - y1 < 2) continue;
      dets.push({ cls: CLASSES[Number(labels[j]) - 1], score: scores[j], x1: x1, y1: y1, x2: x2, y2: y2, cc: cc ? Number(cc[j]) : 100 });
    }
    return nms(dets);
  };

  // 同じ行が重なって2回検出されることがあるので、重なりの大きい箱は点の高いほうだけ残す
  function nms(dets) {
    var keep = [];
    dets.slice().sort(function (a, b) { return b.score - a.score; }).forEach(function (d) {
      var line = !!READ_LINES[d.cls];
      var dup = keep.some(function (k) {
        if (!!READ_LINES[k.cls] !== line || (!line && k.cls !== d.cls)) return false;
        var ix = Math.max(0, Math.min(k.x2, d.x2) - Math.max(k.x1, d.x1)), iy = Math.max(0, Math.min(k.y2, d.y2) - Math.max(k.y1, d.y1));
        var inter = ix * iy, small = Math.min((k.x2 - k.x1) * (k.y2 - k.y1), (d.x2 - d.x1) * (d.y2 - d.y1));
        return inter / small > 0.6;
      });
      if (!dup) keep.push(d);
    });
    return keep;
  }

  // ---------- 文字認識 ----------
  NDL.prototype.recognize = async function (src, b0, key) {
    // 行頭側だけを文字幅の 5% 広げて切り出す。行頭の「 が検出枠の際にあると落ちることがあり、これで拾える。
    // 10% 以上や行末側まで広げると、別の行で字が抜けたので、ごく小さく行頭側だけにしている
    var pad = this.o.pad == null ? 0.05 : this.o.pad, vert = (b0.y2 - b0.y1) > (b0.x2 - b0.x1) * 0.8;
    var th = vert ? b0.x2 - b0.x1 : b0.y2 - b0.y1, W0 = src.width, H0 = src.height;
    var padE = this.o.padEnd == null ? 0 : this.o.padEnd;
    var b = vert ? { x1: b0.x1, x2: b0.x2, y1: Math.max(0, Math.round(b0.y1 - th * pad)), y2: Math.min(H0, Math.round(b0.y2 + th * padE)) }
                 : { y1: b0.y1, y2: b0.y2, x1: Math.max(0, Math.round(b0.x1 - th * pad)), x2: Math.min(W0, Math.round(b0.x2 + th * padE)) };
    var w = b.x2 - b.x1, h = b.y2 - b.y1, ort = this.o.ort, s = await this.session(key);
    var shape = s.inputMetadata ? null : null;
    var IH = 24, IW = key === 'r30' ? 256 : key === 'r50' ? 384 : 768;
    var c = this.o.canvas(IW, IH), g = c.getContext('2d');
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    if (h > w * 0.8) {   // 縦の行は反時計回りに90度回して横にする
      g.translate(0, IH); g.rotate(-Math.PI / 2);
      g.drawImage(src, b.x1, b.y1, w, h, 0, 0, IH, IW);
    } else {
      g.drawImage(src, b.x1, b.y1, w, h, 0, 0, IW, IH);
    }
    var px = g.getImageData(0, 0, IW, IH).data, plane = IW * IH, t = new Float32Array(3 * plane);
    for (var i = 0; i < plane; i++) {   // 元の実装は BGR の順で -1〜1 に正規化
      t[i] = px[i * 4 + 2] / 127.5 - 1; t[plane + i] = px[i * 4 + 1] / 127.5 - 1; t[2 * plane + i] = px[i * 4] / 127.5 - 1;
    }
    var out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', t, [1, 3, IH, IW]) });
    var o = out[s.outputNames[0]], T = o.dims[1], C = o.dims[2], d = o.data, str = '';
    for (var p = 0; p < T; p++) {
      var best = 0, bv = -Infinity;
      for (var q = 0; q < C; q++) { var v = d[p * C + q]; if (v > bv) { bv = v; best = q; } }
      if (best === 0) break;
      str += this.chars[best - 1] || '';
    }
    return str;
  };

  // 予測字数の区分で、短い行は小さいモデルから読み、溢れたら大きいモデルで読み直す（元の実装と同じ）
  NDL.prototype.cascade = async function (src, b) {
    var key = b.cc === 3 ? 'r30' : b.cc === 2 ? 'r50' : 'r100', s;
    if (key === 'r30') { s = await this.recognize(src, b, 'r30'); if (s.length < 25) return { s: s, key: 'r30' }; key = 'r50'; }
    if (key === 'r50') { s = await this.recognize(src, b, 'r50'); if (s.length < 45) return { s: s, key: 'r50' }; }
    return { s: await this.recognize(src, b, 'r100'), key: 'r100' };
  };

  NDL.prototype.readLine = async function (src, b) {
    var vert = b.y2 - b.y1 > (b.x2 - b.x1) * 0.8, T = vert ? b.x2 - b.x1 : b.y2 - b.y1, len = vert ? b.y2 - b.y1 : b.x2 - b.x1;
    var r = await this.cascade(src, b), s = r.s;
    // 小さいモデルが行の途中を丸ごと落とすことがある。行の長さから見て字数が少なすぎれば、最大のモデルで読み直して長いほうを採る
    if (r.key !== 'r100' && s.length < 0.75 * len / T) {
      var s2 = await this.recognize(src, b, 'r100');
      if (s2.length > s.length) s = s2;
    }
    return s;
  };

  // ---------- 読む順番（XY-cut） ----------
  function order(items, vertical) {
    if (items.length <= 1) return items;
    function gaps(axis) {   // axis 0: x, 1: y。重なりのない切れ目を探す
      var iv = items.map(function (it) { return axis ? [it.y1, it.y2] : [it.x1, it.x2]; }).sort(function (a, b) { return a[0] - b[0]; });
      var best = null, end = iv[0][1];
      for (var i = 1; i < iv.length; i++) {
        if (iv[i][0] > end) { var gsz = iv[i][0] - end; if (!best || gsz > best.size) best = { size: gsz, at: (end + iv[i][0]) / 2 }; }
        end = Math.max(end, iv[i][1]);
      }
      return best;
    }
    var gx = gaps(0), gy = gaps(1);
    if (!gx && !gy) {
      return items.slice().sort(function (a, b) { return vertical ? (b.x1 + b.x2) - (a.x1 + a.x2) : (a.y1 + a.y2) - (b.y1 + b.y2); });
    }
    var useX = gx && (!gy || gx.size >= gy.size);
    var g = useX ? gx : gy, A = [], B = [];
    items.forEach(function (it) { var c = useX ? (it.x1 + it.x2) / 2 : (it.y1 + it.y2) / 2; (c < g.at ? A : B).push(it); });
    if (useX && vertical) { var tmp = A; A = B; B = tmp; }   // 縦書きは右から読む
    return order(A, vertical).concat(order(B, vertical));
  }

  // 和文の間の空白を詰め、ダッシュ（縦書きの「――」が「-」や「|」で返る）を全角のダッシュ2つにそろえる
  var CJK = '\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef';
  var RE_SP = new RegExp('([' + CJK + '])[ \\t]+(?=[' + CJK + '])', 'g');
  var RE_DASH = new RegExp('(^|[' + CJK + '])[-‐‑‒–—―─━|｜│]+(?=$|[' + CJK + '])', 'gm');
  function tidy(s) {
    s = s.replace(/[\uf900-\ufaff]/g, function (c) { return c.normalize('NFKC'); });   // 互換漢字（晴 など）を通常の字に
    return s.replace(RE_SP, '$1').replace(RE_SP, '$1').replace(RE_DASH, '$1――');
  }
  NDL.tidy = tidy;

  function median(a) { var b = a.slice().sort(function (x, y) { return x - y; }); return b.length ? b[b.length >> 1] : 0; }

  // 1枚の画像（canvas か ImageBitmap）を読み、段落ごとに改行した本文を返す
  NDL.prototype.read = async function (src, onProgress) {
    var prog = onProgress || function () {};
    prog('layout');
    var dets = await this.detect(src);
    var lines = dets.filter(function (d) { return READ_LINES[d.cls]; });
    if (!lines.length) return { text: '', startsPara: true, vertical: false, lines: 0, dets: dets };
    var vertical = lines.filter(function (l) { return l.y2 - l.y1 > l.x2 - l.x1; }).length * 2 >= lines.length;
    lines = order(lines, vertical);
    for (var i = 0; i < lines.length; i++) {
      prog('lines', i, lines.length);
      lines[i].text = await this.readLine(src, lines[i]);
    }
    // 段落: 行頭の字下げ、または前の行が途中で終わっていれば改行する
    var thick = function (l) { return vertical ? l.x2 - l.x1 : l.y2 - l.y1; };
    var start = function (l) { return vertical ? l.y1 : l.x1; };
    var end = function (l) { return vertical ? l.y2 : l.x2; };
    var T = median(lines.map(thick));
    var blocks = dets.filter(function (d) { return d.cls === 'text_block'; });
    function blockOf(l) {
      var cx = (l.x1 + l.x2) / 2, cy = (l.y1 + l.y2) / 2;
      for (var i = 0; i < blocks.length; i++) { var b = blocks[i]; if (cx >= b.x1 && cx <= b.x2 && cy >= b.y1 && cy <= b.y2) return b; }
      return null;
    }
    var groups = new Map();
    lines.forEach(function (l) { var b = blockOf(l); l.block = b; if (!groups.has(b)) groups.set(b, []); groups.get(b).push(l); });
    groups.forEach(function (ls) {
      var s0 = Math.min.apply(null, ls.map(start)), e1 = Math.max.apply(null, ls.map(end));
      ls.forEach(function (l) { l.s0 = s0; l.e1 = e1; });
    });
    var out = '', startsPara = start(lines[0]) - lines[0].s0 > T * 0.5;
    lines.forEach(function (l, i) {
      var t = l.text.trim();
      if (!t) return;
      if (out) {
        var p = lines[i - 1];
        // ブロックが変わっても（見開きの右ページから左ページへなど）、前の行が最後まで詰まっていて字下げもなければ同じ段落
        var newPara = start(l) - l.s0 > T * 0.5 || p.e1 - end(p) > T * 1.2
          || (/^[「『（(〈《【]/.test(t) && /[。．！？!?」』）)〉》】…]$/.test(out));   // 字下げしない会話文（天付き）の始まり
        if (newPara) out += '\n';
        else if (/[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(t)) out += ' ';
      }
      out += t;
    });
    return { text: tidy(out), startsPara: startsPara, vertical: vertical, lines: lines.length, dets: dets };
  };

  root.NDL = NDL;
  if (typeof module !== 'undefined') module.exports = NDL;
})(typeof self !== 'undefined' ? self : globalThis);
