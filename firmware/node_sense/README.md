# Sense node + gateway

Two ESP32 boards that get level, weather and a rain flag from a remote point
onto the dashboard, over LoRa, with **no actuation anywhere**. The dam is
operated by hand from the twin's advice — AquaSync is advisory, permanently
([PROGRESS.md](../../PROGRESS.md)).

```
 XIAO ESP32-S3            SX1278 Ra-02        ESP32-WROOM-32          laptop
 + JSN-SR04T        LoRa   433 MHz     LoRa   + Ra-02 + OLED   Wi-Fi  mosquitto
 + SHT41           ------>            ------>  (node_gateway)  ----->  + uvicorn
 + LM393 rain DO                               re-publish              /api/rig
 (node_sense)                                  verbatim to MQTT        dashboard
```

> **Status (24 Sep 2026).** Both firmwares compile clean and are flashed. The
> sense node transmits a frame every 2 s (`tx=1`). The gateway joins Wi-Fi and
> MQTT. The **433 MHz link is not yet up** — `rx=0` at the gateway, pending
> antennas on both Ra-02 modules (bare u.FL pads radiate nothing). Until it
> is, the node reaches the dashboard **over its USB cable** (see *Running it
> against the dashboard*). On the bench: the **SHT41** reads temperature and
> humidity; the ultrasonic echoes, with raw distances from inside its blind
> zone up to about 1.2 m, and is not yet mounted over a tank; the rain line
> has only been seen dry; LoRa initialises over the explicit SPI pins and
> transmits. **The OLED does not answer on I²C** — only `0x44` (SHT41) acks
> on the shared bus, so it is the display's own wiring or power, or an SPI
> variant of the module. The data contract is tested end to
> end in
> [`backend/tests/test_sense_link.py`](../../backend/tests/test_sense_link.py),
> driving the real `aquasync.api.rig` bridge with no hardware.

## Why the gateway forwards bytes untouched

The frame is `{"data":<payload>,"hash":"<sha256>"}` and the hash covers the
exact characters the sense node's `snprintf` produced. Re-parsing and
re-serialising in the gateway would renormalise float spacing and every
`ChainVerifier` check downstream would fail. So `node_gateway` reads the LoRa
bytes and publishes them **verbatim** to `aquasync/reservoir/01/telemetry` —
the topic the API already subscribes to. No backend change beyond four
sense-only fields added to `RigBridge.snapshot()`'s output
([backend/aquasync/api/rig.py](../../backend/aquasync/api/rig.py)).

## Wiring — sense node (Seeed XIAO ESP32-S3)

The board exposes 11 GPIO on the header (GPIO 1–9, 43, 44). All 11 are used.
`config.h` uses **GPIO numbers**; the D-label is the silkscreen. A number in a
wiring note like "MOSI on 10" means **D10 = GPIO9** — GPIO10 is not on the
header. `test_sense_node_uses_only_xiao_header_gpios` fails on any pin outside
that set.

| XIAO | GPIO | Connects to | Note |
|---|---|---|---|
| D0 | 1 | Ra-02 NSS | |
| D1 | 2 | Ra-02 DIO0 | RX/TX-done IRQ — kept off the strapping pin |
| D2 | 3 | Ra-02 NRESET | **GPIO3 is a strapping pin (JTAG source) and Seeed's getting-started table ambiguously calls it the Sense SD CS. Only RST here; always `SD.begin(21)`** |
| D3 | 4 | Rain module **DO** | LM393 resistive drop sensor — wet/dry only. **Power the module from 3V3, not 5V**, or its DO/AO swing 5 V into a 3.3 V pin |
| D4 | 5 | I²C SDA | SHT41 `0x44`, **SSD1306 0.96" OLED `0x3C`/`0x3D`** (+ opt INA219 `0x40`, DS3231 `0x68`, PCF8574 `0x20`) |
| D5 | 6 | I²C SCL | same bus: SHT41 + OLED |
| D6 | 43 | JSN-SR04T TRIG | UART0 TX — free only with the USB-CDC console; no ADC |
| D7 | 44 | JSN-SR04T ECHO | **5 V → 3.3 V divider: 1 kΩ series + 2 kΩ to GND**; UART0 RX, no ADC |
| D8 | 7 | Ra-02 SCK | SPI bus shared with the Sense microSD (CS GPIO21, B2B connector). All four SPI pins are passed to `SPI.begin()` explicitly — the variant's default SS is GPIO44, the ECHO pin |
| D9 | 8 | Ra-02 MISO | never transact SD and LoRa at the same instant |
| D10 | 9 | Ra-02 MOSI | |
| 3V3 | — | Ra-02 VCC, SHT41, **OLED VCC**, **rain module VCC**, PCF8574 | Ra-02 is **not** 5 V tolerant |
| 5V | — | JSN-SR04T VCC | USB-powered only; on battery add a 3.3→5 V boost |
| GND | — | every device, star point | includes all three Ra-02 GND pads |

The **OLED** is optional at run time: the node probes `0x3C` then `0x3D` at
boot and again every frame until one answers, so a panel wired or powered
after boot comes up without a reflash. While none answers, each `diag:` line
on the USB console lists every address that does (`i2c: 0x44` = SHT41 only).
It must be the **4-pin I²C** module (GND VCC SCL SDA); the 6/7-pin SSD1306
boards labelled SCK/SDA/RES/DC/CS are SPI and will not answer on I²C.
The screen shows sequence number, temperature, humidity, raw distance, level,
rain and whether the last LoRa transmit started — the same values the frame
carries, never a separate measurement.

Put a **100–470 µF electrolytic across the Ra-02 VCC/GND** and fit a tuned
433 MHz antenna before powering — the SX1278's TX current spikes brown out a
weak 3V3 rail, and TX into no antenna damages the PA.

### Optional parts (compile flags in `config.h`, off by default)

`HAS_LOADCELL` adds an HX711 tank-scale as a second, gravimetric level channel
— real two-physics fault detection, the same idea as `node_reservoir` minus
the pressure transducer. It needs two GPIO the default map does not have:
switch the ultrasonic to one-pin mode (frees D6) and move the rain module DO
to a PCF8574 pin. `HAS_INA219` (battery/solar) and `HAS_RTC` (DS3231, offline
timestamps) are I²C — no extra pins.

## Wiring — gateway (ESP32-WROOM-32 DevKit)

| Function | GPIO | Note |
|---|---|---|
| Ra-02 NSS | 5 | **required** — SPI chip-select; must be wired |
| Ra-02 SCK | 18 | |
| Ra-02 MOSI / MISO | 32 / 33 | not the IO_MUX pins — SPI via GPIO matrix, fine for LoRa |
| Ra-02 NRESET | 4 | |
| Ra-02 DIO0 | 34 | input-only pin — correct for an IRQ input the SX1278 drives |
| Ra-02 VCC / GND | 3V3 / GND | + decoupling cap + antenna |
| SSD1306 OLED SDA / SCL | 21 / 22 | `0x3C` |
| — | Wi-Fi | to the laptop broker |

The gateway OLED shows the **last reading received** — `level`, `temp`, a
`RAIN` marker, `ok`/`DISAGREE` — then the link state (`rssi`, `rx`/`fwd`
counts, `wifi`/`mqtt`, and the frame age with a `QUIET` marker once it passes
`LORA_STALE_AFTER_MS`). The parse is display-only; the bytes forwarded to MQTT
are never touched, so the hash chain stays intact.

## Frame schema

```
{"data":{
   "node":"aquasync-sense-01","seq":<n>,"uptime_s":<s>,
   "level_m":<m|null>,"variance":<m^2|null>,
   "ultrasonic_m":<m|null>,"distance_m":<m|null>,
   "temp_c":<C|null>,"sensors_agree":<bool>,
   "humidity_pct":<%|null>,
   "raining":<bool>                       // LM393 DO, wet/dry - never a depth
   [,"batt_v":<V>,"batt_ma":<mA>]        // HAS_INA219 only
 },
 "hash":"<sha256 of the exact data characters, chained to the previous>"}
```

The air sensor is an **SHT41** (temperature + humidity, `0x44`). It has no
barometer, so there is no pressure field and the BME280's squall-pre-detection
role is gone — add a BMP280 (`0x76`) alongside it to restore that.

`distance_m` is the median raw ultrasonic distance of the last burst,
*before* the tank range gate — what the sensor sees, whether or not it is a
water surface. `ultrasonic_m` is the depth derived from it, and is `null`
whenever the distance falls outside `US_MIN_RANGE_M`..`US_MAX_RANGE_M`.
Anything under about 0.25 m is the JSN-SR04T's blind zone: ringing, not a
target, and the dashboard labels it so.

`null` appears wherever a sensor failed — a dead ultrasonic still leaves a
valid frame carrying the rain flag and the air state, which is when they
matter most. `sensors_agree` is `false` whenever the level estimate is running
on fewer channels than it should.

The rain sensor is an **LM393 resistive drop module**, not a tipping bucket:
it reports *that* it is raining (`raining` from the DO line, debounced over
`RAIN_CONFIRM_COUNT` reads), not *how much*. It feeds nothing quantitative to
the twin — a barometric trend would be the better squall cue (see above). Power it from
**3V3**: on 5 V its DO/AO outputs swing to ~5 V and D3/GPIO4 is 3.3 V only.

## Running it against the dashboard

**Over USB (no radio, no broker).** The node prints every signed frame on its
USB console as well as sending it over LoRa, and the API can read that
console directly. With the XIAO plugged in (it enumerates as `USB Serial
Device`, VID 303A, e.g. `COM3`), from the repo root:

```
set AQUASYNC_SERIAL_PORT=COM3
python -m uvicorn aquasync.api.main:app --port 8000 --app-dir backend
```

Open `http://localhost:8000/node.html`, or the twin's **Tide & rig** tab. The
bridge ingests only `{"data":...}` lines; the boot banner, the `diag:` lines
and the core's `HWCDC` warnings are ignored. The same hash chain is checked
either way. Opening the port resets the board; the first frame after that is
the one the chain syncs to. Close any serial monitor first — only one program
can hold the port — and stop the server before flashing.

**Over LoRa.** On the laptop:

```
mosquitto -v
set AQUASYNC_MQTT_HOST=127.0.0.1
uvicorn aquasync.api.main:app --port 8000        # run from the repo root
```

Set `MQTT_HOST` in the gateway's `config.h` (or `-DMQTT_HOST=...`) to the
laptop's LAN IP, flash both boards, open `http://localhost:8000/node.html`.
The node card reads `GET /api/rig` at 1 Hz; `source` goes `LIVE` when frames
arrive and `STALE` 3.5 s after they stop.

## Tests

```
cd backend && python -m pytest tests/test_sense_link.py -v
```

Cases: healthy frame → `LIVE`; ultrasonic timeout → channel `null`, frame
survives; SHT41 failure → temp/humidity `null`; rain wet/dry state propagates and
no `rain_mm` is invented; bad LoRa CRC → dropped; retransmit → not published
twice; sense-node reboot → chain resyncs; quiet node → `STALE`; tampered
payload → chain break flagged; malformed payload → counted, not fatal; frame
byte-identical through the gateway; wire format matches the firmware `snprintf`
string; a USB console frame line reaches the API live; console chatter is
neither a frame nor malformed; a torn console line is counted malformed.
