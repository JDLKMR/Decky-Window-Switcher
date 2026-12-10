import asyncio
import json
import os
import struct
import threading
import time
from typing import Callable, Dict, List, Optional

# The decky plugin module is located at decky-loader/plugin
# For easy intellisense checkout the decky-loader code repo
# and add the `decky-loader/plugin/imports` path to `python.analysis.extraPaths` in `.vscode/settings.json`
import decky
import hid

VALVE_VENDOR_ID = 0x28DE

# Steam Deck built-in controller.
DECK_PRODUCT_ID = 0x1205

# Steam Controller (2026), codename "Triton": 0x1302 wired, 0x1303 Bluetooth,
# 0x1304 wireless puck. 0x1305 is also listed by other open-source decoders, so
# it is accepted too. The puck exposes one vendor-defined HID interface per
# paired controller slot.
TRITON_PRODUCT_IDS = (0x1302, 0x1303, 0x1304, 0x1305)

# Triton input report IDs that carry the full controller state (USB, BLE, puck).
# Other report IDs (battery, connection status, ...) are ignored.
TRITON_STATE_REPORT_IDS = (0x42, 0x45, 0x47)

# Triton state reports are: [report id][1 byte][u32 little-endian buttons]...
# so the button bitfield starts at byte 2 of what hidapi hands us.
TRITON_BUTTONS_OFFSET = 2

# Triton button bits. L4/R4 are the upper back buttons and L5/R5 the lower ones,
# i.e. the same physical positions as on the Steam Deck.
TRITON_BIT_R4 = 1 << 7
TRITON_BIT_R5 = 1 << 8
TRITON_BIT_L4 = 1 << 17
TRITON_BIT_L5 = 1 << 18
TRITON_BIT_A = 1 << 0
TRITON_BIT_QAM = 1 << 4
TRITON_BIT_STEAM = 1 << 16
TRITON_BIT_L3 = 1 << 15
TRITON_BIT_B = 1 << 1
TRITON_BIT_R3 = 1 << 5

# Holding Steam/QAM + B force quits the game, so only a shorter tap counts.
B_TAP_SECONDS = 0.5

# Left stick X/Y (two int16) in each controller's state report.
TRITON_LEFT_STICK_OFFSET = 10
DECK_LEFT_STICK_OFFSET = 48

# How far the stick must move sideways to count, and how close to centre it
# must return before it can count again (full deflection is 32767).
STICK_PRESS = 20000
STICK_RELEASE = 12000

VENDOR_USAGE_PAGE_MIN = 0xFF00

# SYS_* are virtual buttons: an input used while Steam or QAM is held.
BUTTONS = (
    "L4", "L5", "R4", "R5",
    "SYS_A", "SYS_B", "SYS_L4", "SYS_L5", "SYS_R4", "SYS_R5", "SYS_L3", "SYS_R3",
    "SYS_LS_LEFT", "SYS_LS_RIGHT",
)

SCAN_INTERVAL_SECONDS = 2.0
READ_TIMEOUT_MS = 250
READ_SIZE = 256

SETTINGS_FILE_NAME = "settings.json"


def _empty_state() -> Dict[str, bool]:
    return {button: False for button in BUTTONS}


def decode_deck(data: bytes) -> Optional[Dict[str, bool]]:
    """Decode a Steam Deck controller report."""
    if len(data) < DECK_LEFT_STICK_OFFSET + 4:
        return None

    # See https://github.com/libsdl-org/SDL/blob/089dc86bcfebe6737965fcb4db9c36bcb2fbc7da/src/joystick/hidapi/steam/controller_structs.h#L432
    # for reference
    #
    # 4 bytes header
    # 4 bytes unPacketNum
    # 4 bytes ulButtons (contains L5 and R5 on bit 15 and 16 respectively)
    # 4 bytes ulUpperButtons (L4 and R4 on bit 9 and 10 respectively)
    ul_buttons = struct.unpack_from("<I", data, 8)[0]
    ul_upper_buttons = struct.unpack_from("<I", data, 12)[0]

    return {
        "L4": bool(ul_upper_buttons & (1 << 9)),
        "L5": bool(ul_buttons & (1 << 15)),
        "R4": bool(ul_upper_buttons & (1 << 10)),
        "R5": bool(ul_buttons & (1 << 16)),
        "A": bool(ul_buttons & (1 << 7)),
        "L3": bool(ul_buttons & (1 << 22)),
        "B": bool(ul_buttons & (1 << 5)),
        "R3": bool(ul_buttons & (1 << 26)),
        "LX": struct.unpack_from("<h", data, DECK_LEFT_STICK_OFFSET)[0],
        "LY": struct.unpack_from("<h", data, DECK_LEFT_STICK_OFFSET + 2)[0],
        # Steam is bit 13 of ulButtons, QAM is bit 18 of ulUpperButtons
        "MOD": bool(ul_buttons & (1 << 13)) or bool(ul_upper_buttons & (1 << 18)),
    }


def decode_triton(data: bytes) -> Optional[Dict[str, bool]]:
    """Decode a Steam Controller (2026) state report."""
    if len(data) < TRITON_LEFT_STICK_OFFSET + 4:
        return None
    if data[0] not in TRITON_STATE_REPORT_IDS:
        return None

    buttons = struct.unpack_from("<I", data, TRITON_BUTTONS_OFFSET)[0]
    return {
        "L4": bool(buttons & TRITON_BIT_L4),
        "L5": bool(buttons & TRITON_BIT_L5),
        "R4": bool(buttons & TRITON_BIT_R4),
        "R5": bool(buttons & TRITON_BIT_R5),
        "A": bool(buttons & TRITON_BIT_A),
        "L3": bool(buttons & TRITON_BIT_L3),
        "B": bool(buttons & TRITON_BIT_B),
        "R3": bool(buttons & TRITON_BIT_R3),
        "LX": struct.unpack_from("<h", data, TRITON_LEFT_STICK_OFFSET)[0],
        "LY": struct.unpack_from("<h", data, TRITON_LEFT_STICK_OFFSET + 2)[0],
        "MOD": bool(buttons & (TRITON_BIT_STEAM | TRITON_BIT_QAM)),
    }


class SystemCombo:
    """Turns raw state into the virtual SYS_* buttons.

    Steam/QAM has to be down when the other input is first used. A button used
    that way stays claimed until released, so it never also counts as a plain
    L4/L5 press, even if Steam/QAM is let go first.
    """

    def __init__(self):
        self.was_down = dict.fromkeys(("A", "B", "L3", "R3", "L4", "L5", "R4", "R5"), False)
        self.b_pressed_at = 0.0
        self.claimed = set()
        self.stick_centred = False
        self.stick_side: Optional[str] = None

    def apply(self, state: dict, now: Optional[float] = None) -> Dict[str, bool]:
        now = time.monotonic() if now is None else now
        mod = state.pop("MOD")
        down = {button: state.pop(button) for button in ("A", "B", "L3", "R3")}
        down.update({button: state[button] for button in ("L4", "L5", "R4", "R5")})

        # SYS_B is a one-report pulse, sent when a short tap is released.
        b_tapped = (
            not down["B"]
            and "B" in self.claimed
            and now - self.b_pressed_at < B_TAP_SECONDS
        )
        if down["B"] and not self.was_down["B"]:
            self.b_pressed_at = now

        for button, is_down in down.items():
            if not is_down:
                self.claimed.discard(button)
            elif mod and not self.was_down[button]:
                self.claimed.add(button)
            self.was_down[button] = is_down
            state[f"SYS_{button}"] = mod and button in self.claimed

        state["SYS_B"] = b_tapped

        for button in ("L4", "L5", "R4", "R5"):
            if button in self.claimed:
                state[button] = False

        x, y = state.pop("LX"), state.pop("LY")
        if abs(x) < STICK_RELEASE:
            self.stick_centred = True
            self.stick_side = None
        elif abs(x) >= STICK_PRESS and self.stick_centred:
            self.stick_centred = False
            # Mostly vertical movement is SteamOS's brightness shortcut.
            if mod and abs(x) > abs(y):
                self.stick_side = "LEFT" if x < 0 else "RIGHT"
        if not mod:
            self.stick_side = None
        state["SYS_LS_LEFT"] = self.stick_side == "LEFT"
        state["SYS_LS_RIGHT"] = self.stick_side == "RIGHT"
        return state


class Candidate:
    """A HID interface that we know how to read."""

    def __init__(self, path: bytes, label: str, decode: Callable[[bytes], Optional[Dict[str, bool]]]):
        self.path = path
        self.label = label
        self.decode = decode


def find_candidates(unknown_logged: set) -> Dict[bytes, Candidate]:
    candidates: Dict[bytes, Candidate] = {}
    seen_paths = set()

    for d in hid.enumerate(VALVE_VENDOR_ID):
        path = d["path"]
        product_id = d["product_id"]
        seen_paths.add(path)

        if product_id == DECK_PRODUCT_ID:
            # The mouse and keyboard devices have the same VID/PID, but we're not
            # interested in them. Serial number == "" is used as a heuristic to
            # find the controller hidraw device since the mouse and keyboard
            # devices have it set.
            if d["serial_number"] == "":
                candidates[path] = Candidate(path, "Steam Deck", decode_deck)
        elif product_id in TRITON_PRODUCT_IDS:
            # Only the vendor-defined interface(s) stream controller state. The
            # puck also exposes keyboard/mouse interfaces ("lizard mode") that
            # we must not read. A usage page of 0 means hidapi couldn't tell.
            usage_page = d["usage_page"]
            if usage_page == 0 or usage_page >= VENDOR_USAGE_PAGE_MIN:
                if product_id == 0x1302:
                    label = "Steam Controller (USB)"
                elif product_id == 0x1303:
                    label = "Steam Controller (Bluetooth)"
                else:
                    label = "Steam Controller (puck)"
                candidates[path] = Candidate(path, label, decode_triton)
        elif path not in unknown_logged:
            unknown_logged.add(path)
            decky.logger.info(
                f"Ignoring Valve HID device pid={product_id:#06x} "
                f"usage_page={d['usage_page']:#06x} interface={d['interface_number']}"
            )

    return candidates


class Reader(threading.Thread):
    """Reads reports from one HID interface and reports its button state."""

    def __init__(self, watcher: "InputWatcher", candidate: Candidate):
        super().__init__(daemon=True, name=f"window-switcher-{candidate.label}")
        self.watcher = watcher
        self.candidate = candidate
        self.streaming = False
        self.error: Optional[str] = None

    def run(self):
        path = self.candidate.path
        try:
            with hid.Device(path=path) as dev:
                decky.logger.info(f"Listening for input on {path!r} ({self.candidate.label})")
                logged_first_report = False
                combo = SystemCombo()

                while not self.watcher.stop_event.is_set():
                    # Use a timeout so that we notice when we are asked to stop
                    # and don't block forever on interfaces that never stream
                    # (e.g. unpaired puck slots).
                    data = dev.read(READ_SIZE, READ_TIMEOUT_MS)
                    if not data:
                        continue

                    state = self.candidate.decode(data)
                    if state is None:
                        continue

                    if not logged_first_report:
                        logged_first_report = True
                        decky.logger.info(
                            f"First state report from {self.candidate.label}: {data[:16].hex()}"
                        )
                    self.streaming = True
                    self.watcher.update(path, combo.apply(state))
        except Exception as e:  # noqa: BLE001 - device errors are expected on unplug
            self.error = str(e) or e.__class__.__name__
        finally:
            self.watcher.update(path, None)


class InputWatcher:
    """Watches all supported controllers and emits the combined back-button state."""

    def __init__(self, loop: asyncio.AbstractEventLoop):
        self.loop = loop
        self.stop_event = threading.Event()
        self.lock = threading.Lock()
        self.states: Dict[bytes, Dict[str, bool]] = {}
        self.last_emitted = _empty_state()
        self.readers: Dict[bytes, Reader] = {}
        self.reported_errors: set = set()
        self.unknown_logged: set = set()
        self.thread: Optional[threading.Thread] = None

    def start(self):
        self.thread = threading.Thread(
            target=self._manage, daemon=True, name="window-switcher-manager"
        )
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=2)
        for reader in list(self.readers.values()):
            reader.join(timeout=2)

    def describe_devices(self) -> List[Dict[str, object]]:
        return [
            {"name": reader.candidate.label, "streaming": reader.streaming}
            for reader in self.readers.values()
            if reader.is_alive()
        ]

    def resync(self):
        """Re-send the current state, e.g. after the frontend reloaded."""
        with self.lock:
            self._emit(dict(self.last_emitted))

    def update(self, path: bytes, state: Optional[Dict[str, bool]]):
        with self.lock:
            if state is None:
                self.states.pop(path, None)
            else:
                self.states[path] = state

            combined = {
                button: any(s[button] for s in self.states.values())
                for button in BUTTONS
            }
            if combined == self.last_emitted:
                return

            self.last_emitted = combined
            self._emit(dict(combined))

    def _emit(self, payload: Dict[str, bool]):
        # Called with the lock held so that events are scheduled in order.
        try:
            asyncio.run_coroutine_threadsafe(
                decky.emit("button_state_changed", payload), self.loop
            )
        except Exception:  # noqa: BLE001
            decky.logger.exception("Failed to emit button state")

    def _manage(self):
        while not self.stop_event.is_set():
            try:
                self._scan()
            except Exception:  # noqa: BLE001
                decky.logger.exception("Failed to scan for controllers")
            self.stop_event.wait(SCAN_INTERVAL_SECONDS)

    def _scan(self):
        # Drop readers that have ended (device unplugged, turned off, ...).
        for path, reader in list(self.readers.items()):
            if reader.is_alive():
                continue
            if reader.error and path not in self.reported_errors:
                self.reported_errors.add(path)
                decky.logger.warning(
                    f"Stopped reading {reader.candidate.label} at {path!r}: {reader.error}"
                )
            del self.readers[path]

        candidates = find_candidates(self.unknown_logged)

        # Allow logging an error again if a device disappears and comes back.
        self.reported_errors &= set(candidates.keys())

        for path, candidate in candidates.items():
            if path in self.readers:
                continue
            reader = Reader(self, candidate)
            self.readers[path] = reader
            reader.start()


class Plugin:
    watcher: Optional[InputWatcher] = None

    # Asyncio-compatible long-running code, executed in a task when the plugin is loaded
    async def _main(self):
        self.loop = asyncio.get_event_loop()
        decky.logger.info("Loaded Window Switcher")

    async def start_input_watcher(self):
        if self.watcher is None:
            self.watcher = InputWatcher(self.loop)
            self.watcher.start()
        else:
            # The frontend was (re)loaded while we were already running.
            self.watcher.resync()

    async def get_input_devices(self) -> List[Dict[str, object]]:
        if self.watcher is None:
            return []
        return self.watcher.describe_devices()

    async def get_settings(self) -> Dict[str, object]:
        path = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, SETTINGS_FILE_NAME)
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except FileNotFoundError:
            return {}
        except Exception:  # noqa: BLE001
            decky.logger.exception("Failed to read settings")
            return {}

    async def save_settings(self, settings: Dict[str, object]) -> bool:
        os.makedirs(decky.DECKY_PLUGIN_SETTINGS_DIR, exist_ok=True)
        path = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, SETTINGS_FILE_NAME)
        tmp_path = path + ".tmp"
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(settings, f, indent=2)
            os.replace(tmp_path, path)
            return True
        except Exception:  # noqa: BLE001
            decky.logger.exception("Failed to save settings")
            return False

    # Function called first during the unload process, utilize this to handle your plugin being stopped, but not
    # completely removed
    async def _unload(self):
        decky.logger.info("Unloaded Window Switcher")
        if self.watcher is not None:
            watcher = self.watcher
            self.watcher = None
            await self.loop.run_in_executor(None, watcher.stop)

    # Function called after `_unload` during uninstall, utilize this to clean up processes and other remnants of your
    # plugin that may remain on the system
    async def _uninstall(self):
        decky.logger.info("Uninstalled Window Switcher")

    # Migrations that should be performed before entering `_main()`.
    async def _migration(self):
        pass
