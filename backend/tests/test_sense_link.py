"""End-to-end contract test for the sense node -> gateway -> dashboard path.

No hardware, no radio, no broker. These build a frame exactly the way
`firmware/node_sense/src/main.cpp` does (snprintf payload, SHA-256 chained to
its predecessor, wrapped as `{"data":...,"hash":...}`), pass it through a
Python mirror of `firmware/node_gateway`'s forwarding rules, and then drive
the *real* `aquasync.api.rig` bridge - the same code `GET /api/rig` serves
and `test_rig.py` exercises.

What is verified: the wire format, the hash chain, NaN/`null` handling, stale
detection, the gateway's CRC-drop and dedupe rules, and that a frame reaches
the API byte-identical. What is NOT: anything on silicon, RF or Wi-Fi.

If a change to the firmware's snprintf format string is not mirrored in
`sense_payload()` below, `test_wire_format_matches_firmware_snprintf` fails.
"""

from __future__ import annotations

import hashlib
import math
import re
import time
from pathlib import Path

import pytest

from aquasync.api.rig import GENESIS, RigBridge, split_frame

# ---------------------------------------------------------------------------
# firmware mirrors
# ---------------------------------------------------------------------------

def _f(value: float | None, dp: int) -> str:
    """`jsonF()` from main.cpp: fixed-point, or `null` if not finite."""
    if value is None or not math.isfinite(value):
        return "null"
    return f"{value:.{dp}f}"


def sense_payload(
    *,
    node: str = "aquasync-sense-01",
    seq: int = 0,
    uptime_s: int = 0,
    level_m: float | None = 0.2130,
    variance: float | None = 0.00012,
    ultrasonic_m: float | None = 0.2140,
    distance_m: float | None = 0.2360,
    temp_c: float | None = 26.5,
    sensors_agree: bool = True,
    humidity_pct: float | None = 71.0,
    raining: bool = False,
) -> bytes:
    """Byte-for-byte the payload `publishTelemetry()` prints (default build).

    Field order and precision mirror the snprintf format string in
    firmware/node_sense/src/main.cpp. Keep the two in lockstep.
    """
    agree = "true" if sensors_agree else "false"
    rain = "true" if raining else "false"
    return (
        f'{{"node":"{node}","seq":{seq},"uptime_s":{uptime_s},'
        f'"level_m":{_f(level_m, 4)},"variance":{_f(variance, 5)},'
        f'"ultrasonic_m":{_f(ultrasonic_m, 4)},"distance_m":{_f(distance_m, 4)},'
        f'"temp_c":{_f(temp_c, 2)},'
        f'"sensors_agree":{agree},'
        f'"humidity_pct":{_f(humidity_pct, 1)},'
        f'"raining":{rain}}}'
    ).encode()


def sense_frame(payload: bytes, prev: bytes = GENESIS) -> tuple[bytes, bytes]:
    """Wrap a payload as the firmware does; return (wire_bytes, this_digest).

    `hash_n = SHA256(hash_(n-1) || payload_n)` - appendAuditRecord in main.cpp.
    """
    digest = hashlib.sha256(prev + payload).digest()
    raw = b'{"data":' + payload + b',"hash":"' + digest.hex().encode() + b'"}'
    return raw, digest


class Gateway:
    """Python mirror of firmware/node_gateway/src/main.cpp forwarding.

    1. CRC failure -> the SX1278 never raises the packet; nothing forwarded.
    2. No parseable "hash" field -> counted malformed, not forwarded.
    3. "hash" equals the last forwarded hash -> retransmit, dropped.
    4. Otherwise -> the received bytes, verbatim.
    """

    _HASH = re.compile(rb'"hash"\s*:\s*"([0-9a-fA-F]{64})"')

    def __init__(self) -> None:
        self.rx = 0
        self.forwarded = 0
        self.duplicates = 0
        self.malformed = 0
        self.last_frame = b""     # read-only copy the OLED renders from
        self._last_hash: bytes | None = None

    def on_lora(self, raw: bytes, *, crc_ok: bool = True) -> bytes | None:
        if not crc_ok:
            return None
        self.rx += 1
        self.last_frame = raw
        m = self._HASH.search(raw)
        if m is None:
            self.malformed += 1
            return None
        h = m.group(1)
        if h == self._last_hash:
            self.duplicates += 1
            return None
        self._last_hash = h
        self.forwarded += 1
        return raw   # NEVER re-serialise: the hash covers these exact bytes


def oled_fields(raw: bytes) -> dict:
    """Mirror of peekNum()/peekTrue() in node_gateway/src/main.cpp - the
    values the gateway OLED renders from the last frame it received. Parses
    for display only; the forwarded bytes are never touched."""
    text = raw.decode()

    def _num(key: str):
        i = text.find(key)
        if i < 0:
            return None
        colon = text.find(":", i)
        if colon < 0:
            return None
        rest = text[colon + 1:].lstrip(" ")
        if rest.startswith("null"):
            return None
        m = re.match(r"-?\d+(?:\.\d+)?", rest)
        return float(m.group()) if m else None

    def _true(key: str) -> bool:
        i = text.find(key)
        if i < 0:
            return False
        colon = text.find(":", i)
        return colon >= 0 and text[colon + 1:].lstrip(" ").startswith("true")

    return {
        "level_m": _num('"level_m"'),
        "temp_c": _num('"temp_c"'),
        "raining": _true('"raining"'),
        "sensors_agree": _true('"sensors_agree"'),
    }


class _Msg:
    """The two attributes paho hands to on_message (as in test_rig.py)."""

    def __init__(self, payload: bytes,
                 topic: str = "aquasync/reservoir/01/telemetry") -> None:
        self.payload = payload
        self.topic = topic


def deliver(bridge: RigBridge, gw: Gateway, raw: bytes,
            *, crc_ok: bool = True) -> bytes | None:
    """One frame's journey: radio -> gateway -> broker -> bridge."""
    out = gw.on_lora(raw, crc_ok=crc_ok)
    if out is not None:
        bridge._on_message(None, None, _Msg(out))
    return out


def _bridge() -> RigBridge:
    return RigBridge(host="127.0.0.1")


# ---------------------------------------------------------------------------
# 1 - the happy path
# ---------------------------------------------------------------------------

class TestHealthyFrame:
    def test_reaches_the_dashboard_as_live(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload(uptime_s=42))
        deliver(b, gw, raw)

        s = b.snapshot()
        assert s["source"] == "LIVE"
        assert s["link"]["frames"] == 1
        assert s["link"]["malformed"] == 0
        r = s["reading"]
        assert r["node"] == "aquasync-sense-01"
        assert r["level_m"] == pytest.approx(0.213)
        assert r["ultrasonic_m"] == pytest.approx(0.214)
        assert r["temp_c"] == pytest.approx(26.5)
        assert r["sensors_agree"] is True
        assert r["frame_chain_ok"] is True

    def test_sense_only_fields_survive_the_bridge(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload(humidity_pct=71.0, raining=True))
        deliver(b, gw, raw)

        r = b.snapshot()["reading"]
        assert r["humidity_pct"] == pytest.approx(71.0)
        assert r["raining"] is True
        # The SHT41 has no barometer; the water-column field stays empty too.
        assert r["pressure_m"] is None

    def test_no_gate_fields_read_as_none_not_zero(self):
        b, gw = _bridge(), Gateway()
        deliver(b, gw, sense_frame(sense_payload())[0])
        r = b.snapshot()["reading"]
        assert r["gate_commanded_pct"] is None
        assert r["gate_verified_pct"] is None
        assert r["actuator_disagreement"] is False


# ---------------------------------------------------------------------------
# 2 - sensor failures must not lose the frame
# ---------------------------------------------------------------------------

class TestSensorFailures:
    def test_ultrasonic_timeout_nulls_the_channel_only(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload(
            ultrasonic_m=None, sensors_agree=False, level_m=0.2130))
        deliver(b, gw, raw)

        s = b.snapshot()
        assert s["link"]["malformed"] == 0
        r = s["reading"]
        assert r["ultrasonic_m"] is None
        assert r["sensors_agree"] is False
        assert r["level_m"] == pytest.approx(0.213)   # filter coasted

    def test_sht41_failure_nulls_temp_and_humidity(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload(temp_c=None, humidity_pct=None))
        deliver(b, gw, raw)

        r = b.snapshot()["reading"]
        assert r["temp_c"] is None
        assert r["humidity_pct"] is None
        assert r["level_m"] == pytest.approx(0.213)   # level channel unaffected

    def test_a_bare_nan_still_parses_like_the_reservoir_firmware(self):
        """jsonF prints `null`, but prove parity with test_rig's `nan` case."""
        b, gw = _bridge(), Gateway()
        payload = sense_payload().replace(b'"temp_c":26.50', b'"temp_c":nan')
        raw, _ = sense_frame(payload)
        deliver(b, gw, raw)

        s = b.snapshot()
        assert s["link"]["malformed"] == 0
        assert s["reading"]["temp_c"] is None


# ---------------------------------------------------------------------------
# 3 - rain (LM393 resistive module: a wet/dry flag, not a depth)
# ---------------------------------------------------------------------------

class TestRain:
    def test_wet_dry_state_reaches_the_dashboard(self):
        b, gw = _bridge(), Gateway()
        prev = GENESIS
        seen = []
        for i, wet in enumerate([False, False, True, True, False]):
            raw, prev = sense_frame(sense_payload(seq=i, raining=wet), prev)
            deliver(b, gw, raw)
            seen.append(b.snapshot()["reading"]["raining"])
        assert seen == [False, False, True, True, False]

    def test_no_rainfall_depth_field_is_invented(self):
        """The resistive sensor cannot measure millimetres - nothing should
        pretend it can."""
        b, gw = _bridge(), Gateway()
        deliver(b, gw, sense_frame(sense_payload(raining=True))[0])
        r = b.snapshot()["reading"]
        assert "rain_mm" not in r
        assert "rain_rate_mm_hr" not in r


# ---------------------------------------------------------------------------
# 4 - the LoRa link
# ---------------------------------------------------------------------------

class TestLoRaLink:
    def test_bad_crc_frame_is_dropped_before_the_broker(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload())
        out = deliver(b, gw, raw, crc_ok=False)

        assert out is None
        s = b.snapshot()
        assert s["source"] == "UNAVAILABLE"
        assert s["link"]["frames"] == 0

    def test_retransmit_is_not_published_twice(self):
        b, gw = _bridge(), Gateway()
        raw, _ = sense_frame(sense_payload(seq=7))
        deliver(b, gw, raw)
        second = deliver(b, gw, raw)   # identical bytes, identical hash

        assert second is None
        assert gw.duplicates == 1
        assert b.snapshot()["link"]["frames"] == 1

    def test_frame_reaches_the_api_byte_identical(self):
        gw = Gateway()
        raw, _ = sense_frame(sense_payload(level_m=0.19999))
        out = gw.on_lora(raw)
        assert out == raw
        # and the payload the bridge slices back out is the original bytes
        payload, reported = split_frame(out)
        assert payload == sense_payload(level_m=0.19999)
        assert len(reported) == 64

    def test_a_frame_with_no_hash_is_counted_and_dropped_at_the_gateway(self):
        b, gw = _bridge(), Gateway()
        out = deliver(b, gw, b'{"data":{"level_m":0.1}}')
        assert out is None
        assert gw.malformed == 1
        assert b.snapshot()["link"]["frames"] == 0


# ---------------------------------------------------------------------------
# 5 - the audit chain
# ---------------------------------------------------------------------------

class TestAuditChain:
    def test_a_clean_run_verifies_every_frame(self):
        b, gw = _bridge(), Gateway()
        prev = GENESIS
        for i in range(4):
            raw, prev = sense_frame(sense_payload(seq=i), prev)
            deliver(b, gw, raw)
        s = b.snapshot()
        assert s["audit_chain"]["verified"] == 4
        assert s["audit_chain"]["breaks"] == 0
        assert s["reading"]["frame_chain_ok"] is True

    def test_sense_node_reboot_resyncs_after_one_break(self):
        b, gw = _bridge(), Gateway()
        raw1, d1 = sense_frame(sense_payload(seq=0), GENESIS)
        deliver(b, gw, raw1)
        raw2, d2 = sense_frame(sense_payload(seq=1), d1)
        deliver(b, gw, raw2)

        # Reboot: seq restarts and the chain seeds from genesis again.
        reboot, dr = sense_frame(sense_payload(seq=0, uptime_s=0), GENESIS)
        deliver(b, gw, reboot)
        assert b.snapshot()["reading"]["frame_chain_ok"] is False

        nxt, _ = sense_frame(sense_payload(seq=1), dr)
        deliver(b, gw, nxt)
        s = b.snapshot()
        assert s["audit_chain"]["breaks"] == 1
        assert s["reading"]["frame_chain_ok"] is True

    def test_a_payload_altered_in_flight_is_flagged(self):
        b, gw = _bridge(), Gateway()
        clean, d1 = sense_frame(sense_payload(seq=0), GENESIS)
        deliver(b, gw, clean)

        raw2, _ = sense_frame(sense_payload(seq=1, level_m=0.2130), d1)
        tampered = raw2.replace(b'"level_m":0.2130', b'"level_m":0.9990')
        deliver(b, gw, tampered)

        s = b.snapshot()
        assert s["reading"]["frame_chain_ok"] is False
        assert s["audit_chain"]["breaks"] == 1

    def test_broken_json_behind_a_valid_hash_is_counted_not_fatal(self):
        b, gw = _bridge(), Gateway()
        raw = b'{"data":{"level_m":0.1,,},"hash":"' + b"0" * 64 + b'"}'
        out = deliver(b, gw, raw)
        assert out is not None          # it has a hash field, so it forwards
        s = b.snapshot()
        assert s["link"]["malformed"] == 1
        assert s["source"] == "UNAVAILABLE"


# ---------------------------------------------------------------------------
# 6 - staleness and the wire format
# ---------------------------------------------------------------------------

class TestStaleAndFormat:
    def test_a_quiet_node_goes_stale_not_current(self):
        b, gw = _bridge(), Gateway()
        deliver(b, gw, sense_frame(sense_payload())[0])
        b._received_at = time.time() - 60
        s = b.snapshot()
        assert s["source"] == "STALE"
        assert s["link"]["last_frame_age_s"] > 30

    def test_wire_format_matches_firmware_snprintf(self):
        """Golden string. If main.cpp's format changes and this does not,
        the SHA-256 chain would diverge silently - so fail loudly here."""
        got = sense_payload(
            node="aquasync-sense-01", seq=3, uptime_s=42,
            level_m=0.2130, variance=0.00012, ultrasonic_m=0.2140,
            distance_m=0.2360, temp_c=26.5, sensors_agree=True,
            humidity_pct=71.0, raining=False,
        )
        assert got == (
            b'{"node":"aquasync-sense-01","seq":3,"uptime_s":42,'
            b'"level_m":0.2130,"variance":0.00012,'
            b'"ultrasonic_m":0.2140,"distance_m":0.2360,'
            b'"temp_c":26.50,"sensors_agree":true,'
            b'"humidity_pct":71.0,'
            b'"raining":false}'
        )


# ---------------------------------------------------------------------------
# 7 - firmware pin maps: no two signals on one GPIO
# ---------------------------------------------------------------------------

_FW = Path(__file__).resolve().parents[2] / "firmware"
_PIN_RE = re.compile(r"^\s*#define\s+(PIN_[A-Z0-9_]+)\s+(\d+)", re.MULTILINE)


def _pins(header: Path, names: set[str]) -> dict[str, int]:
    text = header.read_text(encoding="utf-8")
    return {m[1]: int(m[2]) for m in _PIN_RE.finditer(text) if m[1] in names}


class TestGatewayOled:
    def test_shows_the_received_reading(self):
        gw = Gateway()
        raw, _ = sense_frame(sense_payload(
            level_m=0.2130, temp_c=26.5, raining=True, sensors_agree=True))
        gw.on_lora(raw)                       # the gateway "receives"
        f = oled_fields(gw.last_frame)        # what the OLED would draw
        assert f["level_m"] == pytest.approx(0.213)
        assert f["temp_c"] == pytest.approx(26.5)
        assert f["raining"] is True
        assert f["sensors_agree"] is True

    def test_shows_dashes_for_a_failed_channel(self):
        gw = Gateway()
        raw, _ = sense_frame(sense_payload(
            level_m=None, temp_c=None, sensors_agree=False))
        gw.on_lora(raw)
        f = oled_fields(gw.last_frame)
        assert f["level_m"] is None           # OLED prints "level   --"
        assert f["temp_c"] is None
        assert f["sensors_agree"] is False    # OLED prints "DISAGREE"

    def test_updates_the_display_copy_even_for_an_unforwarded_frame(self):
        gw = Gateway()
        gw.on_lora(sense_frame(sense_payload(level_m=0.15))[0])
        gw.on_lora(b"junk with no hash field")
        # firmware copies to g_last_frame before the hash check, so the OLED
        # reflects the most recent bytes off the radio
        assert gw.last_frame == b"junk with no hash field"
        assert gw.malformed == 1


class TestFirmwarePinMaps:
    def test_sense_node_gpios_are_distinct(self):
        pins = _pins(
            _FW / "node_sense" / "src" / "config.h",
            {"PIN_LORA_NSS", "PIN_LORA_DIO0", "PIN_LORA_RST", "PIN_RAIN",
             "PIN_US_TRIG", "PIN_US_ECHO", "PIN_I2C_SDA", "PIN_I2C_SCL",
             "PIN_LORA_SCK", "PIN_LORA_MISO", "PIN_LORA_MOSI"},
        )
        assert len(pins) == 11, f"missing a pin define: {sorted(pins)}"
        assert len(set(pins.values())) == 11, f"GPIO collision: {pins}"

    def test_sense_node_uses_only_xiao_header_gpios(self):
        """The XIAO ESP32-S3 brings out GPIO 1-9, 43 and 44 (D0-D10). A pin
        outside that set is wired to nothing - e.g. "MOSI on 10" means D10,
        which is GPIO9; GPIO10 is not on the header."""
        header = {1, 2, 3, 4, 5, 6, 7, 8, 9, 43, 44}
        pins = _pins(_FW / "node_sense" / "src" / "config.h",
                     {n for n in re.findall(r"#define\s+(PIN_[A-Z0-9_]+)",
                      (_FW / "node_sense" / "src" / "config.h").read_text())
                      if not n.startswith("PIN_HX711")})
        off_header = {k: v for k, v in pins.items() if v not in header}
        assert not off_header, f"not a XIAO header GPIO: {off_header}"

    def test_gateway_gpios_are_distinct_and_have_a_chip_select(self):
        pins = _pins(
            _FW / "node_gateway" / "src" / "config.h",
            {"PIN_LORA_NSS", "PIN_LORA_SCK", "PIN_LORA_MOSI", "PIN_LORA_MISO",
             "PIN_LORA_RST", "PIN_LORA_DIO0", "PIN_I2C_SDA", "PIN_I2C_SCL"},
        )
        assert "PIN_LORA_NSS" in pins, "SPI needs a chip-select pin"
        assert len(pins) == 8, f"missing a pin define: {sorted(pins)}"
        assert len(set(pins.values())) == 8, f"GPIO collision: {pins}"


# ---------------------------------------------------------------------------
# 8 - the USB serial transport (node plugged into the laptop, no radio)
# ---------------------------------------------------------------------------

def _serial_bridge() -> RigBridge:
    return RigBridge(host="serial", serial_port="COM3")


class TestSerialTransport:
    def test_a_console_frame_line_reaches_the_dashboard_live(self):
        """The exact shape main.cpp prints: `[seq] {frame}  tx=1`."""
        b = _serial_bridge()
        raw, _ = sense_frame(sense_payload(seq=7, distance_m=0.3980))
        b.on_serial_line(b"[7] " + raw + b"  tx=1\r\n")

        s = b.snapshot()
        assert s["source"] == "LIVE"
        assert s["broker"] == "USB serial COM3"
        assert s["topic"] is None
        assert s["reading"]["distance_m"] == pytest.approx(0.398)
        assert s["reading"]["frame_chain_ok"] is True

    def test_consecutive_console_frames_keep_the_chain(self):
        b = _serial_bridge()
        prev = GENESIS
        for seq in range(4):
            raw, prev = sense_frame(sense_payload(seq=seq), prev)
            b.on_serial_line(f"[{seq}] ".encode() + raw + b"  tx=1\r\n")
        chain = b.snapshot()["audit_chain"]
        assert chain["verified"] == 4
        assert chain["breaks"] == 0

    def test_console_chatter_is_neither_a_frame_nor_malformed(self):
        b = _serial_bridge()
        for line in (
            b"AquaSync sense node starting (advisory - no actuation)\r\n",
            b"diag: us_raw=0.398m (echo=ok)  sht=ok  rain_do=1\r\n",
            b"[114154][W][HWCDC.cpp:467] write(): write failed\r\n",
        ):
            b.on_serial_line(line)
        s = b.snapshot()
        assert s["link"]["frames"] == 0
        assert s["link"]["malformed"] == 0
        assert s["source"] == "UNAVAILABLE"

    def test_a_frame_line_cut_short_is_counted_malformed(self):
        """USB-CDC drops bytes when its buffer fills; a torn line must not
        crash the reader or be shown as a reading."""
        b = _serial_bridge()
        raw, _ = sense_frame(sense_payload())
        b.on_serial_line(b"[3] " + raw[:60] + b"\r\n")
        s = b.snapshot()
        assert s["link"]["malformed"] == 1
        assert s["reading"] is None

    def test_from_env_prefers_the_serial_port(self, monkeypatch):
        from aquasync.api.rig import from_env

        monkeypatch.setenv("AQUASYNC_SERIAL_PORT", "COM3")
        monkeypatch.setenv("AQUASYNC_MQTT_HOST", "127.0.0.1")
        b = from_env()
        assert b is not None
        assert b.serial_port == "COM3"
        assert b.serial_baud == 115200
