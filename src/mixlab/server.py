"""Local threaded HTTP server powering the interactive Stem Mixer Web UI."""

from __future__ import annotations

import json
import mimetypes
import queue
import re
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Collection, Dict, List, Optional
from urllib.parse import unquote, urlparse

import numpy as np
import soundfile as sf

from mixlab.agent_bridge import AgentBridge, NoMixerOpen
from mixlab.transitions import TransitionStore
from mixlab.covers import cover_path, video_ids
from mixlab.pipeline import normalize_source_input, run_extraction_pipeline
from mixlab.scraft_exporter import STEM_TRACK_SPECS
from mixlab.soundcraft import launch_soundcraft

# Simple in-memory cache for precomputed waveform peaks: (path_str, mtime, bins) -> list[float]
_PEAKS_CACHE: Dict[tuple, List[float]] = {}
_SPEC_LOOKUP = {k: (name, color, muted) for k, name, color, muted in STEM_TRACK_SPECS}
_VALID_MODES = {"studio", "pro", "fast", "4stem"}


class _ExtractionJobManager:
    """Serialized background worker running MLX stem extraction jobs without GPU contention."""

    def __init__(self, projects_dir: Path) -> None:
        self._projects_dir = projects_dir.resolve()
        self._lock = threading.Lock()
        self._jobs: Dict[str, Dict[str, Any]] = {}
        self._order: List[str] = []
        self._queue: queue.Queue[str] = queue.Queue()
        self._worker = threading.Thread(target=self._run_loop, name="stem-extract-worker", daemon=True)
        self._worker.start()

    def submit(
        self,
        source: str,
        mode: str = "studio",
        dereverb: bool = True,
        karaoke: bool = False,
        target_bpm: Optional[float] = None,
        pitch: float = 0.0,
    ) -> Dict[str, Any]:
        cleaned = normalize_source_input(source)
        if mode not in _VALID_MODES:
            raise ValueError(f"Unsupported mode '{mode}'. Choose from: studio, pro, fast, 4stem.")

        job_id = uuid.uuid4().hex[:10]
        now = time.time()
        job: Dict[str, Any] = {
            "id": job_id,
            "source": source.strip(),
            "resolved_source": cleaned,
            "mode": mode,
            "dereverb": bool(dereverb),
            "karaoke": bool(karaoke),
            "target_bpm": target_bpm,
            "pitch": float(pitch),
            "status": "queued",  # queued | running | completed | failed
            "stage": "queued",   # queued | download | separate | analyze | export | done | failed
            "progress": 0,
            "message": "Queued for Apple Silicon MLX extraction...",
            "logs": [f"[{time.strftime('%H:%M:%S')}] Queued: {source.strip()} ({mode})"],
            "project_id": None,
            "title": None,
            "bpm": None,
            "key": None,
            "residual_null_db": None,
            "error": None,
            "created_at": now,
            "started_at": None,
            "finished_at": None,
        }
        with self._lock:
            self._jobs[job_id] = job
            self._order.insert(0, job_id)
            if len(self._order) > 25:
                stale = self._order.pop()
                self._jobs.pop(stale, None)
        self._queue.put(job_id)
        return self._snapshot(job)

    def get(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            job = self._jobs.get(job_id)
            return self._snapshot(job) if job else None

    def list_jobs(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [self._snapshot(self._jobs[jid]) for jid in self._order if jid in self._jobs]

    @staticmethod
    def _snapshot(job: Dict[str, Any]) -> Dict[str, Any]:
        snap = dict(job)
        snap["logs"] = list(job["logs"])
        if snap["started_at"]:
            end = snap["finished_at"] or time.time()
            snap["elapsed_sec"] = round(max(0.0, end - snap["started_at"]), 1)
        else:
            snap["elapsed_sec"] = 0.0
        return snap

    def _update(self, job_id: str, **fields: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            log_line = fields.pop("log_line", None)
            job.update(fields)
            if log_line:
                job["logs"].append(f"[{time.strftime('%H:%M:%S')}] {log_line}")
                if len(job["logs"]) > 60:
                    job["logs"] = job["logs"][-60:]

    def _run_loop(self) -> None:
        while True:
            job_id = self._queue.get()
            try:
                job = self.get(job_id)
                if not job:
                    continue
                self._update(
                    job_id,
                    status="running",
                    stage="download",
                    progress=3,
                    started_at=time.time(),
                    message="Starting extraction pipeline...",
                    log_line="Starting extraction pipeline...",
                )

                def on_progress(stage: str, pct: int, msg: str) -> None:
                    self._update(job_id, stage=stage, progress=pct, message=msg, log_line=msg)

                res = run_extraction_pipeline(
                    source=job["resolved_source"],
                    out_root=self._projects_dir,
                    mode=job["mode"],
                    dereverb=job["dereverb"],
                    karaoke=job["karaoke"],
                    target_bpm=job["target_bpm"],
                    pitch=job["pitch"],
                    on_progress=on_progress,
                )
                self._update(
                    job_id,
                    status="completed",
                    stage="done",
                    progress=100,
                    project_id=res.project_id,
                    title=res.source.title,
                    bpm=res.analysis.bpm,
                    key=res.analysis.key,
                    residual_null_db=res.separation.residual_null_db,
                    finished_at=time.time(),
                    message=f"Extracted {res.source.title} ({res.analysis.bpm} BPM · {res.analysis.key}) in {res.elapsed_sec:.1f}s",
                )
            except Exception as exc:
                self._update(
                    job_id,
                    status="failed",
                    stage="failed",
                    error=str(exc),
                    message=f"Extraction failed: {exc}",
                    log_line=f"ERROR: {exc}",
                    finished_at=time.time(),
                )
            finally:
                self._queue.task_done()


def compute_peaks(wav_path: Path, num_bins: int = 720) -> List[float]:
    """Compute normalized [0..1] amplitude peak envelope for fast canvas waveform rendering."""
    stat = wav_path.stat()
    cache_key = (str(wav_path), stat.st_mtime_ns, num_bins)
    if cache_key in _PEAKS_CACHE:
        return _PEAKS_CACHE[cache_key]

    data, _ = sf.read(str(wav_path), dtype="float32", always_2d=True)
    mono = np.max(np.abs(data), axis=1)
    n = len(mono)
    if n == 0:
        peaks = [0.0] * num_bins
    else:
        usable = (n // num_bins) * num_bins
        if usable == 0:
            peaks = [round(float(np.max(mono)), 4)] * num_bins
        else:
            reshaped = mono[:usable].reshape(num_bins, usable // num_bins)
            raw = np.max(reshaped, axis=1)
            peaks = [round(float(v), 4) for v in raw]

    _PEAKS_CACHE[cache_key] = peaks
    return peaks


# Bump only when a field consumers rely on (e.g. Stem Decks) is renamed or removed.
API_VERSION = 1

_NOTE_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_NOTE_INDEX = {
    **{n: i for i, n in enumerate(_NOTE_NAMES)},
    "Db": 1, "D#": 3, "Gb": 6, "G#": 8, "A#": 10, "Cb": 11, "B#": 0, "E#": 5, "Fb": 4,
}


def _transpose_key(key: str, semitones: float) -> str:
    """Shift a '<note> major|minor' key by the export pitch shift; unknown formats pass through."""
    steps = int(round(semitones or 0))
    parts = (key or "").split()
    if steps == 0 or len(parts) != 2 or parts[0] not in _NOTE_INDEX:
        return key
    return f"{_NOTE_NAMES[(_NOTE_INDEX[parts[0]] + steps) % 12]} {parts[1]}"


class _Timeline:
    """Maps analysis times (seconds in the source audio) onto the exported WAV timeline.

    Single-song exports may be trimmed to the first downbeat and/or time-stretched to a target
    BPM; mashup metadata already stores segments on the exported timeline.
    """

    def __init__(self, meta: Dict[str, Any]) -> None:
        analysis = meta.get("analysis", {})
        self.trim = 0.0
        self.ratio = 1.0
        if meta.get("kind", "single") != "mashup":
            self.trim = float(meta.get("trim_offset_sec") or 0.0)
            src_bpm = float(analysis.get("bpm") or 0.0)
            eff_bpm = float(meta.get("effective_bpm") or 0.0)
            if src_bpm > 0 and eff_bpm > 0:
                self.ratio = eff_bpm / src_bpm
        frames, sr = meta.get("frames"), meta.get("sample_rate")
        if frames and sr:
            self.duration = round(float(frames) / float(sr), 4)
        else:
            self.duration = float(analysis.get("duration_sec") or 0.0)

    def map(self, t: float) -> float:
        return round((float(t) - self.trim) / self.ratio, 4)

    def times(self, values: List[float]) -> List[float]:
        mapped = (self.map(v) for v in values)
        return [t for t in mapped if t >= -0.005]

    def segments(self, segments: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        out = []
        for seg in segments:
            start, end = self.map(seg.get("start", 0.0)), self.map(seg.get("end", 0.0))
            if end <= 0.0:
                continue
            out.append({**seg, "start": max(0.0, start), "end": end})
        return out


def _project_timing(meta: Dict[str, Any]) -> Dict[str, Any]:
    """bpm/key/duration/segments/beat grid, all on the exported audio's timeline."""
    analysis = meta.get("analysis", {})
    tl = _Timeline(meta)
    beats = tl.times(analysis.get("beats", []))
    downbeats = tl.times(analysis.get("downbeats", []))
    return {
        "bpm": meta.get("effective_bpm") or analysis.get("bpm"),
        "key": _transpose_key(analysis.get("key", ""), meta.get("pitch_semitones", 0.0)),
        "duration_sec": tl.duration,
        "segments": tl.segments(analysis.get("segments", [])),
        "downbeat": max(0.0, downbeats[0]) if downbeats else None,
        "beats": [max(0.0, t) for t in beats],
        "downbeats": [max(0.0, t) for t in downbeats],
    }


def _source_labels(source: Dict[str, Any]) -> Dict[str, str]:
    return {
        field: source[field]
        for field in ("artist", "uploader", "vocal_source", "inst_source")
        if source.get(field)
    }


def _list_projects(projects_dir: Path) -> List[Dict[str, Any]]:
    items: List[Dict[str, Any]] = []
    if not projects_dir.exists():
        return items
    for meta_path in sorted(projects_dir.glob("*/metadata.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        proj_dir = meta_path.parent
        kind = meta.get("kind", "single")
        separation = meta.get("separation", {})
        source = meta.get("source", {})
        timing = _project_timing(meta)
        items.append(
            {
                "id": proj_dir.name,
                "name": meta.get("project_name", proj_dir.name),
                "title": source.get("title", proj_dir.name),
                "source": _source_labels(source),
                "kind": kind,
                "separation_mode": separation.get("mode", ""),
                "bpm": timing["bpm"],
                "key": timing["key"],
                "duration_sec": timing["duration_sec"],
                "downbeat": timing["downbeat"],
                "scraft_file": meta.get("scraft_file", ""),
                # Cover image URLs (YouTube thumbnails cached by this server): one per source video.
                "covers": [f"/api/projects/{proj_dir.name}/cover/{i}" for i in range(len(video_ids(source)))],
            }
        )
    return items


def _load_project_detail(projects_dir: Path, project_id: str, include_peaks: bool = True) -> Optional[Dict[str, Any]]:
    proj_dir = (projects_dir / project_id).resolve()
    try:
        proj_dir.relative_to(projects_dir.resolve())
    except ValueError:
        return None
    meta_path = proj_dir / "metadata.json"
    if not meta_path.exists():
        return None

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    audio_dir = proj_dir / "Audio Files"
    kind = meta.get("kind", "single")
    rms_map = meta.get("separation", {}).get("stem_rms_db", {})
    source = meta.get("source", {})

    original_track: Optional[Dict[str, Any]] = None
    stem_tracks: List[Dict[str, Any]] = []

    if kind == "mashup":
        # Mashup hero track is the rendered mashup_preview.wav
        preview_wav = audio_dir / "mashup_preview.wav"
        if preview_wav.exists():
            original_track = {
                "key": "mashup_preview",
                "name": "Mashup Mix (Rendered Preview)",
                "file": preview_wav.name,
                "url": f"/api/projects/{project_id}/audio/{preview_wav.name}",
                "color": [244, 185, 66],
                "muted": False,
                "rms_db": None,
                "badge": "Rendered Mix",
                "is_original": True,
                "peaks": compute_peaks(preview_wav) if include_peaks else [],
            }
        for entry in meta.get("tracks_meta", []):
            wav = audio_dir / entry["file"]
            if not wav.exists():
                continue
            badge = "Song A" if entry["key"].startswith("a_") else "Song B"
            if entry.get("rms_db", 0.0) < -60.0:
                badge = "Silent"
            stem_tracks.append(
                {
                    "key": entry["key"],
                    "name": entry["name"],
                    "file": wav.name,
                    "url": f"/api/projects/{project_id}/audio/{wav.name}",
                    "color": entry["color"],
                    "muted": bool(entry["muted"]),
                    "rms_db": entry.get("rms_db"),
                    "badge": badge,
                    "is_original": False,
                    "peaks": compute_peaks(wav) if include_peaks else [],
                }
            )
    else:
        daw_stems = meta.get("daw_stems", {})
        has_dry = "vocals_dry" in daw_stems
        has_karaoke = "vocals_lead" in daw_stems and "vocals_backing" in daw_stems

        # Original full mix hero track
        ref_wav = audio_dir / "reference_mix.wav"
        if ref_wav.exists():
            original_track = {
                "key": "reference_mix",
                "name": "Original Song (Full Mix)",
                "file": ref_wav.name,
                "url": f"/api/projects/{project_id}/audio/{ref_wav.name}",
                "color": [156, 163, 175],
                "muted": False,
                "rms_db": None,
                "badge": "Original",
                "is_original": True,
                "peaks": compute_peaks(ref_wav) if include_peaks else [],
            }

        ordered_keys = [spec[0] for spec in STEM_TRACK_SPECS if spec[0] != "reference_mix"]
        extra_keys = [k for k in daw_stems.keys() if k not in ordered_keys and k != "reference_mix"]

        for key in ordered_keys + extra_keys:
            if key not in daw_stems:
                continue
            wav = audio_dir / Path(daw_stems[key]).name
            if not wav.exists():
                continue
            disp, color, default_muted = _SPEC_LOOKUP.get(
                key, (key.replace("_", " ").title(), [120, 160, 190], False)
            )
            rms = rms_map.get(key)
            muted = default_muted
            badge = "Stem"
            if key == "vocals_dry":
                badge = "Dereverb"
            elif key == "vocals_reverb":
                badge = "Reverb Tail"
            elif key == "vocals" and (has_dry or has_karaoke):
                muted = True
                disp = "Vocals (Original)"
                badge = "Raw Vocal"
            elif key == "vocals_dry" and has_karaoke:
                muted = True
            if rms is not None and rms < -60.0:
                muted = True
                badge = "Silent"

            stem_tracks.append(
                {
                    "key": key,
                    "name": disp,
                    "file": wav.name,
                    "url": f"/api/projects/{project_id}/audio/{wav.name}",
                    "color": color,
                    "muted": muted,
                    "rms_db": rms,
                    "badge": badge,
                    "is_original": False,
                    "peaks": compute_peaks(wav) if include_peaks else [],
                }
            )

    timing = _project_timing(meta)
    return {
        "api_version": API_VERSION,
        "id": project_id,
        "name": meta.get("project_name", project_id),
        "title": source.get("title", project_id),
        "source": _source_labels(source),
        "kind": kind,
        "bpm": timing["bpm"],
        "key": timing["key"],
        "duration_sec": timing["duration_sec"],
        "sample_rate": meta.get("sample_rate", 48000),
        "segments": timing["segments"],
        "downbeat": timing["downbeat"],
        "beats": timing["beats"],
        "downbeats": timing["downbeats"],
        "residual_null_db": meta.get("separation", {}).get("residual_null_db"),
        "separation_mode": meta.get("separation", {}).get("mode", ""),
        "models_used": meta.get("separation", {}).get("models_used", []),
        "mashup": meta.get("mashup"),
        "scraft_file": meta.get("scraft_file", ""),
        "original": original_track,
        "stems": stem_tracks,
    }


def _make_handler(
    projects_dir: Path,
    web_dir: Path,
    job_manager: _ExtractionJobManager,
    bridge: AgentBridge,
    library: Optional[Collection[str]] = None,
    state_dir: Optional[Path] = None,
):
    # A benchmark server sees only its song pool, keeps saved transitions in its own folder, and
    # takes recording uploads there. A normal server leaves both as None.
    allowed = None if library is None else set(library)
    transitions = TransitionStore(state_dir or projects_dir)

    def in_library(project_id: str) -> bool:
        return allowed is None or project_id in allowed

    class MixLabHandler(BaseHTTPRequestHandler):
        _head_only = False

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass  # keep terminal clean

        def end_headers(self) -> None:
            # Reads are open to any origin so web clients (e.g. Stem Decks) can reach us without a
            # proxy. State-changing POSTs are additionally origin-checked in do_POST.
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
            super().end_headers()

        def _write_body(self, data: bytes) -> None:
            if not self._head_only:
                self.wfile.write(data)

        def _send_json(self, payload: Any, status: int = 200) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self._write_body(body)

        def _origin_allowed(self) -> bool:
            """Block drive-by cross-site POSTs from arbitrary websites; allow local/LAN web apps."""
            origin = self.headers.get("Origin")
            if not origin or origin == "null":
                return True  # same-origin fetches, curl, and server-side proxies
            host = (urlparse(origin).hostname or "").lower()
            if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".local"):
                return True
            return bool(re.match(r"^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)", host))

        def _read_json_body(self) -> Dict[str, Any]:
            raw_len = self.headers.get("Content-Length")
            if not raw_len:
                return {}
            try:
                length = int(raw_len)
            except ValueError:
                return {}
            if length <= 0 or length > 1_000_000:
                return {}
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8"))

        def _send_file(self, file_path: Path, support_range: bool = False) -> None:
            if not file_path.is_file():
                self._send_json({"error": "File not found"}, status=404)
                return
            mime, _ = mimetypes.guess_type(str(file_path))
            if file_path.suffix == ".js":
                mime = "application/javascript; charset=utf-8"
            elif file_path.suffix == ".css":
                mime = "text/css; charset=utf-8"
            elif file_path.suffix == ".html":
                mime = "text/html; charset=utf-8"
            elif file_path.suffix == ".webmanifest":
                mime = "application/manifest+json"
            elif file_path.suffix == ".wav":
                mime = "audio/wav"
            elif not mime:
                mime = "application/octet-stream"

            file_size = file_path.stat().st_size
            range_hdr = self.headers.get("Range") if support_range else None

            if range_hdr:
                m = re.match(r"^bytes=(\d*)-(\d*)$", range_hdr.strip())
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = int(m.group(2)) if m.group(2) else file_size - 1
                    else:  # suffix range: last N bytes
                        start = max(0, file_size - int(m.group(2)))
                        end = file_size - 1
                    end = min(end, file_size - 1)
                    if start >= file_size or end < start:
                        self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                        self.send_header("Content-Range", f"bytes */{file_size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    length = end - start + 1
                    self.send_response(HTTPStatus.PARTIAL_CONTENT)
                    self.send_header("Content-Type", mime)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
                    if self._head_only:
                        return
                    with file_path.open("rb") as f:
                        f.seek(start)
                        remaining = length
                        while remaining > 0:
                            chunk = f.read(min(65536, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                    return

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(file_size))
            if file_path.suffix in {".html", ".js", ".css", ".json", ".webmanifest"}:
                self.send_header("Cache-Control", "no-store")
            self.end_headers()
            if self._head_only:
                return
            with file_path.open("rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def do_GET(self) -> None:
            path = unquote(urlparse(self.path).path)

            if path == "/api/projects":
                projects = [p for p in _list_projects(projects_dir) if in_library(p["id"])]
                self._send_json({"api_version": API_VERSION, "projects": projects})
                return

            if path == "/api/transitions":
                self._send_json({"transitions": transitions.list()})
                return

            if path == "/api/jobs":
                self._send_json({"jobs": job_manager.list_jobs()})
                return

            if path == "/api/agent/status":
                self._send_json(bridge.status())
                return

            if path == "/api/agent/setup":
                self._send_json(_agent_setup(web_dir, projects_dir, self.server.server_address[1]))
                return

            if path == "/api/agent/stream":
                # Only pages from this machine or the LAN may take the controls.
                if not self._origin_allowed():
                    self._send_json({"error": "Not allowed from this origin"}, status=403)
                    return
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                client = bridge.attach()

                def write(data: bytes) -> None:
                    self.wfile.write(data)
                    self.wfile.flush()

                try:
                    bridge.stream(client, write)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                finally:
                    bridge.detach(client)
                return

            m_job = re.match(r"^/api/jobs/([^/]+)$", path)
            if m_job:
                job = job_manager.get(m_job.group(1))
                if job is None:
                    self._send_json({"error": "Job not found"}, status=404)
                else:
                    self._send_json({"job": job})
                return

            m_audio = re.match(r"^/api/projects/([^/]+)/audio/([^/]+)$", path)
            if m_audio:
                proj_id, fname = m_audio.group(1), m_audio.group(2)
                target = (projects_dir / proj_id / "Audio Files" / fname).resolve()
                try:
                    target.relative_to(projects_dir.resolve())
                except ValueError:
                    self._send_json({"error": "Forbidden"}, status=403)
                    return
                self._send_file(target, support_range=True)
                return

            m_cover = re.match(r"^/api/projects/([^/]+)/cover/(\d)$", path)
            if m_cover:
                proj_dir = (projects_dir / m_cover.group(1)).resolve()
                try:
                    proj_dir.relative_to(projects_dir.resolve())
                    meta = json.loads((proj_dir / "metadata.json").read_text(encoding="utf-8"))
                except (ValueError, OSError, json.JSONDecodeError):
                    self._send_json({"error": "Project not found"}, status=404)
                    return
                target = cover_path(proj_dir, meta.get("source", {}), int(m_cover.group(2)))
                if target is None:
                    self._send_json({"error": "No cover for this song"}, status=404)
                else:
                    self._send_file(target)
                return

            m_proj = re.match(r"^/api/projects/([^/]+)$", path)
            if m_proj:
                detail = _load_project_detail(projects_dir, m_proj.group(1), include_peaks=True) if in_library(m_proj.group(1)) else None
                if detail is None:
                    self._send_json({"error": "Project not found"}, status=404)
                else:
                    self._send_json(detail)
                return

            # Static Web Components UI
            rel = "index.html" if path in ("", "/") else path.lstrip("/")
            static_file = (web_dir / rel).resolve()
            try:
                static_file.relative_to(web_dir.resolve())
            except ValueError:
                self.send_error(HTTPStatus.FORBIDDEN)
                return
            self._send_file(static_file, support_range=False)

        def do_HEAD(self) -> None:
            self._head_only = True
            try:
                self.do_GET()
            finally:
                self._head_only = False

        def do_OPTIONS(self) -> None:
            self.send_response(HTTPStatus.NO_CONTENT)
            self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Range, Content-Type")
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_POST(self) -> None:
            path = unquote(urlparse(self.path).path)

            if not self._origin_allowed():
                self._send_json({"error": "Cross-site requests from this origin are not allowed"}, status=403)
                return

            if path == "/api/agent/hello":
                body = self._read_json_body()
                bridge.agent_seen(str(body.get("client") or "agent")[:60])
                self._send_json({"ok": True})
                return

            if path == "/api/agent/call":
                try:
                    body = self._read_json_body()
                    name = str(body.get("name", ""))
                    args = body.get("args") or {}
                    timeout = min(300.0, float(body.get("timeout", 30.0)))
                    if not name or not isinstance(args, dict):
                        self._send_json({"error": "Give a tool name and an args object"}, status=400)
                        return
                    self._send_json(bridge.call(name, args, timeout=timeout))
                except NoMixerOpen as exc:
                    self._send_json({"ok": False, "error": str(exc), "no_mixer": True}, status=503)
                return

            if path == "/api/transitions":
                try:
                    self._send_json({"transition": transitions.save(self._read_json_body())})
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=400)
                return

            if path == "/api/transitions/delete":
                body = self._read_json_body()
                found = transitions.delete(body.get("from"), body.get("to"))
                self._send_json({"deleted": found}, status=200 if found else 404)
                return

            if path == "/api/agent/result":
                body = self._read_json_body()
                found = bridge.resolve(str(body.get("id", "")), body.get("result"))
                self._send_json({"ok": found}, status=200 if found else 404)
                return

            if path == "/api/bench/upload" and state_dir is not None:
                # Recordings from the benchmark page: ?file=<name> with the raw bytes as the body.
                name = (urlparse(self.path).query.partition("file=")[2] or "").split("&")[0]
                if not re.fullmatch(r"[\w.-]{1,64}", name):
                    self._send_json({"error": "Bad file name"}, status=400)
                    return
                length = int(self.headers.get("Content-Length") or 0)
                if length <= 0 or length > 512 * 1024 * 1024:
                    self._send_json({"error": "Bad size"}, status=400)
                    return
                remaining, target = length, state_dir / name
                with target.open("wb") as out:
                    while remaining:
                        chunk = self.rfile.read(min(remaining, 1 << 20))
                        if not chunk:
                            break
                        out.write(chunk)
                        remaining -= len(chunk)
                self._send_json({"ok": remaining == 0, "bytes": length - remaining})
                return

            if path == "/api/extract" and allowed is not None:
                self._send_json({"error": "Extraction is off on a benchmark server"}, status=403)
                return

            if path == "/api/extract":
                try:
                    body = self._read_json_body()
                    source = str(body.get("source", "")).strip()
                    mode = str(body.get("mode", "studio")).strip().lower()
                    dereverb = bool(body.get("dereverb", True))
                    karaoke = bool(body.get("karaoke", False))
                    raw_bpm = body.get("target_bpm")
                    target_bpm = float(raw_bpm) if raw_bpm not in (None, "", 0) else None
                    pitch = float(body.get("pitch", 0.0) or 0.0)
                    job = job_manager.submit(
                        source=source,
                        mode=mode,
                        dereverb=dereverb,
                        karaoke=karaoke,
                        target_bpm=target_bpm,
                        pitch=pitch,
                    )
                    self._send_json({"job": job}, status=202)
                except ValueError as exc:
                    self._send_json({"error": str(exc)}, status=400)
                except Exception as exc:
                    self._send_json({"error": f"Failed to queue extraction: {exc}"}, status=500)
                return

            m_open = re.match(r"^/api/projects/([^/]+)/open-soundcraft$", path)
            if m_open:
                proj_id = m_open.group(1)
                detail = _load_project_detail(projects_dir, proj_id, include_peaks=False)
                if detail is None:
                    self._send_json({"error": "Project not found"}, status=404)
                    return
                scraft = Path(detail.get("scraft_file", ""))
                if not scraft.is_file():
                    self._send_json({"error": ".scraft file not found on disk"}, status=404)
                    return
                try:
                    launch_soundcraft(scraft)
                    self._send_json({"ok": True, "scraft_file": str(scraft)})
                except Exception as exc:
                    self._send_json({"error": f"Could not launch SoundCraft: {exc}"}, status=500)
                return

            self._send_json({"error": "Not found"}, status=404)

    return MixLabHandler


def _agent_setup(web_dir: Path, projects_dir: Path, port: int) -> Dict[str, Any]:
    """Everything the "Connect an agent" panel needs: the exact command for this checkout and the tool list."""
    repo = web_dir.resolve().parent
    args = ["--directory", str(repo), "run", "mixlab", "mcp"]
    if projects_dir.resolve() != (repo / "projects").resolve():
        args += ["--projects-dir", str(projects_dir.resolve())]
    if port != 8780:
        args += ["--port", str(port)]
    tools: List[Dict[str, str]] = []
    try:
        from mixlab.mcp_server import Backend, MixLabMCP

        mcp = MixLabMCP(Backend(projects_dir, "127.0.0.1", port), web_dir)
        tools = [{"name": t["name"], "description": t["description"].split(". ")[0].rstrip(".")} for t in mcp.tools.values()]
    except Exception:  # the panel still works without the list
        pass
    return {"name": "mixlab", "command": "uv", "args": args, "repo": str(repo), "port": port, "tools": tools}


def find_web_dir() -> Path:
    """Locate the web/ component UI directory relative to the repo root."""
    pkg_root = Path(__file__).resolve().parents[2]
    candidate = pkg_root / "web"
    if candidate.is_dir():
        return candidate
    cwd_web = Path.cwd() / "web"
    if cwd_web.is_dir():
        return cwd_web
    raise FileNotFoundError(f"Could not locate web UI directory at {candidate}")


class _ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True  # open agent streams must not block shutdown


def create_server(
    projects_dir: Path,
    host: str = "127.0.0.1",
    port: int = 8780,
    max_port_attempts: int = 20,
    library: Optional[Collection[str]] = None,
    state_dir: Optional[Path] = None,
) -> ThreadingHTTPServer:
    import errno

    web_dir = find_web_dir()
    resolved_projects = projects_dir.resolve()
    job_manager = _ExtractionJobManager(resolved_projects)
    bridge = AgentBridge()
    handler = _make_handler(resolved_projects, web_dir.resolve(), job_manager, bridge, library, state_dir)
    last_err: Optional[OSError] = None
    for offset in range(max_port_attempts):
        candidate = port + offset
        try:
            srv = _ReusableThreadingHTTPServer((host, candidate), handler)
            srv.agent_bridge = bridge  # type: ignore[attr-defined]
            return srv
        except OSError as exc:
            if exc.errno == errno.EADDRINUSE:
                last_err = exc
                continue
            raise
    raise last_err or OSError(errno.EADDRINUSE, f"No free port found near {port}")
