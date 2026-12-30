#!/usr/bin/env python3

"""Write the state of local systemd services as JSON for the Lab Status card.

A browser cannot ask systemd anything, so ``systemd/lab-status.timer`` runs
this on the server once a minute. Services come from ``lab_status`` in
``meta.yml``. Reading service state needs no special privileges.

Usage: python3 lab_status.py OUTPUT_FILE
"""

import json
import subprocess
import sys
import time
from pathlib import Path

from generate import load_metadata

SYSTEMCTL_TIMEOUT_SECONDS = 10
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
        units = [service["unit"] for service in load_metadata()["lab_services"]]
        payload = {"checked_at": int(time.time() * 1000), "services": read_units(units)}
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
