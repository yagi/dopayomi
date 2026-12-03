# Dopayomi 端末版（M5StickS3）

Dopayomi を専用の小さな端末で読むための試作。本体（`index.html`・`seg.js`）とは独立していて、このフォルダと `.github/workflows/device.yml` を消せば外せる。

- `index.html`・`send.js` — 本を区切って端末用のデータを作り、USB（Web Serial）で送る（Bluetooth の実装もあるが、端末側で受付に入る操作を今は割り当てていない）。端末には数冊まで入り、本ごとに読んだ位置も同期する
- `FORMAT.md` — 送るデータの形と通信の手順
- `firmware/` — PlatformIO プロジェクト。本番（`pio run -e reader`）と診断用（`pio run -e diag`）
- `flash/` — ブラウザから書き込むページ（ESP Web Tools を `flash/ewt/` に同梱）。`flash/*.bin` は GitHub Actions がビルドして置く

設計メモは claude.ai の「ドパ読み」プロジェクトの `claude/device-design.md`。
