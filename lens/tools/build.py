#!/usr/bin/env python3
"""Dopayomi の index.html から拡張用の reader.html を作る。
拡張のページではインラインのスクリプトが動かないので外部ファイルに出し、
画面から取り込んだ文を流し込むための口（window.Dopayomi）を足す。"""
import re, shutil, sys, os

# 既定: リポジトリ直下の index.html から lens/ を作る（python3 lens/tools/build.py）
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.normpath(os.path.join(HERE, '..', '..'))
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.normpath(os.path.join(HERE, '..'))

h = open(os.path.join(SRC, 'index.html'), encoding='utf-8').read()


def rep(s, a, b):
    assert s.count(a) == 1, (a[:80], s.count(a))
    return s.replace(a, b)


# 計測用スクリプトは外す
h = re.sub(r'<script>\s*// アクセス数の計測.*?</script>\n', '', h, flags=re.S)

# 区切りのロジック（seg.js）は拡張では seglib.js として置く
h = rep(h, '<script src="seg.js"></script>', '<script src="seglib.js"></script>')
seglib = open(os.path.join(SRC, 'seg.js'), encoding='utf-8').read()

# インラインのスクリプト（画面と操作）を外部ファイルへ
names = ['seglib.js', 'app.js']
blocks = list(re.finditer(r'<script>(.*?)</script>', h, flags=re.S))
assert len(blocks) == 1, len(blocks)
codes = [seglib, blocks[0].group(1)]
h = h[:blocks[0].start()] + '<script src="app.js"></script>' + h[blocks[0].end():]

app = codes[1]

# 1) 末尾に達したとき、続きの取り込みを待てるようにする
app = rep(app,
    "if (idx >= chunks.length - 1) { setPlaying(false); markDone(); return; }",
    "if (idx >= chunks.length - 1) {\n"
    "        if (window.DopayomiHooks && DopayomiHooks.onEnd && cur.kind === 'screen' && DopayomiHooks.onEnd()) { waiting = true; return; }   // 続きのページを取り込み中なので、止めずに待つ\n"
    "        setPlaying(false); markDone(); return;\n"
    "      }")
app = rep(app, "var chunks = [], idx = 0, playing = false, timer = null, spans = [];",
               "var chunks = [], idx = 0, playing = false, timer = null, spans = [], waiting = false;")
app = rep(app, "  function setPlaying(on) {\n    clearTimeout(timer);",
               "  function setPlaying(on) {\n    clearTimeout(timer); waiting = false;")

# 2) 読んでいる位置を拡張側へ知らせる（先読みの合図に使う）
app = rep(app, "    el.seek.value = idx;\n",
               "    el.seek.value = idx;\n    if (window.DopayomiHooks && DopayomiHooks.onPos && c && cur.kind === 'screen') DopayomiHooks.onPos(c.start || 0, cur.text.length, playing);\n")

# 3) 画面から読んだ本の扱い
app = rep(app,
    "      : 'サンプルは書き換えられません。';",
    "      : b.kind === 'screen' ? '画面から取り込んだ文です。直すときは「書棚に保存」してから書き換えてください。'\n"
    "      : 'サンプルは書き換えられません。';")
app = rep(app, "      var kind = b.kind === 'user' ? '追加' : '';",
               "      var kind = b.kind === 'user' ? '追加' : b.kind === 'screen' ? '画面' : '';")

api = r"""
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
"""
app = rep(app, "\n  syncUI();\n  renderShelf();\n  dbOpen()", api + "\n  syncUI();\n  renderShelf();\n  dbOpen()")
codes[1] = app

for name, code in zip(names, codes):
    open(os.path.join(OUT, name), 'w', encoding='utf-8').write(code.strip('\n') + '\n')

# 拡張側の帯（取り込みの状態と操作）
h = rep(h, '<body>\n<main>', '<body>\n<div id="lensbar"></div>\n<main>')
h = rep(h, '</head>', '<link rel="stylesheet" href="lens.css">\n</head>')
h = rep(h, '<script src="app.js"></script>',
        '<script src="app.js"></script>\n<script src="ocr.js"></script>\n<script src="lens.js"></script>')
h = rep(h, '<title>Dopayomi</title>', '<title>Dopayomi Lens</title>')
open(os.path.join(OUT, 'reader.html'), 'w', encoding='utf-8').write(h)
for f in ['budoux-ja.js', 'kuromoji.js']:
    shutil.copy(os.path.join(SRC, f), os.path.join(OUT, f))
print('ok')
