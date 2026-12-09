/* BAN TAP TAY THONG MINH V5 - relative force score 0..10000, ESP32-S3
   Based on the supplied V8 test firmware. Confirmed TFT geometry: 320x240,
   rotation 2 (180 degrees), 8 MHz SPI; buzzer GPIO8 active HIGH (no PWM).
   Install Adafruit GFX Library, Adafruit ILI9341, Adafruit BusIO.
   Select ESP32S3 Dev Module, use USB-UART, USB CDC On Boot Disabled.
   Buttons to GND, LEDs via series resistors to GND; HX711 powered at 3.3V.
   Install NimBLE-Arduino (Bluetooth LE for the web page and the Android app).

   ---------------- WEB / ANDROID PROTOCOL (proto 2, compatible with REHABBOARD_WEB) ----------------
   Web page: USB cable (Web Serial) or Bluetooth (Web Bluetooth). Android app: Bluetooth only.
   Both links carry the SAME data, measured by the SAME code as this screen.
   USB Serial 115200, one JSON line per frame, 20 frames/s:
     {"t":ms,"f":[LC1..LC5,GRIP],"enc":n,"sw":0|1,"pot":0-4095,"b9":0|1,"g":[x4],"hx":n}
     f = force in raw HX711 counts in the press direction, after tare + auto-zero, exactly the
         values behind the on-screen score: 0 while under the dead band (HX_DEAD_COUNTS) or
         rejected as flex from another key (FINGER_CROSSTALK_RATIO); null = no HX711.
         Counts are NOT reduced by the dead band, so they stay proportional to force and the
         web can convert them to kg with its counts-per-kg calibration.
   Bluetooth LE "REHABBOARD", service 6e520001-7265-6861-6262-6f6172643031:
     ...0002 DATA  notify, 34-byte little-endian frame with the same fields:
           uint32 t_ms | int32 f[6] (INT32_MIN = no HX711) | int16 enc | uint16 pot |
           uint8 flags (bit0 knob SW, bit1 9-hole, bit2..5 game buttons 1..4) | uint8 HX count
     ...0003 EVENT notify, the same JSON event lines as USB
     ...0004 CMD   write, the same commands as USB
   Events (board time t in ms, taken at the first electrical edge of the press, via interrupt):
     {"ev":"game","i":1-4,"v":1|0,"t":ms} {"ev":"b9","v":1|0,"t":ms} {"ev":"sw","v":1|0,"t":ms}
     {"ev":"tare","state":"start"|"done"} {"ev":"az","ch":1-6,"off":counts} (auto-zero)
     {"ev":"hx_lost","ch":1-6} {"ev":"stuck","i":n,"pin":gpio} {"ev":"ble_off","reason":"sut_ap"}
     {"ev":"info",...} firmware, frame rate and the force processing constants (sent at boot and on INFO)
   Commands (one per line / one per BLE write; replies {"ack":...} or {"err":...}):
     TARE  BEEP <ms>  LED <1-4> <0|1> (reply carries the board time the LED changed)
     LEDS AUTO  ENC0  PING  INFO
     AZ <0|1>  pause / resume auto-zero (the web pauses it during an exercise, so a steady
               hold is never zeroed away; resumes by itself after AZ_PAUSE_MAX_MS)
     Single letters kept for the Serial Monitor: B buzzer, T tare, Z encoder 0, X re-scan HX,
     W white test, V toggle the readable status line (off by default so the JSON stays clean).

   09/12/2026: dead band raised above idle noise; auto-zero added for load
   cells that do not return to rest after a press (see AZ_HOLD_MS);
   TFT switched to RGB pixel order (see TFT_RGB_ORDER); finger sensitivity
   reduced (full scale 50000, dead band 2000, crosstalk filter) so pressing
   the box or a neighbouring key no longer lights up the other fingers;
   fingers only count force in their press direction (see PRESS_SIGN);
   encoder counted per detent, 2 clicks per count (see ENC_CLICKS_PER_COUNT).
*/
#include <Arduino.h>
#include <SPI.h>
#include <string.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ILI9341.h>
#include <driver/gpio.h>
#include <stdarg.h>
#include <esp_system.h>
#include <NimBLEDevice.h>

constexpr uint8_t N = 6;
constexpr uint8_t PIN_HX_SCK = 5;
// false: pin map of your latest V8 file. true: alternative wiring
// documented in your earlier REHABBOARD_WEB firmware.
#define USE_WEB_WIRING 0
#if USE_WEB_WIRING
constexpr uint8_t PIN_HX_DT[N] = {16, 7, 15, 6, 17, 18};
#else
constexpr uint8_t PIN_HX_DT[N] = {6, 7, 15, 16, 17, 18};
#endif
constexpr uint8_t PIN_SLIDER = 9;
constexpr uint8_t PIN_ENC_CLK = 13, PIN_ENC_DT = 12, PIN_ENC_SW = 11;
constexpr uint8_t PIN_S1 = 10, PIN_BUZZER = 8;
#if USE_WEB_WIRING
constexpr uint8_t PIN_BTN[4] = {20, 21, 47, 19};
constexpr uint8_t PIN_LED[4] = {48, 1, 35, 45};
#else
constexpr uint8_t PIN_BTN[4] = {45, 0, 35, 36};
constexpr uint8_t PIN_LED[4] = {20, 21, 47, 48};
#endif
constexpr uint8_t PIN_TFT_CS = 37, PIN_TFT_RST = 38, PIN_TFT_DC = 39;
constexpr uint8_t PIN_TFT_MOSI = 40, PIN_TFT_SCK = 41, PIN_TFT_MISO = 42;

// Change these values after testing/calibration.
// Confirmed active HIGH buzzer: steady digital output, no PWM.
constexpr bool BUZZER_ACTIVE_HIGH = true;
constexpr uint32_t BUZZER_TEST_MS = 250;
constexpr bool BUZZER_ENCODER_SW = true; // also sound when encoder SW is held
constexpr uint8_t TFT_ROTATION = 2; // rotate display 180 degrees while keeping full 320x240 area
// This panel takes RGB pixel order; the library always sends BGR, which made
// blue show as gold and the light-blue rows as pink. Set false if colours swap back.
constexpr bool TFT_RGB_ORDER = true;
// Measured on this board 09/12/2026: a normal finger press gives 20000..68000
// counts and a full grip about 380000, so 10000 / 60000 saturated on a light touch.
constexpr int32_t HX_FULL_SCALE[N] = {50000,50000,50000,50000,50000,300000};
constexpr uint8_t TARE_SAMPLES = 8;
// Relative score 0..10000, not kg or a calibrated force measurement.
// HX_FULL_SCALE is the raw delta giving 10000 points for each channel.
// Dead band (counts ignored before the score starts). Idle noise is only ~180,
// but pressing the box or a neighbouring key flexes the key plate and moves every
// finger cell by roughly 1000..5000 counts; 2000 (4% of full scale) hides that.
// Lower it if light presses of weak patients must register.
// LC3 is higher: leaning on the box still pushes LC3 alone by up to ~5800 counts
// in the press direction (measured after the mechanical fix, 09/12/2026).
// Lower it back to 2000 once the box no longer touches the LC3 key.
constexpr int32_t HX_DEAD_COUNTS[N] = {2000,2000,6500,2000,2000,8000};
// Crosstalk filter for the 5 finger cells: a finger whose force is below this
// fraction of the strongest finger is treated as flex from the pressed key and
// shown as 0. Pressing several fingers together still works (each one is strong).
// Set 0 to disable.
constexpr float FINGER_CROSSTALK_RATIO = 0.25f;
// Direction of a real press per channel: -1 = raw counts go down, +1 = up,
// 0 = count both. Measured 09/12/2026: every finger press on this board goes
// negative, while rebounds and flex from a neighbouring key go positive.
// If a load cell is rewired (A+/A- swapped) its sign flips: change it here.
constexpr int8_t PRESS_SIGN[N] = {-1,-1,-1,-1,-1,0};
// Smallest steady offset that auto-zero removes (just above idle noise).
constexpr int32_t AZ_MIN_OFFSET[N] = {250,250,250,250,250,500};
// Auto-zero: when a load cell stays almost constant (within AZ_BAND counts) for
// AZ_HOLD_MS while away from zero, that is taken as its new rest position
// (a key that did not spring back, or slow creep) and the channel is re-zeroed.
// A real finger press is never this steady. Set AZ_HOLD_MS = 0 to disable,
// e.g. for exercises that ask the patient to hold a constant force.
constexpr uint32_t AZ_HOLD_MS = 4000;
constexpr int32_t AZ_BAND[N] = {200,200,200,200,200,1200};
bool whiteTest = false;
char serialLine[64];
uint8_t serialLen = 0;
constexpr uint16_t SLIDER_MIN = 0, SLIDER_MAX = 4095;
// Encoder is counted per detent ("click"): a click is counted only when the knob
// completes a full cycle and comes back to its rest state, so wiggling the knob,
// pressing it, or contact bounce can no longer add stray counts.
// ENC_CLICKS_PER_COUNT = how many clicks change the shown value by 1
// (1 = most sensitive; raise it to make the knob slower).
constexpr int ENC_CLICKS_PER_COUNT = 2;
// true if your encoder clicks at both rest states (counts look halved).
constexpr bool ENC_HALF_STEP = false;
constexpr bool ENC_REVERSE = false;
constexpr uint32_t HX_TIMEOUT_MS = 1200;
constexpr uint32_t UI_PERIOD_MS = 25; // display refresh target; actual sample rate depends on HX711 RATE
constexpr uint32_t SERIAL_PERIOD_MS = 500;  // readable status line (command V)
constexpr uint32_t FRAME_PERIOD_MS = 50;    // 20 frames/s to the web page / app
constexpr uint32_t DEBOUNCE_MS = 20;
// Bluetooth: low TX power and a brownout guard (a weak USB supply resets the
// board when the radio starts; after such a reset Bluetooth stays off and USB still works).
constexpr bool BLE_ENABLE = true;
constexpr int8_t BLE_TX_DBM = -6;
constexpr uint8_t BLE_MAX_CLIENTS = 2;
#define FW_NAME "BanTapTay_V5"
#define PROTO_VERSION 2

// Same working display geometry as the confirmed single-color sketch.
class TFT_320x240 : public Adafruit_ILI9341 {
public:
  using Adafruit_ILI9341::Adafruit_ILI9341;
  void setRotation(uint8_t m) override {
    Adafruit_ILI9341::setRotation(m);
    if (m % 2 == 0) { _width = 320; _height = 240; }
    else            { _width = 240; _height = 320; }
    if (TFT_RGB_ORDER) {
      // Same MADCTL as the library for this rotation, without the BGR bit (0x08).
      static const uint8_t MADCTL_NO_BGR[4] = {0x40, 0x20, 0x80, 0xE0};
      uint8_t v = MADCTL_NO_BGR[m % 4];
      sendCommand(ILI9341_MADCTL, &v, 1);
    }
  }
};
TFT_320x240 tft(&SPI, PIN_TFT_DC, PIN_TFT_CS, PIN_TFT_RST);
// Explicit RGB565 palette: neutral whites / gray and crisp cool blues.
constexpr uint16_t rgb(uint8_t r, uint8_t g, uint8_t b) {
  return ((uint16_t)(r & 0xF8) << 8) | ((uint16_t)(g & 0xFC) << 3) | (b >> 3);
}
constexpr uint16_t BG = rgb(255,255,255), PANEL = rgb(238,244,252), TRACK = rgb(213,226,244);
constexpr uint16_t TEAL = rgb(0,150,235), GOLD = rgb(133,69,228), MUTED = rgb(71,91,118);
constexpr uint16_t WHITE = 0xFFFF, GREEN = rgb(0,151,90);
constexpr uint16_t RED = rgb(220,36,70), BLUE = rgb(20,96,235);
constexpr uint16_t INK = rgb(15,32,62), HEAD = rgb(16,76,176);

portMUX_TYPE hxMux = portMUX_INITIALIZER_UNLOCKED;
portMUX_TYPE encMux = portMUX_INITIALIZER_UNLOCKED;
volatile int32_t encTicks = 0;     // raw quadrature steps (diagnostics only)
volatile int32_t encClicks = 0;    // completed detents
volatile int8_t encSub = 0;        // steps since the last rest state
volatile uint8_t encPrevious = 0;
uint8_t encRest = 0;               // CLK/DT state at a detent, read at boot
// Gray-code transition table; invalid transitions contribute zero.
DRAM_ATTR const int8_t encTable[16] = {0,-1,1,0, 1,0,0,-1, -1,0,0,1, 0,1,-1,0};

int32_t hxRaw[N] = {}, hxZero[N] = {}, hxFiltered[N] = {};
int32_t azRef[N] = {};
uint32_t azSince[N] = {};
int64_t tareSum[N] = {};
uint8_t tareCount = 0;
constexpr uint8_t HX_ALL = (1U << N) - 1;
uint8_t hxPresent = 0;
bool hxDetecting = true;
uint32_t hxDetectStart = 0;
bool taring = true;
uint32_t lastHx = 0, lastUI = 0, lastSerial = 0, lastFrame = 0;
uint16_t sliderRaw = 0;
int sliderPercent = 0;

struct Button {
  uint8_t pin;
  bool stable = false, candidate = false;
  uint32_t changed = 0;
  // Timing for the web: an interrupt stores the time of the first edge of each
  // burst, so a press is timestamped when the contact closes, not when the
  // (screen-busy) loop next polls it. eventMs = board time of the last change.
  volatile uint32_t firstEdge = 0, lastEdge = 0;
  uint32_t eventMs = 0;
  void begin(uint8_t p);
  // true on every debounced change (press or release); read `stable` for which.
  bool update(uint32_t now) {
    bool v = (digitalRead(pin) == LOW);
    if (v != candidate) { candidate = v; changed = now; }
    if (candidate != stable && now - changed >= DEBOUNCE_MS) {
      stable = candidate;
      uint32_t e = firstEdge;
      // Use the interrupt edge if it belongs to this change (at most 250 ms older
      // than the first poll that saw it), otherwise the poll time.
      eventMs = ((int32_t)(changed - e) >= 0 && changed - e <= 250) ? e : changed;
      return true;
    }
    return false;
  }
};
void IRAM_ATTR buttonEdgeISR(void* arg) {
  Button* b = (Button*)arg;
  uint32_t t = millis();
  if (t - b->lastEdge > DEBOUNCE_MS) b->firstEdge = t;  // first edge after a quiet gap
  b->lastEdge = t;
}
void Button::begin(uint8_t p) {
  pin = p;
  pinMode(pin, INPUT_PULLUP);
  stable = candidate = (digitalRead(pin) == LOW);
  changed = millis();
  attachInterruptArg(digitalPinToInterrupt(pin), buttonEdgeISR, this, CHANGE);
}
Button game[4], testButton, encoderButton;
bool buzzerOn = false;
bool debugText = false;     // readable status line + buzzer log (command V)
bool ledByWeb = false;      // web/app drives the LEDs (LED command) instead of "button n -> LED n"
uint32_t beepUntil = 0;     // BEEP command end time (0 = no beep)
bool azPaused = false;      // AZ 0: auto-zero paused while the web runs an exercise
uint32_t azPausedAt = 0;
constexpr uint32_t AZ_PAUSE_MAX_MS = 300000;  // safety: resume if the web never sends AZ 1

// ---------------- Bluetooth LE + JSON events ----------------
#define BLE_NAME "REHABBOARD"
#define BLE_SVC_UUID "6e520001-7265-6861-6262-6f6172643031"
#define BLE_DATA_UUID "6e520002-7265-6861-6262-6f6172643031"
#define BLE_EVT_UUID "6e520003-7265-6861-6262-6f6172643031"
#define BLE_CMD_UUID "6e520004-7265-6861-6262-6f6172643031"
NimBLEServer* bleServer = nullptr;
NimBLECharacteristic *bleData = nullptr, *bleEvt = nullptr;
bool bleSkipped = false;    // previous reset was a brownout/watchdog -> Bluetooth off this boot
portMUX_TYPE bleMux = portMUX_INITIALIZER_UNLOCKED;
// Commands written over BLE are queued (the web sends e.g. "LED 2 1" and "BEEP 50"
// back to back; a single buffer would lose one) and run by loop().
constexpr uint8_t CMDQ_LEN = 8, CMD_MAX = 48;
char cmdQueue[CMDQ_LEN][CMD_MAX];
volatile uint8_t cmdHead = 0, cmdTail = 0;

int bleClients() { return bleServer ? bleServer->getConnectedCount() : 0; }

class BleCmdCallbacks : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic* c, NimBLEConnInfo&) override {
    const NimBLEAttValue v = c->getValue();
    size_t n = v.length() < CMD_MAX - 1 ? v.length() : CMD_MAX - 1;
    portENTER_CRITICAL(&bleMux);
    uint8_t next = (cmdHead + 1) % CMDQ_LEN;
    if (next != cmdTail) {           // full queue: drop (web sends a few at most)
      memcpy(cmdQueue[cmdHead], v.data(), n);
      cmdQueue[cmdHead][n] = '\0';
      cmdHead = next;
    }
    portEXIT_CRITICAL(&bleMux);
  }
} bleCmdCallbacks;

class BleServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* s, NimBLEConnInfo&) override {
    if (s->getConnectedCount() < BLE_MAX_CLIENTS) NimBLEDevice::startAdvertising();
  }
  void onDisconnect(NimBLEServer*, NimBLEConnInfo&, int) override {
    NimBLEDevice::startAdvertising();
  }
} bleServerCallbacks;

void startBle() {
  NimBLEDevice::init(BLE_NAME);
  NimBLEDevice::setPower(BLE_TX_DBM);
  NimBLEDevice::setMTU(185);
  bleServer = NimBLEDevice::createServer();
  bleServer->advertiseOnDisconnect(false);
  bleServer->setCallbacks(&bleServerCallbacks, false);
  NimBLEService* svc = bleServer->createService(BLE_SVC_UUID);
  bleData = svc->createCharacteristic(BLE_DATA_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY);
  bleEvt = svc->createCharacteristic(BLE_EVT_UUID, NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::NOTIFY);
  NimBLECharacteristic* cmd = svc->createCharacteristic(BLE_CMD_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  cmd->setCallbacks(&bleCmdCallbacks);
  bleEvt->setValue("{}");
  NimBLEAdvertising* adv = NimBLEDevice::getAdvertising();
  adv->enableScanResponse(true);   // name in the scan response, service UUID in the advert
  adv->setName(BLE_NAME);
  adv->addServiceUUID(BLE_SVC_UUID);
  adv->setPreferredParams(12, 24); // 15..30 ms connection interval, enough for 20 frames/s
  adv->start();
}

// One JSON line to USB and, when connected, to the BLE EVENT characteristic.
void emitf(const char* fmt, ...) {
  char buf[200];
  va_list ap;
  va_start(ap, fmt);
  int n = vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  if (n < 0) return;
  if (n >= (int)sizeof(buf)) n = sizeof(buf) - 1;
  Serial.println(buf);
  if (bleClients()) {
    bleEvt->setValue((const uint8_t*)buf, n);
    // Pass the bytes to notify(): they are copied into the packet now. notify() without
    // data reads the value later, so two events in one loop pass sent the second twice.
    if (!bleEvt->notify((const uint8_t*)buf, n)) { delay(3); bleEvt->notify((const uint8_t*)buf, n); }
  }
}
void ack(const char* what) { emitf("{\"ack\":\"%s\"}", what); }
void sendInfo();

bool buzzerTesting = false;
uint32_t buzzerTestStart = 0;

void IRAM_ATTR encoderISR() {
  portENTER_CRITICAL_ISR(&encMux);
  uint8_t ab = (gpio_get_level((gpio_num_t)PIN_ENC_CLK) << 1) |
               gpio_get_level((gpio_num_t)PIN_ENC_DT);
  int8_t step = encTable[(encPrevious << 2) | ab];
  encTicks += step;
  encSub += step;
  encPrevious = ab;
  if (ab == encRest || (ENC_HALF_STEP && ab == (encRest ^ 3))) {
    // Back at a detent: count the click only if the knob really moved through it.
    // >= 2 tolerates one missed step; a wiggle out and back sums to 0.
    if (encSub >= 2) encClicks++;
    else if (encSub <= -2) encClicks--;
    encSub = 0;
  }
  portEXIT_CRITICAL_ISR(&encMux);
}

int32_t encoderValue() {
  portENTER_CRITICAL(&encMux);
  int32_t clicks = encClicks;
  portEXIT_CRITICAL(&encMux);
  if (ENC_REVERSE) clicks = -clicks;
  // Floor division so the value steps evenly on both sides of zero.
  int32_t q = clicks / ENC_CLICKS_PER_COUNT;
  if (clicks % ENC_CLICKS_PER_COUNT != 0 && clicks < 0) q--;
  return q;
}

// Digital output: active HIGH or active LOW, depending on module.
void setBuzzer(bool on) {
  digitalWrite(PIN_BUZZER, (on == BUZZER_ACTIVE_HIGH) ? HIGH : LOW);
  if (on != buzzerOn && debugText) {
    Serial.printf("BUZZER IO%u: %s, output=%s\n", (unsigned)PIN_BUZZER,
                  on ? "ON" : "OFF", (on == BUZZER_ACTIVE_HIGH) ? "HIGH" : "LOW");
  }
  buzzerOn = on;
}

void setupBuzzer() {
  pinMode(PIN_BUZZER, OUTPUT);
  setBuzzer(false);
}

void startBuzzerTest() {
  buzzerTestStart = millis();
  buzzerTesting = true;
}

uint8_t hxReadyMask() {
  uint8_t mask = 0;
  for (uint8_t i = 0; i < N; i++) {
    if (gpio_get_level((gpio_num_t)PIN_HX_DT[i]) == 0) mask |= (1U << i);
  }
  return mask;
}

// A single common clock supplies 24 data pulses + 1 pulse (gain 128, channel A).
// Do not use 6 separate HX711.read() calls when their SCK pins are wired together.
bool readHXParallel(int32_t out[N]) {
  if (!hxPresent || (hxReadyMask() & hxPresent) != hxPresent) return false;
  uint32_t value[N] = {};
  portENTER_CRITICAL(&hxMux);
  for (uint8_t bit = 0; bit < 24; bit++) {
    gpio_set_level((gpio_num_t)PIN_HX_SCK, 1);
    delayMicroseconds(1);
    for (uint8_t i = 0; i < N; i++) {
      value[i] = (value[i] << 1) | gpio_get_level((gpio_num_t)PIN_HX_DT[i]);
    }
    gpio_set_level((gpio_num_t)PIN_HX_SCK, 0);
    delayMicroseconds(1);
  }
  gpio_set_level((gpio_num_t)PIN_HX_SCK, 1);
  delayMicroseconds(1);
  gpio_set_level((gpio_num_t)PIN_HX_SCK, 0);
  delayMicroseconds(1);
  portEXIT_CRITICAL(&hxMux);
  for (uint8_t i = 0; i < N; i++) {
    // Convert 24-bit two's-complement to signed 32-bit.
    out[i] = (int32_t)value[i];
    if (value[i] & 0x800000UL) out[i] -= 0x1000000L;
  }
  return true;
}

void startTare() {
  tareCount = 0;
  taring = true;
  for (uint8_t i = 0; i < N; i++) tareSum[i] = 0;
  emitf("{\"ev\":\"tare\",\"state\":\"start\"}");
}

// Reset the common clock to synchronize all converters before detection.
void detectHX() {
  digitalWrite(PIN_HX_SCK, HIGH);
  delayMicroseconds(100);
  digitalWrite(PIN_HX_SCK, LOW);
  hxPresent = 0;
  hxDetecting = true;
  hxDetectStart = millis();
  lastHx = hxDetectStart;
  for (uint8_t i = 0; i < N; i++) hxFiltered[i] = 0;
  startTare();
}

void updateHX() {
  uint32_t now = millis();
  if (hxDetecting) {
    // Observe DOUT for 600 ms without clocking. Ready HX711 holds DOUT low.
    hxPresent |= hxReadyMask();
    if (hxPresent == HX_ALL || now - hxDetectStart >= 600) {
      hxDetecting = false;
      lastHx = now;
      sendInfo();
      for (uint8_t k = 0; k < 4; k++)   // a button reading "pressed" at boot is stuck / shorted
        if (game[k].stable) emitf("{\"ev\":\"stuck\",\"i\":%u,\"pin\":%u}", (unsigned)(k + 1), (unsigned)PIN_BTN[k]);
    } else return;
  }
  if (!hxPresent) {                     // nothing to tare: do not leave the web waiting
    if (taring) { taring = false; emitf("{\"ev\":\"tare\",\"state\":\"done\"}"); }
    return;
  }
  if (!readHXParallel(hxRaw)) {
    // Remove a channel stuck HIGH after a timeout; other channels keep working.
    if (hxPresent && now - lastHx > HX_TIMEOUT_MS) {
      uint8_t lost = hxPresent & ~hxReadyMask();
      hxPresent &= ~lost;
      for (uint8_t i = 0; i < N; i++)
        if (lost & (1U << i)) emitf("{\"ev\":\"hx_lost\",\"ch\":%u}", (unsigned)(i + 1));
      lastHx = now;
      // Preserve the existing offsets of the working channels.
    }
    return;
  }
  lastHx = millis();
  if (taring) {
    for (uint8_t i = 0; i < N; i++) if (hxPresent & (1U << i)) tareSum[i] += hxRaw[i];
    if (++tareCount >= TARE_SAMPLES) {
      for (uint8_t i = 0; i < N; i++) {
        hxZero[i] = (int32_t)(tareSum[i] / TARE_SAMPLES);
        hxFiltered[i] = 0;
        azRef[i] = 0;
        azSince[i] = lastHx;
      }
      taring = false;
      emitf("{\"ev\":\"tare\",\"state\":\"done\"}");
    }
  } else {
    for (uint8_t i = 0; i < N; i++) if (hxPresent & (1U << i)) {
      int32_t delta = hxRaw[i] - hxZero[i];
      // No slow exponential smoothing: follow each new conversion immediately.
      hxFiltered[i] = delta;
      if (AZ_HOLD_MS && !azPaused) {
        int32_t step = delta - azRef[i];
        if (step > AZ_BAND[i] || step < -AZ_BAND[i]) {
          azRef[i] = delta;          // still moving: restart the steady timer
          azSince[i] = lastHx;
        } else if (lastHx - azSince[i] >= AZ_HOLD_MS) {
          if (delta > AZ_MIN_OFFSET[i] || delta < -AZ_MIN_OFFSET[i]) {
            hxZero[i] += delta;      // steady but not at zero -> new rest position
            hxFiltered[i] = 0;
            emitf("{\"ev\":\"az\",\"ch\":%u,\"off\":%ld}", (unsigned)(i + 1), (long)delta);
          }
          azRef[i] = hxFiltered[i];
          azSince[i] = lastHx;
        }
      }
    }
  }
}

// Force in the press direction of channel i (0 when pushed the other way).
int64_t pressMagnitude(uint8_t i) {
  int64_t v = hxFiltered[i];
  if (PRESS_SIGN[i] < 0) return v < 0 ? -v : 0;
  if (PRESS_SIGN[i] > 0) return v > 0 ? v : 0;
  return v < 0 ? -v : v;
}

// true if channel i counts as a real press: above its dead band and, for a
// finger, not just flex from a much harder pressed neighbouring key.
bool forceGate(uint8_t i, int64_t mag) {
  if (mag <= HX_DEAD_COUNTS[i]) return false;
  if (i < 5 && FINGER_CROSSTALK_RATIO > 0) {
    int64_t strongest = 0;
    for (uint8_t k = 0; k < 5; k++) {
      int64_t m = pressMagnitude(k);
      if ((hxPresent & (1U << k)) && m > strongest) strongest = m;
    }
    if (mag < strongest * FINGER_CROSSTALK_RATIO) return false;  // flex from another key
  }
  return true;
}

int forceScore(uint8_t i) {
  int64_t mag = pressMagnitude(i);
  if (!forceGate(i, mag)) return 0;
  int64_t score = (mag - HX_DEAD_COUNTS[i]) * 10000LL /
                  (HX_FULL_SCALE[i] - HX_DEAD_COUNTS[i]);
  return score >= 10000 ? 10000 : (int)score;
}

// Force sent to the web/app (see the protocol notes at the top): counts in the
// press direction, 0 when gated out, INT32_MIN when the HX711 is missing.
int32_t forceCounts(uint8_t i) {
  if (hxDetecting) return 0;
  if (!(hxPresent & (1U << i))) return INT32_MIN;
  if (taring) return 0;
  int64_t mag = pressMagnitude(i);
  if (!forceGate(i, mag)) return 0;
  return mag > INT32_MAX ? INT32_MAX : (int32_t)mag;
}

uint8_t hxCount() {
  uint8_t c = 0;
  for (uint8_t i = 0; i < N; i++) if (hxPresent & (1U << i)) c++;
  return c;
}

// Firmware + measurement constants, so the web can store them with each session
// (results stay comparable after the firmware is re-tuned). Kept < 180 bytes = one BLE packet.
void sendInfo() {
  emitf("{\"ev\":\"info\",\"fw\":\"" FW_NAME "\",\"proto\":%d,\"hz\":%lu,\"hx\":%u,"
        "\"fs\":[%ld,%ld,%ld,%ld,%ld,%ld],\"db\":[%ld,%ld,%ld,%ld,%ld,%ld],\"xt\":%d,\"az\":%lu,\"cpc\":%d,\"ble\":%d}",
        PROTO_VERSION, (unsigned long)(1000 / FRAME_PERIOD_MS), (unsigned)hxPresent,
        (long)HX_FULL_SCALE[0], (long)HX_FULL_SCALE[1], (long)HX_FULL_SCALE[2],
        (long)HX_FULL_SCALE[3], (long)HX_FULL_SCALE[4], (long)HX_FULL_SCALE[5],
        (long)HX_DEAD_COUNTS[0], (long)HX_DEAD_COUNTS[1], (long)HX_DEAD_COUNTS[2],
        (long)HX_DEAD_COUNTS[3], (long)HX_DEAD_COUNTS[4], (long)HX_DEAD_COUNTS[5],
        (int)(FINGER_CROSSTALK_RATIO * 100 + 0.5f), (unsigned long)AZ_HOLD_MS, ENC_CLICKS_PER_COUNT,
        (BLE_ENABLE && !bleSkipped) ? 1 : 0);
}

// One data frame, 20 times a second: JSON line on USB + 34-byte BLE notify.
void sendFrame() {
  int32_t f[N];
  for (uint8_t i = 0; i < N; i++) f[i] = forceCounts(i);
  uint32_t t = millis();
  int32_t enc = encoderValue();
  uint8_t hc = hxCount();
  char buf[200];
  int n = snprintf(buf, sizeof(buf), "{\"t\":%lu,\"f\":[", (unsigned long)t);
  for (uint8_t i = 0; i < N; i++) {
    if (f[i] == INT32_MIN) n += snprintf(buf + n, sizeof(buf) - n, i ? ",null" : "null");
    else n += snprintf(buf + n, sizeof(buf) - n, i ? ",%ld" : "%ld", (long)f[i]);
  }
  snprintf(buf + n, sizeof(buf) - n,
           "],\"enc\":%ld,\"sw\":%d,\"pot\":%u,\"b9\":%d,\"g\":[%d,%d,%d,%d],\"hx\":%u}",
           (long)enc, (int)encoderButton.stable, (unsigned)sliderRaw, (int)testButton.stable,
           (int)game[0].stable, (int)game[1].stable, (int)game[2].stable, (int)game[3].stable,
           (unsigned)hc);
  Serial.println(buf);
  if (!bleClients()) return;
  uint8_t b[34];
  memcpy(b, &t, 4);
  for (uint8_t i = 0; i < N; i++) memcpy(b + 4 + i * 4, &f[i], 4);
  int16_t e = (int16_t)constrain(enc, -32768L, 32767L);
  uint16_t pv = sliderRaw;
  memcpy(b + 28, &e, 2);
  memcpy(b + 30, &pv, 2);
  uint8_t fl = (encoderButton.stable ? 1 : 0) | (testButton.stable ? 2 : 0);
  for (uint8_t i = 0; i < 4; i++) if (game[i].stable) fl |= (4 << i);
  b[32] = fl;
  b[33] = hc;
  bleData->setValue(b, sizeof(b));
  bleData->notify(b, sizeof(b));
}

void updateSlider() {
  uint32_t sum = 0;
  for (uint8_t i = 0; i < 8; i++) sum += analogRead(PIN_SLIDER);
  sliderRaw = sum / 8;
  long p = map(sliderRaw, SLIDER_MIN, SLIDER_MAX, 0, 100);
  sliderPercent = (p < 0) ? 0 : ((p > 100) ? 100 : (int)p);
}

// ---------------- 320 x 240 dashboard ----------------
// Draw static background once. Redraw only changed text/bar/button widgets.
constexpr int ROW0 = 42, ROW_H = 16, BAR_X = 52, BAR_W = 160, BAR_H = 10;
constexpr int VALUE_X = 216;
const uint16_t KEY_COLOR[4] = {GOLD, BLUE, RED, GREEN};
const char* ROW_NAME[7] = {"LC 1", "LC 2", "LC 3", "LC 4", "LC 5", "GRIP", "SLIDE"};
int oldPct[7];
uint16_t oldBarColor[7], oldTextColor[7];
char oldValue[7][18];
int8_t oldButton[4], oldS1, oldBuzz;
int32_t oldEnc;
int oldHxStatus, oldBle;

void textAt(int x, int y, const char* s, uint16_t color, uint8_t size) {
  tft.setTextSize(size);
  tft.setTextColor(color);
  tft.setCursor(x, y);
  tft.print(s);
}

void textField(int x, int y, int w, int h, const char* s,
               uint16_t color, uint16_t bg, uint8_t size) {
  tft.fillRect(x, y, w, h, bg);
  tft.setTextSize(size);
  tft.setTextColor(color);
  int tx = x + (w - (int)strlen(s) * 6 * size) / 2;
  if (tx < x) tx = x;
  tft.setCursor(tx, y + (h - 8 * size) / 2);
  tft.print(s);
}

void drawStaticUI() {
  tft.fillScreen(BG);
  tft.fillRect(0, 0, 320, 27, HEAD);
  tft.fillRect(0, 25, 320, 2, TEAL);
  textAt(28, 5, "BAN TAP TAY THONG MINH", WHITE, 2);
  textAt(8, 32, "CAM BIEN / LUC", MUTED, 1);
  textAt(224, 32, "0-10000 / %", MUTED, 1);
  for (int i = 0; i < 7; i++) {
    int y = ROW0 + i * ROW_H;
    uint16_t bg = i % 2 ? PANEL : BG;
    tft.fillRect(5, y, 310, ROW_H, bg);
    textAt(9, y + 4, ROW_NAME[i], i == 6 ? GOLD : INK, 1);
    tft.fillRect(BAR_X, y + 3, BAR_W, BAR_H, TRACK);
    oldPct[i] = 0;
    oldBarColor[i] = TRACK;
    oldTextColor[i] = 0;
    oldValue[i][0] = '\0';
  }
  tft.fillRoundRect(5, 157, 310, 24, 4, PANEL);
  textAt(11, 165, "ENCODER", MUTED, 1);
  for (int i = 0; i < 4; i++) oldButton[i] = -1;
  oldS1 = oldBuzz = -1;
  oldEnc = INT32_MIN;
  oldHxStatus = oldBle = -1;
  tft.fillRect(0, 221, 320, 19, PANEL);
  tft.drawFastHLine(0, 221, 320, TRACK);
}

void sensorRow(int i, int pct, const char* value, uint16_t color) {
  int y = ROW0 + i * ROW_H;
  pct = constrain(pct, 0, 100);
  int prev = BAR_W * oldPct[i] / 100;
  int fill = BAR_W * pct / 100;
  if (oldBarColor[i] != color) {
    if (fill) tft.fillRect(BAR_X, y + 3, fill, BAR_H, color);
  } else if (fill > prev) {
    tft.fillRect(BAR_X + prev, y + 3, fill - prev, BAR_H, color);
  }
  if (fill < prev) tft.fillRect(BAR_X + fill, y + 3, prev - fill, BAR_H, TRACK);
  oldPct[i] = pct;
  oldBarColor[i] = color;
  if (strcmp(oldValue[i], value) != 0 || oldTextColor[i] != color) {
    textField(VALUE_X, y, 98, ROW_H, value, color, i % 2 ? PANEL : BG,
              strlen(value) <= 8 ? 2 : 1);
    snprintf(oldValue[i], sizeof(oldValue[i]), "%s", value);
    oldTextColor[i] = color;
  }
}

void drawUI(uint32_t now) {
  (void)now;
  char s[24];
  for (uint8_t i = 0; i < N; i++) {
    if (hxDetecting) sensorRow(i, 0, "DETECT", GOLD);
    else if (!(hxPresent & (1U << i))) sensorRow(i, 0, "NO HX", RED);
    else if (taring) {
      snprintf(s, sizeof(s), "TARE %u/%u", (unsigned)tareCount, (unsigned)TARE_SAMPLES);
      sensorRow(i, 0, s, GOLD);
    } else {
      int score = forceScore(i);
      int pct = (score + 50) / 100;
      snprintf(s, sizeof(s), "%d", score);
      sensorRow(i, pct, s, BLUE);
    }
  }
  snprintf(s, sizeof(s), "%3d%%", sliderPercent);
  sensorRow(6, sliderPercent, s, GOLD);

  int32_t enc = encoderValue();
  if (enc != oldEnc) {
    snprintf(s, sizeof(s), "%+ld", (long)enc);
    textField(70, 158, 241, 22, s, INK, PANEL, 2);
    oldEnc = enc;
  }
  for (uint8_t i = 0; i < 4; i++) {
    int pressed = game[i].stable;
    if (oldButton[i] == pressed) continue;
    oldButton[i] = pressed;
    int x = 5 + i * 79;
    uint16_t bg = pressed ? KEY_COLOR[i] : PANEL;
    uint16_t fg = pressed ? WHITE : KEY_COLOR[i];
    tft.fillRoundRect(x, 185, 73, 32, 4, bg);
    tft.drawRoundRect(x, 185, 73, 32, 4, KEY_COLOR[i]);
    snprintf(s, sizeof(s), "BTN %u", (unsigned)(i + 1));
    textField(x + 2, 188, 69, 10, s, fg, bg, 1);
    textField(x + 2, 199, 69, 15, pressed ? "ON" : "OFF", fg, bg, 1);
  }
  if (oldS1 != (int)testButton.stable) {
    oldS1 = testButton.stable;
    textField(3, 223, 94, 15, oldS1 ? "KATO: ON" : "KATO: OFF", oldS1 ? GREEN : MUTED, PANEL, 1);
  }
  if (oldBuzz != (int)buzzerOn) {
    oldBuzz = buzzerOn;
    // Built-in GFX font is ASCII. Draw the grave accent over O for CÒI.
    const char* coi = oldBuzz ? "COI: ON" : "COI: OFF";
    uint16_t fg = oldBuzz ? GOLD : MUTED;
    textField(101, 223, 108, 15, coi, fg, PANEL, 1);
    int tx = 101 + (108 - (int)strlen(coi) * 6) / 2;
    tft.drawLine(tx + 7, 223, tx + 9, 225, fg);
  }
  int hxN = hxCount();
  int status = hxDetecting ? 8 : (taring && hxN ? 7 : hxN);
  if (oldHxStatus != status) {
    oldHxStatus = status;
    if (status == 8) snprintf(s, sizeof(s), "HX: SCAN");
    else if (status == 7) snprintf(s, sizeof(s), "HX: TARE");
    else snprintf(s, sizeof(s), "HX: %d/6", hxN);
    textField(213, 223, 104, 15, s, status == 6 ? GREEN : (status >= 7 ? GOLD : RED), PANEL, 1);
  }
  // Bluetooth dot in the header: green = web/app connected, white = waiting, red = off.
  int ble = (!BLE_ENABLE || bleSkipped) ? -2 : bleClients();
  if (ble != oldBle) {
    oldBle = ble;
    uint16_t c = ble == -2 ? RED : (ble > 0 ? GREEN : WHITE);
    tft.fillCircle(306, 13, 6, HEAD);
    tft.fillCircle(306, 13, 5, c);
    if (ble == 0) tft.fillCircle(306, 13, 3, HEAD);  // ring = advertising
  }
}

void printStatus(uint32_t now) {
  bool stale = hxDetecting || !hxPresent || now - lastHx > HX_TIMEOUT_MS;
  Serial.print("HX="); Serial.print(stale ? "WAIT" : (taring ? "TARE" : "OK"));
  Serial.printf(" present=0x%02X ready=0x%02X", (unsigned)hxPresent, (unsigned)hxReadyMask());
  for (uint8_t i = 0; i < N; i++) {
    if (hxPresent & (1U << i)) Serial.printf(" | LC%u raw=%ld delta=%ld", (unsigned)(i + 1), (long)hxRaw[i], (long)hxFiltered[i]);
    else Serial.printf(" | LC%u NO HX", (unsigned)(i + 1));
    if ((hxPresent & (1U << i)) && !taring) Serial.printf(" score=%d", forceScore(i));
  }
  portENTER_CRITICAL(&encMux);
  int32_t rawTicks = encTicks, rawClicks = encClicks;
  portEXIT_CRITICAL(&encMux);
  Serial.printf(" | ADC=%u (%d%%) | ENC=%ld CLICKS=%ld TICKS=%ld SW=%d | BTN=", (unsigned)sliderRaw,
                sliderPercent, (long)encoderValue(), (long)rawClicks, (long)rawTicks,
                (int)encoderButton.stable);
  for (uint8_t i = 0; i < 4; i++) Serial.print(game[i].stable ? '1' : '0');
  Serial.printf(" | S1=%d BUZZ=%d ACTIVE=%s\n", (int)testButton.stable, (int)buzzerOn, BUZZER_ACTIVE_HIGH ? "HIGH" : "LOW");
}

void resetEncoder() {
  portENTER_CRITICAL(&encMux); encTicks = 0; encClicks = 0; encSub = 0; portEXIT_CRITICAL(&encMux);
}

// Commands from USB (one line) or BLE (one write). Same set on both links.
void runCommand(char* line) {
  while (*line == ' ') line++;
  int len = strlen(line);
  while (len && (line[len - 1] == ' ' || line[len - 1] == '\r' || line[len - 1] == '\n')) line[--len] = 0;
  if (!len) return;
  for (int i = 0; i < len; i++) if (line[i] >= 'a' && line[i] <= 'z') line[i] -= 32;

  if (len == 1) {                       // Serial Monitor test letters
    char c = line[0];
    if (c == 'B') startBuzzerTest();
    else if (c == 'T') startTare();
    else if (c == 'X') detectHX();
    else if (c == 'Z') resetEncoder();
    else if (c == 'V') debugText = !debugText;
    else if (c == 'W') {
      whiteTest = !whiteTest;
      if (whiteTest) tft.fillScreen(0xFFFF);
      else { drawStaticUI(); drawUI(millis()); }
    }
    return;
  }
  int a = 0, b = 0;
  if (!strcmp(line, "TARE")) { startTare(); ack("TARE"); }   // {"ev":"tare","state":"done"} follows
  else if (!strcmp(line, "PING")) ack("PING");
  else if (!strcmp(line, "INFO")) sendInfo();
  else if (!strcmp(line, "ENC0")) { resetEncoder(); ack("ENC0"); }
  else if (sscanf(line, "AZ %d", &a) == 1) {
    azPaused = !a;
    azPausedAt = millis();
    // restart the steady timers so a resumed auto-zero needs a fresh AZ_HOLD_MS
    for (uint8_t i = 0; i < N; i++) { azRef[i] = hxFiltered[i]; azSince[i] = azPausedAt; }
    emitf("{\"ack\":\"AZ\",\"v\":%d}", a ? 1 : 0);
  }
  else if (!strcmp(line, "LEDS AUTO")) {
    ledByWeb = false;                   // loop() shows the buttons again
    ack("LEDS AUTO");
  } else if (sscanf(line, "LED %d %d", &a, &b) == 2) {
    if (a >= 1 && a <= 4) {
      ledByWeb = true;
      digitalWrite(PIN_LED[a - 1], b ? HIGH : LOW);
      // board time of the LED change: reaction time = t(button) - t(LED), free of USB/BLE delay
      emitf("{\"ack\":\"LED\",\"i\":%d,\"v\":%d,\"t\":%lu}", a, b ? 1 : 0, (unsigned long)millis());
    } else emitf("{\"err\":\"LED 1-4\"}");
  } else if (!strncmp(line, "BEEP", 4)) {
    long ms = len > 5 ? atol(line + 5) : 150;
    if (ms < 10) ms = 10;
    if (ms > 2000) ms = 2000;
    beepUntil = millis() + ms;
    if (!beepUntil) beepUntil = 1;
    ack("BEEP");
  } else emitf("{\"err\":\"unknown\",\"cmd\":\"%.20s\"}", line);
}

void readCommands() {
  while (cmdTail != cmdHead) {
    char c[CMD_MAX];
    portENTER_CRITICAL(&bleMux);
    memcpy(c, cmdQueue[cmdTail], CMD_MAX);
    cmdTail = (cmdTail + 1) % CMDQ_LEN;
    portEXIT_CRITICAL(&bleMux);
    runCommand(c);
  }
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r' || c == '\n') {
      if (serialLen) {
        serialLine[serialLen] = 0;
        runCommand(serialLine);
        serialLen = 0;
      }
    } else if (serialLen < sizeof(serialLine) - 1) serialLine[serialLen++] = c;
  }
}

void setup() {
  // 160 MHz: enough for HX711 + TFT + BLE with less supply current than 240 MHz.
  setCpuFrequencyMhz(160);
  Serial.begin(115200);
  // Start the radio first, before the TFT/LEDs draw current, and skip it if the
  // last reset was a brownout or watchdog (weak supply): USB keeps working.
  esp_reset_reason_t rr = esp_reset_reason();
  bleSkipped = (rr == ESP_RST_BROWNOUT || rr == ESP_RST_TASK_WDT ||
                rr == ESP_RST_INT_WDT || rr == ESP_RST_WDT);
  if (BLE_ENABLE && !bleSkipped) startBle();

  for (uint8_t i = 0; i < 4; i++) {
    pinMode(PIN_LED[i], OUTPUT);
    digitalWrite(PIN_LED[i], LOW);
    game[i].begin(PIN_BTN[i]);
  }
  setupBuzzer();
  testButton.begin(PIN_S1);
  encoderButton.begin(PIN_ENC_SW);
  pinMode(PIN_ENC_CLK, INPUT_PULLUP);
  pinMode(PIN_ENC_DT, INPUT_PULLUP);
  encPrevious = (digitalRead(PIN_ENC_CLK) << 1) | digitalRead(PIN_ENC_DT);
  encRest = encPrevious;  // the knob sits in a detent at power-up
  attachInterrupt(digitalPinToInterrupt(PIN_ENC_CLK), encoderISR, CHANGE);
  attachInterrupt(digitalPinToInterrupt(PIN_ENC_DT), encoderISR, CHANGE);
  pinMode(PIN_SLIDER, INPUT);
  analogReadResolution(12);
  // Default ADC attenuation on Arduino-ESP32 is used for compatibility.

  pinMode(PIN_HX_SCK, OUTPUT);
  digitalWrite(PIN_HX_SCK, LOW);
  for (uint8_t i = 0; i < N; i++) pinMode(PIN_HX_DT[i], INPUT_PULLUP);
  SPI.begin(PIN_TFT_SCK, PIN_TFT_MISO, PIN_TFT_MOSI, PIN_TFT_CS);
  tft.begin(8000000);
  tft.setRotation(TFT_ROTATION);
  tft.setTextWrap(false);
  drawStaticUI();
  Serial.println();
  Serial.println("{\"boot\":\"" FW_NAME "\",\"proto\":" "2" "}");
  if (bleSkipped) emitf("{\"ev\":\"ble_off\",\"reason\":\"sut_ap\"}");
  Serial.println("Test letters: B buzzer T tare Z encoder X scan W white V status; newline required");
  detectHX();               // info event follows when the scan finishes
  updateSlider();
  drawUI(millis());
  startBuzzerTest();
}

void loop() {
  uint32_t now = millis();
  readCommands();
  bool anyPressed = false;
  for (uint8_t i = 0; i < 4; i++) {
    if (game[i].update(now))
      emitf("{\"ev\":\"game\",\"i\":%u,\"v\":%d,\"t\":%lu}", (unsigned)(i + 1),
            (int)game[i].stable, (unsigned long)game[i].eventMs);
    if (!ledByWeb) digitalWrite(PIN_LED[i], game[i].stable ? HIGH : LOW);
    anyPressed = anyPressed || game[i].stable;
  }
  if (testButton.update(now))
    emitf("{\"ev\":\"b9\",\"v\":%d,\"t\":%lu}", (int)testButton.stable, (unsigned long)testButton.eventMs);
  if (encoderButton.update(now)) {
    emitf("{\"ev\":\"sw\",\"v\":%d,\"t\":%lu}", (int)encoderButton.stable, (unsigned long)encoderButton.eventMs);
    if (encoderButton.stable) startTare();   // knob press = tare (as before)
  }
  if (buzzerTesting && millis() - buzzerTestStart >= BUZZER_TEST_MS) {
    buzzerTesting = false;
  }
  if (beepUntil && (int32_t)(millis() - beepUntil) >= 0) beepUntil = 0;
  if (azPaused && millis() - azPausedAt >= AZ_PAUSE_MAX_MS) azPaused = false;
  setBuzzer(buzzerTesting || beepUntil || anyPressed || testButton.stable ||
            (BUZZER_ENCODER_SW && encoderButton.stable));
  updateHX();
  // Refresh now after updateHX so unsigned elapsed time cannot underflow.
  now = millis();
  if (now - lastFrame >= FRAME_PERIOD_MS) {
    lastFrame += FRAME_PERIOD_MS;
    if (now - lastFrame >= FRAME_PERIOD_MS) lastFrame = now;  // fell behind: resync
    sendFrame();
  }
  if (now - lastUI >= UI_PERIOD_MS) {
    lastUI = now;
    updateSlider();
    if (!whiteTest) drawUI(now);
  }
  if (debugText && now - lastSerial >= SERIAL_PERIOD_MS) {
    lastSerial = now;
    printStatus(now);
  }
  delay(1);
}
