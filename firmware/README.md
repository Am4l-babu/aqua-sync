# Firmware

ESP32 nodes for the AquaSync scale rig and field deployment.

> **The gate this firmware drives is the scale rig's model sluice.** AquaSync
> never operates a real dam gate. Kerala's gates are operated by KSEB and the
> district administration; there is no path from this firmware to them. The
> MQTT command topic is deliberately not subscribed on the API side, and the
> bridge in `aquasync.api.rig` is receive-only.

| Node | Role | Status |
|---|---|---|
| `node_reservoir/` | Level sensing, sensor fusion, **bench-rig** sluice gate control, telemetry | Skeleton complete, untested on hardware |
| `node_sense/` | XIAO ESP32-S3 advisory sense node — level, air state, rainfall, LoRa uplink. **No actuator, no command topic** | Written, not compiled, not on hardware. Data path tested end to end in `backend/tests/test_sense_link.py` |
| `node_gateway/` | ESP32 LoRa→Wi-Fi/MQTT bridge; drives the OLED. Re-publishes sense frames **verbatim** to the broker the API already reads | Written, not compiled, not on hardware |
| `node_downstream/` | Downstream stage and flow, LoRa relay | Planned |

## Build

```bash
pip install platformio
cd firmware/node_reservoir
pio run -t upload
pio device monitor
```

Edit `src/config.h` before the first flash. `SENSOR_MOUNT_HEIGHT_M` must be
*measured*, not estimated - every depth reading is differenced against it.

**Test each part alone first.** [`firmware/bench/`](bench/) has six
standalone PlatformIO projects, one per sensor/actuator in the V1 BOM, each
with a wiring diagram and pass/fail criteria lifted from this firmware's own
constants. Flash and pass all six before wiring anything into
`node_reservoir` as one assembled node.

## Design notes

**Two sensors, different physics — when both exist.** Ultrasonic
time-of-flight and hydrostatic pressure fail differently and for different
reasons. Two ultrasonic sensors that agree tell you nothing; they fail
together. The Kalman filter fuses them, and their disagreement is the fault
signal.
⚠️ **The V1 BOM does not include the pressure transducer.** It is a V3 line
item (`hardware/bom/bom.html`, ₹1,800) — a cost/schedule decision logged in
`PROGRESS.md`, not yet made. The firmware defends against the gap rather than
assuming it is closed: `HAS_PRESSURE_SENSOR` in `config.h` is undefined by
default, `readPressureDepth()` returns `NAN` rather than trusting a floating
pin, and the boot-time seed and `sensors_agree` both fall back to
ultrasonic-only honestly. **`PIN_PRESSURE` is still safe to leave
unconnected** on this firmware; it was not, before this fix. See
[`firmware/bench/README.md`](bench/README.md) for the full reasoning and why
none of the six bench tests touch it.

**Temperature compensation is mandatory.** The speed of sound changes about
0.6 m/s per degree C - a ~2.5% range error across a 15 C day. That is
centimetres at rig scale and much worse at reservoir scale. The DS18B20 is
not an optional extra.

**The safety interlock runs below the network.** A hardcoded bounds check on
a hardware timer ISR overrides any commanded position. No cloud message, no
parser bug, and no crashed main loop can drive the gate somewhere unsafe.

**Homing failure means refusing to operate.** A stepper has no absolute
position feedback. If the gate cannot find its closed limit switch, its
position is unknown, and moving a gate whose position is unknown is worse
than not moving it.

## Deploying a node on an open river

`node_reservoir` is written for a still tank. A river surface moves — wind
waves, turbulent boils, the wake of anything floating past — and none of the
filtering in `main.cpp` removes that; it is tuned for a calmer problem.
Before a node goes on a real channel:

**Still the water mechanically, not in software.** A stilling well — a
vertical pipe standing in the flow, open to the river only through a small
orifice (roughly 1/100 of the pipe's cross-section) near the bottom — is the
standard answer and it is nearly free. The restriction is a physical
low-pass filter: ripples cannot move water through the orifice fast enough
to follow them, so the level inside settles at the time-averaged level
outside, while a flood rise over hours passes through unimpeded. Keep the
pipe wide relative to the transducer or an ultrasonic pulse rings off the
walls.

**The averaging in `readUltrasonicMedian()` is far too short for a river.**
Five samples at 35 ms spacing span about 175 ms; wind waves have periods of
1–3 s, so the median returns a point on a wave rather than averaging it out.
A river node needs a window spanning several wave periods — tens of seconds —
rejecting outliers by median-absolute-deviation and then taking the *mean* of
the survivors. Mean, not median: a wave is roughly symmetric about the true
surface, so the mean is the estimator that cancels it.

**Ultrasonic over a wavy surface is biased, not just noisy.** The module
reports the first echo above threshold anywhere in its cone, and the nearest
point of a ripple is a crest — a short distance, a high reading. Averaging
cancels noise centred on truth; it does not cancel a one-sided skew. The
JSN-SR04T beam is also wide (tens of degrees), so a sensor mounted metres
above a channel sees a footprint metres across that takes in the bank and
any passing debris. A stilling well removes both problems by presenting a
small, calm, bounded surface.

**A pressure transducer suits a river for the same reason the well works.**
Wave-induced pressure decays exponentially with depth — half a metre down the
ripple contribution is already under a percent — while the long-period signal
of a real stage change passes undiminished. Buy the **vented (gauge)** type,
not sealed/absolute: 1 hPa of barometric change reads as about 1 cm of water,
and an ordinary weather swing is 10 hPa. A sealed sensor can be corrected
against the BMP280 already in the V1 BOM; `readPressureDepth()` carries no
barometric term today.

**Level is not discharge.** The twin reasons in cumecs; a level node gives
metres. Converting needs a rating curve, and rating curves shift when the bed
moves (see [`ROADMAP.md`](../ROADMAP.md) on deferred bathymetry). Either
borrow CWC's published rating for a station whose discharge the project
already uses, or derive surface velocity from a camera by LSPIV and multiply
by cross-section — the ESP32-CAM row in the BOM. LSPIV will not run on the
microcontroller: log frames to SD and process them off-board.

**Other sensors worth knowing about.** A bubbler (gas-purge line;
back-pressure equals the head above the outlet and the sensor stays dry —
USGS and CWC both use it); a float and encoder in a stilling well (robust,
mechanical, legible at a glance); FMCW radar (narrow beam, non-contact,
indifferent to fog and air temperature — the Vega Puls C11 in ICFOSS's
reference station, and the honest "right answer at scale" an ultrasonic only
approximates). The YF-S201 in the V1 BOM is a *pipe* flow meter with no
open-channel use.

## Two wiring traps

1. **Ultrasonic echo pins output 5 V.** The ESP32 is 3.3 V tolerant only. A
   divider on every echo line is mandatory.
2. **GPIO 34 and 35 are input-only with no internal pull-ups.** Limit
   switches wired there need external ones.

Full pin map: [`hardware/bom/README.md`](../hardware/bom/README.md).
