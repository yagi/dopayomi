# AGENTS.md

このリポジトリで作業するときの手がかり。使い方や仕組みの説明は `README.md`、端末版は `device/README.md` にある。

## 構成

| 場所 | 中身 |
|---|---|
| `index.html` | 本体の画面と操作。スクリプトはこの中のインラインの1ブロック |
| `seg.js` | 区切り方・表示時間・青空文庫テキストの整形。DOM に依存しない（Node から `require` できる） |
| `budoux-ja.js`・`kuromoji.js`・`dict/` | 生成物（`npm run build`）。すぐ使えるようにコミットしてある |
| `books/` | 同梱の本（`build/aozora_books.py` で作る）。`index.json` が書棚の一覧 |
| `lens/` | Chrome 拡張 Dopayomi Lens。読み画面（`reader.html`・`app.js`・`seglib.js`）は本体から生成する |
| `device/` | 端末版（M5StickS3）。本体から独立していて、このフォルダと `.github/workflows/device.yml`・`device-test.yml` を消せば外せる |

## 変更するときの約束

- **本体を変えたら Lens も組み直す。** `index.html` か `seg.js` を変えたら `python3 lens/tools/build.py` を実行し、生成された `lens/reader.html`・`lens/app.js`・`lens/seglib.js` も同じコミットに入れる。`lens/app.js` などを手で直さない（次の組み直しで消える）。`build.py` は `index.html` の特定の文字列を置き換えているので、該当箇所を変えると assert で止まる。そのときは `build.py` 側を合わせる。
- **端末版は本体に依存させない。** `device/` は本体の `seg.js`・`budoux-ja.js` を読むだけ。本体側に端末版のための処理を入れない。端末とブラウザでやり取りするデータの形を変えるときは `device/FORMAT.md` を更新する。
- **表示時間の式は2か所ある。** `seg.js` と端末のファーム（`device/firmware/src/reader/main.cpp`）。式を変えるときは両方と `README.md` の「表示時間」をそろえる。
- 文章（README・画面の文言・コミットメッセージ）は日本語で書く。

## 公開の流れ

- **本体・Lens の配布物・端末に送るページ**: `main` に push すると GitHub Pages（https://yagi.github.io/dopayomi/）に出る。ビルドの手順はない。
- **端末のファーム**: `device/firmware/` か `device.yml` を変えて push すると GitHub Actions がビルドし、`device/flash/*.bin` とマニフェストを `main` にコミットする。そのあと手元から push するときは、先に `git pull --rebase` で取り込む。
- **Lens**: 使う人が手元のフォルダを読み込む拡張なので、push しても `git pull` と `chrome://extensions` での再読み込みまでは変わらない。

## 確認の仕方

- 本体は `fetch` で本と辞書を読むので、ファイルを直接開かずにウェブサーバー経由で開く（例: `python3 -m http.server`）。
- 区切りのロジックは Node で確かめられる: `node -e "const s=require('./seg.js'); ..."`。
- 区切り方（`seg.js`）か送るページ（`device/send.js`）を変えたら `node device/test/dpy2-roundtrip.js`。送るページの区切り → book.bin → DPY2 → 展開が、同梱の全冊で元と一致するかを確かめる（数秒。字形は描かずに仮の画像を使う）。push と PR でも Actions（`device-test.yml`）が回る。
