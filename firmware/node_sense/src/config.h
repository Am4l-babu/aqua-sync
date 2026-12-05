/**
 * AquaSync sense-node configuration.
 *
 * Copy to config_local.h and edit for your rig, or override via build_flags
 * in platformio.ini. Do not commit credentials.
 *
 * This node senses and reports. It has no gate, no stepper, no relay and no
 * command subscription - the dam is operated by hand from the dashboard's
 * advice. See firmware/node_sense/README.md.
 */
#pragma once

// -- identity -------------------------------------------------------------
#define NODE_ID "aquasync-sense-01"

// -- LoRa (SX1278 Ra-02) ------------------------------------------------
// 433 MHz is the legal ISM band in India (hardware/bom/README.md). The
// 868/915 modules sold online are the EU/US allocations - do not use them.
#define LORA_FREQ_HZ       433000000L
#define LORA_SPREAD_FACTOR 9
#define LORA_BANDWIDTH_HZ  125000L
#define LORA_TX_POWER_DBM  17
#define LORA_SYNC_WORD     0x24   // must match the gateway

// -- pins: Seeed XIAO ESP32-S3 (GPIO numbers; header label in the comment) --
// Full reasoning for this map is in firmware/node_sense/README.md. The board
// exposes 11 GPIO (1-9, 43, 44); every one is used.
//
// LoRa SX1278 Ra-02, 433 MHz
#define PIN_LORA_NSS   1    // D0  -- SPI chip-select
#define PIN_LORA_DIO0  2    // D1  -- RX/TX-done IRQ: keep it off the strap pin
#define PIN_LORA_RST   3    // D2  -- GPIO3 is an ESP32-S3 strapping pin (JTAG
                            //        source select) AND the pin Seeed's
                            //        getting-started table ambiguously labels
                            //        as the Sense SD CS. Only RST lives here -
                            //        it is driven once at init and tolerates
                            //        floating at boot. Always SD.begin(21).
#define PIN_LORA_SCK   7    // D8
#define PIN_LORA_MISO  8    // D9
#define PIN_LORA_MOSI  9    // D10
// The SPI pins are passed to SPI.begin() explicitly. The variant's defaults
// happen to match, but its default SS is GPIO44 - the ultrasonic ECHO pin.
// The bus is shared with the Sense board's microSD (its CS is GPIO21, on the
// B2B connector - not a header pin); never transact SD and LoRa at once.
//
// Rain module (LM393), digital output
#define PIN_RAIN       4    // D3  -- see the RAIN section below
//
// I2C bus: SHT41 0x44 + SSD1306 0.96" OLED 0x3C (+ opt INA219 0x40, DS3231 0x68)
#define PIN_I2C_SDA    5    // D4
#define PIN_I2C_SCL    6    // D5
//
// Ultrasonic JSN-SR04T
#define PIN_US_TRIG   43    // D6  -- UART0 TX; free with the USB-CDC console
#define PIN_US_ECHO   44    // D7  -- 5 V -> 3.3 V DIVIDER REQUIRED (1k + 2k)

// -- OLED (SSD1306 128x64, I2C) -------------------------------------------
// Probed at boot and retried every frame; with no panel the node runs headless.
#define OLED_ADDR     0x3C   // most 0.96" boards (printed 0x78 on the back)
#define OLED_ADDR_ALT 0x3D   // the other jumper position (printed 0x7A)
#define OLED_W    128
#define OLED_H    64

// -- timing -------------------------------------------------------------
#define SENSE_INTERVAL_MS      500
// One LoRa frame every 2 s. At SF9/125 kHz a ~430-byte frame is ~0.7 s of
// airtime; faster than this and the duty cycle gets antisocial.
#define TELEMETRY_INTERVAL_MS 2000

// -- ultrasonic (mirrors firmware/node_reservoir/src/config.h) -----------
// Height of the transducer face above the tank floor. MEASURE it. Every depth
// reading is differenced against this number.
#define SENSOR_MOUNT_HEIGHT_M 0.450f
// JSN-SR04T v3.0 blanking distance ~0.25 m; a shorter computed distance is
// ringing, not a near target. Consequence: the sensor is blind above
// SENSOR_MOUNT_HEIGHT_M - US_MIN_RANGE_M. Mount high enough to clear it.
#define US_MIN_RANGE_M        0.250f
#define US_MAX_RANGE_M        0.450f
#define ULTRASONIC_TIMEOUT_US 30000UL

// -- Kalman filter -----------------------------------------------------
#define PROCESS_NOISE               0.00005f
#define US_NOISE                    0.00040f   // ultrasonic variance, m^2
#define LOADCELL_NOISE              0.00060f   // tank-scale level variance, m^2
#define SENSOR_DISAGREE_THRESHOLD_M 0.030f     // above this, one channel is wrong

// -- rain sensor: LM393 resistive drop module (FC-37 / YL-83) ------------
// This is a wet/dry sensor, NOT a tipping bucket. It reports that it is
// raining, not how much - it cannot produce a millimetre total, so the twin's
// runoff model gets nothing from it (the BME280 pressure drop is the better
// squall cue). The frame carries a `raining` flag only.
//
// POWER IT FROM 3V3, NOT 5V. On 5 V the LM393's DO/AO outputs swing to ~5 V,
// and D3/GPIO4 on the XIAO is 3.3 V only. At 3V3 supply the outputs are
// 0-3.3 V and safe; the LM393 is rated from 2 V so it works fine.
//
// DO is open-collector with an on-board pull-up: LOW = water bridging the
// plate past the potentiometer threshold. Turn the pot until the module's
// own DO LED switches at the wetness you want to call "raining".
#define RAIN_WET_LEVEL     LOW   // DO level that means wet
#define RAIN_CONFIRM_COUNT 3     // consecutive SENSE_INTERVAL_MS reads to flip
                                 // state - rejects a single splash

// -- optional hardware ------------------------------------------------
// Undefined by default, exactly like node_reservoir's HAS_PRESSURE_SENSOR:
// a defined flag with no part wired is the dangerous state. Define one only
// when the part is actually on the bus, and add its lib_dep in platformio.ini.
//
// #define HAS_LOADCELL   // HX711 + load cell -> gravimetric second level channel
// #define HAS_INA219     // battery/solar current + voltage
// #define HAS_RTC        // DS3231 -> real timestamps for the offline SD log
#ifdef HAS_LOADCELL
#define PIN_HX711_DT  7    // requires one-pin ultrasonic (frees D6); see README
#define PIN_HX711_SCK 8
#define LOADCELL_SCALE       -7050.0f   // counts per kg; calibrate
#define LOADCELL_TARE_OFFSET 0L
#define TANK_AREA_M2          0.09f     // tank footprint, for mass -> depth
#endif

// -- network (gateway does the Wi-Fi; this node only speaks LoRa) --------
// Left here so a future direct-Wi-Fi variant has one place to look.
#ifndef WIFI_SSID
#define WIFI_SSID     ""
#define WIFI_PASSWORD ""
#endif
