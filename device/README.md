# Dopayomi 端末版（M5StickS3）

Dopayomi を専用の小さな端末で読むための試作。本体（`index.html`・`seg.js`）とは独立していて、このフォルダと `.github/workflows/device.yml` を消せば外せる。

- `firmware/` — PlatformIO プロジェクト。今は診断用（`pio run -e diag`）だけ
- `flash/` — ブラウザから書き込むページ（ESP Web Tools を `flash/ewt/` に同梱）。`flash/*.bin` は GitHub Actions がビルドして置く

設計メモは claude.ai の「ドパ読み」プロジェクトの `claude/device-design.md`。
