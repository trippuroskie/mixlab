"""Cover art for library songs: the YouTube thumbnail of each song's source video.

Thumbnails are fetched once from i.ytimg.com and cached next to the project
(``cover-0.jpg``, ``cover-1.jpg`` for a mashup's second source), so the page
only ever loads them from this server and they keep working offline.
"""

from __future__ import annotations

import re
import threading
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

_VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
# mqdefault is 320x180 with no letterbox bars; hqdefault is the fallback for older videos.
_THUMBS = ("mqdefault.jpg", "hqdefault.jpg")
_MAX_BYTES = 2_000_000
_locks: Dict[Path, threading.Lock] = {}
_locks_guard = threading.Lock()


def video_id_from_url(url: str) -> Optional[str]:
    """Return the 11-character video id from a YouTube watch, short or youtu.be URL."""
    if not url:
        return None
    u = urlparse(url)
    host = (u.hostname or "").lower()
    vid = None
    if host.endswith("youtu.be"):
        vid = u.path.lstrip("/").split("/")[0]
    elif host.endswith("youtube.com") or host.endswith("youtube-nocookie.com"):
        if u.path == "/watch":
            vid = (parse_qs(u.query).get("v") or [None])[0]
        else:
            parts = [p for p in u.path.split("/") if p]
            if len(parts) >= 2 and parts[0] in ("shorts", "embed", "live", "v"):
                vid = parts[1]
    return vid if vid and _VIDEO_ID.match(vid) else None


def video_ids(source: Dict[str, Any]) -> List[str]:
    """Video ids behind a project: one for a song, vocal then instrumental for a mashup."""
    ids: List[str] = []
    vid = source.get("video_id")
    if isinstance(vid, str) and _VIDEO_ID.match(vid):
        ids.append(vid)
    else:
        for key in ("source_url", "vocal_url", "inst_url"):
            found = video_id_from_url(str(source.get(key) or ""))
            if found and found not in ids:
                ids.append(found)
    return ids


def _lock_for(path: Path) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(path, threading.Lock())


def cover_path(proj_dir: Path, source: Dict[str, Any], index: int) -> Optional[Path]:
    """Path of the cached cover image, downloading it first if needed. None if there is none."""
    ids = video_ids(source)
    if not 0 <= index < len(ids):
        return None
    target = proj_dir / f"cover-{index}.jpg"
    missing = proj_dir / f".cover-{index}.missing"
    with _lock_for(target):
        if target.exists():
            return target
        if missing.exists():
            return None
        gone = 0
        for name in _THUMBS:
            data, not_found = _fetch(f"https://i.ytimg.com/vi/{ids[index]}/{name}")
            gone += not_found
            if data:
                tmp = target.with_suffix(".tmp")
                tmp.write_bytes(data)
                tmp.replace(target)
                return target
        # Remember a definite miss (YouTube said 404) so we don't ask on every page load;
        # network errors are retried next time. Delete the marker file to retry a miss.
        if gone == len(_THUMBS):
            missing.touch()
        return None


def _fetch(url: str) -> Tuple[Optional[bytes], bool]:
    """Return (image bytes or None, whether YouTube definitely has no such image)."""
    req = urllib.request.Request(url, headers={"User-Agent": "mixlab"})
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            if resp.status != 200 or not resp.headers.get("Content-Type", "").startswith("image/"):
                return None, False
            data = resp.read(_MAX_BYTES + 1)
    except urllib.error.HTTPError as e:
        return None, e.code == 404
    except Exception:
        return None, False
    # YouTube serves a 120x90 grey placeholder (~1 KB) for unknown ids; treat it as missing.
    if len(data) < 2000:
        return None, True
    if len(data) > _MAX_BYTES:
        return None, False
    return data, False
