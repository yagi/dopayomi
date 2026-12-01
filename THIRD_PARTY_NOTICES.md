# 同梱しているもののライセンス

このリポジトリの自作部分は MIT License（`LICENSE`）です。以下は同梱している第三者のソフトウェアとデータで、それぞれのライセンスに従います。

| 同梱物 | 元 | ライセンス |
|---|---|---|
| `budoux-ja.js` | [BudouX](https://github.com/google/budoux) 0.10.3（日本語モデル） | Apache License 2.0（`licenses/Apache-2.0.txt`） |
| `kuromoji.js` | [kuromoji.js](https://github.com/takuyaa/kuromoji.js) 0.1.2（辞書ローダーを差し替えてバンドル） | Apache License 2.0（`licenses/Apache-2.0.txt`） |
| `kuromoji.js` に含まれる展開処理 | [zlib.js](https://github.com/imaya/zlib.js) | MIT License |
| `books/*.txt`、`books/*.ruby.json` | [青空文庫](https://www.aozora.gr.jp/)の作品（著作権の保護期間が満了したもの）を、本文（`.txt`）とルビ（`.ruby.json`）に分け、注記を取り除いたもの。各作品の底本と入力・校正者は `books/index.json` の `colophon` に残しています | パブリックドメイン |
| `dict/*.b64.txt` | kuromoji.js 同梱の辞書（mecab-ipadic-2.7.0-20070801 由来）を base64 にしたもの | IPADIC のライセンス（`licenses/kuromoji-NOTICE.md`） |
| `lens/lib/ort/*` | [onnxruntime-web](https://github.com/microsoft/onnxruntime) 1.31.1（WebAssembly 版） | MIT License（`licenses/onnxruntime-MIT.txt`） |
| `lens/ndl-charset.json` | [NDLOCR-Lite](https://github.com/ndl-lab/ndlocr-lite)（国立国会図書館）の文字認識モデルの文字表 | CC BY 4.0（`licenses/ndlocr-lite-LICENCE.txt`） |
| `lens/budoux-ja.js`、`lens/kuromoji.js`、`lens/dict/` | 上と同じもの（拡張は自分のフォルダの外を読めないため複製） | 上と同じ |
| `device/flash/ewt/*` | [ESP Web Tools](https://github.com/esphome/esp-web-tools) 10.5.2 の配布物（`dist/web`）。中に esptool-js・@improv-wifi/serial-sdk・@material/web（いずれも Apache License 2.0）、lit（BSD 3-Clause）、tslib（0BSD）を含む | Apache License 2.0（`licenses/Apache-2.0.txt`）、lit は `licenses/lit-BSD-3-Clause.txt`、tslib は `licenses/tslib-0BSD.txt` |

`kuromoji.js` は、辞書の読み込み部分（`build/kuromoji-loader/Loader.js`）を差し替えています。それ以外の改変はありません。

`lens/`（Chrome 拡張 Dopayomi Lens）は、NDLOCR-Lite のモデル本体（`.onnx`）を同梱していません。初回に国立国会図書館の GitHub リポジトリから取得します。NDLOCR-Lite は CC BY 4.0 で、レイアウト認識モデルには DINOv3 のライセンスも適用されます（`licenses/ndlocr-lite-LICENCE.txt`）。
