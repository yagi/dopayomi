// NDLOCR-Lite を読み画面とは別のスレッドで動かす（読んでいる最中に次のページを読み取っても表示が止まらないように）
import * as ort from './lib/ort/ort.wasm.min.mjs';
import './ndl.js';

const NDL = self.NDL;
// モデルは国立国会図書館の公開リポジトリから初回だけ取得し、ブラウザのキャッシュに置く（版を固定）
const REV = 'a25d4564b4a8884fd9430d1eb416a2ce8d4d910b';
const DEFAULT_BASE = 'https://raw.githubusercontent.com/ndl-lab/ndlocr-lite/' + REV + '/src/model/';
const CACHE = 'ndlocr-lite-' + REV.slice(0, 8);

ort.env.wasm.wasmPaths = new URL('./lib/ort/', import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 4) - 1)) : 1;

let ready = null, base = DEFAULT_BASE;

function post(m) { self.postMessage(m); }

async function load(name) {
  const url = base + name;
  const cache = await caches.open(CACHE);
  let res = await cache.match(url);
  if (!res) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('モデルを取得できませんでした（' + r.status + '）: ' + name);
    const total = +r.headers.get('content-length') || 0, reader = r.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      post({ type: 'progress', stage: 'download', name, got, total });
    }
    const blob = new Blob(parts);
    await cache.put(url, new Response(blob, { headers: { 'content-type': 'application/octet-stream' } }));
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Uint8Array(await res.arrayBuffer());
}

function setup() {
  if (!ready) {
    ready = (async () => {
      const charset = await (await fetch(new URL('./ndl-charset.json', import.meta.url))).json();
      const ndl = new NDL({ ort, charset, load, canvas: (w, h) => new OffscreenCanvas(w, h) });
      post({ type: 'progress', stage: 'init' });
      await ndl.warm();
      return ndl;
    })();
    ready.catch(() => { ready = null; });   // 失敗したら次の呼び出しでやり直す
  }
  return ready;
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.base) base = m.base;
    if (m.type === 'warm') { await setup(); post({ type: 'ready', id: m.id }); return; }
    if (m.type === 'read') {
      const n = await setup();
      const r = await n.read(m.bitmap, (stage, i, total) => post({ type: 'progress', stage, i, total, id: m.id }));
      m.bitmap.close && m.bitmap.close();
      post({ type: 'result', id: m.id, text: r.text, startsPara: r.startsPara, vertical: r.vertical, lines: r.lines });
    }
  } catch (err) {
    post({ type: 'error', id: m.id, message: (err && err.message) || String(err) });
  }
};
