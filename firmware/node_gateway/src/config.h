/**
 * AquaSync gateway configuration - ESP32 + SX1278 Ra-02 + SSD1306 OLED.
 *
 * Override any of these via build_flags in platformio.ini to keep Wi-Fi
 * credentials out of the repository.
 */
#pragma once

#define GATEWAY_ID "aquasync-gateway-01"

// -- LoRa: MUST match firmware/node_sense/src/config.h -----------------
#define LORA_FREQ_HZ       433000000L
#define LORA_SPREAD_FACTOR 9
#define LORA_BANDWIDTH_HZ  125000L
#define LORA_SYNC_WORD     0x24

// -- pins: ESP32-WROOM-32 DevKit -------------------------------------
// As wired on this board. MOSI/MISO are not the VSPI IO_MUX pins (23/19), so
// SPI routes through the GPIO matrix - fine for LoRa (SPI runs at ~8 MHz).
#define PIN_LORA_NSS   5    // chip-select (SPI does nothing without it)
#define PIN_LORA_SCK  18
#define PIN_LORA_MOSI 32
#define PIN_LORA_MISO 33
#define PIN_LORA_RST   4
#define PIN_LORA_DIO0 34    // input-only pin - correct for an IRQ input that
                            // the SX1278 drives. No internal pull needed; DIO0
                            // is actively driven. Off GPIO2 (strapping + LED).
#define PIN_I2C_SDA   21   // SSD1306 0x3C
#define PIN_I2C_SCL   22
#define OLED_ADDR     0x3C
#define OLED_W        128
#define OLED_H         64

// -- Wi-Fi / MQTT: the laptop --------------------------------------
// MQTT_HOST is the laptop's LAN IP. On the laptop:
//   mosquitto -v
//   set AQUASYNC_MQTT_HOST=127.0.0.1  &&  uvicorn aquasync.api.main:app --port 8000
// The gateway publishes to MQTT_TOPIC; the API's AQUASYNC_RIG_TOPIC must match.
#ifndef WIFI_SSID
#define WIFI_SSID     "CHANGE_ME"
#define WIFI_PASSWORD "CHANGE_ME"
#endif
#ifndef MQTT_HOST
#define MQTT_HOST "192.168.1.50"
#endif
#ifndef MQTT_PORT
#define MQTT_PORT 1883
#endif
#ifndef MQTT_TOPIC
#define MQTT_TOPIC "aquasync/reservoir/01/telemetry"
#endif

// -- link health ---------------------------------------------------
// Sense node sends every 2 s (TELEMETRY_INTERVAL_MS). Three missed = quiet.
#define LORA_STALE_AFTER_MS 7000
#define WIFI_RETRY_MS      10000
#define MQTT_RETRY_MS       5000
