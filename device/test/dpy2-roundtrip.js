// 全冊の試験：送るページ（send.js）そのままの区切りと book.bin（DPY1）作りを Node で動かし、
// DPY2 に直して（toDpy2）、展開した中身が DPY1 と同じかを確かめる。字形は描かず、1 字ごとに違う小さな画像にする
// （区切り・位置・字の並びを確かめるのが目的。描く処理は canvas が要るので試さない）。
// 使い方: node device/test/dpy2-roundtrip.js [本の ID ...]   （省略時は books/index.json の全冊）
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const ROOT = path.join(__dirname, '..', '..');

// ---- ブラウザの代わり（send.js が読み込みのときに触るものだけ） ----
function stub() {   // 何を呼んでも、何を読んでも壊れない入れ物
  const f = function () { return p; };
  const p = new Proxy(f, {
    get: (t, k) => k === Symbol.toPrimitive ? () => '' : k === 'length' ? 0 : k === 'style' || k === 'dataset' || k === 'classList' ? p : p,
    set: () => true, apply: () => p, construct: () => p
  });
  return p;
}
let glyphSeq = 0;
function canvas() {   // 1 字ごとに違う画素になる（同じ字は同じ）。幅は字コードから決める
  const c = { width: 1, height: 1 }, cache = {};
  let cur = '';
  c.getContext = () => ({
    set font(v) {}, get font() { return ''; }, textBaseline: '', fillStyle: '',
    measureText: s => ({ width: 3 + (s.codePointAt(0) % 5) }),
    clearRect() {}, fillRect() {},
    fillText: s => { cur = s; },
    getImageData: (x, y, w, h) => {
      const key = cur + '|' + w + 'x' + h;
      if (!cache[key]) {
        const d = new Uint8ClampedArray(w * h * 4), seed = cur.codePointAt(0) || 1;
        for (let i = 0; i < w * h; i++) d[i * 4 + 3] = [0, 0, 255, 100, 180][(i * 7 + seed) % 5];   // 0..3 の濃さがまじる
        cache[key] = d;
      }
      cur = '';
      return { data: cache[key] };
    }
  });
  return c;
}
const doc = new Proxy({}, {
  get: (t, k) => k === 'createElement' ? (tag => tag === 'canvas' ? canvas() : stub())
    : k === 'readyState' ? 'complete' : k === 'getElementById' || k === 'querySelector' ? () => stub()
    : k === 'querySelectorAll' ? () => [] : stub()
});
const store = {};
const ctx = {
  console, Promise, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, TextEncoder, TextDecoder, Uint8Array, Uint8ClampedArray, DataView, ArrayBuffer, Math, JSON, Date, Object, Array, String, Number, RegExp, Error, Map, Set, Symbol, isFinite, parseInt, parseFloat,
  document: doc, navigator: {}, location: { search: '', href: '', protocol: 'https:' },
  localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
  addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
  fetch: u => {
    const f = path.join(ROOT, 'device', String(u).split('?')[0]);
    if (!fs.existsSync(f)) return Promise.resolve({ ok: false, status: 404 });
    const s = fs.readFileSync(f, 'utf8');
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(s), json: () => Promise.resolve(JSON.parse(s)) });
  }
};
ctx.window = ctx; ctx.self = ctx; ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ['budoux-ja.js', 'seg.js', 'device/send.js'])
  vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f });
const D = ctx.DopayomiDevice;
if (!D || !D.encodeBook || !D.toDpy2 || !D.segmentBook) { console.error('send.js から encodeBook・toDpy2・segmentBook が取れない'); process.exit(2); }
if (!D.view.color) D.view.color = { fg: '#ffffff', bg: '#000000' };

// ---- DPY1 と DPY2 を読む（端末の読み方と同じ） ----
function readDpy1(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), r16 = p => v.getUint16(p, true), r32 = p => v.getUint32(p, true);
  const H = r16(6), ng = r32(8), nu = r32(12), gi = r32(16), gd = r32(20), ui = r32(24), ud = r32(28);
  const glyphs = [], units = [];
  for (let i = 0; i < ng; i++) { const w = r16(gi + 8 * i), o = gd + r32(gi + 8 * i + 4); glyphs.push(w + ':' + Buffer.from(b.subarray(o, o + ((w + 3) >> 2) * H)).toString('hex')); }
  for (let i = 0; i < nu; i++) {
    const at = ud + r32(ui + 4 * i), cnt = r16(at + 8), ids = [];
    for (let k = 0; k < cnt; k++) ids.push(r16(at + 12 + 2 * k));
    units.push({ flags: b[at], pause: b[at + 1], n: r16(at + 2), start: r32(at + 4), lead: b[at + 10], trail: b[at + 11], ids });
  }
  return { H, glyphs, units, head: b.subarray(0, 256), title: r32(44) ? b.subarray(r32(44)) : new Uint8Array(0) };
}
function readDpy2(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), r16 = p => v.getUint16(p, true), r32 = p => v.getUint32(p, true);
  if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'DPY2') throw new Error('DPY2 ではない');
  const H = r16(6), ng = r32(8), nu = r32(12), gi = r32(16), gd = r32(20), ui = r32(24), ud = r32(28), tl = r32(32);
  const K = b[51], nc = b[52], blk = b[53], nb = Math.ceil(nu / blk), ci = ui + 12 * nb;
  const glyphs = [];
  for (let i = 0; i < ng; i++) {
    const w = r32(gi + 4 * i) & 255, a = r32(gi + 4 * i) >>> 8, e = r32(gi + 4 * i + 4) >>> 8, rb = (w + 3) >> 2, out = new Uint8Array(rb * H);
    const nib = j => (b[gd + a + (j >> 1)] >> ((j & 1) ? 0 : 4)) & 15, nn = 2 * (e - a), total = w * H;
    let j = 0, p = 0;
    const put = (val, r) => { for (; r > 0; r--, p++) if (p < total && val) out[Math.floor(p / w) * rb + ((p % w) >> 2)] |= val << (6 - 2 * (p % w & 3)); };
    while (j < nn && p < total) {
      const c = nib(j++);
      if (c <= 6) put(0, c + 1); else if (c === 7) put(0, 8 + nib(j++)); else if (c === 8) { put(0, 24 + (nib(j) << 4 | nib(j + 1))); j += 2; }
      else if (c <= 12) put(3, c - 8); else if (c === 13) put(3, 5 + nib(j++)); else put(c - 13, 1);
    }
    glyphs.push(w + ':' + Buffer.from(out).toString('hex'));
  }
  const units = [];
  for (let bi = 0; bi < nb; bi++) {
    let p = ud + r32(ui + 12 * bi), start = r32(ui + 12 * bi + 4);
    for (let k = bi * blk; k < Math.min(nu, bi * blk + blk); k++) {
      const c = b[p++];
      let h;
      if (c < 255) { const q = ci + 7 * c; h = [b[q], b[q + 1], b[q + 2], b[q + 3], b[q + 4], b[q + 5], v.getInt8(q + 6)]; }
      else { h = [b[p], b[p + 1], b[p + 2], r16(p + 3), b[p + 5], b[p + 6], v.getInt16(p + 7, true)]; p += 9; }
      const ids = [];
      for (let j = 0; j < h[0]; j++) { let x = b[p++]; if (x >= K) x = K + ((x - K) << 8 | b[p++]); ids.push(x); }
      units.push({ flags: h[1], pause: h[2], n: h[3], start, lead: h[4], trail: h[5], ids });
      start += h[0] + h[6];
    }
  }
  if (units.length && units[units.length - 1].start + units[units.length - 1].ids.length > tl + 64) throw new Error('最後の start が本文の外');
  return { H, glyphs, units, head: b.subarray(0, 256), title: r32(44) ? b.subarray(r32(44)) : new Uint8Array(0) };
}
function compare(a, c) {
  const bad = [];
  if (a.H !== c.H || a.units.length !== c.units.length || a.glyphs.length !== c.glyphs.length) bad.push('数が違う');
  for (const i of [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43]) if (a.head[i] !== c.head[i]) { bad.push('ヘッダの ' + i + ' が違う'); break; }
  if (Buffer.compare(Buffer.from(a.head.subarray(56)), Buffer.from(c.head.subarray(56)))) bad.push('ID・版・題名が違う');
  if (Buffer.compare(Buffer.from(a.title), Buffer.from(c.title))) bad.push('題名の画像が違う');
  a.units.forEach((u, k) => {
    const w = c.units[k];
    if (!w || bad.length > 5) return;
    for (const f of ['flags', 'pause', 'n', 'start', 'lead', 'trail']) if (u[f] !== w[f]) bad.push(`区切り ${k} の ${f}: ${u[f]} → ${w[f]}`);
    if (u.ids.length !== w.ids.length || u.ids.some((g, j) => a.glyphs[g] !== c.glyphs[w.ids[j]])) bad.push(`区切り ${k} の字が違う`);
  });
  return bad;
}

(async () => {
  const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'books', 'index.json'), 'utf8'));
  const list = (Array.isArray(index) ? index : index.books || []).map(x => typeof x === 'string' ? { id: x } : x);
  const want = process.argv.slice(2);
  const books = want.length ? want.map(id => list.find(x => x.id === id) || { id }) : list;
  const t0 = Date.now();
  let fail = 0, n1 = 0, n2 = 0;
  for (const b0 of books) {
    const b = Object.assign({}, b0, { title: b0.title || b0.id, rev: 0 });
    let msg;
    try {
      await D.loadText(b);
      const chunks = await D.segmentBook(b);
      const bin = D.encodeBook(b, chunks);
      const two = D.toDpy2(bin.bytes);
      const bad = compare(readDpy1(bin.bytes), readDpy2(two));
      n1 += bin.bytes.length; n2 += two.length;
      msg = (bad.length ? 'NG ' : 'OK ') + `${b.id}: ${chunks.length} 区切り、${bin.bytes.length} → ${two.length} B` + (bad.length ? '\n   ' + bad.slice(0, 5).join('\n   ') : '');
      if (bad.length) fail++;
    } catch (e) { fail++; msg = `NG ${b.id}: ${e.message}`; }
    console.log(msg);
  }
  console.log(`${books.length} 冊、${fail} 冊が NG（${((Date.now() - t0) / 1000).toFixed(1)} 秒、計 ${n1} → ${n2} B）`);
  process.exit(fail ? 1 : 0);
})();
