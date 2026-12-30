#!/usr/bin/env python3

"""Write the state of home lab services as JSON for the Lab Status strip.

A browser cannot ask systemd anything, so ``systemd/lab-status.timer`` runs
this on the server once a minute. Services come from ``lab_status`` in
``meta.yml``: local systemd units, or a dump1090 on another machine. Reading
service state needs no special privileges.

Usage: python3 lab_status.py OUTPUT_FILE
"""

import http.client
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

from generate import load_metadata

SYSTEMCTL_TIMEOUT_SECONDS = 10
HTTP_TIMEOUT_SECONDS = 8
MAX_RESPONSE_BYTES = 2_000_000
# dump1090 rewrites aircraft.json about once a second while it is running.
DUMP1090_MAX_AGE_SECONDS = 60
UNIT_PROPERTIES = "LoadState,ActiveState,SubState,UnitFileState"


def classify_unit(properties: dict[str, str]) -> dict[str, str]:
    """Convert systemd unit properties into a dot color and a short label.

    Args:
        properties: Values of ``UNIT_PROPERTIES`` for one unit.

    Returns:
        A mapping with ``status`` (green, yellow, red or grey) and ``detail``.
    """
    load_state = properties.get("LoadState", "")
    active_state = properties.get("ActiveState", "")
    sub_state = properties.get("SubState", "")

    if load_state != "loaded":
        return {"status": "grey", "detail": load_state or "unknown"}
    if active_state == "active":
        return {"status": "green", "detail": sub_state or "active"}
    if active_state == "failed":
        return {"status": "red", "detail": "failed"}
    if active_state == "inactive":
        # Stopped and not enabled at boot means it is off on purpose.
        if properties.get("UnitFileState") == "disabled":
            return {"status": "grey", "detail": "disabled"}
        return {"status": "red", "detail": "stopped"}
    if sub_state.startswith("auto-restart"):
        return {"status": "yellow", "detail": "restarting"}
    # activating, deactivating, reloading, refreshing, maintenance
    return {"status": "yellow", "detail": active_state or "unknown"}


def read_units(units: list[str]) -> dict[str, dict[str, str]]:
    """Return the classified state of each systemd unit.

    Args:
        units: Validated unit names such as ``caddy.service``.

    Returns:
        A mapping of unit name to its ``classify_unit`` result.

    Raises:
        RuntimeError: If systemctl reports a different number of units.
        OSError: If systemctl cannot be run.
        subprocess.SubprocessError: If systemctl fails or times out.
    """
    if not units:
        return {}
    result = subprocess.run(
        ["systemctl", "show", f"--property={UNIT_PROPERTIES}", "--", *units],
        capture_output=True,
        check=True,
        text=True,
        timeout=SYSTEMCTL_TIMEOUT_SECONDS,
    )
    # One block of KEY=value lines per unit, in the order requested.
    blocks = result.stdout.strip().split("\n\n")
    if len(blocks) != len(units):
        raise RuntimeError("Unexpected systemctl output")

    states = {}
    for unit, block in zip(units, blocks):
        pairs = (line.partition("=") for line in block.splitlines())
        states[unit] = classify_unit({key: value for key, _, value in pairs})
    return states


def classify_aircraft(payload: dict, now_seconds: float) -> dict[str, str]:
    """Convert dump1090's ``aircraft.json`` into a dot color and a short label.

    The web server keeps serving the last file after dump1090 dies, so the
    age of the file's own timestamp is what shows whether it is running.

    Args:
        payload: Decoded ``aircraft.json``.
        now_seconds: Current time in seconds since the epoch.

    Returns:
        A mapping with ``status`` and ``detail``, as in ``classify_unit``.
    """
    if now_seconds - float(payload["now"]) > DUMP1090_MAX_AGE_SECONDS:
        return {"status": "red", "detail": "stalled"}
    aircraft_count = len(payload["aircraft"])
    if aircraft_count == 0:
        # Running but hearing nothing: possibly the antenna or receiver.
        return {"status": "yellow", "detail": "no aircraft"}
    return {"status": "green", "detail": f"{aircraft_count} aircraft"}


def read_dump1090(url: str) -> dict[str, str]:
    """Return the classified state of a dump1090 instance; never raises for one.

    Args:
        url: Validated URL of its ``aircraft.json``.
    """
    try:
        with urllib.request.urlopen(url, timeout=HTTP_TIMEOUT_SECONDS) as response:
            payload = json.loads(response.read(MAX_RESPONSE_BYTES))
        return classify_aircraft(payload, time.time())
    except urllib.error.HTTPError as error:
        # The machine answers but dump1090's data is missing.
        detail = "stopped" if error.code == 404 else f"HTTP {error.code}"
        return {"status": "red", "detail": detail}
    except (OSError, http.client.HTTPException):
        return {"status": "red", "detail": "unreachable"}
    except (KeyError, TypeError, ValueError):
        return {"status": "grey", "detail": "bad data"}


def main() -> int:
    """Write the status file named on the command line.

    Returns:
        Zero for success, 1 for a failed check, or 64 for bad usage.
    """
    if len(sys.argv) != 2:
        print("Usage: lab_status.py OUTPUT_FILE", file=sys.stderr)
        return 64

    output_path = Path(sys.argv[1])
    try:
        services = load_metadata()["lab_services"]
        states = read_units([item["target"] for item in services if item["kind"] == "unit"])
        for service in services:
            if service["kind"] == "dump1090":
                states[service["target"]] = read_dump1090(service["target"])
        payload = {"checked_at": int(time.time() * 1000), "services": states}
        # Replace in one step so the page never reads a half-written file.
        temporary_path = output_path.with_name(f".{output_path.name}.tmp")
        temporary_path.write_text(json.dumps(payload), encoding="utf-8")
        temporary_path.replace(output_path)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        print(f"Lab status failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
