// Dopayomi 端末版（M5StickS3）
//
// モードとボタン（正面 = A / G11、右側面 = B / G12）
//               正面 短押し        正面 長押し   側面 短押し      側面 長押し
//   スリープ    起きて再生          —             —                —
//   メニュー    再生                明るさを変える 速度を変える    次の本へ
//   再生中      メニューへ          —             一時停止         逆向きに再生（離すと一時停止）
//   一時停止中  再生（その区切りから）—           1区切り戻る      逆向きに再生
//   メニューと一時停止中は、10秒そのままなら位置を保存してスリープ（USB でつないでいても同じ）
//   電源オフ・起動は左側面の電源ボタン（本体の電源管理チップが扱う）。起動するとメニューから
//   メニューで正面と側面を同時に長押しすると Bluetooth の受付（Mode::Ble）
//
// 本は送った新しいものから最大 MAX_BOOKS 冊（置き場に入るだけ）持つ。あふれたら最後に読んだのが古い本から消す。
// 本・読んだ位置・速度・明るさはすべて LittleFS に置く（NVS はファームを焼くと消えるので使わない）
//
// データの形と通信は device/FORMAT.md を参照。

#include <M5Unified.h>
#include <LittleFS.h>
#include <esp_sleep.h>
#include <sys/time.h>
extern "C" bool tud_mounted(void);     // TinyUSB: PC に認識されているか
extern "C" bool tud_suspended(void);   // TinyUSB: バスが止まっている（ケーブルを抜いた・PC が眠った）
// ケーブルを抜いても tud_mounted() は true のまま残るので、バスが動いているか（サスペンドでないか）も見る
static bool usbActive() { return tud_mounted() && !tud_suspended(); }
#include <driver/rtc_io.h>
#include <BLE.h>   // Arduino コア 4.x の BLE（BLE.begin / 値で持つハンドル / ラムダのコールバック）
#include <freertos/stream_buffer.h>

#ifndef DPY_BUILD
#define DPY_BUILD ""
#endif

// ---------- 設定 ----------
static constexpr gpio_num_t WAKE_PIN = GPIO_NUM_11;   // 正面のボタン
static constexpr int SCREEN_ROT = 3;                  // 診断で決めた向き
static constexpr uint32_t IDLE_SLEEP_MS = 10 * 1000;      // メニュー・一時停止中に放置したら眠る
static constexpr uint32_t IDLE_SLEEP_USB_MS = 60 * 1000;  // PC と USB でつながっている間（充電器だけなら 10 秒のまま）
static uint32_t idleLimit() { return usbActive() ? IDLE_SLEEP_USB_MS : IDLE_SLEEP_MS; }
static constexpr uint32_t HOLD_MS = 450;              // 長押しとみなす時間
static constexpr int SPEED_MIN = 600, SPEED_MAX = 2400, SPEED_STEP = 300;
static const uint8_t BRIGHT[] = {1, 2, 3, 4, 5, 10, 20, 64};   // 明るさ8段階（暗い順。夜は1〜5、ふだんは10か20、屋外は64）
static constexpr int BRIGHT_N = sizeof(BRIGHT) / sizeof(BRIGHT[0]);
static constexpr int BRIGHT_DEFAULT = 5;   // 10
static const float RAMP[] = {1.6f, 1.4f, 1.2f, 1.1f};  // 再開直後の助走（表示時間の倍率）
static constexpr int RAMP_N = sizeof(RAMP) / sizeof(RAMP[0]);
static constexpr int MARGIN = 4;                      // 左右の余白(px)
static constexpr int MAX_BOOKS = 8;
static const char* TMP_PATH = "/b/tmp.bin";
static const char* STATE_PATH = "/state.bin";
static const char* STATE_TMP = "/state.tmp";
static constexpr size_t FS_MARGIN = 16 * 1024;        // 置き場に残しておく余白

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
  char rev[24];     // 本文の版（文字列）
  char title[112];
};
static_assert(sizeof(Header) == 256, "header size");
struct __attribute__((packed)) GlyphIdx { uint16_t w, pad; uint32_t off; };
struct __attribute__((packed)) UnitHead { uint8_t flags, pause; uint16_t n; uint32_t start; uint16_t count; uint8_t lead, trail; };

static uint8_t* book = nullptr;
static size_t bookSize = 0;
static const Header* hdr = nullptr;

static M5Canvas canvas(&M5.Display);
static uint16_t palette[4];

// 本ごとの状態。tick は操作のたびに増える数（時計の代わり）
struct __attribute__((packed)) Slot {
  uint8_t used, done;
  uint8_t moved;    // 前回ブラウザと同期してから端末で読み進めた（位置が変わった）
  uint8_t pad;
  uint32_t added;   // 送られた順（切り替えの順番）
  uint32_t read;    // 最後に読んだ（送られた・再生した）順。消すときはこれが古い本から
  uint32_t off;     // 読んだ位置（本文中の文字位置）
};
struct __attribute__((packed)) State {
  char magic[4];    // "DPS1"
  int8_t slot;      // 開いている本（-1 なら無し）
  uint8_t bright;
  uint16_t cpm;     // 0 なら本の初期値
  uint32_t tick;
  Slot s[MAX_BOOKS];
};
static State S;
static int slot = -1;        // 開いている本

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

// DPY2（FORMAT.md）：置き場では小さく持ち、開くときに DPY1 の形に広げる（中身は同じ。以降の処理は DPY1 のまま）
static uint8_t* expandDpy2(const uint8_t* b, size_t size, size_t* outSize) {
  if (size < sizeof(Header)) return nullptr;
  const Header* h = (const Header*)b;
  if (memcmp(h->magic, "DPY2", 4) != 0 || h->version != 1) return nullptr;
  const uint32_t H = h->glyph_h, ng = h->glyph_count, nu = h->unit_count;
  const uint32_t gi = h->glyph_index_off, gd = h->glyph_data_off, ui = h->unit_index_off, ud = h->unit_data_off;
  const uint8_t K = b[51], nc = b[52], blk = b[53];
  if (!H || H > 135 || !ng || ng > 65535 || !nu || !K || !blk) return nullptr;
  const uint32_t nb = (nu + blk - 1) / blk, ci = ui + 12 * nb;
  if (gi + 4ULL * (ng + 1) > size || gd > size || ci + 7ULL * nc > size || ud > size) return nullptr;
  auto rd32 = [&](uint32_t p) { return (uint32_t)b[p] | b[p + 1] << 8 | b[p + 2] << 16 | (uint32_t)b[p + 3] << 24; };
  // 1 回目：大きさを数える（字形はそのまま、区切りは字数の合計）
  uint64_t gBytes = 0;
  for (uint32_t k = 0; k < ng; ++k) gBytes += (uint64_t)((b[gi + 4 * k] + 3) >> 2) * H;
  uint64_t idsTotal = 0;
  {
    uint32_t p = ud;
    for (uint32_t k = 0; k < nu; ++k) {
      if (p >= size) return nullptr;
      uint8_t c = b[p++], cnt;
      if (c < 255) { if (c >= nc) return nullptr; cnt = b[ci + 7 * c]; }
      else { if (p + 9 > size) return nullptr; cnt = b[p]; p += 9; }
      if (!cnt || cnt > 64) return nullptr;
      for (uint32_t j = 0; j < cnt; ++j) { if (p >= size) return nullptr; if (b[p++] >= K) { if (p >= size) return nullptr; ++p; } }
      idsTotal += cnt;
    }
  }
  const uint32_t tOff = h->title_img_off;
  const size_t tLen = tOff && tOff < size ? size - tOff : 0;
  const uint64_t ngi = 256, ngd = ngi + 8ULL * ng, nui = ngd + gBytes, nud = nui + 4ULL * nu, nto = nud + 12ULL * nu + 2 * idsTotal;
  const uint64_t total = nto + tLen;
  if (total > 32u * 1024 * 1024) return nullptr;
  uint8_t* o = (uint8_t*)ps_malloc(total);
  if (!o) o = (uint8_t*)malloc(total);
  if (!o) return nullptr;
  memset(o, 0, total);
  memcpy(o, b, 256);
  memcpy(o, "DPY1", 4);
  Header* oh = (Header*)o;
  oh->glyph_index_off = ngi; oh->glyph_data_off = ngd; oh->unit_index_off = nui; oh->unit_data_off = nud;
  oh->title_img_off = tLen ? nto : 0;
  memset(oh->reserved, 0, sizeof(oh->reserved));
  if (tLen) memcpy(o + nto, b + tOff, tLen);
  // 字形：4 ビットの符号を 2 ビットの画素に戻す
  uint32_t gp = 0;
  for (uint32_t k = 0; k < ng; ++k) {
    const uint32_t w = b[gi + 4 * k], a = rd32(gi + 4 * k) >> 8, e = rd32(gi + 4 * k + 4) >> 8, rb = (w + 3) >> 2;
    GlyphIdx* gx = (GlyphIdx*)(o + ngi + 8 * k);
    gx->w = w; gx->pad = 0; gx->off = gp;
    uint8_t* out = o + ngd + gp;
    gp += rb * H;
    if (e <= a || gd + e > size) continue;
    const uint8_t* s = b + gd + a;
    const uint32_t nn = 2 * (e - a), totalPx = w * H;
    auto nib = [&](uint32_t j) { return (s[j >> 1] >> ((j & 1) ? 0 : 4)) & 15; };
    uint32_t j = 0, p = 0;
    while (j < nn && p < totalPx) {
      uint32_t c = nib(j++), v = 0, r;
      if (c <= 6) r = c + 1;
      else if (c == 7) { if (j >= nn) break; r = 8 + nib(j++); }
      else if (c == 8) { if (j + 1 >= nn) break; r = 24 + (nib(j) << 4 | nib(j + 1)); j += 2; }
      else if (c <= 12) { v = 3; r = c - 8; }
      else if (c == 13) { if (j >= nn) break; v = 3; r = 5 + nib(j++); }
      else { v = c - 13; r = 1; }
      if (!v) { p += r; continue; }
      while (r-- && p < totalPx) { uint32_t y = p / w, x = p - y * w; out[y * rb + (x >> 2)] |= v << (6 - 2 * (x & 3)); ++p; }
    }
  }
  // 区切り
  uint32_t p = ud, up = 0, start = 0;
  for (uint32_t k = 0; k < nu; ++k) {
    if (k % blk == 0) start = rd32(ui + 12 * (k / blk) + 4);
    uint8_t c = b[p++], cnt, fl, pa, le, tr; uint16_t n; int32_t gap;   // gap は符号つき（足したハイフンの分だけ負になる）
    if (c < 255) { const uint8_t* q = b + ci + 7 * c; cnt = q[0]; fl = q[1]; pa = q[2]; n = q[3]; le = q[4]; tr = q[5]; gap = (int8_t)q[6]; }
    else { const uint8_t* q = b + p; cnt = q[0]; fl = q[1]; pa = q[2]; n = q[3] | q[4] << 8; le = q[5]; tr = q[6]; gap = (int16_t)(q[7] | q[8] << 8); p += 9; }
    ((uint32_t*)(o + nui))[k] = up;
    UnitHead* u = (UnitHead*)(o + nud + up);
    u->flags = fl; u->pause = pa; u->n = n; u->start = start; u->count = cnt; u->lead = le; u->trail = tr;
    uint16_t* ids = (uint16_t*)(o + nud + up + sizeof(UnitHead));
    for (uint32_t j = 0; j < cnt; ++j) { uint16_t x = b[p++]; if (x >= K) x = K + ((x - K) << 8 | b[p++]); ids[j] = x; }
    up += sizeof(UnitHead) + 2 * cnt;
    start = (uint32_t)((int32_t)start + cnt + gap);
  }
  *outSize = total;
  return o;
}

static String bookPath(int i) { return String("/b/") + i + ".bin"; }
static bool loadBook(int i) {
  freeBook();
  if (i < 0 || i >= MAX_BOOKS) return false;
  File f = LittleFS.open(bookPath(i), "r");
  if (!f) return false;
  size_t size = f.size();
  uint8_t* b = (uint8_t*)ps_malloc(size);
  if (!b) b = (uint8_t*)malloc(size);
  if (!b) { f.close(); return false; }
  size_t got = f.read(b, size);
  f.close();
  if (got == size && size >= 4 && memcmp(b, "DPY2", 4) == 0) {   // 小さい形式 → 広げる
    size_t n = 0;
    uint8_t* x = expandDpy2(b, size, &n);
    free(b);
    if (!x) return false;
    b = x; size = got = n;
  }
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

// ---------- 位置・速度・明るさの保存（LittleFS の /state.bin） ----------
static int clampSpeed(int v) {
  int s = SPEED_MIN + ((v - SPEED_MIN + SPEED_STEP / 2) / SPEED_STEP) * SPEED_STEP;
  return s < SPEED_MIN ? SPEED_MIN : s > SPEED_MAX ? SPEED_MAX : s;
}
// 開いている本の位置を状態に写す。端末で動いていたら moved を立てる
static void syncCur() {
  if (slot < 0 || !hdr) return;
  uint32_t off = offsetOf(cur);
  if (off != S.s[slot].off || (uint8_t)done != S.s[slot].done) S.s[slot].moved = 1;
  S.s[slot].off = off; S.s[slot].done = done;
}
static void saveState() {
  syncCur();
  S.slot = slot;
  S.bright = bright;
  File f = LittleFS.open(STATE_TMP, "w");
  if (!f) return;
  f.write((const uint8_t*)&S, sizeof(S));
  f.close();
  if (!LittleFS.rename(STATE_TMP, STATE_PATH)) { LittleFS.remove(STATE_PATH); LittleFS.rename(STATE_TMP, STATE_PATH); }
}
static bool readHeader(int i, Header& h) {
  File f = LittleFS.open(bookPath(i), "r");
  if (!f) return false;
  bool ok = f.read((uint8_t*)&h, sizeof(h)) == sizeof(h) && (memcmp(h.magic, "DPY1", 4) == 0 || memcmp(h.magic, "DPY2", 4) == 0);
  f.close();
  h.id[sizeof(h.id) - 1] = 0; h.rev[sizeof(h.rev) - 1] = 0; h.title[sizeof(h.title) - 1] = 0;
  return ok;
}
static void loadState() {
  memset(&S, 0, sizeof(S));
  File f = LittleFS.open(STATE_PATH, "r");
  bool ok = f && f.read((uint8_t*)&S, sizeof(S)) == sizeof(S) && memcmp(S.magic, "DPS1", 4) == 0;
  if (f) f.close();
  if (!ok) { memset(&S, 0, sizeof(S)); memcpy(S.magic, "DPS1", 4); S.slot = -1; S.bright = BRIGHT_DEFAULT; }
  // 状態と実際のファイルを突き合わせる（状態だけ消えても本は使えるように）
  for (int i = 0; i < MAX_BOOKS; ++i) {
    Header h;
    bool has = readHeader(i, h);
    if (!has) { if (LittleFS.exists(bookPath(i))) LittleFS.remove(bookPath(i)); S.s[i] = Slot{}; }
    else if (!S.s[i].used) { S.s[i] = Slot{}; S.s[i].used = 1; }
  }
  LittleFS.remove(TMP_PATH);
  bright = S.bright < BRIGHT_N ? S.bright : BRIGHT_DEFAULT;
  if (S.cpm) cpm = clampSpeed(S.cpm);
}
static int bookCount() { int n = 0; for (int i = 0; i < MAX_BOOKS; ++i) n += S.s[i].used ? 1 : 0; return n; }
static int newestRead() {   // 最後に読んだ本
  int best = -1;
  for (int i = 0; i < MAX_BOOKS; ++i) if (S.s[i].used && (best < 0 || S.s[i].read > S.s[best].read)) best = i;
  return best;
}
// 送られた順に並べたときの、次の本
static int nextByAdded(int from) {
  int best = -1, first = -1;
  for (int i = 0; i < MAX_BOOKS; ++i) {
    if (!S.s[i].used || i == from) continue;
    auto key = [](int k) { return ((uint64_t)S.s[k].added << 8) | k; };
    if (first < 0 || key(i) < key(first)) first = i;
    if (from >= 0 && key(i) > key(from) && (best < 0 || key(i) < key(best))) best = i;
  }
  return best >= 0 ? best : first;
}
static void setupPalette();
// 本を開く（失敗したらその本は消す）
static bool openSlot(int i) {
  if (i < 0 || !S.s[i].used || !loadBook(i)) {
    if (i >= 0 && S.s[i].used) { LittleFS.remove(bookPath(i)); S.s[i] = Slot{}; }
    slot = -1; freeBook(); cur = 0; done = false; setupPalette();
    return false;
  }
  slot = i;
  cur = indexAt(S.s[i].off);
  done = S.s[i].done;
  S.s[i].off = offsetOf(cur);   // 区切りの頭にそろえる（ここでは動いた扱いにしない）
  if (!S.cpm) cpm = clampSpeed(hdr->cpm);
  setupPalette();
  return true;
}
static void openBest(int prefer) {   // prefer を開き、だめなら最後に読んだ本
  if (openSlot(prefer)) return;
  for (int k = 0; k < MAX_BOOKS; ++k) { int i = newestRead(); if (i < 0 || openSlot(i)) return; }
}
static void removeSlot(int i) {
  if (i == slot) { freeBook(); slot = -1; }
  LittleFS.remove(bookPath(i));
  S.s[i] = Slot{};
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
static int batteryPct();
static void drawMenu() {
  if (!hdr) { drawLines("本が入っていません", "Dopayomi の「端末に送る」から"); return; }
  const lgfx::IFont* L = &fonts::lgfxJapanGothicP_16;   // ラベル・単位
  const lgfx::IFont* M = &fonts::FreeSansBold12pt7b;     // 数字（すべて同じ大きさ）
  const lgfx::IFont* B = M;
  uint16_t hi = palette[3], lo = palette[2];
  char a[16], b[16], c[16], d[16];
  canvas.fillScreen(palette[0]);
  drawTitle(6);
  {   // 題名の下の進捗バー: 既読（シアン）を上段に左から、未読（ピンク）を下段に右まで。3ドットずつ、間なし
    const int x0 = 8, x1 = canvas.width() - 8, y = 37, h = 3;
    int x = done ? x1 : hdr->unit_count > 1 ? x0 + (int)((int64_t)(x1 - x0) * cur / (hdr->unit_count - 1)) : x0;
    if (x > x0) canvas.fillRect(x0, y, x - x0, h, canvas.color565(0x22, 0xe6, 0xff));
    if (x1 > x) canvas.fillRect(x, y + h, x1 - x, h, canvas.color565(0xff, 0x2e, 0x88));
  }
  snprintf(d, sizeof(d), "%d", cpm);
  drawRow(64, {{"速度", L, lo}, {d, M, hi}, {"字/分", L, lo}});
  if (done) {
    drawRow(96, {{"読了", L, hi}});
  } else {
    uint32_t mins = (remainingMs() + 59999) / 60000;
    int pct = hdr->unit_count > 1 ? (int)(100ULL * (hdr->unit_count - 1 - cur) / (hdr->unit_count - 1)) : 0;
    snprintf(c, sizeof(c), "%d", pct);
    if (mins >= 60) {
      snprintf(a, sizeof(a), "%u", (unsigned)(mins / 60));
      snprintf(b, sizeof(b), "%u", (unsigned)(mins % 60));
      drawRow(96, {{"あと", L, lo}, {a, B, hi}, {"時間", L, lo}, {b, B, hi}, {"分（残り", L, lo}, {c, M, hi}, {"%）", L, lo}});
    } else {
      snprintf(a, sizeof(a), "%u", (unsigned)mins);
      drawRow(96, {{"あと", L, lo}, {a, B, hi}, {"分（残り", L, lo}, {c, M, hi}, {"%）", L, lo}});
    }
  }
  snprintf(b, sizeof(b), "%d", BRIGHT[bright]);
  snprintf(d, sizeof(d), "%d", batteryPct());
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

// ---------- 電池の記録（/log.bin） ----------
static void reply(const char* s);
// 起動・起床・就寝・USB の出入りと、起きている間5分ごとに、電池の電圧と内部時計を残す。送るページの LOG で見る。
// 内部時計はディープスリープ中も進む（チップが起きる時刻の管理に使っているもので、記録のために余計に動かしてはいない）。
// 電源ボタンで切ると 0 に戻るので、起動（ev=1）で区切って見る
enum : uint8_t { EV_BOOT = 1, EV_WAKE, EV_SLEEP, EV_USB_ON, EV_USB_OFF, EV_TICK };
struct __attribute__((packed)) LogEnt { uint32_t t; uint16_t mv; uint8_t ev, flags; };   // flags: bit0 USB, bit1-2 明るさの段の下位2ビット, bit3 再生中, bit4-6 速度の段, bit7 明るさの段の上位ビット
static constexpr int LOG_N = 256;
static constexpr uint32_t LOG_TICK_MS = 5 * 60 * 1000;
static const char* LOG_PATH = "/log.bin";
struct __attribute__((packed)) LogFile { char magic[4]; uint16_t head, count; LogEnt e[LOG_N]; };
static LogFile LG;
static uint32_t lastLogMs = 0;
static bool lastUsb = false;
static uint32_t clockSec() { struct timeval tv; gettimeofday(&tv, nullptr); return (uint32_t)tv.tv_sec; }
static void loadLog() {
  File f = LittleFS.open(LOG_PATH, "r");
  bool ok = f && f.read((uint8_t*)&LG, sizeof(LG)) == sizeof(LG) && memcmp(LG.magic, "DPL1", 4) == 0 && LG.head < LOG_N && LG.count <= LOG_N;
  if (f) f.close();
  if (!ok) { memset(&LG, 0, sizeof(LG)); memcpy(LG.magic, "DPL1", 4); }
}
static void addLog(uint8_t ev, int mv = -1) {
  LogEnt& e = LG.e[LG.head];
  e.t = clockSec();
  e.mv = (uint16_t)(mv >= 0 ? mv : M5.Power.getBatteryVoltage());
  e.ev = ev;
  int sp = (cpm - SPEED_MIN) / SPEED_STEP;
  e.flags = (usbActive() ? 1 : 0) | ((bright & 3) << 1) | ((bright & 4) << 5) | ((mode == Mode::Playing || mode == Mode::Reverse) ? 8 : 0) | ((sp & 7) << 4);
  LG.head = (LG.head + 1) % LOG_N;
  if (LG.count < LOG_N) ++LG.count;
  File f = LittleFS.open(LOG_PATH, "w");
  if (f) { f.write((const uint8_t*)&LG, sizeof(LG)); f.close(); }
  lastLogMs = millis();
}
static void cmdLog() {
  String r = "{\"now\":" + String(clockSec()) + ",\"log\":[";
  for (int k = 0; k < LG.count; ++k) {
    const LogEnt& e = LG.e[(LG.head + LOG_N - LG.count + k) % LOG_N];
    if (k) r += ",";
    r += "[" + String(e.t) + "," + String(e.mv) + "," + String(e.ev) + "," + String(e.flags) + "]";
  }
  r += "]}";
  reply(r.c_str());
}

// ---------- 電池の残り ----------
// 使い切りテスト（2026-12-07、明るさ8・600字/分で再生しっぱなし、約2時間7分）で測った
// 「再生中の電圧 → 止まるまでの残り時間の割合」の表を、点のあいだは直線でつないで使う。
// 再生中でないとき（メニュー・起きた直後）は負荷が軽く電圧が高めに出るので、差し引いてから当てはめる。
static const int16_t BATT_MV[]  = {3300, 3405, 3450, 3525, 3570, 3630, 3700, 3760, 3820, 3885, 3955, 4015};
static const int8_t  BATT_PCT[] = {   0,    6,   10,   18,   25,   33,   41,   49,   61,   73,   84,  100};
static constexpr int BATT_N = sizeof(BATT_MV) / sizeof(BATT_MV[0]);
static constexpr int LIGHT_LOAD_MV = 30;   // メニューなど負荷が軽いときに差し引く分（記録からの目安）
static float mvToPct(int mv) {
  if (mv <= BATT_MV[0]) return 0;
  if (mv >= BATT_MV[BATT_N - 1]) return 100;
  int k = 1;
  while (BATT_MV[k] < mv) ++k;
  return BATT_PCT[k - 1] + (float)(BATT_PCT[k] - BATT_PCT[k - 1]) * (mv - BATT_MV[k - 1]) / (BATT_MV[k] - BATT_MV[k - 1]);
}
RTC_DATA_ATTR static float battShown = -1;   // 表示している値（ディープスリープをまたいで持つ）
static uint32_t battLastMs = 0;
static bool battFresh = true;                // 起きてから最初の1回
static bool externalPower() { return usbActive() || (int)M5.Power.isCharging() == 1; }   // isCharging は版により bool か列挙（1 が充電中）
// 2秒ごとに測って、ならした値を更新する。電池だけで動いている間は増やさない
// （ただし10ポイント以上高ければ、寝ている間に充電されたとみなして受け入れる）
static void battSample(int mv = -1, int lighten = -1) {
  if (mv < 0) mv = M5.Power.getBatteryVoltage();
  if (mv <= 0) return;
  if (lighten < 0) lighten = (mode == Mode::Playing || mode == Mode::Reverse) ? 0 : LIGHT_LOAD_MV;
  float p = mvToPct(mv - lighten);
  if (battShown < 0 || (battFresh && p > battShown + 10)) battShown = p;
  else {
    float next = battShown + (p - battShown) * 0.15f;
    if (externalPower() || next < battShown) battShown = next;
  }
  battFresh = false;
  battLastMs = millis();
}
static void battTick() { if (millis() - battLastMs > 2000) battSample(); }
static int batteryPct() {
  if (battShown < 0) battSample();
  int v = (int)(battShown + 0.5f);
  return v < 0 ? 0 : v > 100 ? 100 : v;
}

// ---------- 眠る ----------
static void goToSleep() {
  saveState();
  addLog(EV_SLEEP);
  M5.Display.setBrightness(0);
  M5.Display.sleep();
  M5.Display.waitDisplay();
  M5.Power.M5pm1.setLedEnLevel(false);   // 緑のランプを消す（効くかは実機で確認）
  // 寝ている間の電源を絞る: L3B（液晶まわり。PM1 の gpio2 = reg 0x11 bit2）と 5V 昇圧（EXT_5V）を切る。
  // ESP32・ボタンのプルアップは L2 なので起床には影響しない。起床はリセットなので M5.begin() が L3B を戻す
  M5.Power.setExtOutput(false);
  M5.In_I2C.bitOff(0x6E, 0x11, 0x04, 100000);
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
  saveState();
  drawMenu();
  idleSince = millis();
}
static void toPaused() {
  mode = Mode::Paused;
  saveState();
  idleSince = millis();
}
static void startPlaying() {   // 今の区切りから（助走つき）
  if (!hdr || hdr->unit_count == 0) return;
  if (done || cur >= hdr->unit_count) { cur = 0; done = false; }
  if (slot >= 0) S.s[slot].read = ++S.tick;   // 読んだ順（消す順番に使う）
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

// Bluetooth（BLE）: コア付属の BLEStream（Nordic UART Service）で、USB と同じバイト列を流す
// UUID は NUS の決まりのもの（サービス 6e400001-…、RX 6e400002-…、TX 6e400003-…）
static constexpr uint32_t BLE_WAIT_MS = 120 * 1000;   // つながらないまま待つ時間
static BLEStream bleStream(16384);
static bool bleActive = false;
static uint32_t bleSince = 0;

struct BleLink : Link {
  int available() override { return bleStream.available(); }
  int read(uint8_t* b, size_t n) override {
    size_t k = 0;
    while (k < n && bleStream.available() > 0) {
      int c = bleStream.read();
      if (c < 0) break;
      b[k++] = (uint8_t)c;
    }
    bleRxBytes += k;
    return (int)k;
  }
  void send(const char* s) override {
    if (!bleConnected) return;
    String line = String(s) + "\n";
    for (size_t i = 0; i < line.length(); i += 20) {   // 最小の MTU でも通る大きさに分けて送る
      size_t n = min((size_t)20, line.length() - i);
      bool ok = false;
      for (int k = 0; k < 50 && !(ok = bleStream.write((const uint8_t*)line.c_str() + i, n) == n); k++) delay(4);   // 詰まっていたら少し待つ
      if (ok) bleTxOk++; else bleTxFail++;
    }
  }
};
static BleLink bleLink;

static void bleStart() {
  bleStream.onConnect([](const BLEConnInfo&) { bleConnected = true; bleChanged = true; });
  bleStream.onDisconnect([](const BLEConnInfo&, uint8_t) { bleConnected = false; bleChanged = true; });
  bleLink.rxLine = "";
  bleChanged = false;
  bleConnected = false;
  bleRxBytes = bleTxOk = bleTxFail = 0;
  BTStatus st = bleStream.begin("Dopayomi");
  if (!st) { drawLines("Bluetooth を始められません", st.toString()); delay(2000); return; }
  BLE.setMTU(517);
  bleActive = true;
  bleSince = millis();
}
static void bleStop() {
  if (!bleActive) return;
  bleActive = false;
  bleStream.end();   // 広告を止め、つながっている相手を切る
  while (bleStream.available() > 0) bleStream.read();
  bleConnected = false;
  bleChanged = false;
}

static Link* act = &usbLink;   // 今の返事の送り先
static void reply(const char* s) { act->send(s); }

static String jsonStr(const char* v) {
  String t = v;
  t.replace("\\", "\\\\"); t.replace("\"", "\\\"");
  return "\"" + t + "\"";
}
// 入っている本をすべて（送られた順）。cur:1 が開いている本
static void cmdInfo() {
  syncCur();
  String r = "{\"fw\":" + jsonStr(DPY_BUILD) + ",\"dpy2\":1,\"cpm\":" + String(cpm);
  r += ",\"fs\":{\"total\":" + String((uint32_t)LittleFS.totalBytes()) + ",\"used\":" + String((uint32_t)LittleFS.usedBytes()) + "}";
  r += ",\"books\":[";
  bool first = true;
  for (int i = nextByAdded(-1), k = 0; i >= 0 && k < MAX_BOOKS; i = nextByAdded(i), ++k) {
    Header h;
    if (!readHeader(i, h)) continue;
    if (!first) r += ",";
    first = false;
    File bf = LittleFS.open(bookPath(i), "r");
    uint32_t bsize = bf ? (uint32_t)bf.size() : 0;
    if (bf) bf.close();
    r += "{\"id\":" + jsonStr(h.id) + ",\"title\":" + jsonStr(h.title) + ",\"size\":" + String(bsize) +
         ",\"rev\":" + jsonStr(h.rev) + ",\"offset\":" + String(S.s[i].off) +
         ",\"done\":" + String(S.s[i].done ? 1 : 0) + ",\"moved\":" + String(S.s[i].moved ? 1 : 0) + ",\"units\":" + String(h.unit_count) + ",\"cur\":" + String(i == slot ? 1 : 0) + "}";
    if (nextByAdded(i) == nextByAdded(-1)) break;   // 一周した
  }
  r += "]}";
  reply(r.c_str());
}

// 4096 バイトずつ受け取り、1塊ごとに "A" を返す（送り手はそれを待ってから次を送る）
static constexpr size_t BLOCK = 4096;
static bool receiveBook(size_t size, int to) {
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
  if (to == slot) freeBook();
  LittleFS.remove(bookPath(to));
  return LittleFS.rename(TMP_PATH, bookPath(to));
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
    // PUT <バイト数> [本の ID]。同じ ID の本があれば置き換え、無ければ足す。入らなければ最後に読んだのが古い本から消す
    String rest = line.substring(4);
    int sp = rest.indexOf(' ');
    size_t size = rest.toInt();
    String id = sp >= 0 ? rest.substring(sp + 1) : "";
    id.trim();
    if (size < sizeof(Header) || size + FS_MARGIN > LittleFS.totalBytes()) { reply("ERR size"); return; }
    if (mode != Mode::Menu && mode != Mode::Ble) { saveState(); mode = Mode::Menu; }
    int same = -1;
    String oldRev;
    if (id.length())
      for (int i = 0; i < MAX_BOOKS; ++i) {
        Header h;
        if (S.s[i].used && readHeader(i, h) && id == h.id) { same = i; oldRev = h.rev; break; }
      }
    auto lru = [&](int except) {
      int best = -1;
      for (int i = 0; i < MAX_BOOKS; ++i)
        if (S.s[i].used && i != except && (best < 0 || S.s[i].read < S.s[best].read)) best = i;
      return best;
    };
    int to = same;
    if (to < 0) {
      for (int i = 0; i < MAX_BOOKS && to < 0; ++i) if (!S.s[i].used) to = i;
      if (to < 0) { to = lru(-1); removeSlot(to); }
    }
    bool keepPos = same >= 0 && S.s[same].used;
    Slot keep = keepPos ? S.s[same] : Slot{};
    // 空きを作る: まず置き換える本、次に最後に読んだのが古い本
    while (LittleFS.totalBytes() - LittleFS.usedBytes() < size + FS_MARGIN) {
      int v = (same >= 0 && S.s[same].used) ? same : lru(-1);
      if (v < 0) break;
      removeSlot(v);
    }
    saveState();
    if (LittleFS.totalBytes() - LittleFS.usedBytes() < size + FS_MARGIN) { reply("ERR size"); openBest(slot); toMenu(); return; }
    drawLines("受信中…");
    reply("READY");
    bool ok = receiveBook(size, to);
    if (ok) {
      S.s[to].used = 1;
      S.s[to].added = S.s[to].read = ++S.tick;
      S.s[to].off = 0; S.s[to].done = 0;
      ok = openSlot(to);
      if (ok && keepPos && oldRev == hdr->rev) {   // 同じ本の送り直しなら位置を引き継ぐ（送り手もあとで SEEK で決める）
        S.s[to].off = keep.off; S.s[to].done = keep.done; S.s[to].moved = keep.moved;
        cur = indexAt(keep.off); done = keep.done; S.s[to].off = offsetOf(cur);
      }
    }
    if (ok) {
      saveState();
      reply("OK");
    } else {
      reply("ERR transfer");   // 受け取りに失敗したときは元の本は残っている（開けない本は openSlot が消す）
      openBest(slot);
      saveState();
    }
    if (mode == Mode::Ble) drawBle(); else toMenu();
  } else if (line == "SEEK" || line.startsWith("SEEK ") || line == "DONE" || line.startsWith("DONE ") || line.startsWith("SYNCED ")) {
    // SEEK <本文中の位置> [本の ID] / DONE [本の ID] / SYNCED <本の ID>。ID を省くと開いている本
    // どれも「ブラウザと同期済み」として moved を下ろす。SYNCED は位置を変えずに下ろすだけ
    bool isSeek = line.startsWith("SEEK"), isSynced = line.startsWith("SYNCED");
    String rest = line.substring(isSynced ? 6 : 4); rest.trim();
    uint32_t off = 0;
    if (isSeek) {
      int sp = rest.indexOf(' ');
      off = (uint32_t)rest.toInt();
      rest = sp >= 0 ? rest.substring(sp + 1) : "";
      rest.trim();
    }
    int i = slot;
    if (rest.length()) {
      i = -1;
      for (int k = 0; k < MAX_BOOKS && i < 0; ++k) { Header h; if (S.s[k].used && readHeader(k, h) && rest == h.id) i = k; }
    }
    if (i < 0) { reply("ERR nobook"); return; }
    if (isSynced) {
      if (i == slot) syncCur();
    } else if (i == slot && hdr) {
      if (isSeek) { cur = indexAt(off); done = false; } else done = true;
      S.s[i].off = offsetOf(cur); S.s[i].done = done;
    } else {
      if (isSeek) { S.s[i].off = off; S.s[i].done = 0; } else S.s[i].done = 1;
    }
    S.s[i].moved = 0;
    reply("OK");
    if (mode == Mode::Ble) { saveState(); drawBle(); } else toMenu();
  } else if (line == "LOG") {
    cmdLog();
  } else if (line.startsWith("DEL ")) {
    // DEL <本の ID>: 本を消す。開いている本なら、最後に読んだ別の本を開く
    String id = line.substring(4); id.trim();
    int i = -1;
    for (int k = 0; k < MAX_BOOKS && i < 0; ++k) { Header h; if (S.s[k].used && readHeader(k, h) && id == h.id) i = k; }
    if (i < 0) { reply("ERR nobook"); return; }
    if (mode != Mode::Menu && mode != Mode::Ble) { saveState(); mode = Mode::Menu; }
    bool wasOpen = i == slot;
    removeSlot(i);
    if (wasOpen) openBest(-1);
    saveState();
    reply("OK");
    if (mode == Mode::Ble) drawBle(); else toMenu();
  } else if (line.length()) {
    reply("ERR unknown");
  }
}

// ---------- setup / loop ----------
void setup() {
  auto cfg = M5.config();
  cfg.output_power = false;   // Grove / Hat の 5V 出力は使わない
  M5.begin(cfg);
  int bootMv = M5.Power.getBatteryVoltage();   // 画面の負荷がかかる前に測る
  battSample(bootMv, 2 * LIGHT_LOAD_MV);       // 休んだあとの電圧なので多めに差し引く
  usbBegin();
  M5.BtnA.setHoldThresh(HOLD_MS);
  M5.BtnB.setHoldThresh(HOLD_MS);
  M5.Display.setRotation(SCREEN_ROT);

  LittleFS.begin(true);
  LittleFS.mkdir("/b");
  loadState();
  M5.Display.setBrightness(BRIGHT[bright]);
  canvas.setColorDepth(16);
  canvas.createSprite(M5.Display.width(), M5.Display.height());
  openBest(S.slot);
  loadLog();
  addLog(esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_EXT0 ? EV_WAKE : EV_BOOT, bootMv);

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
  // 正面と側面の同時押し。押している間（と離した直後の1周）は、ほかのボタン操作として扱わない。
  // メニューで両方を長押ししたら Bluetooth の受付へ
  static bool chord = false, chordDone = false, chordEnd = false;
  bool pa = M5.BtnA.isPressed(), pb = M5.BtnB.isPressed();
  if (pa && pb) chord = true;
  if (chord) {
    if (mode == Mode::Menu && !chordDone && M5.BtnA.pressedFor(HOLD_MS) && M5.BtnB.pressedFor(HOLD_MS)) {
      chordDone = true;
      bleStart();
      if (bleActive) { mode = Mode::Ble; drawBle(); } else toMenu();
    }
    if (!pa && !pb) { chord = false; chordDone = false; chordEnd = true; }
    idleSince = millis();
    return;
  }
  if (chordEnd) { chordEnd = false; return; }   // 離した瞬間のクリックなどを拾わない
  battTick();
  bool usbNow = usbActive();
  if (usbNow != lastUsb) { lastUsb = usbNow; addLog(usbNow ? EV_USB_ON : EV_USB_OFF); }
  else if (millis() - lastLogMs > LOG_TICK_MS) addLog(EV_TICK);

  switch (mode) {
    case Mode::Menu:
      if (M5.BtnA.wasClicked() && hdr) startPlaying();
      else if (M5.BtnA.wasHold()) {
        bright = (bright + 1) % BRIGHT_N;
        saveState();
        M5.Display.setBrightness(BRIGHT[bright]);
        drawMenu();
      } else if (M5.BtnB.wasClicked() && hdr) {
        cpm += SPEED_STEP;
        if (cpm > SPEED_MAX) cpm = SPEED_MIN;
        S.cpm = cpm;
        saveState();
        drawMenu();
      } else if (M5.BtnB.wasHold() && bookCount() > 1) {   // 次の本へ（送られた順に一周）
        saveState();
        int n = nextByAdded(slot);
        drawLines("本を切り替え中…");
        openBest(n);
        toMenu();
      } else if (millis() - idleSince > idleLimit()) goToSleep();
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
        saveState();
      } else if (M5.BtnB.wasHold()) startReverse();
      else if (millis() - idleSince > idleLimit()) goToSleep();
      break;

    case Mode::Reverse:
      if (!M5.BtnB.isPressed()) toPaused();   // 離したら一時停止
      else stepReverse();
      break;
  }
  delay(1);
}
