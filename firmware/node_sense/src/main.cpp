/**
 * AquaSync sense node - XIAO ESP32-S3.
 *
 * Reads reservoir/channel level, air state and rainfall, and pushes one
 * signed telemetry frame over LoRa every TELEMETRY_INTERVAL_MS. A gateway
 * (firmware/node_gateway) re-publishes that frame verbatim to the MQTT broker
 * the API already reads, so nothing on the backend changes shape.
 *
 * What this node deliberately does NOT have, and why:
 *
 *  - NO GATE, STEPPER OR RELAY.  The dam is operated manually. AquaSync is
 *    advisory, permanently (PROGRESS.md). There is no command topic, no
 *    subscribe, and no code path that could move anything.
 *
 *  - NO SEPARATE WATER THERMOMETER.  The speed-of-sound correction uses the
 *    SHT41's air temperature, which is the temperature the ultrasonic pulse
 *    actually travels through - a better proxy than node_reservoir's in-water
 *    DS18B20, not a worse one.
 *
 *  - NO BAROMETER.  The air sensor is an SHT41 (temperature + humidity only).
 *    The barometric squall-pre-detection the BME280 was chosen for is gone;
 *    add a BMP280 (0x76) alongside the SHT41 (0x44) to get it back.
 *
 *  - ONE LEVEL PHYSICS BY DEFAULT.  Ultrasonic time-of-flight only. Define
 *    HAS_LOADCELL (config.h) once an HX711 tank-scale is wired and the filter
 *    fuses a second, independent (gravimetric) level estimate - the same
 *    two-physics fault-detection idea as node_reservoir, minus the part the
 *    V1 kit never had.
 *
 * The SHA-256 record chain is identical to node_reservoir's appendAuditRecord,
 * so aquasync.api.rig.ChainVerifier validates these frames unchanged.
 *
 * Target: Seeed XIAO ESP32-S3. Build with PlatformIO. Compiled and running on
 * the bench; the LoRa link is not yet up - see firmware/node_sense/README.md.
 */

#include <Arduino.h>
#include <LoRa.h>
#include <SPI.h>
#include <Wire.h>
#include <Adafruit_SHT4x.h>
#include <Adafruit_SSD1306.h>
#include <mbedtls/sha256.h>

#include "config.h"

#ifdef HAS_LOADCELL
#include <HX711.h>
#endif
#ifdef HAS_INA219
#include <Adafruit_INA219.h>
#endif

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

struct LevelEstimate {
  float level_m      = 0.0f;   // fused estimate
  float variance     = 1.0f;   // filter covariance
  float ultrasonic_m = NAN;    // raw
  float loadcell_m   = NAN;    // raw (HAS_LOADCELL only)
  bool  sensors_agree = true;
};

struct AirState {
  float temp_c       = NAN;
  float humidity_pct = NAN;
};

static LevelEstimate g_level;
static AirState      g_air;

static bool    g_raining = false;      // debounced LM393 DO state
static uint8_t g_rain_run = 0;         // consecutive reads at the new level
static float   g_us_raw_m = NAN;       // last raw ultrasonic distance, pre-gate
static float   g_dist_m   = NAN;       // median raw distance of the last burst,
                                       // before the tank range gate

static uint8_t g_prev_hash[32] = {0};
static uint32_t g_seq = 0;

Adafruit_SHT4x sht;
static bool g_sht_ok = false;

Adafruit_SSD1306 oled(OLED_W, OLED_H, &Wire, -1);
static bool    g_oled_ok = false;
static uint8_t g_oled_addr = 0;        // 0x3C or 0x3D once found
bool tryOled();
static void i2cList(char* out, size_t n);
static int  g_last_tx = -1;            // LoRa.endPacket() result of the last frame

#ifdef HAS_LOADCELL
HX711 scale;
#endif
#ifdef HAS_INA219
Adafruit_INA219 ina219;
static bool g_ina_ok = false;
#endif

// ---------------------------------------------------------------------------
// sensing
// ---------------------------------------------------------------------------

/**
 * Debounced read of the LM393 rain module's DO line.
 *
 * DO is a level, not a pulse: it sits at RAIN_WET_LEVEL for as long as the
 * plate is wet past the pot threshold. A single splash should not flip the
 * reported state, so the raw level has to hold for RAIN_CONFIRM_COUNT
 * consecutive calls before g_raining changes.
 */
void readRain() {
  const bool wet_now = (digitalRead(PIN_RAIN) == RAIN_WET_LEVEL);
  if (wet_now == g_raining) {
    g_rain_run = 0;
    return;
  }
  if (++g_rain_run >= RAIN_CONFIRM_COUNT) {
    g_raining = wet_now;
    g_rain_run = 0;
  }
}

/** Speed of sound in air, corrected for temperature (SHT41 air temp). */
static inline float speedOfSound(float temp_c) {
  const float t = isnan(temp_c) ? 20.0f : temp_c;   // 20 C fallback
  return 331.3f + 0.606f * t;
}

/**
 * Single ultrasonic range reading, in metres of water depth.
 * NAN on timeout so a missed echo never reads as an empty reservoir.
 */
float readUltrasonic(float air_temp_c) {
  digitalWrite(PIN_US_TRIG, LOW);
  delayMicroseconds(4);
  digitalWrite(PIN_US_TRIG, HIGH);
  delayMicroseconds(10);
  digitalWrite(PIN_US_TRIG, LOW);

  const unsigned long echo_us = pulseIn(PIN_US_ECHO, HIGH, ULTRASONIC_TIMEOUT_US);
  if (echo_us == 0) { g_us_raw_m = NAN; return NAN; }

  const float distance_m = (echo_us * 1e-6f * speedOfSound(air_temp_c)) / 2.0f;
  g_us_raw_m = distance_m;   // diagnostic: the real distance before the range gate
  if (distance_m < US_MIN_RANGE_M || distance_m > US_MAX_RANGE_M) return NAN;

  return SENSOR_MOUNT_HEIGHT_M - distance_m;   // distance to surface -> depth
}

/** Median of N samples: rejects the single-ping dropouts these sensors give. */
float readUltrasonicMedian(float air_temp_c, uint8_t n = 5) {
  float s[9], d[9];
  uint8_t valid = 0, echoes = 0;
  for (uint8_t i = 0; i < n && i < 9; i++) {
    const float v = readUltrasonic(air_temp_c);
    if (!isnan(v)) s[valid++] = v;
    if (!isnan(g_us_raw_m)) d[echoes++] = g_us_raw_m;
    delay(35);   // below ~30 Hz the previous burst still echoes
  }

  // The raw distance is reported whether or not it falls inside the tank's
  // range gate, so the dashboard can show what the sensor actually sees.
  for (uint8_t i = 1; i < echoes; i++) {
    const float k = d[i];
    int8_t j = i - 1;
    while (j >= 0 && d[j] > k) { d[j + 1] = d[j]; j--; }
    d[j + 1] = k;
  }
  g_dist_m = echoes ? d[echoes / 2] : NAN;

  if (valid == 0) return NAN;

  for (uint8_t i = 1; i < valid; i++) {
    const float k = s[i];
    int8_t j = i - 1;
    while (j >= 0 && s[j] > k) { s[j + 1] = s[j]; j--; }
    s[j + 1] = k;
  }
  return s[valid / 2];
}

#ifdef HAS_LOADCELL
/** Gravimetric depth: tank water mass / (rho * area). NAN if not ready. */
float readLoadcellDepth() {
  if (!scale.is_ready()) return NAN;
  const float kg = scale.get_units(3);
  if (!isfinite(kg) || kg < 0.0f) return NAN;
  return kg / (1000.0f * TANK_AREA_M2);
}
#else
float readLoadcellDepth() { return NAN; }
#endif

void readAir() {
  if (!g_sht_ok) { g_air = AirState{}; return; }
  sensors_event_t humidity, temp;
  sht.getEvent(&humidity, &temp);
  g_air.temp_c       = temp.temperature;
  g_air.humidity_pct = humidity.relative_humidity;
  if (!isfinite(g_air.temp_c))       g_air.temp_c = NAN;
  if (!isfinite(g_air.humidity_pct)) g_air.humidity_pct = NAN;
}

/**
 * One-dimensional Kalman update.
 *
 * Default build: a single ultrasonic channel, smoothed. With HAS_LOADCELL a
 * second independent (gravimetric) channel is fused, and their disagreement
 * beyond SENSOR_DISAGREE_THRESHOLD_M is the fault signal - one of them is
 * wrong and the node says so rather than reporting a confident wrong number.
 */
void updateLevelEstimate(float dt_s) {
  readAir();

  const float us = readUltrasonicMedian(g_air.temp_c);
  const float lc = readLoadcellDepth();
  g_level.ultrasonic_m = us;
  g_level.loadcell_m   = lc;

  g_level.variance += PROCESS_NOISE * dt_s;

  const bool us_ok = !isnan(us);
  const bool lc_ok = !isnan(lc) && lc > 0.0f && lc < US_MAX_RANGE_M;

#ifdef HAS_LOADCELL
  g_level.sensors_agree =
      (us_ok && lc_ok) ? (fabsf(us - lc) < SENSOR_DISAGREE_THRESHOLD_M) : false;
#else
  // No second physics on this build - nothing to disagree with. The one
  // channel still has to be valid.
  g_level.sensors_agree = us_ok;
#endif

  auto fuse = [](float measurement, float noise) {
    const float k = g_level.variance / (g_level.variance + noise);
    g_level.level_m += k * (measurement - g_level.level_m);
    g_level.variance *= (1.0f - k);
  };

  if (us_ok && lc_ok && g_level.sensors_agree) {
    fuse(us, US_NOISE);
    fuse(lc, LOADCELL_NOISE);
  } else if (lc_ok) {
    fuse(lc, LOADCELL_NOISE * 2.0f);
  } else if (us_ok) {
    fuse(us, US_NOISE * 2.0f);
  }
  // Neither usable: the estimate coasts and the variance grows, which the
  // twin can see.
}

// ---------------------------------------------------------------------------
// tamper-evident logging  (identical to node_reservoir/appendAuditRecord)
// ---------------------------------------------------------------------------

void appendAuditRecord(const char* payload, char* out_hex, size_t out_len) {
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  mbedtls_sha256_starts(&ctx, 0);
  mbedtls_sha256_update(&ctx, g_prev_hash, sizeof(g_prev_hash));
  mbedtls_sha256_update(&ctx, (const unsigned char*)payload, strlen(payload));
  mbedtls_sha256_finish(&ctx, g_prev_hash);
  mbedtls_sha256_free(&ctx);

  for (size_t i = 0; i < 32 && (i * 2 + 2) < out_len; i++) {
    snprintf(out_hex + i * 2, 3, "%02x", g_prev_hash[i]);
  }
}

// ---------------------------------------------------------------------------
// telemetry
// ---------------------------------------------------------------------------

/** Float for JSON, or `null` if not finite. Keeps one dead channel from
 *  taking the whole frame down at the parser. */
static const char* jsonF(char* buf, size_t n, float v, int dp) {
  if (!isfinite(v)) snprintf(buf, n, "null");
  else              snprintf(buf, n, "%.*f", dp, v);
  return buf;
}

void publishTelemetry() {
  char b_lvl[16], b_var[16], b_us[16], b_dst[16], b_tmp[16], b_hum[16];
#if defined(HAS_INA219)
  char b_bv[16], b_bma[16];
  float batt_v = NAN, batt_ma = NAN;
  if (g_ina_ok) {
    batt_v  = ina219.getBusVoltage_V() + ina219.getShuntVoltage_mV() / 1000.0f;
    batt_ma = ina219.getCurrent_mA();
  }
#endif

  // FORMAT CONTRACT: this string is mirrored byte-for-byte by
  // sense_payload() in backend/tests/test_sense_link.py. The SHA-256 chain
  // hashes these exact characters - change one and change both.
  char payload[512];
  int len = snprintf(payload, sizeof(payload),
    "{\"node\":\"%s\",\"seq\":%lu,\"uptime_s\":%lu,"
    "\"level_m\":%s,\"variance\":%s,"
    "\"ultrasonic_m\":%s,\"distance_m\":%s,"
    "\"temp_c\":%s,\"sensors_agree\":%s,"
    "\"humidity_pct\":%s,"
    "\"raining\":%s"
#if defined(HAS_INA219)
    ",\"batt_v\":%s,\"batt_ma\":%s"
#endif
    "}",
    NODE_ID, (unsigned long)g_seq, millis() / 1000UL,
    jsonF(b_lvl, sizeof(b_lvl), g_level.level_m, 4),
    jsonF(b_var, sizeof(b_var), g_level.variance, 5),
    jsonF(b_us, sizeof(b_us), g_level.ultrasonic_m, 4),
    jsonF(b_dst, sizeof(b_dst), g_dist_m, 4),
    jsonF(b_tmp, sizeof(b_tmp), g_air.temp_c, 2),
    g_level.sensors_agree ? "true" : "false",
    jsonF(b_hum, sizeof(b_hum), g_air.humidity_pct, 1),
    g_raining ? "true" : "false"
#if defined(HAS_INA219)
    , jsonF(b_bv, sizeof(b_bv), batt_v, 2),
    jsonF(b_bma, sizeof(b_bma), batt_ma, 0)
#endif
  );
  if (len <= 0 || len >= (int)sizeof(payload)) {
    Serial.println("frame overflow - skipped");
    return;
  }

  char hash_hex[65] = {0};
  appendAuditRecord(payload, hash_hex, sizeof(hash_hex));

  char framed[640];
  snprintf(framed, sizeof(framed),
           "{\"data\":%s,\"hash\":\"%s\"}", payload, hash_hex);

  // endPacket(true) is async: it starts the transmit and returns at once
  // rather than spinning forever waiting for TX-DONE. A dead or unplugged
  // radio then costs one frame, not the whole node - a synchronous
  // endPacket() froze this loop permanently the day a module's PA failed.
  // Airtime at SF9/125 kHz is ~1 s; the 2 s telemetry interval clears it.
  // `sent` here means "transmit started", not "transmit completed".
  LoRa.beginPacket();
  LoRa.print(framed);
  const int sent = LoRa.endPacket(true);
  g_last_tx = sent;

  char i2c[64];
  if (!tryOled()) i2cList(i2c, sizeof(i2c));      // only scan while it is missing
  else snprintf(i2c, sizeof(i2c), " ok");
  Serial.printf("diag: us_raw=%.3fm (echo=%s)  sht=%s  oled=%s  i2c:%s  rain_do=%d\n",
                g_us_raw_m, isnan(g_us_raw_m) ? "TIMEOUT" : "ok",
                g_sht_ok ? "ok" : "absent",
                g_oled_ok ? (g_oled_addr == OLED_ADDR ? "0x3C" : "0x3D") : "absent",
                i2c, digitalRead(PIN_RAIN));
  Serial.printf("[%lu] %s  tx=%d\n", (unsigned long)g_seq, framed, sent);
  g_seq++;
}

// ---------------------------------------------------------------------------
// local display (SSD1306 0.96" OLED)
// ---------------------------------------------------------------------------

static bool i2cAck(uint8_t addr) {
  Wire.beginTransmission(addr);
  return Wire.endTransmission() == 0;
}

/**
 * Find the panel at 0x3C or 0x3D (0.96" boards ship with either, set by a
 * solder jumper). Probe first: Adafruit_SSD1306::begin() allocates its buffer
 * and returns true whether or not a panel answers, so an ACK is the real
 * test. Called at boot and again every frame while no panel has answered, so
 * a display that powers up late, or is plugged in afterwards, still comes up.
 */
bool tryOled() {
  if (g_oled_ok) return true;
  const uint8_t candidates[] = {OLED_ADDR, OLED_ADDR_ALT};
  for (uint8_t a : candidates) {
    if (i2cAck(a) && oled.begin(SSD1306_SWITCHCAPVCC, a)) {
      g_oled_ok = true;
      g_oled_addr = a;
      oled.clearDisplay();
      oled.setTextSize(1);
      oled.setTextColor(SSD1306_WHITE);
      oled.setCursor(0, 0);  oled.println("AquaSync sense node");
      oled.setCursor(0, 16); oled.println("advisory - no actuation");
      oled.display();
      return true;
    }
  }
  return false;
}

/** Addresses that ACK on the I2C bus, as " 0x3C 0x44", for the diag line. */
static void i2cList(char* out, size_t n) {
  size_t k = 0;
  out[0] = 0;
  for (uint8_t a = 1; a < 127 && k + 6 < n; a++) {
    if (i2cAck(a)) k += snprintf(out + k, n - k, " 0x%02X", a);
  }
  if (k == 0) snprintf(out, n, " none");
}

/**
 * What the node itself sees, for whoever is standing at the bench. Reads the
 * same globals the frame was built from - it never measures anything of its
 * own, so the screen and the dashboard cannot disagree.
 */
void drawOled() {
  if (!g_oled_ok) return;
  char l[24];
  oled.clearDisplay();
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);

  oled.setCursor(0, 0);
  snprintf(l, sizeof(l), "AquaSync sense #%lu", (unsigned long)g_seq);
  oled.println(l);
  oled.drawFastHLine(0, 10, OLED_W, SSD1306_WHITE);

  oled.setCursor(0, 14);
  if (isnan(g_air.temp_c)) oled.println("T   --   RH  --");
  else {
    snprintf(l, sizeof(l), "T %.1fC  RH %.0f%%", g_air.temp_c, g_air.humidity_pct);
    oled.println(l);
  }

  oled.setCursor(0, 25);
  if (isnan(g_dist_m)) oled.println("dist  no echo");
  else {
    snprintf(l, sizeof(l), "dist  %.3f m%s", g_dist_m,
             g_dist_m < US_MIN_RANGE_M ? " blind" : "");
    oled.println(l);
  }

  oled.setCursor(0, 36);
  if (isnan(g_level.ultrasonic_m)) oled.println("level --");
  else { snprintf(l, sizeof(l), "level %.3f m", g_level.level_m); oled.println(l); }

  oled.setCursor(0, 47);
  oled.println(g_raining ? "rain  WET" : "rain  dry");

  oled.setCursor(0, 56);
  oled.println(g_last_tx > 0 ? "LoRa  tx ok" : "LoRa  tx FAIL");
  oled.display();
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  // XIAO ESP32-S3 Serial is native USB-CDC. Without this, a Serial.print()
  // stalls the loop for a timeout each time the TX buffer fills with no host
  // reading - transmission must not depend on anyone watching. 0 = drop.
#if defined(ARDUINO_USB_CDC_ON_BOOT) && ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);
#endif
  delay(400);
  Serial.println("\nAquaSync sense node starting (advisory - no actuation)");

  pinMode(PIN_US_TRIG, OUTPUT);
  pinMode(PIN_US_ECHO, INPUT);
  digitalWrite(PIN_US_TRIG, LOW);

  pinMode(PIN_RAIN, INPUT);   // the LM393 module supplies its own DO pull-up

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  Wire.setClock(400000);   // a full OLED frame is ~1 KB; 100 kHz costs ~90 ms
  Serial.print("i2c scan:");
  uint8_t i2c_n = 0;
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) { Serial.printf(" 0x%02X", a); i2c_n++; }
  }
  Serial.println(i2c_n ? "" : " nothing on the bus");
  g_sht_ok = sht.begin();
  if (g_sht_ok) {
    sht.setPrecision(SHT4X_HIGH_PRECISION);
    sht.setHeater(SHT4X_NO_HEATER);
  }
  Serial.println(g_sht_ok ? "SHT41 ok (0x44)"
                          : "SHT41 NOT FOUND - temp/humidity null");

  if (tryOled()) Serial.printf("OLED ok (0x%02X)\n", g_oled_addr);
  else Serial.println("OLED NOT FOUND at 0x3C/0x3D - retrying each frame");

#ifdef HAS_LOADCELL
  scale.begin(PIN_HX711_DT, PIN_HX711_SCK);
  scale.set_scale(LOADCELL_SCALE);
  scale.set_offset(LOADCELL_TARE_OFFSET);
#endif
#ifdef HAS_INA219
  g_ina_ok = ina219.begin();
  Serial.println(g_ina_ok ? "INA219 ok" : "INA219 NOT FOUND - power fields null");
#endif

  // Explicit pins: the XIAO variant's default SS is GPIO44 (ultrasonic ECHO).
  SPI.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI, PIN_LORA_NSS);
  LoRa.setPins(PIN_LORA_NSS, PIN_LORA_RST, PIN_LORA_DIO0);
  if (!LoRa.begin(LORA_FREQ_HZ)) {
    Serial.println("LoRa init FAILED - check wiring and antenna");
    if (g_oled_ok) {
      oled.setCursor(0, 44); oled.println("LoRa init FAILED");
      oled.display();
    }
    // A sense node with no radio is useless; halt loudly rather than
    // pretend to run.
    while (true) { delay(1000); Serial.println("LoRa down"); }
  }
  LoRa.setSpreadingFactor(LORA_SPREAD_FACTOR);
  LoRa.setSignalBandwidth(LORA_BANDWIDTH_HZ);
  LoRa.setTxPower(LORA_TX_POWER_DBM);
  LoRa.setSyncWord(LORA_SYNC_WORD);
  LoRa.enableCrc();
  Serial.println("LoRa up @ 433 MHz");

  // Seed the filter from one real ultrasonic reading; if that fails the
  // struct's high starting variance (1.0) corrects within a few samples.
  const float boot_us = readUltrasonicMedian(NAN);
  if (!isnan(boot_us)) g_level.level_m = boot_us;
}

void loop() {
  static uint32_t last_sense = 0, last_publish = 0;
  const uint32_t now = millis();

  if (now - last_sense >= SENSE_INTERVAL_MS) {
    updateLevelEstimate((now - last_sense) / 1000.0f);
    readRain();
    last_sense = now;
  }
  if (now - last_publish >= TELEMETRY_INTERVAL_MS) {
    publishTelemetry();
    drawOled();
    last_publish = now;
  }
}
