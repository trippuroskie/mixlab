"""Launch SoundCraft.app with a session file.

SoundCraft takes the files to open as command-line arguments
(`soundcraft [FILES]...`) and does not handle macOS "open document" Apple
Events, so `open -a SoundCraft file.scraft` fails with "SoundCraft cannot open
files in the SoundCraft Session format". We launch it through LaunchServices
with the path passed via `--args` instead. `-n` starts a fresh instance: a
running instance would otherwise just be brought forward and ignore the args.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

SOUNDCRAFT_BUNDLE_ID = "ai.storyteller.soundcraft"


def launch_soundcraft(session: Path) -> subprocess.Popen:
    target = Path(session).expanduser().resolve()
    if not target.is_file():
        raise FileNotFoundError(f"SoundCraft session not found: {target}")
    return subprocess.Popen(
        ["open", "-n", "-b", SOUNDCRAFT_BUNDLE_ID, "--args", "--", str(target)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
