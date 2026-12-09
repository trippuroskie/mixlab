"""YouTube and local audio ingestion utilities."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Optional


@dataclass
class TrackSource:
    """Resolved local audio input and provenance metadata."""

    title: str
    slug: str
    audio_path: Path
    source_url: Optional[str] = None
    uploader: Optional[str] = None
    video_id: Optional[str] = None
    duration_sec: Optional[float] = None

    def to_dict(self) -> dict:
        d = asdict(self)
        d["audio_path"] = str(self.audio_path)
        return d


def slugify(text: str, max_len: int = 56) -> str:
    """Create a filesystem- and DAW-friendly project slug."""
    base = text.split("|")[0].strip() or text
    cleaned = re.sub(
        r"\[[^\]]*\]|\([^)]*(?:official|lyrics?|audio|video|hd|hq|ncs|release)[^)]*\)",
        "",
        base,
        flags=re.I,
    )
    cleaned = re.sub(r"[^a-zA-Z0-9]+", "_", cleaned).strip("_").lower()
    if not cleaned:
        cleaned = re.sub(r"[^a-zA-Z0-9]+", "_", text).strip("_").lower() or "track"
    return cleaned[:max_len].strip("_")


def is_url(value: str) -> bool:
    return value.startswith(("http://", "https://", "ytsearch"))


def _yt_dlp_bin() -> str:
    """Prefer the venv's up-to-date yt-dlp over any global copy."""
    venv_bin = Path(sys.executable).parent / "yt-dlp"
    if venv_bin.exists():
        return str(venv_bin)
    found = shutil.which("yt-dlp")
    if not found:
        raise RuntimeError("yt-dlp not found. Install it or run inside the stem-remix uv environment.")
    return found


def _ffmpeg_bin() -> str:
    found = shutil.which("ffmpeg")
    if not found:
        raise RuntimeError("ffmpeg not found on PATH. Install via `brew install ffmpeg`.")
    return found


def _build_js_runtime_args() -> list[str]:
    args: list[str] = []
    for rt in ("deno", "node", "bun"):
        if shutil.which(rt):
            args.extend(["--js-runtimes", rt])
    args.extend(["--remote-components", "ejs:github"])
    return args


def download_youtube(
    url: str,
    download_dir: Path,
    sample_rate: int = 44100,
    max_duration_sec: Optional[int] = None,
) -> TrackSource:
    """Download best audio from YouTube via yt-dlp and convert to stereo WAV."""
    download_dir.mkdir(parents=True, exist_ok=True)
    yt_dlp = _yt_dlp_bin()
    js_args = _build_js_runtime_args()

    # 1. Fetch metadata first so we get a clean slug and check duration.
    meta_cmd = [
        yt_dlp,
        *js_args,
        "--no-playlist",
        "--dump-single-json",
        "--no-download",
        url,
    ]
    meta_proc = subprocess.run(meta_cmd, capture_output=True, text=True, check=True)
    info = json.loads(meta_proc.stdout)
    # Handle ytsearch queries which wrap results in `entries`.
    if "entries" in info and info["entries"]:
        info = info["entries"][0]

    title = info.get("title") or info.get("id") or "youtube_track"
    video_id = info.get("id")
    uploader = info.get("uploader") or info.get("channel")
    duration = float(info["duration"]) if info.get("duration") is not None else None
    webpage_url = info.get("webpage_url") or url
    slug = slugify(title)

    raw_template = str(download_dir / f"{slug}_raw.%(ext)s")
    wav_path = download_dir / f"{slug}.wav"

    # 2. Download best audio stream.
    dl_cmd = [
        yt_dlp,
        *js_args,
        "--no-playlist",
        "-f",
        "bestaudio/best",
        "-o",
        raw_template,
        "--no-overwrites",
        webpage_url,
    ]
    subprocess.run(dl_cmd, check=True)

    # Locate downloaded raw file.
    raw_candidates = sorted(
        download_dir.glob(f"{slug}_raw.*"),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    raw_candidates = [p for p in raw_candidates if not p.name.endswith(".part")]
    if not raw_candidates:
        raise FileNotFoundError(f"yt-dlp finished but no downloaded audio found in {download_dir}")
    raw_file = raw_candidates[0]

    # 3. Convert to lossless 44.1 kHz 24-bit stereo WAV for separation.
    ff_cmd = [
        _ffmpeg_bin(),
        "-y",
        "-i",
        str(raw_file),
    ]
    if max_duration_sec is not None:
        ff_cmd.extend(["-t", str(max_duration_sec)])
    ff_cmd.extend([
        "-vn",
        "-ac",
        "2",
        "-ar",
        str(sample_rate),
        "-c:a",
        "pcm_s24le",
        str(wav_path),
    ])
    subprocess.run(ff_cmd, check=True, capture_output=True)

    return TrackSource(
        title=title,
        slug=slug,
        audio_path=wav_path,
        source_url=webpage_url,
        uploader=uploader,
        video_id=video_id,
        duration_sec=duration,
    )


def ingest_audio(
    source: str,
    work_dir: Path,
    sample_rate: int = 44100,
    max_duration_sec: Optional[int] = None,
) -> TrackSource:
    """Ingest either a YouTube URL/search query or a local audio file."""
    if is_url(source):
        return download_youtube(
            url=source,
            download_dir=work_dir / "downloads",
            sample_rate=sample_rate,
            max_duration_sec=max_duration_sec,
        )

    local_path = Path(source).expanduser().resolve()
    if not local_path.exists():
        raise FileNotFoundError(f"Audio file not found: {local_path}")

    slug = slugify(local_path.stem)
    out_dir = work_dir / "downloads"
    out_dir.mkdir(parents=True, exist_ok=True)
    wav_path = out_dir / f"{slug}.wav"

    ff_cmd = [_ffmpeg_bin(), "-y", "-i", str(local_path)]
    if max_duration_sec is not None:
        ff_cmd.extend(["-t", str(max_duration_sec)])
    ff_cmd.extend(["-vn", "-ac", "2", "-ar", str(sample_rate), "-c:a", "pcm_s24le", str(wav_path)])
    subprocess.run(ff_cmd, check=True, capture_output=True)

    return TrackSource(
        title=local_path.stem,
        slug=slug,
        audio_path=wav_path,
        source_url=None,
    )
