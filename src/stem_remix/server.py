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
from typing import Any, Dict, List, Optional
from urllib.parse import unquote, urlparse

import numpy as np
import soundfile as sf

from stem_remix.pipeline import normalize_source_input, run_extraction_pipeline
from stem_remix.scraft_exporter import STEM_TRACK_SPECS
from stem_remix.soundcraft import launch_soundcraft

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
        analysis = meta.get("analysis", {})
        separation = meta.get("separation", {})
        source = meta.get("source", {})
        items.append(
            {
                "id": proj_dir.name,
                "name": meta.get("project_name", proj_dir.name),
                "title": source.get("title", proj_dir.name),
                "source": _source_labels(source),
                "kind": kind,
                "separation_mode": separation.get("mode", ""),
                "bpm": meta.get("effective_bpm") or analysis.get("bpm"),
                "key": analysis.get("key", ""),
                "duration_sec": analysis.get("duration_sec", 0.0),
                "scraft_file": meta.get("scraft_file", ""),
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
    analysis = meta.get("analysis", {})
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

    return {
        "id": project_id,
        "name": meta.get("project_name", project_id),
        "title": source.get("title", project_id),
        "source": _source_labels(source),
        "kind": kind,
        "bpm": meta.get("effective_bpm") or analysis.get("bpm"),
        "key": analysis.get("key", ""),
        "duration_sec": analysis.get("duration_sec", 0.0),
        "sample_rate": meta.get("sample_rate", 48000),
        "segments": analysis.get("segments", []),
        "residual_null_db": meta.get("separation", {}).get("residual_null_db"),
        "separation_mode": meta.get("separation", {}).get("mode", ""),
        "models_used": meta.get("separation", {}).get("models_used", []),
        "mashup": meta.get("mashup"),
        "scraft_file": meta.get("scraft_file", ""),
        "original": original_track,
        "stems": stem_tracks,
    }


def _make_handler(projects_dir: Path, web_dir: Path, job_manager: _ExtractionJobManager):
    class StemRemixHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass  # keep terminal clean

        def _send_json(self, payload: Any, status: int = 200) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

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
                self.send_error(HTTPStatus.NOT_FOUND, "File not found")
                return
            mime, _ = mimetypes.guess_type(str(file_path))
            if file_path.suffix == ".js":
                mime = "application/javascript; charset=utf-8"
            elif file_path.suffix == ".css":
                mime = "text/css; charset=utf-8"
            elif file_path.suffix == ".html":
                mime = "text/html; charset=utf-8"
            elif file_path.suffix == ".wav":
                mime = "audio/wav"
            elif not mime:
                mime = "application/octet-stream"

            file_size = file_path.stat().st_size
            range_hdr = self.headers.get("Range") if support_range else None

            if range_hdr:
                m = re.match(r"bytes=(\d+)-(\d*)", range_hdr)
                if m:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else file_size - 1
                    end = min(end, file_size - 1)
                    length = max(0, end - start + 1)
                    self.send_response(HTTPStatus.PARTIAL_CONTENT)
                    self.send_header("Content-Type", mime)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
                    self.send_header("Content-Length", str(length))
                    self.end_headers()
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
            if file_path.suffix in {".html", ".js", ".css"}:
                self.send_header("Cache-Control", "no-store")
            self.end_headers()
            with file_path.open("rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)

            if path == "/api/projects":
                self._send_json({"projects": _list_projects(projects_dir)})
                return

            if path == "/api/jobs":
                self._send_json({"jobs": job_manager.list_jobs()})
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
                    self.send_error(HTTPStatus.FORBIDDEN)
                    return
                self._send_file(target, support_range=True)
                return

            m_proj = re.match(r"^/api/projects/([^/]+)$", path)
            if m_proj:
                detail = _load_project_detail(projects_dir, m_proj.group(1), include_peaks=True)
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

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            path = unquote(parsed.path)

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

    return StemRemixHandler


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


def create_server(
    projects_dir: Path,
    host: str = "127.0.0.1",
    port: int = 8780,
    max_port_attempts: int = 20,
) -> ThreadingHTTPServer:
    import errno

    web_dir = find_web_dir()
    resolved_projects = projects_dir.resolve()
    job_manager = _ExtractionJobManager(resolved_projects)
    handler = _make_handler(resolved_projects, web_dir.resolve(), job_manager)
    last_err: Optional[OSError] = None
    for offset in range(max_port_attempts):
        candidate = port + offset
        try:
            return _ReusableThreadingHTTPServer((host, candidate), handler)
        except OSError as exc:
            if exc.errno == errno.EADDRINUSE:
                last_err = exc
                continue
            raise
    raise last_err or OSError(errno.EADDRINUSE, f"No free port found near {port}")
