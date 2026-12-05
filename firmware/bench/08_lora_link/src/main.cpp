/**
 * Bench test 8: bare LoRa link check.
 *
 * Same radio settings as node_sense / node_gateway (433 MHz, SF9, BW 125 kHz,
 * sync word 0x24, CRC on) but nothing else - no Wi-Fi, no MQTT, no sensors,
 * no hash chain. Build one board with -DROLE_TX and the other with -DROLE_RX
 * (the platformio.ini envs do this and set the pins).
 *
 * TX: sends "AQ <n>" once a second, prints "tx #n".
 * RX: prints "rx #n  rssi=-xx dBm  snr=x.x" for every packet, and a
 *     "listening... rx=0 noise=-xxx" heartbeat every 5 s while silent.
 *
 * Reading it:
 *   - RX prints packets  -> radios + antennas are good; the fault is in
 *     node_gateway's receive path.
 *   - RX silent with the two antennas ~1 cm apart -> one module's PA/LNA or
 *     antenna joint is dead. Swap that module for a spare.
 */
#include <Arduino.h>
#include <SPI.h>
#include <LoRa.h>

#ifndef P_NSS
#error "build via the gateway_rx or sense_tx env - pins come from build_flags"
#endif

static const long  FREQ_HZ = 433000000L;
static const int   SF       = 9;
static const long  BW_HZ    = 125000L;
static const int   SYNC     = 0x24;

static uint32_t g_n = 0;
static uint32_t g_last = 0;

void setup() {
  Serial.begin(115200);
#if ARDUINO_USB_CDC_ON_BOOT
  Serial.setTxTimeoutMs(0);
#endif
  delay(400);
  Serial.println();
#ifdef ROLE_TX
  Serial.println("=== bench 8: LoRa link  [TX] ===");
#else
  Serial.println("=== bench 8: LoRa link  [RX] ===");
#endif
  Serial.printf("NSS=%d SCK=%d MOSI=%d MISO=%d RST=%d DIO0=%d\n",
                P_NSS, P_SCK, P_MOSI, P_MISO, P_RST, P_DIO0);

#ifdef ROLE_TX
  // XIAO ESP32-S3 Sense: the SD card slot sits on this same SPI bus with its
  // chip-select on GPIO21. Left floating it stays selected, drives MISO, and
  // every SX1278 register read comes back corrupted - LoRa.begin() may still
  // pass while REG_IRQ_FLAGS never shows TX-DONE, hanging endPacket() forever.
  // Deselect it before touching the bus.
  pinMode(21, OUTPUT);
  digitalWrite(21, HIGH);
#endif
  SPI.begin(P_SCK, P_MISO, P_MOSI, P_NSS);
  LoRa.setPins(P_NSS, P_RST, P_DIO0);
  if (!LoRa.begin(FREQ_HZ)) {
    Serial.println("LoRa.begin FAILED - SPI wiring (NSS/SCK/MOSI/MISO/RST)");
    while (true) delay(1000);
  }
  LoRa.setSpreadingFactor(SF);
  LoRa.setSignalBandwidth(BW_HZ);
  LoRa.setSyncWord(SYNC);
  LoRa.enableCrc();
#ifdef ROLE_TX
  LoRa.setTxPower(17);   // PA_BOOST, as the Ra-02 is wired
#else
  LoRa.receive();
#endif
  Serial.println("radio up @ 433 MHz");
}

void loop() {
  const uint32_t now = millis();

#ifdef ROLE_TX
  // Power sweep, once: a blocking endPacket() only returns when the modem
  // sets TX-DONE. TX-DONE is a digital flag and does NOT depend on the PA or
  // the antenna - so if it stops returning above some power level, the chip
  // is browning out on TX current, not failing to radiate. That is a supply
  // problem (missing decoupling cap / weak 3V3 rail), not a dead module.
  // Cycle the TX power every second, async so nothing can hang. Watch the
  // RX board: if it hears nothing at ANY level, the transmit chain is dead
  // rather than merely weak.
  static const int LEVELS[] = {2, 5, 8, 11, 14, 17, 20};
  if (now - g_last >= 1000) {
    g_last = now;
    const int pwr = LEVELS[g_n % (sizeof(LEVELS) / sizeof(LEVELS[0]))];
    LoRa.setTxPower(pwr);
    const int bp = LoRa.beginPacket();
    LoRa.printf("AQ %lu p%d", (unsigned long)g_n, pwr);
    const int ok = LoRa.endPacket(true);
    Serial.printf("tx #%lu  power=%2d dBm  beginPacket=%d endPacket=%d\n",
                  (unsigned long)g_n, pwr, bp, ok);
    g_n++;
  }
#else
  const int ps = LoRa.parsePacket();
  if (ps > 0) {
    char buf[64];
    int i = 0;
    while (LoRa.available() && i < (int)sizeof(buf) - 1) buf[i++] = (char)LoRa.read();
    buf[i] = '\0';
    g_n++;
    Serial.printf("rx #%lu  \"%s\"  rssi=%d dBm  snr=%.1f\n",
                  (unsigned long)g_n, buf, LoRa.packetRssi(), LoRa.packetSnr());
  }
  if (now - g_last >= 5000) {
    g_last = now;
    Serial.printf("listening... rx=%lu  noise=%ddBm\n",
                  (unsigned long)g_n, LoRa.rssi());
  }
#endif
}
