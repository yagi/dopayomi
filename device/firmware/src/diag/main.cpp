// Dopayomi 端末版 診断用ファーム（M5StickS3）
//
// 確かめること
//   1. ボタン: 押したボタンのピン（G11 / G12）と M5Unified 上の名前（A / B）を表示
//   2. 画面の向き: 右側面のボタン(B)を短く押すと向きが 1 → 3 → 1 … と変わる
//   3. スリープ復帰: 正面のボタン(A)を2秒長押しするとディープスリープ。もう一度押して起きるか
//   4. 寝ている間の電池の減り: 起きたとき、寝ていた時間と電池電圧の変化を表示
//
// USB シリアル（115200）にも同じ内容を出す。

#include <M5Unified.h>
#include <esp_sleep.h>
#include <driver/rtc_io.h>
#include <sys/time.h>

static constexpr gpio_num_t WAKE_PIN = GPIO_NUM_11;  // 正面のボタン（M5Unified の BtnA）

// ディープスリープをまたいで残る値
RTC_DATA_ATTR static int bootCount = 0;
RTC_DATA_ATTR static int rotation = 1;
RTC_DATA_ATTR static int32_t sleepMv = 0;
RTC_DATA_ATTR static time_t sleepAt = 0;

static String lastEvent = "-";
static String wakeLine = "";

static time_t nowSec() {
  struct timeval tv;
  gettimeofday(&tv, nullptr);
  return tv.tv_sec;
}

static const char* wakeName(esp_sleep_wakeup_cause_t c) {
  switch (c) {
    case ESP_SLEEP_WAKEUP_EXT0: return "EXT0(ボタン)";
    case ESP_SLEEP_WAKEUP_EXT1: return "EXT1";
    case ESP_SLEEP_WAKEUP_TIMER: return "TIMER";
    case ESP_SLEEP_WAKEUP_UNDEFINED: return "電源投入/リセット";
    default: return "その他";
  }
}

static void draw() {
  auto& d = M5.Display;
  d.startWrite();
  d.fillScreen(TFT_BLACK);
  d.setFont(&fonts::efontJA_12);
  d.setTextColor(TFT_WHITE, TFT_BLACK);
  d.setCursor(0, 0);
  d.printf("board=%d rot=%d boot=%d\n", (int)M5.getBoard(), rotation, bootCount);
  d.printf("G11=%d G12=%d  A=%d B=%d PWR=%d\n",
           digitalRead(11), digitalRead(12),
           M5.BtnA.isPressed(), M5.BtnB.isPressed(), M5.BtnPWR.isPressed());
  d.printf("電池 %ldmV %d%%  USB:%s\n", (long)M5.Power.getBatteryVoltage(),
           (int)M5.Power.getBatteryLevel(),
           M5.Power.isCharging() ? "充電中" : "-");
  d.setTextColor(TFT_YELLOW, TFT_BLACK);
  d.printf("最後: %s\n", lastEvent.c_str());
  d.setTextColor(TFT_CYAN, TFT_BLACK);
  d.printf("%s\n", wakeLine.c_str());
  d.setTextColor(TFT_DARKGREY, TFT_BLACK);
  d.printf("B短押し:向き  A長押し(2秒):スリープ");
  // 向きの目印: 画面の右上に赤い三角
  d.fillTriangle(d.width() - 1, 0, d.width() - 14, 0, d.width() - 1, 13, TFT_RED);
  d.endWrite();
}

static void goToSleep() {
  sleepMv = M5.Power.getBatteryVoltage();
  sleepAt = nowSec();
  Serial.printf("sleep: %ldmV at %ld\n", (long)sleepMv, (long)sleepAt);
  Serial.flush();
  M5.Display.fillScreen(TFT_BLACK);
  M5.Display.setCursor(0, 0);
  M5.Display.print("おやすみ。正面のボタンで起きます");
  delay(800);
  while (M5.BtnA.isPressed()) { M5.update(); delay(10); }  // 離すまで待つ（押しっぱなしで即起床しないように）
  delay(50);
  M5.Display.setBrightness(0);
  M5.Display.sleep();
  M5.Display.waitDisplay();
  rtc_gpio_init(WAKE_PIN);
  rtc_gpio_set_direction(WAKE_PIN, RTC_GPIO_MODE_INPUT_ONLY);
  rtc_gpio_pullup_en(WAKE_PIN);
  rtc_gpio_pulldown_dis(WAKE_PIN);
  esp_sleep_enable_ext0_wakeup(WAKE_PIN, 0);
  esp_deep_sleep_start();
}

void setup() {
  auto cfg = M5.config();
  M5.begin(cfg);
  Serial.begin(115200);
  ++bootCount;

  auto cause = esp_sleep_get_wakeup_cause();
  wakeLine = String("起床理由: ") + wakeName(cause);
  if (cause == ESP_SLEEP_WAKEUP_EXT0 && sleepAt > 0) {
    long secs = (long)(nowSec() - sleepAt);
    long mv = (long)M5.Power.getBatteryVoltage();
    char buf[96];
    snprintf(buf, sizeof(buf), "\n寝ていた %ld秒  電池 %ld→%ldmV (%+ldmV)", secs, (long)sleepMv, mv, mv - (long)sleepMv);
    wakeLine += buf;
  }

  M5.Display.setRotation(rotation);
  M5.Display.setBrightness(110);
  Serial.printf("board=%d boot=%d %s\n", (int)M5.getBoard(), bootCount, wakeLine.c_str());
  draw();
}

void loop() {
  M5.update();
  static uint32_t lastDraw = 0;
  bool changed = false;

  if (M5.BtnA.wasPressed()) { lastEvent = "A(G11) 押した"; changed = true; }
  if (M5.BtnB.wasPressed()) { lastEvent = "B(G12) 押した"; changed = true; }
  if (M5.BtnPWR.wasPressed()) { lastEvent = "PWR 押した"; changed = true; }

  if (M5.BtnB.wasClicked()) {
    rotation = (rotation == 1) ? 3 : 1;
    M5.Display.setRotation(rotation);
    lastEvent = String("向きを ") + rotation + " に";
    changed = true;
  }
  if (M5.BtnA.pressedFor(2000)) {
    goToSleep();
  }

  if (changed) {
    Serial.println(lastEvent);
  }
  if (changed || millis() - lastDraw > 500) {
    draw();
    lastDraw = millis();
  }
  delay(5);
}
