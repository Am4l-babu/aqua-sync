/**
 * AquaSync gateway - ESP32 + SX1278 Ra-02 + SSD1306 OLED.
 *
 * One job: carry a sense-node LoRa frame onto the laptop's MQTT broker
 * WITHOUT CHANGING A BYTE OF IT. The frame's SHA-256 hash covers the exact
 * characters the sense node printed; re-parsing and re-serialising here would
 * break every chain check in aquasync.api.rig.ChainVerifier. So the received
 * bytes are forwarded as-is.
 *
 * Receive-only. This gateway has no publish path back to the sense node and
 * no command topic. The dam is operated by hand.
 *
 * The radio is POLLED (LoRa.parsePacket() in loop), not interrupt-driven, so
 * DIO0 does not have to be wired - one less thing to get wrong on the bench.
 *
 * Forwarding rules, mirrored by the Gateway class in
 * backend/tests/test_sense_link.py:
 *
 *   1. A frame whose LoRa CRC fails is dropped by the SX1278 and parsePacket()
 *      never returns it. Nothing is forwarded; nothing is counted.
 *   2. A frame whose "hash" equals the last forwarded hash is a retransmit
 *      and is dropped (not forwarded twice).
 *   3. Everything else is published verbatim to MQTT_TOPIC.
 *
 * Target: ESP32-WROOM-32. Build with PlatformIO. NOT YET COMPILED OR RUN ON
 * HARDWARE - see firmware/node_sense/README.md.
 */

#include <Arduino.h>
#include <LoRa.h>
#include <SPI.h>
#include <Wire.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <Adafruit_SSD1306.h>

#include "config.h"

WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
Adafruit_SSD1306 oled(OLED_W, OLED_H, &Wire, -1);
static bool g_oled_ok = false;

// Filled by readLoRaPacket() in loop().
static char     g_frame[600];
static size_t   g_frame_len = 0;
static int      g_last_rssi = 0;
static float    g_last_snr  = 0.0f;

static char     g_last_hash[65] = {0};
static char     g_last_frame[600] = {0};   // most recent frame text, for the OLED
static uint32_t g_rx_total   = 0;   // frames off the radio
static uint32_t g_fwd_total  = 0;   // frames put on MQTT
static uint32_t g_dup_total  = 0;   // retransmits dropped
static uint32_t g_malformed  = 0;   // no parseable hash
static uint32_t g_last_rx_ms = 0;

// ---------------------------------------------------------------------------

/** Copy the last 64 hex chars of a "hash":"..." field into out (65 bytes). */
static bool extractHash(const char* frame, size_t len, char* out) {
  const char* key = strstr(frame, "\"hash\"");
  if (!key) return false;
  const char* colon = strchr(key, ':');
  if (!colon) return false;
  const char* q1 = strchr(colon, '"');
  if (!q1) return false;
  const char* q2 = strchr(q1 + 1, '"');
  if (!q2 || (size_t)(q2 - (q1 + 1)) != 64) return false;
  if ((size_t)(q2 - frame) > len) return false;
  memcpy(out, q1 + 1, 64);
  out[64] = '\0';
  return true;
}

/** Poll for one packet. Returns true and fills g_frame if one arrived. */
bool readLoRaPacket() {
  const int packetSize = LoRa.parsePacket();
  if (packetSize <= 0 || packetSize >= (int)sizeof(g_frame)) return false;
  size_t i = 0;
  while (LoRa.available() && i < sizeof(g_frame) - 1) {
    g_frame[i++] = (char)LoRa.read();
  }
  g_frame[i] = '\0';
  g_frame_len = i;
  g_last_rssi = LoRa.packetRssi();
  g_last_snr  = LoRa.packetSnr();
  return true;
}

/** Three-line banner - boot and fatal-error messages only. */
void drawBanner(const char* line1, const char* line2, const char* line3) {
  if (!g_oled_ok) return;
  oled.clearDisplay();
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);
  oled.setCursor(0, 0);  oled.println("AquaSync gateway");
  oled.setCursor(0, 16); oled.println(line1);
  oled.setCursor(0, 30); oled.println(line2);
  oled.setCursor(0, 44); oled.println(line3);
  oled.display();
}

/**
 * Read one field out of a frame FOR DISPLAY ONLY.
 *
 * This never feeds back into what gets forwarded - g_last_frame is a
 * read-only copy and the bytes on MQTT are untouched, so the hash chain is
 * safe. Returns NAN for a missing field or an explicit `null`.
 */
static float peekNum(const char* frame, const char* key) {
  const char* k = strstr(frame, key);
  if (!k) return NAN;
  const char* colon = strchr(k, ':');
  if (!colon) return NAN;
  const char* p = colon + 1;
  while (*p == ' ') p++;
  if (strncmp(p, "null", 4) == 0) return NAN;
  return atof(p);
}

static bool peekTrue(const char* frame, const char* key) {
  const char* k = strstr(frame, key);
  if (!k) return false;
  const char* colon = strchr(k, ':');
  if (!colon) return false;
  const char* p = colon + 1;
  while (*p == ' ') p++;
  return strncmp(p, "true", 4) == 0;
}

/**
 * The running display: the last reading received, then the link state.
 * Called after every forwarded frame and once a second while idle.
 */
void drawStatus() {
  if (!g_oled_ok) return;
  uint32_t age_s =
      g_last_rx_ms ? (millis() - g_last_rx_ms) / 1000UL : 0;
  if (age_s > 99999UL) age_s = 99999UL;   // display clamp; keeps the line short
  const bool wifi_up = WiFi.status() == WL_CONNECTED;
  const bool mqtt_up = mqtt.connected();

  oled.clearDisplay();
  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);
  char l[40];

  oled.setCursor(0, 0);
  oled.println("AquaSync gateway");

  if (!g_last_rx_ms) {
    oled.setCursor(0, 14);
    oled.println("waiting for node");
  } else {
    const float lvl  = peekNum(g_last_frame, "\"level_m\"");
    const float tmp  = peekNum(g_last_frame, "\"temp_c\"");
    const bool  rain = peekTrue(g_last_frame, "\"raining\"");
    const bool  ok   = peekTrue(g_last_frame, "\"sensors_agree\"");

    oled.setCursor(0, 12);
    if (isnan(lvl)) oled.println("level   --");
    else { snprintf(l, sizeof(l), "level  %.3f m", lvl); oled.println(l); }

    oled.setCursor(0, 22);
    if (isnan(tmp)) snprintf(l, sizeof(l), "temp    --  %s", rain ? "RAIN" : "");
    else            snprintf(l, sizeof(l), "temp  %.1fC  %s", tmp, rain ? "RAIN" : "");
    oled.println(l);

    oled.setCursor(0, 32);
    snprintf(l, sizeof(l), "rssi %ddBm  %s",
             g_last_rssi, ok ? "ok" : "DISAGREE");
    oled.println(l);
  }

  oled.setCursor(0, 44);
  snprintf(l, sizeof(l), "rx %lu  fwd %lu",
           (unsigned long)g_rx_total, (unsigned long)g_fwd_total);
  oled.println(l);

  const bool quiet = g_last_rx_ms && (age_s * 1000UL > LORA_STALE_AFTER_MS);
  oled.setCursor(0, 54);
  snprintf(l, sizeof(l), "wifi %s mqtt %s %s%lus",
           wifi_up ? "up" : "DN", mqtt_up ? "up" : "DN",
           quiet ? "QUIET " : "", (unsigned long)age_s);
  oled.println(l);

  oled.display();
}

void forwardFrame() {
  const size_t len = g_frame_len;
  static char frame[600];
  memcpy(frame, g_frame, len + 1);
  const int rssi = g_last_rssi;

  g_rx_total++;
  g_last_rx_ms = millis();
  memcpy(g_last_frame, frame, len + 1);   // read-only copy for the OLED

  char hash[65];
  if (!extractHash(frame, len, hash)) {
    g_malformed++;
    Serial.println("rx: no hash field - not forwarded");
    drawStatus();
    return;
  }
  if (strncmp(hash, g_last_hash, 64) == 0) {
    g_dup_total++;
    Serial.println("rx: retransmit - dropped");
    return;
  }

  bool published = false;
  if (mqtt.connected()) {
    published = mqtt.publish(MQTT_TOPIC, (const uint8_t*)frame, len, false);
    if (published) {
      memcpy(g_last_hash, hash, 65);
      g_fwd_total++;
    }
  }
  if (!published) {
    // No broker: the frame is lost here. A future rung logs it to SD.
    Serial.println(frame);
  }

  drawStatus();
  Serial.printf("fwd rx=%lu fwd=%lu dup=%lu bad=%lu rssi=%d\n",
                (unsigned long)g_rx_total, (unsigned long)g_fwd_total,
                (unsigned long)g_dup_total, (unsigned long)g_malformed, rssi);
}

// ---------------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.println("\nAquaSync gateway starting (LoRa -> MQTT, receive-only)");

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL);
  g_oled_ok = oled.begin(SSD1306_SWITCHCAPVCC, OLED_ADDR);
  Serial.printf("OLED %s at 0x%02X (SDA=%d SCL=%d)\n",
                g_oled_ok ? "OK" : "NOT FOUND", OLED_ADDR,
                PIN_I2C_SDA, PIN_I2C_SCL);
  if (g_oled_ok) drawBanner("booting", "", "");

  SPI.begin(PIN_LORA_SCK, PIN_LORA_MISO, PIN_LORA_MOSI, PIN_LORA_NSS);
  LoRa.setPins(PIN_LORA_NSS, PIN_LORA_RST, PIN_LORA_DIO0);
  if (!LoRa.begin(LORA_FREQ_HZ)) {
    Serial.println("LoRa init FAILED");
    drawBanner("LoRa FAILED", "check wiring", "and antenna");
    while (true) delay(1000);
  }
  LoRa.setSpreadingFactor(LORA_SPREAD_FACTOR);
  LoRa.setSignalBandwidth(LORA_BANDWIDTH_HZ);
  LoRa.setSyncWord(LORA_SYNC_WORD);
  LoRa.enableCrc();
  Serial.println("LoRa listening @ 433 MHz (polled)");

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(512);
}

void loop() {
  static uint32_t last_wifi_retry = 0, last_mqtt_retry = 0;
  const uint32_t now = millis();

  const bool got = readLoRaPacket();
  if (got) forwardFrame();

  if (WiFi.status() != WL_CONNECTED && now - last_wifi_retry >= WIFI_RETRY_MS) {
    last_wifi_retry = now;
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    Serial.println("wifi: reconnecting");
  }

  if (!mqtt.connected() && now - last_mqtt_retry >= MQTT_RETRY_MS) {
    last_mqtt_retry = now;
    if (WiFi.status() == WL_CONNECTED && mqtt.connect(GATEWAY_ID)) {
      Serial.println("mqtt: connected");
    }
  }
  mqtt.loop();

  // Refresh the display once a second so the age counter and link state stay
  // current even when no frame is arriving. drawStatus() keeps showing the
  // last reading, with the age making clear how old it is.
  static uint32_t last_draw = 0;
  if (!got && now - last_draw >= 1000) {
    last_draw = now;
    drawStatus();
  }

  // Heartbeat so the serial isn't silent while nothing is being received.
  // noise is the instantaneous RSSI with no packet - a healthy radio hearing
  // only background sits around -100 to -120 dBm.
  static uint32_t last_beat = 0;
  if (now - last_beat >= 5000) {
    last_beat = now;
    Serial.printf("listen: rx=%lu fwd=%lu noise=%ddBm wifi=%s mqtt=%s\n",
                  (unsigned long)g_rx_total, (unsigned long)g_fwd_total,
                  LoRa.rssi(),
                  WiFi.status() == WL_CONNECTED ? "up" : "down",
                  mqtt.connected() ? "up" : "down");
  }
}
