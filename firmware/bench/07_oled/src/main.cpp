/**
 * Bench test 7: SSD1306 OLED (gateway display).
 *
 * Run this before wiring the OLED into firmware/node_gateway. It isolates the
 * three things that make a 0.96" module "show nothing":
 *
 *   1. It is not on the I2C bus at all  -> the scan finds no device.
 *      Cause: SDA/SCL swapped, no power, a broken jumper, missing pull-ups.
 *   2. It is on the bus at an address the code did not try.
 *      Most are 0x3C; some are 0x3D. This sketch tries both.
 *   3. It answers but the panel stays black.
 *      Cause: wrong geometry (a 128x32 panel driven as 128x64), or the
 *      controller is an SH1106, not an SSD1306 - a different library
 *      (Adafruit_SH110X) with a 2-pixel column offset. Seen on cheap
 *      "0.96 inch" and most "1.3 inch" modules.
 *
 * Wiring (ESP32-WROOM-32 DevKit, matches node_gateway/config.h):
 *   OLED VCC -> 3V3      (a few bare modules are 5 V only - check the silk)
 *   OLED GND -> GND
 *   OLED SDA -> GPIO21
 *   OLED SCL -> GPIO22
 *
 * Override without editing: -DOLED_ADDR=0x3D  -DOLED_HEIGHT=32
 *   -DI2C_SDA_PIN=21  -DI2C_SCL_PIN=22
 *
 * Pass criteria:
 *   - Serial prints "i2c device at 0x3C" (or 0x3D).
 *   - Serial prints "SSD1306 begin OK at 0x3C".
 *   - The panel shows a full-screen border, "AquaSync", "OLED OK", a moving
 *     bar and a counter that increments every 500 ms, and inverts every 4 s.
 *   - If the scan finds a device but begin() fails, or begin() succeeds but
 *     the glass is blank/garbled: it is almost certainly geometry or an
 *     SH1106. Try -DOLED_HEIGHT=32, then switch to the Adafruit_SH110X
 *     library.
 */
#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

#ifndef I2C_SDA_PIN
#define I2C_SDA_PIN 21
#endif
#ifndef I2C_SCL_PIN
#define I2C_SCL_PIN 22
#endif
#ifndef OLED_WIDTH
#define OLED_WIDTH 128
#endif
#ifndef OLED_HEIGHT
#define OLED_HEIGHT 64
#endif
#ifndef OLED_ADDR
#define OLED_ADDR 0x00   // 0x00 = auto: try 0x3C then 0x3D
#endif

Adafruit_SSD1306 oled(OLED_WIDTH, OLED_HEIGHT, &Wire, -1);
static bool     g_ok = false;
static uint8_t  g_addr = 0;
static uint32_t g_count = 0;

void i2cScan() {
  Serial.println("scanning I2C bus...");
  uint8_t found = 0;
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) {
      Serial.printf("  i2c device at 0x%02X\n", a);
      found++;
    }
  }
  if (found == 0) {
    Serial.println(
        "  NOTHING on the bus. Check: SDA->GPIO21, SCL->GPIO22 (not swapped), "
        "VCC and GND, the jumper wires, and that the module has pull-ups.");
  }
}

bool tryBegin(uint8_t addr) {
  if (oled.begin(SSD1306_SWITCHCAPVCC, addr)) {
    g_addr = addr;
    Serial.printf("SSD1306 begin OK at 0x%02X\n", addr);
    return true;
  }
  Serial.printf("SSD1306 begin FAILED at 0x%02X\n", addr);
  return false;
}

void drawTestScreen() {
  oled.clearDisplay();
  oled.drawRect(0, 0, OLED_WIDTH, OLED_HEIGHT, SSD1306_WHITE);

  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(2);
  oled.setCursor(6, 4);
  oled.println("AquaSync");

  oled.setTextSize(1);
  oled.setCursor(6, 24);
  oled.printf("OLED OK  0x%02X", g_addr);
  oled.setCursor(6, 34);
  oled.printf("%dx%d  n=%lu", OLED_WIDTH, OLED_HEIGHT,
              (unsigned long)g_count);

  // A bar that sweeps across, so a frozen frame is obvious.
  const int x = 6 + (int)(g_count * 4) % (OLED_WIDTH - 12);
  oled.fillRect(x, OLED_HEIGHT - 12, 10, 6, SSD1306_WHITE);

  oled.display();
}

void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.println();
  Serial.println("=== AquaSync bench test 7: SSD1306 OLED ===");
  Serial.printf("SDA=GPIO%d  SCL=GPIO%d  panel=%dx%d\n",
                I2C_SDA_PIN, I2C_SCL_PIN, OLED_WIDTH, OLED_HEIGHT);

  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(400000);
  i2cScan();

  if (OLED_ADDR != 0x00) {
    g_ok = tryBegin(OLED_ADDR);
  } else {
    g_ok = tryBegin(0x3C) || tryBegin(0x3D);
  }

  if (!g_ok) {
    Serial.println(
        "No SSD1306. If the scan DID find a device: wrong geometry "
        "(-DOLED_HEIGHT=32) or an SH1106 controller (use Adafruit_SH110X).");
  }
}

void loop() {
  if (g_ok) {
    drawTestScreen();
    g_count++;
    if (g_count % 8 == 0) oled.invertDisplay((g_count / 8) % 2);
    delay(500);
  } else {
    i2cScan();
    delay(3000);
  }
}
