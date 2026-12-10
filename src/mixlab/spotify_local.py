"""Read recently liked tracks directly from the local macOS Spotify desktop cache (read-only)."""

from __future__ import annotations

import datetime
import html
import re
import struct
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional

import cramjam


@dataclass
class LikedTrack:
    track_id: str
    added_at: int
    added_iso: str
    title: str
    artist: str

    @property
    def search_query(self) -> str:
        return f"ytsearch1:{self.artist} {self.title} audio" if self.artist else f"ytsearch1:{self.title} audio"


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    res, shift = 0, 0
    while pos < len(buf):
        b = buf[pos]
        pos += 1
        res |= (b & 0x7F) << shift
        if not (b & 0x80):
            return res, pos
        shift += 7
    return res, pos


def _parse_pb_fields(buf: bytes) -> list[tuple[int, int, object]]:
    p, fields = 0, []
    while p < len(buf):
        tag, p = _read_varint(buf, p)
        fnum, wtype = tag >> 3, tag & 7
        if wtype == 0:
            val, p = _read_varint(buf, p)
        elif wtype == 2:
            ln, p = _read_varint(buf, p)
            val = buf[p : p + ln]
            p += ln
        elif wtype == 1:
            val = buf[p : p + 8]
            p += 8
        elif wtype == 5:
            val = buf[p : p + 4]
            p += 4
        else:
            break
        fields.append((fnum, wtype, val))
    return fields


def _parse_sstable_blocks(path: Path):
    data = path.read_bytes()
    if len(data) < 48 or struct.unpack("<Q", data[-8:])[0] != 0xDB4775248B80FB57:
        return
    pos = len(data) - 48
    _, pos = _read_varint(data, pos)
    _, pos = _read_varint(data, pos)
    idx_off, pos = _read_varint(data, pos)
    idx_sz, _ = _read_varint(data, pos)

    def read_block(off: int, sz: int) -> bytes:
        raw = data[off : off + sz]
        return bytes(cramjam.snappy.decompress_raw(raw)) if data[off + sz] == 1 else raw

    def iter_entries(block: bytes):
        if len(block) < 4:
            return
        num_restarts = struct.unpack("<I", block[-4:])[0]
        limit = len(block) - 4 * (num_restarts + 1)
        p, last_key = 0, b""
        while p < limit:
            sh, p = _read_varint(block, p)
            nsh, p = _read_varint(block, p)
            vl, p = _read_varint(block, p)
            key = last_key[:sh] + block[p : p + nsh]
            p += nsh
            val = block[p : p + vl]
            p += vl
            last_key = key
            if len(key) >= 8:
                yield key[:-8], key[-8:], val

    for _, _, handle in iter_entries(read_block(idx_off, idx_sz)):
        b_off, hp = _read_varint(handle, 0)
        b_sz, _ = _read_varint(handle, hp)
        for k, tr, v in iter_entries(read_block(b_off, b_sz)):
            yield k, tr[0], struct.unpack("<Q", tr)[0] >> 8, v


def _lookup_track_meta(track_id: str) -> tuple[str, str]:
    """Fetch public title + artist from Spotify web page title tag (no auth required)."""
    req = urllib.request.Request(
        f"https://open.spotify.com/track/{track_id}",
        headers={"User-Agent": "Mozilla/5.0"},
    )
    try:
        page = urllib.request.urlopen(req, timeout=6).read().decode("utf-8", errors="ignore")
        m = re.search(r"<title>(.*?)</title>", page)
        if m:
            raw = html.unescape(m.group(1)).replace(" | Spotify", "").strip()
            # Format: "Title - song and lyrics by Artist"
            m2 = re.match(r"^(.*?)\s+-\s+(?:song|Song).*?\bby\s+(.*)$", raw)
            if m2:
                return m2.group(1).strip(), m2.group(2).strip()
            return raw, ""
    except Exception:
        pass
    return track_id, ""


def get_recently_liked_tracks(limit: int = 15, cache_root: Optional[Path] = None) -> List[LikedTrack]:
    """Return the user's most recently liked Spotify tracks from local desktop PersistentCache."""
    root = cache_root or (Path.home() / "Library" / "Application Support" / "Spotify" / "PersistentCache" / "Users")
    user_dirs = sorted(root.glob("*-user"))
    if not user_dirs:
        raise FileNotFoundError(f"No Spotify desktop cache found under {root}")

    ldb_dir = user_dirs[0] / "primary.ldb"
    if not ldb_dir.is_dir():
        raise FileNotFoundError(f"Spotify LevelDB not found at {ldb_dir}")

    # Track !col#col#$spotify:track:<id> entries (added_at timestamp + live/deleted state)
    likes: dict[str, tuple[int, int, int]] = {}  # tid -> (seq, ktype, ts)
    for f in sorted(ldb_dir.glob("*.ldb")):
        try:
            for k, kt, seq, v in _parse_sstable_blocks(f):
                if k.startswith(b"!col#col#$spotify:track:"):
                    tid = k[len(b"!col#col#$spotify:track:") : len(b"!col#col#$spotify:track:") + 22].decode(
                        errors="ignore"
                    )
                    prev = likes.get(tid)
                    if prev is None or seq > prev[0]:
                        ts = 0
                        if kt == 1 and v:
                            for _, wt, val in _parse_pb_fields(v):
                                if wt == 0 and isinstance(val, int):
                                    if 1_400_000_000 <= val <= 2_100_000_000:
                                        ts = val
                                    elif 1_400_000_000_000 <= val <= 2_100_000_000_000:
                                        ts = val // 1000
                        likes[tid] = (seq, kt, ts)
        except Exception:
            continue

    active = [(ts, seq, tid) for tid, (seq, kt, ts) in likes.items() if kt == 1 and ts > 0]
    active.sort(key=lambda x: (x[0], x[1]), reverse=True)

    results: List[LikedTrack] = []
    for ts, _, tid in active[:limit]:
        title, artist = _lookup_track_meta(tid)
        dt = datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")
        results.append(LikedTrack(track_id=tid, added_at=ts, added_iso=dt, title=title, artist=artist))
    return results
