#!/usr/bin/env python3
"""Thin HTTP RPC agent wrapping the official Trezor core or legacy (Trezor One) emulator and trezorlib 0.20.3.

Wire and DebugLink use separate UDP channels with independent locks so button presses
and screen reads can arrive while a wire call (get_public_node, sign_message) blocks
waiting for on-device confirmation.
"""

from __future__ import annotations

import base64
import glob
import hashlib
import hmac
import json
import os
import platform
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from trezorlib import btc, debuglink, device, messages, models, protocol_v1
from trezorlib.client import AppManifest, TrezorClient, get_client
from trezorlib.debuglink import DebugLink
from trezorlib.thp.pairing import default_pairing_flow
from trezorlib.exceptions import Cancelled, TrezorFailure, UnexpectedMessageError
from trezorlib.tools import parse_path
from trezorlib.protocol_v1 import TrezorClientV1
from trezorlib.transport import Timeout
from trezorlib.transport.udp import UdpTransport

AGENT_PORT = int(os.environ.get("TREZOR_AGENT_PORT", "5050"))
ELF_PATH = os.environ.get("TREZOR_ELF", "/trezor/emulator")
EXPECTED_ELF_SHA256 = os.environ.get("TREZOR_EXPECTED_ELF_SHA256", "").strip().lower()
TOKEN_PATH = os.environ.get("TREZOR_TOKEN_FILE", "/trezor/agent-token")
PROFILE_DIR = os.environ.get("TREZOR_PROFILE_DIR", "/tmp/trezor-profile")
SCREEN_DIR = os.environ.get("TREZOR_SCREEN_DIR", "/tmp/trezor-screens")
UDP_PORT = int(os.environ.get("TREZOR_UDP_PORT", "21324"))
MODEL_HINT = os.environ.get("TREZOR_MODEL", "T3T1")
# Trezor One runs the separate legacy emulator: no structured layouts, a 128x64 framebuffer instead.
LEGACY = MODEL_HINT == "T1B1"
FIRST_FEATURES_ATTEMPTS = 3
FIRST_FEATURES_DRAIN_MAX = 16
# Caesar layout (Safe 3, both chips) has left/right buttons instead of swipes.
CAESAR = MODEL_HINT in ("T3B1", "T2B1")
TROPIC_DIR = "/opt/tropic"
TROPIC_PYTHON = "/opt/tropic-venv/bin/python"
TROPIC_PORT = UDP_PORT + 6
TROPIC_WAIT_S = 20.0
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SCREENSHOT_TIMEOUT_S = 3.0
# Trezor One DebugLinkDecision is fire-and-forget UDP with no ack. Retry only while the exact same
# ButtonRequest is still pending with wire_lock held and an unchanged 128x64 framebuffer.
LEGACY_PRESS_ATTEMPTS = 3
LEGACY_PRESS_SETTLE_S = 0.4
LEGACY_PRESS_POLL_S = 0.02

SCRIPT_TYPES: dict[str, messages.InputScriptType] = {
    "SPENDADDRESS": messages.InputScriptType.SPENDADDRESS,
    "SPENDMULTISIG": messages.InputScriptType.SPENDMULTISIG,
    "SPENDWITNESS": messages.InputScriptType.SPENDWITNESS,
    "SPENDP2SHWITNESS": messages.InputScriptType.SPENDP2SHWITNESS,
    "SPENDTAPROOT": messages.InputScriptType.SPENDTAPROOT,
}


def dynamic_loader_path() -> str:
    machine = platform.machine().lower()
    if machine in ("aarch64", "arm64"):
        return "/lib/ld-linux-aarch64.so.1"
    if machine in ("x86_64", "amd64"):
        return "/lib64/ld-linux-x86-64.so.2"
    raise RuntimeError(f"Unsupported architecture for dynamic loader: {machine}")


def internal_model_of(features: Any) -> str | None:
    # Trezor One firmware reports model "1" and no internal_model; Trezor Connect fills in T1B1 the same way.
    if features.internal_model is None and features.model == "1":
        return "T1B1"
    return features.internal_model


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def legacy_png(frame: bytes) -> bytes:
    """Renders the Trezor One 128x64 1-bit framebuffer as a grayscale PNG, the way trezorlib's own T1 screenshots do."""
    pixels: list[int] = []
    for byteline in range(64 // 8):
        row = frame[byteline * 128 : byteline * 128 + 128]
        for bit in range(8):
            pixels.extend(255 if px & (1 << bit) else 0 for px in row)
    pixels.reverse()
    raw = b"".join(b"\x00" + bytes(pixels[y * 128 : (y + 1) * 128]) for y in range(64))
    header = struct.pack(">IIBBBBB", 128, 64, 8, 0, 0, 0, 0)
    return PNG_SIGNATURE + _png_chunk(b"IHDR", header) + _png_chunk(b"IDAT", zlib.compress(raw)) + _png_chunk(b"IEND", b"")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


_PNG_COLOR_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
_PNG_VALID_DEPTHS = {
    0: {1, 2, 4, 8, 16},
    2: {8, 16},
    3: {1, 2, 4, 8},
    4: {8, 16},
    6: {8, 16},
}
_ADAM7_PASSES = (
    (0, 0, 8, 8),
    (4, 0, 8, 8),
    (0, 4, 4, 8),
    (2, 0, 4, 4),
    (0, 2, 2, 4),
    (1, 0, 2, 2),
    (0, 1, 1, 2),
)


def _validate_png_scanlines(raw: bytes, width: int, height: int, channels: int, bit_depth: int, interlace: int) -> str | None:
    if interlace == 0:
        row_bytes = (width * channels * bit_depth + 7) // 8
        stride = 1 + row_bytes
        expected_len = height * stride
        if len(raw) != expected_len:
            return f"unexpected decompressed PNG size {len(raw)}, expected {expected_len}"
        for y in range(height):
            flt = raw[y * stride]
            if flt > 4:
                return f"invalid PNG row filter {flt} on row {y}"
        return None
    if interlace == 1:
        offset = 0
        for pass_idx, (x0, y0, dx, dy) in enumerate(_ADAM7_PASSES):
            pw = (width - x0 + dx - 1) // dx if width > x0 else 0
            ph = (height - y0 + dy - 1) // dy if height > y0 else 0
            if pw == 0 or ph == 0:
                continue
            stride = 1 + (pw * channels * bit_depth + 7) // 8
            pass_len = ph * stride
            if offset + pass_len > len(raw):
                return f"truncated Adam7 pass {pass_idx}"
            for y in range(ph):
                flt = raw[offset + y * stride]
                if flt > 4:
                    return f"invalid PNG row filter {flt} in Adam7 pass {pass_idx} row {y}"
            offset += pass_len
        if offset != len(raw):
            return f"unexpected decompressed Adam7 PNG size {len(raw)}, expected {offset}"
        return None
    return f"unsupported PNG interlace method {interlace}"


def validate_png(data: bytes) -> str | None:
    if len(data) < len(PNG_SIGNATURE) + 24 or not data.startswith(PNG_SIGNATURE):
        return "missing PNG signature"
    pos = len(PNG_SIGNATURE)
    seen_ihdr = False
    seen_plte = False
    seen_iend = False
    width = 0
    height = 0
    bit_depth = 0
    color_type = 0
    interlace = 0
    idat_parts: list[bytes] = []
    while pos < len(data):
        if pos + 12 > len(data):
            return "truncated PNG chunk header"
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        payload_start = pos + 8
        payload_end = payload_start + length
        crc_end = payload_end + 4
        if crc_end > len(data):
            return f"truncated PNG chunk {ctype!r}"
        payload = data[payload_start:payload_end]
        expected_crc = struct.unpack(">I", data[payload_end:crc_end])[0]
        actual_crc = zlib.crc32(ctype + payload) & 0xFFFFFFFF
        if actual_crc != expected_crc:
            return f"PNG CRC mismatch in chunk {ctype!r}"
        if not seen_ihdr:
            if ctype != b"IHDR" or length != 13:
                return "first PNG chunk is not valid IHDR"
            width, height, bit_depth, color_type, compression, filter_method, interlace = struct.unpack(
                ">IIBBBBB", payload
            )
            if width == 0 or height == 0:
                return f"invalid PNG dimensions {width}x{height}"
            if color_type not in _PNG_COLOR_CHANNELS or bit_depth not in _PNG_VALID_DEPTHS[color_type]:
                return f"invalid PNG color_type={color_type} bit_depth={bit_depth}"
            if compression != 0 or filter_method != 0 or interlace not in (0, 1):
                return f"invalid PNG compression={compression} filter={filter_method} interlace={interlace}"
            seen_ihdr = True
        elif ctype == b"PLTE":
            seen_plte = True
        elif ctype == b"IDAT":
            idat_parts.append(payload)
        elif ctype == b"IEND":
            if length != 0:
                return "non-empty IEND chunk"
            seen_iend = True
            pos = crc_end
            break
        pos = crc_end
    if not seen_ihdr or not seen_iend:
        return "incomplete PNG (missing IHDR or IEND)"
    if color_type == 3 and not seen_plte:
        return "indexed PNG missing PLTE chunk"
    if pos != len(data):
        return "trailing bytes after IEND"
    if not idat_parts:
        return "missing IDAT chunks"
    try:
        raw = zlib.decompress(b"".join(idat_parts))
    except zlib.error as exc:
        return f"IDAT inflate failed: {exc}"
    return _validate_png_scanlines(raw, width, height, _PNG_COLOR_CHANNELS[color_type], bit_depth, interlace)


class EmulatorRuntime:
    def __init__(self) -> None:
        self.wire_lock = threading.Lock()
        self.debug_lock = threading.Lock()
        self.proc: subprocess.Popen[bytes] | None = None
        self.elf_sha256 = sha256_file(ELF_PATH)
        if len(EXPECTED_ELF_SHA256) != 64 or not hmac.compare_digest(self.elf_sha256, EXPECTED_ELF_SHA256):
            raise RuntimeError(
                f"Trezor ELF SHA-256 {self.elf_sha256} does not match expected {EXPECTED_ELF_SHA256 or 'unset'}"
            )
        self.token = self._read_token()
        self.client: TrezorClient | None = None
        self.debug: DebugLink | None = None
        self.transport: UdpTransport | None = None
        self.debug_transport: UdpTransport | None = None
        self.last_button_request_code: str | None = None
        # Trezor One: counts ButtonRequests and the last one a press answered, so a pressed screen reads as
        # in transition until the device asks again or the call returns.
        self.button_requests = 0
        self.answered_button_requests = 0
        self.tropic: subprocess.Popen[bytes] | None = None
        if MODEL_HINT == "T3W1":
            self._start_tropic_model()
        self._start_emulator()

    def _read_token(self) -> str:
        with open(TOKEN_PATH, "r", encoding="utf-8") as f:
            tok = f.read().strip()
        if not tok:
            raise RuntimeError("Empty agent token")
        return tok

    def _start_tropic_model(self) -> None:
        os.makedirs(PROFILE_DIR, exist_ok=True)
        env = os.environ.copy()
        env["PYTHONPATH"] = TROPIC_DIR
        self.tropic = subprocess.Popen(
            [
                TROPIC_PYTHON,
                "-m",
                "tvl.server.server",
                "tcp",
                "-c",
                os.path.join(TROPIC_DIR, "model-config.yml"),
                "-p",
                str(TROPIC_PORT),
                "-o",
                os.path.join(PROFILE_DIR, "tropic-model-output.yml"),
            ],
            cwd=PROFILE_DIR,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=sys.stderr,
        )
        deadline = time.monotonic() + TROPIC_WAIT_S
        while time.monotonic() < deadline:
            if self.tropic.poll() is not None:
                raise RuntimeError(f"Tropic01 model exited early with code {self.tropic.returncode}")
            try:
                with socket.create_connection(("127.0.0.1", TROPIC_PORT), timeout=1):
                    # trezorlib's own launcher waits 2 s more: the model can accept before it answers.
                    time.sleep(2)
                    return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError(f"Tropic01 model did not listen on TCP {TROPIC_PORT} within {TROPIC_WAIT_S:.0f}s")

    def _start_emulator(self) -> None:
        os.makedirs(PROFILE_DIR, exist_ok=True)
        os.makedirs(SCREEN_DIR, exist_ok=True)
        loader = dynamic_loader_path()
        env = os.environ.copy()
        env["SDL_VIDEODRIVER"] = "dummy"
        env["TREZOR_PROFILE_DIR"] = PROFILE_DIR
        env["TREZOR_UDP_PORT"] = str(UDP_PORT)
        env["TREZOR_DISABLE_ANIMATION"] = "1"
        env["TREZOR_DISABLE_FADING"] = "1"
        env["TREZOR_AUTO_LOCK_DELAY_MS"] = "0"
        env["TREZOR_DEBUG_LINK"] = "1"
        env["TROPIC_MODEL_PORT"] = str(TROPIC_PORT)
        self.proc = subprocess.Popen(
            [loader, ELF_PATH],
            env=env,
            # The legacy emulator keeps its storage (emulator.img) in its working directory.
            cwd=PROFILE_DIR,
            stdout=sys.stderr,
            stderr=sys.stderr,
        )
        deadline = time.monotonic() + 30.0
        last_err: Exception | None = None
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"Emulator exited early with code {self.proc.returncode}")
            try:
                transport = UdpTransport(f"127.0.0.1:{UDP_PORT}")
                transport.wait_until_ready(timeout=1.0)
                debug_transport = UdpTransport(f"127.0.0.1:{UDP_PORT + 1}")
                debug = DebugLink(debug_transport)
                debug.open()
                debug.model = models.by_internal_name(MODEL_HINT)
                app = AppManifest("bcc-verify")
                orig_app_cb = app._callback_button

                def _record_button_request(msg: Any) -> None:
                    code = getattr(msg, "code", None)
                    self.last_button_request_code = (
                        code.name if hasattr(code, "name") else (str(code) if code is not None else None)
                    )
                    self.button_requests += 1
                    orig_app_cb(msg)

                # TrezorClient._callback_button writes ButtonAck first, then calls app._callback_button(msg).
                app._callback_button = _record_button_request  # type: ignore[method-assign]
                client = get_client(app, transport)
                if not client.pairing.is_paired():
                    # THP devices (Safe 7) refuse calls until paired. Debug firmware offers SkipPairing,
                    # which still asks for an on-device confirmation that DebugLink gives.
                    self._while_confirming(debug, lambda: default_pairing_flow(client.pairing, request_credential=False))
                self.transport = transport
                self.client = client
                self.debug_transport = debug_transport
                self.debug = debug
                return
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                time.sleep(0.15)
        raise RuntimeError(f"Emulator did not become ready on UDP {UDP_PORT}: {last_err}")

    def _while_confirming(self, debug: DebugLink, work: Any) -> None:
        done = threading.Event()

        def _confirm() -> None:
            while not done.is_set():
                time.sleep(0.12)
                try:
                    if debug.read_layout().main_component() not in ("Homescreen", "", "no main component"):
                        debug.press_yes(wait=False)
                except Exception:  # noqa: BLE001
                    pass

        helper = threading.Thread(target=_confirm, daemon=True)
        helper.start()
        try:
            work()
        finally:
            done.set()
            helper.join(timeout=2)

    def is_running(self) -> bool:
        emulator_up = self.proc is not None and self.proc.poll() is None
        return emulator_up and (self.tropic is None or self.tropic.poll() is None)

    def _layout_dict(self, layout: Any) -> dict[str, Any]:
        raw = getattr(layout, "json_str", None)
        parsed_raw: Any = None
        if isinstance(raw, str) and raw:
            try:
                parsed_raw = json.loads(raw)
            except Exception:  # noqa: BLE001
                parsed_raw = None
        lt: Any = None
        try:
            lt = getattr(layout, "layout_type", None)
            if callable(lt):
                lt = lt()
        except Exception:  # noqa: BLE001
            lt = None
        if lt is None and self.debug is not None:
            try:
                lt = self.debug.layout_type
            except Exception:  # noqa: BLE001
                lt = None
        return {
            "layout_type": lt.name if hasattr(lt, "name") else (str(lt) if lt is not None else "Unknown"),
            "main_component": layout.main_component() if callable(getattr(layout, "main_component", None)) else "",
            "title": layout.title() if callable(getattr(layout, "title", None)) else "",
            "subtitle": layout.subtitle() if callable(getattr(layout, "subtitle", None)) else "",
            "text_content": layout.text_content() if callable(getattr(layout, "text_content", None)) else "",
            "all_components": list(layout.all_components()) if callable(getattr(layout, "all_components", None)) else [],
            "page_count": layout.page_count() if callable(getattr(layout, "page_count", None)) else 1,
            "button_request_code": self.last_button_request_code,
            "raw": parsed_raw,
        }

    def _legacy_framebuffer(self) -> bytes:
        assert self.debug is not None
        frame = self.debug.state().layout
        if frame is None or len(frame) != 128 * 64 // 8:
            raise RuntimeError(f"Trezor One DebugLink returned a {0 if frame is None else len(frame)}-byte framebuffer, expected 1024")
        return bytes(frame)

    def _legacy_prompt_pending(self) -> bool:
        # A wire call whose ButtonRequest no press has answered: the firmware is in its button wait, the only
        # place it accepts a DebugLinkDecision. Anywhere else the main reader has no entry for DebugLinkDecision
        # (wire_no_fsm) and answers "Unknown message" on the wire, not on DebugLink.
        return self.wire_lock.locked() and self.button_requests > self.answered_button_requests

    def _legacy_layout(self) -> dict[str, Any]:
        # The legacy firmware has no layout tokens. A wire call with an unanswered ButtonRequest is a prompt;
        # one whose request a press answered is in transition; anything else is the home screen.
        frame = self._legacy_framebuffer()
        in_call = self.wire_lock.locked()
        if self._legacy_prompt_pending():
            main = "LegacyPrompt"
        elif in_call and self.last_button_request_code is not None:
            main = ""
        else:
            main = "Homescreen"
        return {
            "layout_type": "Legacy",
            "main_component": main,
            "title": "",
            "subtitle": "",
            "text_content": "",
            "all_components": [main] if main else [],
            "page_count": 1,
            "button_request_code": self.last_button_request_code if main == "LegacyPrompt" else None,
            "frame": f"{self.button_requests}:{hashlib.sha256(frame).hexdigest()[:16]}",
            "raw": None,
        }

    def read_screen(self) -> dict[str, Any]:
        assert self.debug is not None
        with self.debug_lock:
            if LEGACY:
                return self._legacy_layout()
            layout = self.debug.read_layout()
            return self._layout_dict(layout)

    def _legacy_press(self, button: str) -> dict[str, Any]:
        assert self.debug is not None
        if button not in ("yes", "no"):
            raise ValueError(f"Trezor One has only yes and no, not {button}")
        if not self._legacy_prompt_pending():
            return self._legacy_layout()
        before_br = self.button_requests
        before_frame = self._legacy_framebuffer()
        for _attempt in range(LEGACY_PRESS_ATTEMPTS):
            if button == "yes":
                self.debug.press_yes(wait=False)
            else:
                self.debug.press_no(wait=False)
            # Pause longer than legacy protectButton's 5 ms waitAndProcessUSBRequests(5) window before the first
            # DebugLinkGetState (including an early return via _legacy_layout) so GetState cannot overwrite the
            # decision in the shared msg_tiny buffer.
            time.sleep(LEGACY_PRESS_POLL_S)
            deadline = time.monotonic() + LEGACY_PRESS_SETTLE_S
            while True:
                if not self.wire_lock.locked() or self.button_requests > before_br:
                    self.answered_button_requests = max(self.answered_button_requests, before_br)
                    return self._legacy_layout()
                if self._legacy_framebuffer() != before_frame:
                    self.answered_button_requests = max(self.answered_button_requests, before_br)
                    return self._legacy_layout()
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                time.sleep(min(LEGACY_PRESS_POLL_S, remaining))
        # Do not advance answered_button_requests when every attempt left the exact same prompt and framebuffer
        # untouched, so the driver sees an unchanged LegacyPrompt instead of a permanent empty transition.
        return self._legacy_layout()

    def press(self, button: str, wait_change: bool = False) -> dict[str, Any]:
        assert self.debug is not None
        with self.debug_lock:
            if LEGACY:
                return self._legacy_press(button)
            if button == "yes":
                cur_comps = set(self.debug.read_layout().all_components())
                # Clear before sending yes so the next rendered layout cannot inherit a stale warning code
                # (e.g. UnknownDerivationPath) if DebugLink updates before the wire thread delivers the next ButtonRequest.
                self.last_button_request_code = None
                if MODEL_HINT == "T3T1" and "VerticalMenu" in cur_comps:
                    self.debug.click(self.debug.screen_buttons.vertical_menu_items()[1], wait=wait_change)
                else:
                    self.debug.press_yes(wait=wait_change)
            elif button == "no":
                self.debug.press_no(wait=wait_change)
            elif button == "info":
                if MODEL_HINT == "T3T1":
                    self.debug.click(self.debug.screen_buttons.menu(), wait=wait_change)
                else:
                    self.debug.press_info(wait=wait_change)
            elif button == "next":
                if CAESAR:
                    self.debug.press_right(wait=wait_change)
                else:
                    self.debug.swipe_up(wait=wait_change)
            elif button == "back":
                if CAESAR:
                    self.debug.press_left(wait=wait_change)
                else:
                    self.debug.swipe_down(wait=wait_change)
            elif button == "middle":
                self.debug.press_middle(wait=wait_change)
            else:
                raise ValueError(f"Unknown button: {button}")
            layout = self.debug.read_layout()
            return self._layout_dict(layout)

    def screenshot(self) -> bytes:
        assert self.debug is not None
        with self.debug_lock:
            if LEGACY:
                return legacy_png(self._legacy_framebuffer())
            shot_dir = os.path.join(SCREEN_DIR, f"shot-{time.time_ns()}")
            os.makedirs(shot_dir, exist_ok=True)
            try:
                self.debug.start_recording(shot_dir)
                self.debug.stop_recording()
                deadline = time.monotonic() + SCREENSHOT_TIMEOUT_S
                last_err = "no PNG file written"
                while True:
                    pngs = sorted(glob.glob(os.path.join(shot_dir, "*.png")))
                    if pngs:
                        try:
                            with open(pngs[-1], "rb") as f:
                                data = f.read()
                            err = validate_png(data)
                            if err is None:
                                return data
                            last_err = err
                        except OSError as exc:
                            last_err = str(exc)
                    else:
                        last_err = "no PNG file written"
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise RuntimeError(
                            f"DebugLink screenshot did not produce a decodable PNG within {SCREENSHOT_TIMEOUT_S:.1f}s ({last_err})"
                        )
                    time.sleep(min(0.02, remaining))
            finally:
                shutil.rmtree(shot_dir, ignore_errors=True)

    def features(self) -> dict[str, Any]:
        assert self.client is not None
        with self.wire_lock:
            self.client.refresh_features()
            f = self.client.features
            return {
                "vendor": f.vendor,
                "major_version": f.major_version,
                "minor_version": f.minor_version,
                "patch_version": f.patch_version,
                "device_id": f.device_id,
                "label": f.label,
                "initialized": f.initialized,
                "pin_protection": f.pin_protection,
                "passphrase_protection": f.passphrase_protection,
                "model": f.model,
                "internal_model": internal_model_of(f),
                "fw_vendor": f.fw_vendor,
                "unlocked": f.unlocked,
                "session_id": f.session_id.hex() if f.session_id else None,
                "capabilities": [
                    cap.name if cap.name.startswith("Capability_") else f"Capability_{cap.name}"
                    for cap in (f.capabilities or [])
                ],
            }

    def _drain_wire(self) -> int:
        # Reads protocol-v1 replies nobody asked for until the wire stays quiet for half a second.
        drained = 0
        for _ in range(FIRST_FEATURES_DRAIN_MAX):
            try:
                protocol_v1.read(self.transport, timeout=0.5, _ignore_bad_magic=True)
            except Timeout:
                break
            drained += 1
        return drained

    def _first_features(self) -> None:
        # One stray reply left on the wire must not fail the start: on a protocol-v1 device a Failure answering
        # nothing we sent is drained with whatever followed it, and the handshake is asked again. THP channels
        # carry their own sequencing, so they are not drained.
        assert self.client is not None
        for attempt in range(1, FIRST_FEATURES_ATTEMPTS + 1):
            try:
                self.client.refresh_features()
                return
            except UnexpectedMessageError as exc:
                actual = exc.actual
                stray = isinstance(actual, messages.Failure) and actual.code == messages.FailureType.UnexpectedMessage
                if not stray or not isinstance(self.client, TrezorClientV1) or attempt == FIRST_FEATURES_ATTEMPTS:
                    raise
                drained = self._drain_wire()
                print(
                    f"agent: first Features got {actual}; drained {drained} more wire message(s), asking again",
                    file=sys.stderr,
                    flush=True,
                )

    def load_seed(self, mnemonic: str, label: str = "Verify Trezor") -> dict[str, Any]:
        assert self.client is not None
        assert self.debug is not None
        with self.wire_lock:
            done = threading.Event()

            def _confirm_setup() -> None:
                while not done.is_set():
                    time.sleep(0.12)
                    with self.debug_lock:
                        try:
                            if LEGACY:
                                # Trezor One's idle screen reads as "no main component", so the core test below
                                # would press on it. Press only while a ButtonRequest waits.
                                if self._legacy_prompt_pending():
                                    self.debug.press_yes(wait=False)
                                    self.answered_button_requests = self.button_requests
                                continue
                            layout = self.debug.read_layout()
                            mc = layout.main_component()
                            if mc == "Homescreen":
                                continue
                            comps = set(layout.all_components())
                            if "SwipeContent" in comps and "PromptScreen" not in comps:
                                self.debug.swipe_up(wait=False)
                            else:
                                self.debug.press_yes(wait=False)
                        except Exception:  # noqa: BLE001
                            pass

            # The handshake needs no press, so the confirming thread starts only after it has answered.
            self._first_features()
            helper = threading.Thread(target=_confirm_setup, daemon=True)
            helper.start()
            try:
                session = self.client.get_session(passphrase=None)
                if self.client.features.initialized:
                    device.wipe(session)
                    self.client.refresh_features()
                    session = self.client.get_session(passphrase=None)
                debuglink.load_device(
                    session,
                    mnemonic=mnemonic,
                    pin="",
                    passphrase_protection=False,
                    label=label,
                )
            finally:
                done.set()
                helper.join(timeout=2)
            self.client.refresh_features()
            f = self.client.features
            return {
                "ok": True,
                "label": f.label,
                "initialized": f.initialized,
                "model": f.model,
                "internal_model": internal_model_of(f),
            }

    def public_key(
        self,
        path_str: str,
        coin_name: str = "Bitcoin",
        script_type: str | None = None,
        show_display: bool = False,
        ignore_xpub_magic: bool = False,
    ) -> dict[str, Any]:
        assert self.client is not None
        st = SCRIPT_TYPES[script_type] if script_type else messages.InputScriptType.SPENDADDRESS
        address_n = parse_path(path_str)
        with self.wire_lock:
            self.last_button_request_code = None
            try:
                session = self.client.get_session()
                res = btc.get_public_node(
                    session,
                    n=address_n,
                    coin_name=coin_name,
                    script_type=st,
                    show_display=show_display,
                    ignore_xpub_magic=ignore_xpub_magic,
                )
            finally:
                self.last_button_request_code = None
            return {
                "xpub": res.xpub,
                "root_fingerprint": f"{res.root_fingerprint:08x}" if res.root_fingerprint is not None else None,
                "descriptor": res.descriptor,
                "node": {
                    "depth": res.node.depth,
                    "fingerprint": res.node.fingerprint,
                    "child_num": res.node.child_num,
                    "chain_code": res.node.chain_code.hex(),
                    "public_key": res.node.public_key.hex(),
                },
            }

    def sign_message(
        self,
        path_str: str,
        message: str,
        coin_name: str = "Bitcoin",
        script_type: str = "SPENDWITNESS",
        no_script_type: bool = False,
    ) -> dict[str, Any]:
        assert self.client is not None
        st = SCRIPT_TYPES[script_type]
        address_n = parse_path(path_str)
        with self.wire_lock:
            self.last_button_request_code = None
            try:
                session = self.client.get_session()
                res = btc.sign_message(
                    session,
                    coin_name=coin_name,
                    n=address_n,
                    message=message,
                    script_type=st,
                    no_script_type=no_script_type,
                )
            finally:
                self.last_button_request_code = None
            return {
                "address": res.address,
                "signature": base64.b64encode(res.signature).decode("ascii"),
                "signature_hex": res.signature.hex(),
            }

    def _is_bolt_quit_dialog(self, before: dict[str, Any], after: dict[str, Any]) -> bool:
        if before.get("layout_type") != "Bolt" or after.get("layout_type") != "Bolt":
            return False
        if after.get("main_component") != "IconDialog":
            return False
        comps = set(after.get("all_components") or [])
        blocked = {"Lockscreen", "PinKeyboard", "PassphraseKeyboard"}
        if comps & blocked:
            return False
        required = {"IconDialog", "FixedHeightBar", "Split", "Button"}
        allowed = required | {"BlendedImage", "Paragraphs"}
        if not required.issubset(comps) or not comps.issubset(allowed):
            return False
        if after.get("page_count") != 1:
            return False
        return after.get("button_request_code") == before.get("button_request_code")

    def _layout_fingerprint(self, layout: dict[str, Any]) -> tuple[Any, ...]:
        return (
            layout.get("layout_type"),
            layout.get("main_component"),
            layout.get("title"),
            layout.get("subtitle"),
            layout.get("text_content"),
            tuple(layout.get("all_components") or []),
            layout.get("page_count"),
        )

    def _wait_layout_change(self, before_fp: tuple[Any, ...], timeout_s: float = 3.0) -> dict[str, Any]:
        assert self.debug is not None
        deadline = time.monotonic() + timeout_s
        last = self._layout_dict(self.debug.read_layout())
        while time.monotonic() < deadline:
            if self._layout_fingerprint(last) != before_fp and last.get("main_component") not in ("", "no main component"):
                return last
            time.sleep(0.05)
            last = self._layout_dict(self.debug.read_layout())
        return last

    def cancel(self) -> dict[str, Any]:
        assert self.debug is not None
        if LEGACY:
            with self.debug_lock:
                if self._legacy_prompt_pending():
                    self._legacy_press("no")
            deadline = time.monotonic() + 3.0
            after = self.read_screen()
            while after["main_component"] != "Homescreen" and time.monotonic() < deadline:
                time.sleep(0.05)
                after = self.read_screen()
            return {"ok": after["main_component"] == "Homescreen", "screen": after}
        with self.debug_lock:
            before = self._layout_dict(self.debug.read_layout())
            if before.get("main_component") == "Homescreen":
                wait_deadline = time.monotonic() + 0.5
                while self.wire_lock.locked() and time.monotonic() < wait_deadline:
                    time.sleep(0.05)
                    before = self._layout_dict(self.debug.read_layout())
                    if before.get("main_component") != "Homescreen":
                        break
                if before.get("main_component") == "Homescreen":
                    return {"ok": not self.wire_lock.locked(), "screen": before}
            before_fp = self._layout_fingerprint(before)
            self.debug.press_no(wait=False)
            after = self._wait_layout_change(before_fp, timeout_s=3.0)
            if MODEL_HINT == "T2T1" and self._is_bolt_quit_dialog(before, after):
                quit_fp = self._layout_fingerprint(after)
                self.debug.press_yes(wait=False)
                after = self._wait_layout_change(quit_fp, timeout_s=3.0)
            cleared = after.get("main_component") == "Homescreen"
            return {"ok": cleared, "screen": after}

    def shutdown(self) -> None:
        for proc in (self.proc, self.tropic):
            if proc is not None and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()


def make_handler(rt: EmulatorRuntime) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            pass

        def _send_json(self, code: int, payload: Any) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _send_bytes(self, code: int, content_type: str, data: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization", "")
            prefix = "Bearer "
            if not auth.startswith(prefix):
                self._send_json(401, {"error": "Unauthorized"})
                return False
            provided = auth[len(prefix) :]
            if not hmac.compare_digest(provided, rt.token):
                self._send_json(401, {"error": "Unauthorized"})
                return False
            return True

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            data = json.loads(raw.decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("JSON body must be an object")
            return data

        def _handle_error(self, exc: Exception) -> None:
            if isinstance(exc, Cancelled):
                self._send_json(409, {"error": str(exc), "code": "Failure_ActionCancelled"})
            elif isinstance(exc, TrezorFailure):
                code_name = exc.code.name if hasattr(exc.code, "name") else str(exc.code)
                self._send_json(400, {"error": exc.message or str(exc), "code": code_name})
            elif isinstance(exc, (ValueError, KeyError)):
                self._send_json(400, {"error": str(exc)})
            else:
                self._send_json(500, {"error": str(exc)})

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                try:
                    screen = rt.read_screen() if rt.is_running() else None
                    self._send_json(
                        200 if rt.is_running() else 503,
                        {
                            "ok": rt.is_running(),
                            "model": MODEL_HINT,
                            "elf_sha256": rt.elf_sha256,
                            "screen": screen,
                        },
                    )
                except Exception as exc:  # noqa: BLE001
                    self._send_json(503, {"ok": False, "error": str(exc)})
                return

            if not self._check_auth():
                return
            try:
                if path == "/features":
                    self._send_json(200, rt.features())
                elif path == "/screen":
                    self._send_json(200, rt.read_screen())
                elif path == "/screenshot":
                    self._send_bytes(200, "image/png", rt.screenshot())
                else:
                    self._send_json(404, {"error": f"Unknown endpoint {path}"})
            except Exception as exc:  # noqa: BLE001
                self._handle_error(exc)

        def do_POST(self) -> None:
            if not self._check_auth():
                return
            path = self.path.split("?", 1)[0]
            try:
                body = self._read_json()
                if path == "/load":
                    mnemonic = str(body["mnemonic"])
                    label = str(body.get("label", "Verify Trezor"))
                    self._send_json(200, rt.load_seed(mnemonic, label))
                elif path == "/public-key":
                    self._send_json(
                        200,
                        rt.public_key(
                            path_str=str(body["path"]),
                            coin_name=str(body.get("coin_name", "Bitcoin")),
                            script_type=body.get("script_type"),
                            show_display=bool(body.get("show_display", False)),
                            ignore_xpub_magic=bool(body.get("ignore_xpub_magic", False)),
                        ),
                    )
                elif path == "/sign-message":
                    self._send_json(
                        200,
                        rt.sign_message(
                            path_str=str(body["path"]),
                            message=str(body["message"]),
                            coin_name=str(body.get("coin_name", "Bitcoin")),
                            script_type=str(body.get("script_type", "SPENDWITNESS")),
                            no_script_type=bool(body.get("no_script_type", False)),
                        ),
                    )
                elif path == "/press":
                    button = str(body["button"])
                    wait_change = bool(body.get("wait", False))
                    self._send_json(200, rt.press(button, wait_change))
                elif path == "/cancel":
                    self._send_json(200, rt.cancel())
                else:
                    self._send_json(404, {"error": f"Unknown endpoint {path}"})
            except Exception as exc:  # noqa: BLE001
                self._handle_error(exc)

    return Handler


def main() -> None:
    rt = EmulatorRuntime()
    server = ThreadingHTTPServer(("0.0.0.0", AGENT_PORT), make_handler(rt))

    def _stop(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    try:
        server.serve_forever()
    finally:
        rt.shutdown()


if __name__ == "__main__":
    main()
