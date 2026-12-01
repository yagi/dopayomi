// Dopayomi 端末版（M5StickS3）
//
// 操作
//   正面のボタン(A, G11): 停止画面で押すと再生 / 再生中に押すと位置を保存して眠る
//                         眠っている間に押すと起きて、文の頭から続きを再生
//   右側面のボタン(B, G12): 再生中に押すと速度を切り替え（毎分900〜1800字、150字刻み）
//   USB: ブラウザ（device/index.html）から本の転送と位置の同期。つながっている間は眠らない
//
// データの形と通信は device/FORMAT.md を参照。

#include <M5Unified.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <esp_sleep.h>
#include <driver/rtc_io.h>
#include <driver/usb_serial_jtag.h>

#ifndef DPY_BUILD
#define DPY_BUILD ""
#endif

// ---------- 設定 ----------
static constexpr gpio_num_t WAKE_PIN = GPIO_NUM_11;   // 正面のボタン
static constexpr int SCREEN_ROT = 3;                  // 診断で決めた向き
static constexpr uint32_t IDLE_SLEEP_MS = 90 * 1000;  // 停止画面で放置したら眠る
static constexpr int SPEED_MIN = 900, SPEED_MAX = 1800, SPEED_STEP = 150;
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
  char reserved[12];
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

static uint32_t pos = 0;     // 次に表示する区切りの番号
static bool done = false;    // 読了
static int cpm = 1350;

enum class Mode { Idle, Playing };
static Mode mode = Mode::Idle;
static uint32_t idleSince = 0;
static uint32_t nextAt = 0;
static int rampLeft = 0;
static uint32_t shown = 0;   // 画面に出ている区切り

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

// ---------- 位置と速度の保存 ----------
static void savePos() {
  if (!hdr) return;
  prefs.putString("hash", hdr->hash);
  prefs.putString("id", hdr->id);
  prefs.putUInt("off", offsetOf(pos));
  prefs.putBool("done", done);
}
static int clampSpeed(int v) {
  int s = SPEED_MIN + ((v - SPEED_MIN + SPEED_STEP / 2) / SPEED_STEP) * SPEED_STEP;
  return s < SPEED_MIN ? SPEED_MIN : s > SPEED_MAX ? SPEED_MAX : s;
}
static void loadPos() {
  pos = 0; done = false;
  if (!hdr) return;
  cpm = prefs.isKey("cpm") ? prefs.getInt("cpm", 1350) : clampSpeed(hdr->cpm);
  if (prefs.getString("hash", "") == String(hdr->hash)) {
    pos = indexAt(prefs.getUInt("off", 0));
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
static void drawProgress() {
  if (!hdr || hdr->unit_count == 0) return;
  int w = canvas.width(), h = canvas.height();
  int bw = (int)((uint64_t)w * (pos + 1) / hdr->unit_count);
  canvas.fillRect(0, h - 2, bw, 2, palette[1]);
}

static void drawUnit(uint32_t i) {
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
  drawProgress();
  canvas.pushSprite(0, 0);
  shown = i;
}

static void drawBuild();
static void drawLines(const char* a, const char* b = nullptr, const char* c = nullptr) {
  canvas.fillScreen(palette[0]);
  canvas.setTextColor(palette[3], palette[0]);
  canvas.setTextDatum(middle_center);
  canvas.setFont(&fonts::efontJA_16);
  int cx = canvas.width() / 2, cy = canvas.height() / 2;
  const char* ls[3] = {a, b, c};
  int n = c ? 3 : b ? 2 : 1;
  for (int i = 0; i < n; ++i) canvas.drawString(ls[i], cx, cy + (i * 2 - (n - 1)) * 12);
  drawProgress();
  drawBuild();
  canvas.pushSprite(0, 0);
}

static void drawBuild() {   // 停止画面の右下に、焼いたファームのビルドを小さく出す
  canvas.setFont(&fonts::Font0);
  canvas.setTextDatum(bottom_right);
  canvas.setTextColor(palette[1], palette[0]);
  canvas.drawString(DPY_BUILD, canvas.width() - 2, canvas.height() - 4);
}
static void drawIdle() {
  if (!hdr) { drawLines("本が入っていません", "Dopayomi の「端末に送る」から"); return; }
  char l2[48], l3[32];
  int pct = hdr->unit_count > 1 ? (int)(100ULL * pos / (hdr->unit_count - 1)) : 0;
  snprintf(l2, sizeof(l2), done ? "読了" : "%d%%", pct);
  snprintf(l3, sizeof(l3), "毎分%d字", cpm);
  drawLines(hdr->title, l2, l3);
}

// ---------- 眠る ----------
static bool usbPlugged() { return usb_serial_jtag_is_connected(); }

static void goToSleep() {
  savePos();
  M5.Display.setBrightness(0);
  M5.Display.sleep();
  M5.Display.waitDisplay();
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
static void startPlaying() {
  if (!hdr || hdr->unit_count == 0) return;
  if (done || pos >= hdr->unit_count) { pos = 0; done = false; }
  pos = sentenceStartOf(pos);
  rampLeft = RAMP_N;
  shown = pos;
  mode = Mode::Playing;
  nextAt = millis();
}

static void stopPlaying() {
  if (mode != Mode::Playing) return;
  mode = Mode::Idle;
  pos = shown;   // 今見えている区切りを位置にする
  savePos();
  idleSince = millis();
}

static uint32_t durationMs(const UnitHead* u) {
  float per = 60000.0f / cpm;
  float ms = max(250.0f * 900.0f / cpm, u->n * per * 0.85f);
  static const float P[] = {0.0f, 1.25f, 2.5f, 4.0f};
  float extra = (u->pause < 4 ? P[u->pause] : 0.0f) * per;
  return (uint32_t)(ms + extra * hdr->pause100 / 100.0f);
}

static void stepPlaying() {
  if ((int32_t)(millis() - nextAt) < 0) return;
  if (pos >= hdr->unit_count) {   // 読み終わり
    mode = Mode::Idle;
    done = true;
    pos = hdr->unit_count - 1;
    savePos();
    drawLines("おわり", hdr->title);
    idleSince = millis();
    return;
  }
  const UnitHead* u = unitAt(pos);
  drawUnit(pos);
  float ms = durationMs(u);
  if (rampLeft > 0) { ms *= RAMP[RAMP_N - rampLeft]; --rampLeft; }
  nextAt = millis() + (uint32_t)ms;
  ++pos;
}

static void cycleSpeed() {
  cpm += SPEED_STEP;
  if (cpm > SPEED_MAX) cpm = SPEED_MIN;
  prefs.putInt("cpm", cpm);
  char s[24];
  snprintf(s, sizeof(s), "毎分%d字", cpm);
  drawLines(s);
  nextAt = millis() + 700;
  pos = shown;   // 速度の表示で隠れた区切りをもう一度出す
}

// ---------- USB での通信 ----------
// Arduino の Serial（HWCDC）は「ホストがつながっているか」の推定が外れると返事を捨てることがあったので、
// ESP-IDF の USB Serial/JTAG ドライバを直接使う
static void usbBegin() {
  usb_serial_jtag_driver_config_t c = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
  c.rx_buffer_size = 8192;
  c.tx_buffer_size = 1024;
  usb_serial_jtag_driver_install(&c);
}
static void reply(const char* s) {
  usb_serial_jtag_write_bytes(s, strlen(s), pdMS_TO_TICKS(200));
  usb_serial_jtag_write_bytes("\n", 1, pdMS_TO_TICKS(200));
}
static String rxLine;
static bool readLine(String& out) {   // 1行そろったら true（待たない）
  uint8_t c;
  while (usb_serial_jtag_read_bytes(&c, 1, 0) == 1) {
    if (c == '\n') { out = rxLine; rxLine = ""; out.trim(); return true; }
    if (rxLine.length() < 200) rxLine += (char)c;
  }
  return false;
}

static void cmdInfo() {
  if (!hdr) { reply("{\"id\":\"\",\"fw\":\"" DPY_BUILD "\"}"); return; }
  uint32_t at = mode == Mode::Playing ? offsetOf(shown) : offsetOf(pos);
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
      int n = usb_serial_jtag_read_bytes(buf + have, want - have, pdMS_TO_TICKS(50));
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

static void pollSerial() {
  String line;
  if (!readLine(line)) return;
  if (line == "INFO") {
    cmdInfo();
  } else if (line.startsWith("PUT ")) {
    size_t size = line.substring(4).toInt();
    if (size < sizeof(Header) || size > LittleFS.totalBytes() - 8192) { reply("ERR size"); return; }
    stopPlaying();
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
    drawIdle();
    idleSince = millis();
  } else if (line.startsWith("SEEK ")) {
    if (!hdr) { reply("ERR nobook"); return; }
    stopPlaying();
    pos = indexAt((uint32_t)line.substring(5).toInt());
    done = false;
    savePos();
    reply("OK");
    drawIdle();
  } else if (line == "DONE") {
    if (!hdr) { reply("ERR nobook"); return; }
    stopPlaying();
    done = true;
    savePos();
    reply("OK");
    drawIdle();
  } else if (line.length()) {
    reply("ERR unknown");
  }
}

// ---------- setup / loop ----------
void setup() {
  auto cfg = M5.config();
  M5.begin(cfg);
  usbBegin();
  M5.Display.setRotation(SCREEN_ROT);
  M5.Display.setBrightness(110);
  canvas.setColorDepth(16);
  canvas.createSprite(M5.Display.width(), M5.Display.height());

  LittleFS.begin(true);
  prefs.begin("dopayomi", false);
  loadBook();
  loadPos();
  setupPalette();

  reply("DPY hello");   // 起動した印（送り手は読み捨てる）
  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_EXT0 && hdr) {
    while (M5.BtnA.isPressed()) { M5.update(); delay(10); }
    startPlaying();
  } else {
    drawIdle();
    idleSince = millis();
  }
}

void loop() {
  M5.update();
  pollSerial();

  if (mode == Mode::Playing) {
    if (M5.BtnA.wasPressed()) {
      stopPlaying();
      if (usbPlugged()) drawIdle();   // USB がつながっている間は眠らず、受信を待つ
      else goToSleep();
      return;
    }
    if (M5.BtnB.wasPressed()) cycleSpeed();
    stepPlaying();
  } else {
    if (M5.BtnA.wasPressed() && hdr) startPlaying();
    else if (usbPlugged()) idleSince = millis();
    else if (millis() - idleSince > IDLE_SLEEP_MS) goToSleep();
  }
  delay(1);
}
