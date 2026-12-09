"""Shared end-to-end audio ingestion -> MLX separation -> analysis -> .scraft export pipeline."""

from __future__ import annotations

import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Optional

from stem_remix.analyzer import TrackAnalysis, analyze_track, prepare_daw_stems
from stem_remix.downloader import TrackSource, ingest_audio, is_url
from stem_remix.scraft_exporter import export_scraft_project
from stem_remix.separator import (
    DEFAULT_SIX_STEM_MODEL,
    DEFAULT_VOCAL_MODEL,
    SeparationResult,
    separate_track,
)

ProgressCallback = Callable[[str, int, str], None]


@dataclass
class PipelineResult:
    """Outputs and diagnostics from a full single-song extraction run."""

    project_id: str
    project_dir: Path
    scraft_path: Path
    source: TrackSource
    separation: SeparationResult
    analysis: TrackAnalysis
    daw_stems: dict[str, Path]
    frames: int
    elapsed_sec: float


def normalize_source_input(raw_source: str) -> str:
    """Accept a YouTube URL, ytsearch query, local file path, or plain 'Artist - Song' query."""
    src = raw_source.strip()
    if not src:
        raise ValueError("Source URL or search query cannot be empty.")
    if is_url(src):
        return src
    if Path(src).expanduser().exists():
        return src
    # Plain song title / artist text -> search YouTube top match automatically
    return f"ytsearch1:{src}"


def run_extraction_pipeline(
    source: str,
    out_root: Path,
    mode: str = "studio",
    vocal_model: str = DEFAULT_VOCAL_MODEL,
    multi_stem_model: str = DEFAULT_SIX_STEM_MODEL,
    dereverb: bool = True,
    karaoke: bool = False,
    target_bpm: Optional[float] = None,
    pitch: float = 0.0,
    align_downbeat: bool = False,
    max_duration: Optional[int] = None,
    keep_work: bool = False,
    on_progress: Optional[ProgressCallback] = None,
) -> PipelineResult:
    """Run full download -> MLX separation -> analysis -> 48kHz .scraft export."""
    t0 = time.perf_counter()
    resolved_source = normalize_source_input(source)
    out_root = out_root.resolve()
    work_root = out_root / "_work"
    work_root.mkdir(parents=True, exist_ok=True)

    def emit(stage: str, pct: int, msg: str) -> None:
        if on_progress:
            on_progress(stage, pct, msg)

    emit("download", 5, f"Downloading / ingesting audio from {resolved_source}...")
    track = ingest_audio(
        source=resolved_source,
        work_dir=work_root,
        sample_rate=44100,
        max_duration_sec=max_duration,
    )
    emit("download", 18, f"Audio ready: {track.title}")

    stems_work = work_root / "stems" / track.slug

    # Map separation step notifications into incremental progress percentages
    sep_pct = {"val": 20}

    def on_sep_step(msg: str) -> None:
        low = msg.lower()
        if "pass 1a" in low or "pass 1/2" in low or "single pass" in low:
            sep_pct["val"] = 24
        elif "pass 1b" in low:
            sep_pct["val"] = 42
        elif "blending" in low or "phase-inverted" in low:
            sep_pct["val"] = 56
        elif "pass 2" in low:
            sep_pct["val"] = 60
        elif "wiener" in low:
            sep_pct["val"] = 74
        elif "de-reverb" in low or "dereverb" in low:
            sep_pct["val"] = 78
        elif "karaoke" in low or "lead/backing" in low:
            sep_pct["val"] = 82
        else:
            sep_pct["val"] = min(83, sep_pct["val"] + 3)
        emit("separate", sep_pct["val"], msg)

    sep = separate_track(
        audio_path=track.audio_path,
        stems_work_dir=stems_work,
        mode=mode,
        vocal_model=vocal_model,
        multi_stem_model=multi_stem_model,
        dereverb=dereverb,
        karaoke=karaoke,
        on_step=on_sep_step,
    )

    emit("analyze", 85, "Analyzing BPM, beats, sections, and musical key...")
    analysis = analyze_track(
        audio_path=track.audio_path,
        stems_dir=stems_work / "canonical",
        stems=sep.stems,
        on_step=lambda m: emit("analyze", 88, m),
    )

    effective_bpm = int(round(target_bpm if target_bpm is not None else analysis.bpm))
    project_name = f"{track.slug}_{effective_bpm}bpm"
    project_dir = out_root / project_name
    trim_sec = analysis.first_downbeat_sec if align_downbeat else 0.0

    emit("export", 92, f"Writing 48 kHz 24-bit phase-locked stems to {project_name}/Audio Files...")
    daw_stems, frames = prepare_daw_stems(
        stems=sep.stems,
        reference_mix=track.audio_path,
        out_audio_dir=project_dir / "Audio Files",
        target_sr=48000,
        source_bpm=analysis.bpm,
        target_bpm=target_bpm,
        pitch_semitones=pitch,
        trim_to_downbeat_sec=trim_sec,
        on_step=lambda m: emit("export", 95, m),
    )

    emit("export", 97, f"Exporting Artcraft project {project_name}.scraft...")
    scraft_path = export_scraft_project(
        project_dir=project_dir,
        project_name=project_name,
        daw_stems=daw_stems,
        frames=frames,
        sample_rate=48000,
        source=track,
        separation=sep,
        analysis=analysis,
        target_bpm=target_bpm,
        pitch_semitones=pitch,
        trim_offset_sec=trim_sec,
    )

    if not keep_work:
        shutil.rmtree(stems_work, ignore_errors=True)

    elapsed = round(time.perf_counter() - t0, 2)
    emit("done", 100, f"Ready: {track.title} ({analysis.bpm} BPM · {analysis.key}) in {elapsed:.1f}s")

    return PipelineResult(
        project_id=project_name,
        project_dir=project_dir,
        scraft_path=scraft_path,
        source=track,
        separation=sep,
        analysis=analysis,
        daw_stems=daw_stems,
        frames=frames,
        elapsed_sec=elapsed,
    )
