// Dopayomi 端末版（M5StickS3）
//
// モードとボタン（正面 = A / G11、右側面 = B / G12）
//               正面 短押し        正面 長押し   側面 短押し      側面 長押し
//   スリープ    起きて再生          —             —                —
//   メニュー    再生                明るさを変える 速度を変える    Bluetooth の受付
//   再生中      メニューへ          —             一時停止         逆向きに再生（離すと一時停止）
//   一時停止中  再生（その区切りから）—           1区切り戻る      逆向きに再生
//   メニューと一時停止中は、10秒そのままなら位置を保存してスリープ（USB でつないでいても同じ）
//   電源オフ・起動は左側面の電源ボタン（本体の電源管理チップが扱う）。起動するとメニューから
//
// データの形と通信は device/FORMAT.md を参照。

#include <M5Unified.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <esp_sleep.h>
#include <driver/rtc_io.h>
#include <BLE.h>   // Arduino コア 4.x の BLE（BLE.begin / 値で持つハンドル / ラムダのコールバック）
#include <freertos/stream_buffer.h>

#ifndef DPY_BUILD
#define DPY_BUILD ""
#endif

// ---------- 設定 ----------
static constexpr gpio_num_t WAKE_PIN = GPIO_NUM_11;   // 正面のボタン
static constexpr int SCREEN_ROT = 3;                  // 診断で決めた向き
static constexpr uint32_t IDLE_SLEEP_MS = 10 * 1000;  // メニュー・一時停止中に放置したら眠る
static constexpr uint32_t HOLD_MS = 450;              // 長押しとみなす時間
static constexpr int SPEED_MIN = 900, SPEED_MAX = 1800, SPEED_STEP = 150;
static const uint8_t BRIGHT[] = {8, 16, 150};         // 明るさ3段階（真っ暗向け・暗めの室内・屋外）
static constexpr int BRIGHT_N = sizeof(BRIGHT) / sizeof(BRIGHT[0]);
static constexpr int BRIGHT_DEFAULT = 1;
static const float RAMP[] = {1.6f, 1.4f, 1.2f, 1.1f};  // 再開直後の助走（表示時間の倍率）
static constexpr int RAMP_N = sizeof(RAMP) / sizeof(RAMP[0]);
static constexpr int MARGIN = 4;                      // 左右の余白(px)
static const char* BOOK_PATH = "/book.bin";
static const char* TMP_PATH = "/book.tmp";

// ---------- 本データ ----------
struct __attribute__((packed)) Header {
  char magic[4];
  uint16_t version, glyph_h;
  uint32_t glyph_count, unit_count;
  uint32_t glyph_index_off, glyph_data_off, unit_index_off, unit_data_off;
  uint32_t text_len;
  uint16_t pause100, cpm, fg, bg;
  uint32_t title_img_off;   // 題名の画像（u16 幅, u16 高さ, 2bpp）。0 なら無し
  char reserved[8];
  char id[64];
  char hash[24];
  char title[112];
};
static_assert(sizeof(Header) == 256, "header size");
struct __attribute__((packed)) GlyphIdx { uint16_t w, pad; uint32_t off; };
struct __attribute__((packed)) UnitHead { uint8_t flags, pause; uint16_t n; uint32_t start; uint16_t count; uint8_t lead, trail; };

static uint8_t* book = nullptr;
static size_t bookSize = 0;
static const Header* hdr = nullptr;

static M5Canvas canvas(&M5.Display);
static Preferences prefs;
static uint16_t palette[4];

static uint32_t cur = 0;     // 今の区切り（表示している、または次に表示する）
static bool done = false;    // 読了
static int cpm = 1350;
static int bright = BRIGHT_DEFAULT;

enum class Mode { Menu, Playing, Paused, Reverse, Ble };
static volatile bool bleConnected = false, bleChanged = false;   // Bluetooth の接続（コールバックから変わる）
static volatile uint32_t bleRxBytes = 0, bleTxOk = 0, bleTxFail = 0;   // 受付画面に出す数（つながらないときの手がかり）
static Mode mode = Mode::Menu;
static uint32_t idleSince = 0;
static uint32_t nextAt = 0;
static int rampLeft = 0;

// ---------- 本の読み込み ----------
static void freeBook() {
  if (book) free(book);
  book = nullptr; hdr = nullptr; bookSize = 0;
}

static bool validBook(const uint8_t* b, size_t size) {
  if (size < sizeof(Header)) return false;
  const Header* h = (const Header*)b;
  if (memcmp(h->magic, "DPY1", 4) != 0 || h->version != 1) return false;
  if (h->glyph_h == 0 || h->glyph_h > 135) return false;
  if (h->unit_data_off > size || h->unit_index_off + h->unit_count * 4ULL > size) return false;
  if (h->glyph_index_off + h->glyph_count * 8ULL > size) return false;
  return true;
}

static bool loadBook() {
  freeBook();
  File f = LittleFS.open(BOOK_PATH, "r");
  if (!f) return false;
  size_t size = f.size();
  uint8_t* b = (uint8_t*)ps_malloc(size);
  if (!b) b = (uint8_t*)malloc(size);
  if (!b) { f.close(); return false; }
  size_t got = f.read(b, size);
  f.close();
  if (got != size || !validBook(b, size)) { free(b); return false; }
  book = b; bookSize = size; hdr = (const Header*)b;
  return true;
}

static inline const GlyphIdx& glyph(uint16_t id) {
  return ((const GlyphIdx*)(book + hdr->glyph_index_off))[id];
}
static inline const UnitHead* unitAt(uint32_t i) {
  uint32_t off = ((const uint32_t*)(book + hdr->unit_index_off))[i];
  return (const UnitHead*)(book + hdr->unit_data_off + off);
}
static inline const uint16_t* unitGlyphs(const UnitHead* u) {
  return (const uint16_t*)((const uint8_t*)u + sizeof(UnitHead));
}

// 本文中の位置 → その位置を含む区切り
static uint32_t indexAt(uint32_t off) {
  if (!hdr || hdr->unit_count == 0) return 0;
  uint32_t lo = 0, hi = hdr->unit_count - 1;
  while (lo < hi) {
    uint32_t mid = (lo + hi + 1) / 2;
    if (unitAt(mid)->start <= off) lo = mid; else hi = mid - 1;
  }
  return lo;
}
// その区切りを含む文の頭
static uint32_t sentenceStartOf(uint32_t i) {
  while (i > 0 && !(unitAt(i)->flags & 1)) --i;
  return i;
}
static uint32_t offsetOf(uint32_t i) {
  if (!hdr || hdr->unit_count == 0) return 0;
  if (i >= hdr->unit_count) i = hdr->unit_count - 1;
  return unitAt(i)->start;
}

// ---------- 位置・速度・明るさの保存 ----------
static void savePos() {
  if (!hdr) return;
  prefs.putString("hash", hdr->hash);
  prefs.putString("id", hdr->id);
  prefs.putUInt("off", offsetOf(cur));
  prefs.putBool("done", done);
}
static int clampSpeed(int v) {
  int s = SPEED_MIN + ((v - SPEED_MIN + SPEED_STEP / 2) / SPEED_STEP) * SPEED_STEP;
  return s < SPEED_MIN ? SPEED_MIN : s > SPEED_MAX ? SPEED_MAX : s;
}
static void loadPos() {
  cur = 0; done = false;
  if (!hdr) return;
  cpm = prefs.isKey("cpm") ? prefs.getInt("cpm", 1350) : clampSpeed(hdr->cpm);
  if (prefs.getString("hash", "") == String(hdr->hash)) {
    cur = indexAt(prefs.getUInt("off", 0));
    done = prefs.getBool("done", false);
  }
}

static void setupPalette() {
  uint16_t fg = hdr ? hdr->fg : 0xFFFF, bg = hdr ? hdr->bg : 0x0000;
  auto mix = [](uint16_t a, uint16_t b, int t) -> uint16_t {   // t/3 の割合で a から b へ
    int r = ((a >> 11) * (3 - t) + (b >> 11) * t) / 3;
    int g = (((a >> 5) & 63) * (3 - t) + ((b >> 5) & 63) * t) / 3;
    int bl = ((a & 31) * (3 - t) + (b & 31) * t) / 3;
    return (r << 11) | (g << 5) | bl;
  };
  for (int i = 0; i < 4; ++i) palette[i] = mix(bg, fg, i);
}

// ---------- 描画 ----------
static void drawUnit(uint32_t i) {   // 本文の画面（本文だけを出す）
  const UnitHead* u = unitAt(i);
  const uint16_t* gs = unitGlyphs(u);
  int total = 0, leadW = 0, coreW = 0;
  for (int k = 0; k < u->count; ++k) {
    int w = glyph(gs[k]).w;
    total += w;
    if (k < u->lead) leadW += w;
    else if (k < u->count - u->trail) coreW += w;
  }
  int avail = canvas.width() - MARGIN * 2;
  // Dopayomi と同じく、本体（前後の記号を除いた部分）を中央に置き、記号ははみ出させる
  int x0 = (canvas.width() - coreW) / 2 - leadW;
  int scale = 256;
  if (x0 < MARGIN || x0 + total > canvas.width() - MARGIN) {
    // 収まらないときは全体を中央に置き、それでも収まらなければ横に縮める（Q8 の倍率）
    scale = total > avail ? (avail * 256) / total : 256;
    x0 = (canvas.width() - total * scale / 256) / 2;
  }
  int y0 = (canvas.height() - hdr->glyph_h) / 2;
  canvas.fillScreen(palette[0]);
  int gx = 0;   // 縮める前の座標
  for (int k = 0; k < u->count; ++k) {
    const GlyphIdx& g = glyph(gs[k]);
    const uint8_t* p = book + hdr->glyph_data_off + g.off;
    int rowbytes = (g.w + 3) / 4;
    int sx0 = (gx * scale) >> 8, sx1 = ((gx + g.w) * scale) >> 8;
    for (int yy = 0; yy < hdr->glyph_h; ++yy) {
      const uint8_t* row = p + yy * rowbytes;
      for (int sx = sx0; sx < sx1; ++sx) {
        int xx = ((sx << 8) / scale) - gx;   // 縮めた座標 → 元の座標
        if (xx < 0 || xx >= g.w) continue;
        uint8_t v = (row[xx >> 2] >> (6 - 2 * (xx & 3))) & 3;
        if (v) canvas.drawPixel(x0 + sx, y0 + yy, palette[v]);
      }
    }
    gx += g.w;
  }
  canvas.pushSprite(0, 0);
}

static void drawBuild() {   // メニューの右下に、焼いたファームのビルドを小さく出す
  canvas.setFont(&fonts::Font0);
  canvas.setTextDatum(bottom_right);
  canvas.setTextColor(palette[1], palette[0]);
  canvas.drawString(DPY_BUILD, canvas.width() - 2, canvas.height() - 1);
}
static void drawLines(const char* a, const char* b = nullptr, const char* c = nullptr) {
  canvas.fillScreen(palette[0]);
  canvas.setTextColor(palette[3], palette[0]);
  canvas.setTextDatum(middle_center);
  canvas.setFont(&fonts::lgfxJapanGothicP_16);
  int cx = canvas.width() / 2, cy = canvas.height() / 2 - 4;
  const char* ls[3] = {a, b, c};
  int n = c ? 3 : b ? 2 : 1;
  for (int i = 0; i < n; ++i) canvas.drawString(ls[i], cx, cy + (i * 2 - (n - 1)) * 13);
  drawBuild();
  canvas.pushSprite(0, 0);
}
// 1行を「部品（文字列・フォント・色）」の並びで中央に描く
struct Part { const char* t; const lgfx::IFont* f; uint16_t c; };
static void drawRow(int baseline, std::initializer_list<Part> parts) {
  int w = 0;
  for (auto& p : parts) { canvas.setFont(p.f); w += canvas.textWidth(p.t); }
  int x = (canvas.width() - w) / 2;
  canvas.setTextDatum(baseline_left);
  for (auto& p : parts) {
    canvas.setFont(p.f);
    canvas.setTextColor(p.c, palette[0]);
    canvas.drawString(p.t, x, baseline);
    x += canvas.textWidth(p.t);
  }
}
// 題名: 送り手が本と同じ書体で描いた画像があればそれを、無ければ内蔵の書体で
static void drawTitle(int top) {
  if (hdr->title_img_off && hdr->title_img_off + 4 < bookSize) {
    const uint8_t* p = book + hdr->title_img_off;
    int w = p[0] | p[1] << 8, h = p[2] | p[3] << 8, rb = (w + 3) / 4;
    if (hdr->title_img_off + 4 + (size_t)rb * h <= bookSize) {
      int x0 = (canvas.width() - w) / 2;
      for (int y = 0; y < h; ++y)
        for (int x = 0; x < w; ++x) {
          uint8_t v = (p[4 + y * rb + (x >> 2)] >> (6 - 2 * (x & 3))) & 3;
          if (v) canvas.drawPixel(x0 + x, top + y, palette[v]);
        }
      return;
    }
  }
  canvas.setFont(&fonts::lgfxJapanGothicP_20);
  canvas.setTextDatum(top_center);
  canvas.setTextColor(palette[3], palette[0]);
  canvas.drawString(hdr->title, canvas.width() / 2, top);
}
static uint32_t durationMs(const UnitHead* u);
static uint32_t remainingMs() {   // 今の速さで、今の区切りから最後までにかかる時間
  uint64_t ms = 0;
  for (uint32_t i = cur; i < hdr->unit_count; ++i) ms += durationMs(unitAt(i));
  return (uint32_t)(ms > 0xFFFFFFFFULL ? 0xFFFFFFFFULL : ms);
}
static void drawMenu() {
  if (!hdr) { drawLines("本が入っていません", "Dopayomi の「端末に送る」から"); return; }
  const lgfx::IFont* L = &fonts::lgfxJapanGothicP_16;   // ラベル・単位
  const lgfx::IFont* B = &fonts::FreeSansBold18pt7b;     // 大きい数字
  const lgfx::IFont* M = &fonts::FreeSansBold12pt7b;     // 中くらいの数字
  uint16_t hi = palette[3], lo = palette[2];
  char a[16], b[16], c[16], d[16];
  canvas.fillScreen(palette[0]);
  drawTitle(6);
  if (done) {
    drawRow(64, {{"読了", L, hi}});
  } else {
    uint32_t mins = (remainingMs() + 59999) / 60000;
    int pct = hdr->unit_count > 1 ? (int)(100ULL * (hdr->unit_count - 1 - cur) / (hdr->unit_count - 1)) : 0;
    snprintf(c, sizeof(c), "%d", pct);
    if (mins >= 60) {
      snprintf(a, sizeof(a), "%u", (unsigned)(mins / 60));
      snprintf(b, sizeof(b), "%u", (unsigned)(mins % 60));
      drawRow(64, {{"あと", L, lo}, {a, B, hi}, {"時間", L, lo}, {b, B, hi}, {"分（残り", L, lo}, {c, M, hi}, {"%）", L, lo}});
    } else {
      snprintf(a, sizeof(a), "%u", (unsigned)mins);
      drawRow(64, {{"あと", L, lo}, {a, B, hi}, {"分（残り", L, lo}, {c, M, hi}, {"%）", L, lo}});
    }
  }
  snprintf(a, sizeof(a), "%d", cpm);
  drawRow(96, {{a, B, hi}, {"字/分", L, lo}});
  snprintf(b, sizeof(b), "%d", BRIGHT[bright]);
  snprintf(d, sizeof(d), "%d", (int)M5.Power.getBatteryLevel());
  drawRow(122, {{"明るさ", L, lo}, {b, M, hi}, {"　電池", L, lo}, {d, M, hi}, {"%", L, lo}});
  drawBuild();
  canvas.pushSprite(0, 0);
}

static void drawBle() {
  static char st[48];
  snprintf(st, sizeof(st), "受 %u  送 %u  失敗 %u", (unsigned)bleRxBytes, (unsigned)bleTxOk, (unsigned)bleTxFail);
  if (bleConnected) drawLines("Bluetooth でつながりました", hdr ? hdr->title : "", st);
  else drawLines("Bluetooth 受付中", "「端末に送る」ページで", "「Bluetooth でつなぐ」");
}

// ---------- 眠る ----------
static void goToSleep() {
  savePos();
  M5.Display.setBrightness(0);
  M5.Display.sleep();
  M5.Display.waitDisplay();
  M5.Power.M5pm1.setLedEnLevel(false);   // 緑のランプを消す（効くかは実機で確認）
  while (M5.BtnA.isPressed()) { M5.update(); delay(10); }   // 押しっぱなしで即起床しないように
  delay(30);
  rtc_gpio_init(WAKE_PIN);
  rtc_gpio_set_direction(WAKE_PIN, RTC_GPIO_MODE_INPUT_ONLY);
  rtc_gpio_pullup_en(WAKE_PIN);
  rtc_gpio_pulldown_dis(WAKE_PIN);
  esp_sleep_enable_ext0_wakeup(WAKE_PIN, 0);
  esp_deep_sleep_start();
}

// ---------- 再生 ----------
static uint32_t durationMs(const UnitHead* u) {   // Dopayomi の duration() と同じ式
  float per = 60000.0f / cpm;
  float ms = max(250.0f * 900.0f / cpm, u->n * per * 0.85f);
  static const float P[] = {0.0f, 1.25f, 2.5f, 4.0f};
  float extra = (u->pause < 4 ? P[u->pause] : 0.0f) * per;
  return (uint32_t)(ms + extra * hdr->pause100 / 100.0f);
}

static void toMenu() {
  mode = Mode::Menu;
  savePos();
  drawMenu();
  idleSince = millis();
}
static void toPaused() {
  mode = Mode::Paused;
  savePos();
  idleSince = millis();
}
static void startPlaying() {   // 今の区切りから（助走つき）
  if (!hdr || hdr->unit_count == 0) return;
  if (done || cur >= hdr->unit_count) { cur = 0; done = false; }
  mode = Mode::Playing;
  rampLeft = RAMP_N;
  drawUnit(cur);
  nextAt = millis() + (uint32_t)(durationMs(unitAt(cur)) * RAMP[0]);
  rampLeft--;
}
static void stepPlaying() {
  if ((int32_t)(millis() - nextAt) < 0) return;
  if (cur + 1 >= hdr->unit_count) {   // 読み終わり → メニュー（「読了」と出る）
    done = true;
    toMenu();
    return;
  }
  ++cur;
  drawUnit(cur);
  float ms = durationMs(unitAt(cur));
  if (rampLeft > 0) { ms *= RAMP[RAMP_N - rampLeft]; --rampLeft; }
  nextAt = millis() + (uint32_t)ms;
}
static void startReverse() {   // 逆向きに再生（側面の長押し中）
  mode = Mode::Reverse;
  done = false;
  nextAt = millis() + durationMs(unitAt(cur));
}
static void stepReverse() {
  if ((int32_t)(millis() - nextAt) < 0 || cur == 0) return;
  --cur;
  drawUnit(cur);
  nextAt = millis() + durationMs(unitAt(cur));
}

// ---------- 通信（USB と Bluetooth で同じ手順） ----------
// 1行ずつのコマンドと、本の転送のバイト列を、USB か Bluetooth のどちらかでやり取りする
struct Link {
  virtual int available() = 0;
  virtual int read(uint8_t* b, size_t n) = 0;   // 待たない
  virtual void send(const char* s) = 0;         // 1行（改行は付けて送る）
  String rxLine;
  bool readLine(String& out) {   // 1行そろったら true（待たない）
    uint8_t c;
    while (available() > 0 && read(&c, 1) == 1) {
      if (c == '\n') { out = rxLine; rxLine = ""; out.trim(); return true; }
      if (rxLine.length() < 200) rxLine += (char)c;
    }
    return false;
  }
};

// USB は TinyUSB の CDC（Arduino の Serial）。ブラウザは DTR を立ててからやり取りする
struct UsbLink : Link {
  int available() override { return Serial.available(); }
  int read(uint8_t* b, size_t n) override {
    int a = Serial.available();
    return a > 0 ? Serial.read(b, min((size_t)a, n)) : 0;
  }
  void send(const char* s) override { Serial.print(s); Serial.print("\n"); Serial.flush(); }
};
static UsbLink usbLink;
static void usbBegin() {
  Serial.setRxBufferSize(8192);
  Serial.begin();
}

// Bluetooth（BLE）: 書き込み用と通知用の2つの characteristic で、USB と同じバイト列を流す
static const char* BLE_SERVICE = "8f6d0001-5a1e-4e0b-9c2d-6f3b2a1d0001";
static const char* BLE_RX = "8f6d0002-5a1e-4e0b-9c2d-6f3b2a1d0001";   // ブラウザ → 端末（write）
static const char* BLE_TX = "8f6d0003-5a1e-4e0b-9c2d-6f3b2a1d0001";   // 端末 → ブラウザ（notify）
static constexpr uint32_t BLE_WAIT_MS = 120 * 1000;   // つながらないまま待つ時間
static StreamBufferHandle_t bleRx = nullptr;
static BLEServer bleServer;
static BLECharacteristic bleTx;
static bool bleInited = false, bleActive = false;
static volatile uint16_t bleConn = 0;
static uint32_t bleSince = 0;

struct BleLink : Link {
  int available() override { return bleRx ? (int)xStreamBufferBytesAvailable(bleRx) : 0; }
  int read(uint8_t* b, size_t n) override { return bleRx ? (int)xStreamBufferReceive(bleRx, b, n, 0) : 0; }
  void send(const char* s) override {
    if (!bleConnected) return;
    String line = String(s) + "\n";
    for (size_t i = 0; i < line.length(); i += 20) {   // 最小の MTU でも通る大きさに分けて通知
      size_t n = min((size_t)20, line.length() - i);
      bool ok = false;
      for (int k = 0; k < 50 && !(ok = (bool)bleTx.notify(bleConn, (const uint8_t*)line.c_str() + i, n)); k++) delay(4);   // 詰まっていたら少し待つ
      if (ok) bleTxOk++; else bleTxFail++;
    }
  }
};
static BleLink bleLink;

static void bleStart() {
  if (!bleInited) {
    bleRx = xStreamBufferCreate(16384, 1);
    BLE.begin("Dopayomi");
    BLE.setMTU(517);
    bleServer = BLE.createServer();
    bleServer.onConnect([](BLEServer&, const BLEConnInfo& c) { bleConn = c.getHandle(); bleConnected = true; bleChanged = true; });
    bleServer.onDisconnect([](BLEServer&, const BLEConnInfo&, uint8_t) { bleConnected = false; bleChanged = true; });
    static const BLEUUID svcId(BLE_SERVICE), rxId(BLE_RX), txId(BLE_TX);
    BLEService svc = bleServer.createService(svcId);
    BLECharacteristic rx = svc.createCharacteristic(rxId, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteOpen);
    rx.onWrite([](BLECharacteristic& c, const BLEConnInfo&) {
      size_t n = 0;
      const uint8_t* v = c.getValue(&n);
      if (bleRx && v && n) { xStreamBufferSend(bleRx, v, n, 0); bleRxBytes += n; }
    });
    bleTx = svc.createCharacteristic(txId, BLEProperty::Notify, BLEPermission::ReadOpen);   // 通知の購読（CCCD）は自動で付く
    bleServer.start();
    BLE.getAdvertising().addServiceUUID(svcId);
    bleInited = true;
  }
  xStreamBufferReset(bleRx);
  bleLink.rxLine = "";
  BLE.startAdvertising();
  bleChanged = false;
  bleRxBytes = bleTxOk = bleTxFail = 0;
  bleActive = true;
  bleSince = millis();
}
static void bleStop() {
  if (!bleActive) return;
  BLE.stopAdvertising();
  if (bleConnected) bleServer.disconnect(bleConn);
  bleActive = false;
}

static Link* act = &usbLink;   // 今の返事の送り先
static void reply(const char* s) { act->send(s); }

static void cmdInfo() {
  if (!hdr) { reply("{\"id\":\"\",\"fw\":\"" DPY_BUILD "\"}"); return; }
  uint32_t at = offsetOf(cur);
  String id = hdr->id, hash = hdr->hash;
  id.replace("\\", "\\\\"); id.replace("\"", "\\\"");
  char buf[200];
  snprintf(buf, sizeof(buf), "{\"id\":\"%s\",\"hash\":\"%s\",\"offset\":%u,\"done\":%d,\"units\":%u,\"cpm\":%d,\"fw\":\"%s\"}",
           id.c_str(), hash.c_str(), (unsigned)at, done ? 1 : 0, (unsigned)hdr->unit_count, cpm, DPY_BUILD);
  reply(buf);
}

// 4096 バイトずつ受け取り、1塊ごとに "A" を返す（送り手はそれを待ってから次を送る）
static constexpr size_t BLOCK = 4096;
static bool receiveBook(size_t size) {
  File f = LittleFS.open(TMP_PATH, "w");
  if (!f) return false;
  static uint8_t buf[BLOCK];
  size_t got = 0;
  bool ok = true;
  while (ok && got < size) {
    size_t want = size - got < BLOCK ? size - got : BLOCK;
    size_t have = 0;
    uint32_t last = millis();
    while (have < want) {
      int n = act->read(buf + have, want - have);
      if (n > 0) { have += n; last = millis(); }
      else if (millis() - last > 5000) { ok = false; break; }
      else delay(1);
    }
    if (!ok || f.write(buf, have) != have) { ok = false; break; }
    got += have;
    reply("A");
  }
  f.close();
  if (got != size) { LittleFS.remove(TMP_PATH); return false; }
  LittleFS.remove(BOOK_PATH);
  return LittleFS.rename(TMP_PATH, BOOK_PATH);
}

static void drawBle();
static void pollLink(Link& l) {
  String line;
  if (!l.readLine(line)) return;
  act = &l;
  idleSince = millis();   // 通信している間は眠らない
  if (line == "INFO") {
    cmdInfo();
  } else if (line.startsWith("PUT ")) {
    size_t size = line.substring(4).toInt();
    if (size < sizeof(Header) || size > LittleFS.totalBytes() - 8192) { reply("ERR size"); return; }
    if (mode != Mode::Menu && mode != Mode::Ble) { savePos(); mode = Mode::Menu; }
    drawLines("受信中…");
    reply("READY");
    bool ok = receiveBook(size) && loadBook();
    if (ok) {
      // 新しい本は「どこまで読んだか」が分からないので、位置は送り手が SEEK で決める
      prefs.putString("hash", hdr->hash);
      prefs.putUInt("off", 0);
      prefs.putBool("done", false);
      loadPos();
      setupPalette();
      reply("OK");
    } else {
      reply("ERR transfer");
      loadBook();
      loadPos();
      setupPalette();
    }
    if (mode == Mode::Ble) drawBle(); else toMenu();
  } else if (line.startsWith("SEEK ")) {
    if (!hdr) { reply("ERR nobook"); return; }
    cur = indexAt((uint32_t)line.substring(5).toInt());
    done = false;
    reply("OK");
    if (mode == Mode::Ble) { savePos(); drawBle(); } else toMenu();
  } else if (line == "DONE") {
    if (!hdr) { reply("ERR nobook"); return; }
    done = true;
    reply("OK");
    if (mode == Mode::Ble) { savePos(); drawBle(); } else toMenu();
  } else if (line.length()) {
    reply("ERR unknown");
  }
}

// ---------- setup / loop ----------
void setup() {
  auto cfg = M5.config();
  M5.begin(cfg);
  usbBegin();
  M5.BtnA.setHoldThresh(HOLD_MS);
  M5.BtnB.setHoldThresh(HOLD_MS);
  M5.Display.setRotation(SCREEN_ROT);

  LittleFS.begin(true);
  prefs.begin("dopayomi", false);
  bright = prefs.getInt("bright", BRIGHT_DEFAULT);
  if (bright < 0 || bright >= BRIGHT_N) bright = BRIGHT_DEFAULT;
  M5.Display.setBrightness(BRIGHT[bright]);
  canvas.setColorDepth(16);
  canvas.createSprite(M5.Display.width(), M5.Display.height());
  loadBook();
  loadPos();
  setupPalette();

  reply("DPY hello");   // 起動した印（送り手は読み捨てる）
  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_EXT0 && hdr) {
    while (M5.BtnA.isPressed()) { M5.update(); delay(10); }
    M5.update();   // 起こした押下を、メニューへの短押しとして拾わない
    startPlaying();
  } else {
    toMenu();
  }
}

void loop() {
  M5.update();
  pollLink(usbLink);
  if (bleActive) pollLink(bleLink);
  bool any = M5.BtnA.wasPressed() || M5.BtnB.wasPressed();
  if (any) idleSince = millis();

  switch (mode) {
    case Mode::Menu:
      if (M5.BtnA.wasClicked() && hdr) startPlaying();
      else if (M5.BtnA.wasHold()) {
        bright = (bright + 1) % BRIGHT_N;
        prefs.putInt("bright", bright);
        M5.Display.setBrightness(BRIGHT[bright]);
        drawMenu();
      } else if (M5.BtnB.wasClicked() && hdr) {
        cpm += SPEED_STEP;
        if (cpm > SPEED_MAX) cpm = SPEED_MIN;
        prefs.putInt("cpm", cpm);
        drawMenu();
      } else if (M5.BtnB.wasHold()) {
        mode = Mode::Ble;
        bleStart();
        drawBle();
      } else if (millis() - idleSince > IDLE_SLEEP_MS) goToSleep();
      break;

    case Mode::Ble:   // Bluetooth の受付中は眠らない。正面の短押しか、つながらないまま2分で終わる
      if (bleChanged) {
        bleChanged = false;
        if (!bleConnected) { bleStop(); act = &usbLink; toMenu(); break; }   // 切れたら受付も終わる
        bleSince = millis();
        drawBle();
      }
      {   // 数が変わったら描き直す（転送中は描かない）
        static uint32_t shown = 0, lastDraw = 0;
        uint32_t sum = bleRxBytes + bleTxOk * 7 + bleTxFail * 131;
        if (bleConnected && sum != shown && millis() - lastDraw > 500) { shown = sum; lastDraw = millis(); drawBle(); }
      }
      if (M5.BtnA.wasClicked() || (!bleConnected && millis() - bleSince > BLE_WAIT_MS)) {
        bleStop();
        act = &usbLink;
        toMenu();
      }
      break;

    case Mode::Playing:
      if (M5.BtnA.wasClicked()) toMenu();
      else if (M5.BtnB.wasClicked()) toPaused();
      else if (M5.BtnB.wasHold()) startReverse();
      else stepPlaying();
      break;

    case Mode::Paused:
      if (M5.BtnA.wasClicked()) startPlaying();
      else if (M5.BtnB.wasClicked()) {
        if (cur > 0) { --cur; drawUnit(cur); }
        done = false;
        savePos();
      } else if (M5.BtnB.wasHold()) startReverse();
      else if (millis() - idleSince > IDLE_SLEEP_MS) goToSleep();
      break;

    case Mode::Reverse:
      if (!M5.BtnB.isPressed()) toPaused();   // 離したら一時停止
      else stepReverse();
      break;
  }
  delay(1);
}
