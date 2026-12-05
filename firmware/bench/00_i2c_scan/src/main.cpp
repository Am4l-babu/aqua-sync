/**
 * Bench utility: I2C bus scanner.
 *
 * Prints every device address on the bus once a second. No libraries, so it
 * builds and uploads with no download - run it the moment any I2C part
 * "shows nothing" or "isn't found".
 *
 * Wiring: just power the board and connect the I2C device(s):
 *   SDA -> GPIO21     SCL -> GPIO22     VCC -> 3V3     GND -> GND
 * (ESP32-WROOM-32 DevKit defaults, and what node_gateway/config.h uses.)
 *
 * Override the pins without editing:  -DI2C_SDA_PIN=5 -DI2C_SCL_PIN=6
 * (the sense node's XIAO bus, for scanning the BME280 / PCF8574 / etc.)
 *
 * Known AquaSync addresses, annotated in the output:
 *   0x20  PCF8574T (LEDs + buzzer)          0x3C / 0x3D  SSD1306 OLED
 *   0x40  INA219 (battery/solar)            0x68  DS3231 RTC / MPU6050
 *   0x57  DS3231 on-board EEPROM            0x70  TCA9548A mux
 *   0x76 / 0x77  BME280 / BME680
 *
 * Pass: at least the device you are chasing shows up. Nothing at all ->
 * SDA/SCL swapped, no power, a broken jumper, or the module has no pull-ups.
 */
#include <Arduino.h>
#include <Wire.h>

#ifndef I2C_SDA_PIN
#define I2C_SDA_PIN 21
#endif
#ifndef I2C_SCL_PIN
#define I2C_SCL_PIN 22
#endif

static const char* known(uint8_t a) {
  switch (a) {
    case 0x20: case 0x21: case 0x22: case 0x23:
    case 0x24: case 0x25: case 0x26: case 0x27: return "PCF8574T";
    case 0x3C: case 0x3D: return "SSD1306 OLED";
    case 0x40: return "INA219";
    case 0x57: return "DS3231 EEPROM";
    case 0x68: return "DS3231 RTC / MPU6050";
    case 0x69: return "MPU6050 (AD0 high)";
    case 0x70: return "TCA9548A mux";
    case 0x76: case 0x77: return "BME280 / BME680";
    default:   return "?";
  }
}

void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.println();
  Serial.println("=== AquaSync I2C scanner ===");
  Serial.printf("SDA=GPIO%d  SCL=GPIO%d\n", I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  Wire.setClock(100000);
}

void loop() {
  uint8_t found = 0;
  Serial.println("scanning...");
  for (uint8_t a = 1; a < 127; a++) {
    Wire.beginTransmission(a);
    const uint8_t err = Wire.endTransmission();
    if (err == 0) {
      Serial.printf("  0x%02X  %s\n", a, known(a));
      found++;
    } else if (err == 4) {
      Serial.printf("  0x%02X  bus error\n", a);
    }
  }
  if (found == 0) {
    Serial.println(
        "  none found. SDA<->SCL swapped? power? jumpers? pull-ups on the "
        "module? Try the other pin pair with -DI2C_SDA_PIN / -DI2C_SCL_PIN.");
  } else {
    Serial.printf("  %u device(s)\n", found);
  }
  Serial.println();
  delay(2000);
}
