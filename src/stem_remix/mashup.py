"""Tempo-, key-, and chorus-aligned mashup builder producing combined Artcraft (.scraft) projects."""

from __future__ import annotations

import json
import math
import subprocess
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf
from pedalboard import Compressor, HighpassFilter, Limiter, Pedalboard, Reverb, time_stretch
from pedalboard.io import AudioFile

from stem_remix.analyzer import SegmentInfo, TrackAnalysis, analyze_track
from stem_remix.downloader import TrackSource, ingest_audio, slugify
from stem_remix.separator import (
    DEFAULT_SIX_STEM_MODEL,
    DEFAULT_VOCAL_MODEL,
    SeparationResult,
    separate_track,
)

_NOTE_TO_PC = {
    "C": 0,
    "B#": 0,
    "C#": 1,
    "DB": 1,
    "D": 2,
    "D#": 3,
    "EB": 3,
    "E": 4,
    "FB": 4,
    "F": 5,
    "E#": 5,
    "F#": 6,
    "GB": 6,
    "G": 7,
    "G#": 8,
    "AB": 8,
    "A": 9,
    "A#": 10,
    "BB": 10,
    "B": 11,
    "CB": 11,
}
_PC_TO_MAJOR = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_PC_TO_MINOR = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"]


@dataclass
class LoadedProject:
    slug: str
    title: str
    project_dir: Optional[Path]
    stems: Dict[str, Path]
    reference_mix: Path
    stem_rms_db: Dict[str, float]
    analysis: TrackAnalysis
    source_url: Optional[str] = None


@dataclass
class MashupPlan:
    target_bpm: float
    vocal_stretch: float
    inst_stretch: float
    vocal_pitch_semitones: int
    inst_pitch_semitones: int
    key_explanation: str
    target_key: str
    vocal_anchor_sec: float
    inst_anchor_sec: float
    align_mode: str


def parse_key(key_str: str) -> Tuple[int, str]:
    """Parse a key string like 'C# minor' or 'Db major' -> (pitch_class 0..11, 'major'|'minor')."""
    parts = key_str.strip().split()
    if not parts:
        return 0, "major"
    root = parts[0].upper()
    mode = "minor" if (len(parts) > 1 and "min" in parts[1].lower()) else "major"
    pc = _NOTE_TO_PC.get(root, 0)
    return pc, mode


def format_key(pc: int, mode: str) -> str:
    pc = pc % 12
    note = _PC_TO_MINOR[pc] if mode == "minor" else _PC_TO_MAJOR[pc]
    return f"{note} {mode}"


def compute_key_shift(vocal_key: str, inst_key: str) -> Tuple[int, str]:
    """Compute shortest signed semitone shift [-6, +5] aligning vocal scale diatonically to instrumental key.

    Uses relative major/minor equivalence (Camelot wheel) so minor vocals over major instrumentals
    (or vice versa) share the exact same diatonic pitch set with minimal pitch distortion.
    """
    v_pc, v_mode = parse_key(vocal_key)
    i_pc, i_mode = parse_key(inst_key)

    # Convert both to their relative-major scale root (major stays r, minor becomes r + 3)
    v_maj = v_pc if v_mode == "major" else (v_pc + 3) % 12
    i_maj = i_pc if i_mode == "major" else (i_pc + 3) % 12

    shift = ((i_maj - v_maj + 6) % 12) - 6
    shifted_vocal_key = format_key(v_pc + shift, v_mode)

    if v_mode == i_mode:
        rel = f"exact match with {inst_key}"
    elif v_mode == "major" and i_mode == "minor":
        rel = f"relative major of {inst_key}"
    else:
        rel = f"relative minor of {inst_key}"

    sign = "+" if shift >= 0 else ""
    explanation = f"{vocal_key} ({sign}{shift} st -> {shifted_vocal_key}, {rel})"
    return shift, explanation


def refined_bpm(analysis: TrackAnalysis) -> float:
    """Compute precise floating-point BPM from the beat grid when beats are regular.

    `all-in-one-mlx` rounds its top-level `bpm` to an integer, which can be off by
    ~0.5–1.0 BPM (e.g. reporting 125 for a 124.00 BPM house track) and cause beat
    drift across a 3-minute mashup. A linear fit over the beat timestamps recovers
    the true tempo to <0.01 BPM.
    """
    beats = analysis.beats
    if len(beats) < 16:
        return float(analysis.bpm)
    b = np.asarray(beats, dtype=np.float64)
    diffs = np.diff(b)
    med = float(np.median(diffs))
    if med <= 0.1:
        return float(analysis.bpm)
    # Only trust linear regression if beats are steady (IQR / median < 8%)
    iqr = float(np.percentile(diffs, 75) - np.percentile(diffs, 25))
    if (iqr / med) > 0.08:
        return float(analysis.bpm)
    slope, _ = np.polyfit(np.arange(len(b), dtype=np.float64), b, 1)
    if slope <= 0.1:
        return float(analysis.bpm)
    grid_bpm = 60.0 / float(slope)
    # Guard against half/double-time disagreement with reported BPM
    if abs(grid_bpm - analysis.bpm) <= max(3.5, 0.04 * analysis.bpm):
        return round(grid_bpm, 2)
    return float(analysis.bpm)


def choose_target_bpm(
    vocal_bpm: float,
    inst_bpm: float,
    requested_bpm: Optional[float] = None,
) -> Tuple[float, float, float]:
    """Choose a musical target BPM minimizing rubberband stretch distortion.

    Returns (target_bpm, vocal_stretch_factor, inst_stretch_factor).
    """
    if requested_bpm is not None and requested_bpm > 0:
        return round(requested_bpm, 2), requested_bpm / vocal_bpm, requested_bpm / inst_bpm

    # Direct match if within +/- 16%
    ratio = inst_bpm / vocal_bpm
    if 0.84 <= ratio <= 1.16:
        return round(inst_bpm, 2), ratio, 1.0

    # Half-time / double-time check
    for mult in (0.5, 2.0):
        r2 = (inst_bpm * mult) / vocal_bpm
        if 0.84 <= r2 <= 1.16:
            return round(inst_bpm, 2), r2, 1.0

    # Otherwise meet at geometric midpoint so neither song stretches aggressively
    mid = round(math.sqrt(vocal_bpm * inst_bpm))
    return float(mid), mid / vocal_bpm, mid / inst_bpm


def _nearest_downbeat(target_sec: float, downbeats: List[float]) -> float:
    if not downbeats:
        return target_sec
    return min(downbeats, key=lambda d: abs(d - target_sec))


def find_alignment_anchor(analysis: TrackAnalysis, align_mode: str = "chorus") -> float:
    """Return anchor timestamp in seconds (first chorus downbeat or bar-1 downbeat)."""
    if align_mode == "chorus":
        for seg in analysis.segments:
            if seg.label.strip().lower() == "chorus":
                return _nearest_downbeat(seg.start, analysis.downbeats)
    return analysis.first_downbeat_sec


def _rms_db(audio_ch_first: np.ndarray) -> float:
    rms = float(np.sqrt(np.mean(np.square(audio_ch_first, dtype=np.float64))))
    if rms <= 1e-10:
        return -100.0
    return round(20.0 * float(np.log10(rms)), 2)


def load_or_extract_project(
    source: str,
    work_root: Path,
    mode: str = "pro",
    dereverb: bool = True,
    on_step=None,
) -> LoadedProject:
    """Load an already-extracted project directory, or ingest+separate a YouTube URL / audio file."""
    candidate = Path(source).expanduser()
    if candidate.is_dir() and (candidate / "metadata.json").exists():
        meta = json.loads((candidate / "metadata.json").read_text(encoding="utf-8"))
        a = meta["analysis"]
        analysis = TrackAnalysis(
            bpm=float(a["bpm"]),
            key=str(a["key"]),
            key_confidence=float(a.get("key_confidence", 0.0)),
            beats=[float(x) for x in a.get("beats", [])],
            downbeats=[float(x) for x in a.get("downbeats", [])],
            segments=[SegmentInfo(**s) for s in a.get("segments", [])],
            first_downbeat_sec=float(a.get("first_downbeat_sec", 0.0)),
            duration_sec=float(a.get("duration_sec", 0.0)),
        )
        stems: Dict[str, Path] = {}
        ref_mix: Optional[Path] = None
        for k, v in meta.get("daw_stems", {}).items():
            p = Path(v)
            if not p.exists():
                p = candidate / "Audio Files" / Path(v).name
            if k == "reference_mix":
                ref_mix = p
            else:
                stems[k] = p
        if ref_mix is None:
            ref_mix = candidate / "Audio Files" / "reference_mix.wav"
        src_info = meta.get("source", {})
        return LoadedProject(
            slug=src_info.get("slug") or slugify(candidate.name),
            title=src_info.get("title") or candidate.name,
            project_dir=candidate,
            stems=stems,
            reference_mix=ref_mix,
            stem_rms_db=meta.get("separation", {}).get("stem_rms_db", {}),
            analysis=analysis,
            source_url=src_info.get("source_url"),
        )

    # Not an existing project folder -> run full ingest + separation + analysis
    if on_step:
        on_step(f"Extracting stems for new source: {source}")
    track = ingest_audio(source=source, work_dir=work_root, sample_rate=44100)
    stems_work = work_root / "stems" / track.slug
    sep = separate_track(
        audio_path=track.audio_path,
        stems_work_dir=stems_work,
        mode=mode,
        vocal_model=DEFAULT_VOCAL_MODEL,
        multi_stem_model=DEFAULT_SIX_STEM_MODEL,
        dereverb=dereverb,
        karaoke=False,
        on_step=on_step,
    )
    analysis = analyze_track(
        audio_path=track.audio_path,
        stems_dir=stems_work / "canonical",
        stems=sep.stems,
        on_step=on_step,
    )
    return LoadedProject(
        slug=track.slug,
        title=track.title,
        project_dir=None,
        stems=sep.stems,
        reference_mix=track.audio_path,
        stem_rms_db=sep.stem_rms_db,
        analysis=analysis,
        source_url=track.source_url,
    )


def _load_and_warp(
    path: Path,
    target_sr: int,
    stretch_factor: float,
    pitch_semitones: float,
    is_vocal: bool,
    is_drums: bool,
) -> np.ndarray:
    """Read stereo audio at target_sr and apply Rubber Band stretch/pitch via Pedalboard."""
    with AudioFile(str(path)).resampled_to(target_sr) as f:
        audio = f.read(f.frames)  # (channels, samples)
    if audio.shape[0] == 1:
        audio = np.repeat(audio, 2, axis=0)
    elif audio.shape[0] > 2:
        audio = audio[:2, :]

    stem_pitch = 0.0 if is_drums else float(pitch_semitones)
    if abs(stretch_factor - 1.0) > 1e-4 or abs(stem_pitch) > 1e-4:
        audio = time_stretch(
            audio,
            samplerate=target_sr,
            stretch_factor=stretch_factor,
            pitch_shift_in_semitones=stem_pitch,
            preserve_formants=is_vocal,
            transient_mode="crisp" if is_drums else "mixed",
        )
    return audio.astype(np.float32)


def _place_on_timeline(audio: np.ndarray, offset_samples: int, total_frames: int) -> np.ndarray:
    """Shift stereo (2, N) audio by signed offset_samples onto a fixed-length timeline."""
    out = np.zeros((2, total_frames), dtype=np.float32)
    src_start = max(0, -offset_samples)
    dst_start = max(0, offset_samples)
    avail_src = audio.shape[1] - src_start
    avail_dst = total_frames - dst_start
    copy_len = min(avail_src, avail_dst)
    if copy_len > 0:
        out[:, dst_start : dst_start + copy_len] = audio[:, src_start : src_start + copy_len]
    return out


def render_mashup_preview(
    vocal_audio: np.ndarray,
    inst_tracks: List[np.ndarray],
    sr: int,
    out_wav: Path,
    chorus_sec: float,
    out_chorus_mp3: Optional[Path] = None,
) -> Tuple[Path, Optional[Path]]:
    """Render a polished stereo mashup preview using Pedalboard DSP (HPF + comp + glue verb + limiter)."""
    inst_sum = np.zeros_like(vocal_audio, dtype=np.float32)
    for arr in inst_tracks:
        n = min(inst_sum.shape[1], arr.shape[1])
        inst_sum[:, :n] += arr[:, :n]

    # Gentle vocal mixing chain so dry vocals glue into the new instrumental bed
    vocal_chain = Pedalboard([
        HighpassFilter(cutoff_frequency_hz=95.0),
        Compressor(threshold_db=-18.0, ratio=3.0, attack_ms=8.0, release_ms=90.0),
        Reverb(room_size=0.35, damping=0.6, wet_level=0.14, dry_level=0.92, width=0.8),
    ])
    v_proc = vocal_chain(vocal_audio, sr)

    # Auto-balance vocal RMS against instrumental RMS (target vocal ~+1.5 dB over bed in active regions)
    v_active = v_proc[:, np.mean(np.abs(v_proc), axis=0) > 0.015]
    i_active = inst_sum[:, np.mean(np.abs(inst_sum), axis=0) > 0.015]
    if v_active.shape[1] > sr and i_active.shape[1] > sr:
        v_rms = float(np.sqrt(np.mean(v_active**2)))
        i_rms = float(np.sqrt(np.mean(i_active**2)))
        if v_rms > 1e-6 and i_rms > 1e-6:
            target_ratio = 0.85  # crisp vocal presence without burying drums
            gain = np.clip((i_rms * target_ratio) / v_rms, 0.55, 1.8)
            v_proc = v_proc * float(gain)

    mix = (inst_sum * 0.85) + v_proc
    master = Pedalboard([Limiter(threshold_db=-1.0, release_ms=80.0)])
    mastered = np.clip(master(mix, sr), -1.0, 1.0)

    out_wav.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(out_wav), mastered.T, sr, subtype="PCM_24")

    mp3_path: Optional[Path] = None
    if out_chorus_mp3 is not None and shutil.which("ffmpeg"):
        start_s = max(0.0, chorus_sec - 1.0)
        cmd = [
            "ffmpeg",
            "-y",
            "-ss",
            f"{start_s:.2f}",
            "-t",
            "25",
            "-i",
            str(out_wav),
            "-b:a",
            "192k",
            str(out_chorus_mp3),
            "-loglevel",
            "error",
        ]
        subprocess.run(cmd, check=True)
        mp3_path = out_chorus_mp3

    return out_wav, mp3_path


def create_mashup(
    vocal_source: str,
    inst_source: str,
    out_root: Path,
    target_bpm: Optional[float] = None,
    vocal_pitch: Optional[int] = None,
    inst_pitch: int = 0,
    align_mode: str = "chorus",
    mode: str = "pro",
    on_step=None,
) -> Tuple[Path, MashupPlan, Path, Optional[Path]]:
    """Build a tempo-, key-, and chorus-aligned mashup Artcraft (.scraft) project + preview audio."""
    from stem_remix.scraft_exporter import export_mashup_scraft

    def notify(msg: str) -> None:
        if on_step:
            on_step(msg)

    work_root = out_root / "_work"
    work_root.mkdir(parents=True, exist_ok=True)

    notify("Loading Song A (vocal source)...")
    proj_a = load_or_extract_project(vocal_source, work_root, mode=mode, dereverb=True, on_step=on_step)
    notify("Loading Song B (instrumental source)...")
    proj_b = load_or_extract_project(inst_source, work_root, mode=mode, dereverb=True, on_step=on_step)

    bpm_a = refined_bpm(proj_a.analysis)
    bpm_b = refined_bpm(proj_b.analysis)
    bpm, v_stretch, i_stretch = choose_target_bpm(bpm_a, bpm_b, target_bpm)

    if vocal_pitch is not None:
        v_pitch = int(vocal_pitch)
        key_expl = f"Manual vocal pitch shift ({v_pitch:+d} st) onto {proj_b.analysis.key}"
    else:
        v_pitch, key_expl = compute_key_shift(proj_a.analysis.key, proj_b.analysis.key)
        if inst_pitch:
            v_pitch += inst_pitch
            key_expl += f" (+ inst {inst_pitch:+d} st)"

    i_pc, i_mode = parse_key(proj_b.analysis.key)
    target_key = format_key(i_pc + inst_pitch, i_mode)

    v_anchor = find_alignment_anchor(proj_a.analysis, align_mode)
    i_anchor = find_alignment_anchor(proj_b.analysis, align_mode)

    plan = MashupPlan(
        target_bpm=bpm,
        vocal_stretch=round(v_stretch, 4),
        inst_stretch=round(i_stretch, 4),
        vocal_pitch_semitones=v_pitch,
        inst_pitch_semitones=inst_pitch,
        key_explanation=key_expl,
        target_key=target_key,
        vocal_anchor_sec=v_anchor,
        inst_anchor_sec=i_anchor,
        align_mode=align_mode,
    )

    notify(
        f"Mashup plan: {bpm} BPM (A x{v_stretch:.3f}, B x{i_stretch:.3f}) | "
        f"Key: {key_expl} | Align ({align_mode}): A@{v_anchor:.2f}s -> B@{i_anchor:.2f}s"
    )

    target_sr = 48000
    a_short = proj_a.slug[:24].strip("_")
    b_short = proj_b.slug[:24].strip("_")
    project_name = f"mashup_{a_short}_x_{b_short}_{int(round(bpm))}bpm"
    project_dir = out_root / project_name
    audio_dir = project_dir / "Audio Files"
    audio_dir.mkdir(parents=True, exist_ok=True)

    from concurrent.futures import ThreadPoolExecutor

    # Warp Song B (instrumental bed) stems in parallel (Pedalboard releases GIL)
    notify("Warping Song B (instrumental) stems to target BPM in parallel...")
    b_warped: Dict[str, np.ndarray] = {}
    b_keys = [
        k for k in ("drums", "bass", "guitar", "piano", "other", "vocals_dry", "vocals")
        if k in proj_b.stems and proj_b.stem_rms_db.get(k, 0.0) >= -60.0
    ]
    with ThreadPoolExecutor(max_workers=6) as pool:
        b_futures = {
            k: pool.submit(
                _load_and_warp,
                proj_b.stems[k],
                target_sr,
                i_stretch,
                inst_pitch,
                "vocal" in k,
                k == "drums",
            )
            for k in b_keys
        }
        b_futures["reference_mix"] = pool.submit(
            _load_and_warp, proj_b.reference_mix, target_sr, i_stretch, inst_pitch, False, False
        )
        for k, fut in b_futures.items():
            b_warped[k] = fut.result()
    total_frames = min(arr.shape[1] for arr in b_warped.values())

    # Compute sample offset aligning Song A's warped anchor to Song B's warped anchor
    b_anchor_warped_sec = i_anchor / i_stretch
    a_anchor_warped_sec = v_anchor / v_stretch
    a_offset_samples = int(round((b_anchor_warped_sec - a_anchor_warped_sec) * target_sr))

    # Warp & align Song A (vocal source) stems in parallel
    notify(f"Warping & pitch-shifting Song A (vocal) stems ({v_pitch:+d} st, formant-preserved)...")
    a_warped: Dict[str, np.ndarray] = {}
    a_keys = [
        k for k in ("vocals_dry", "vocals", "vocals_reverb", "drums", "bass", "guitar", "piano", "other")
        if k in proj_a.stems and proj_a.stem_rms_db.get(k, 0.0) >= -60.0
    ]
    with ThreadPoolExecutor(max_workers=6) as pool:
        a_futures = {
            k: pool.submit(
                _load_and_warp,
                proj_a.stems[k],
                target_sr,
                v_stretch,
                v_pitch,
                "vocal" in k,
                k == "drums",
            )
            for k in a_keys
        }
        a_futures["reference_mix"] = pool.submit(
            _load_and_warp, proj_a.reference_mix, target_sr, v_stretch, v_pitch, False, False
        )
        for k, fut in a_futures.items():
            a_warped[k] = _place_on_timeline(fut.result(), a_offset_samples, total_frames)

    # Write all aligned 48kHz 24-bit WAVs and track specs
    track_entries = []
    vocal_lead_key = "vocals_dry" if "vocals_dry" in a_warped else "vocals"
    active_inst_arrays: List[np.ndarray] = []

    def _write_stem(file_stem: str, arr: np.ndarray, display: str, color: List[int], active: bool, group_tag: str) -> None:
        clipped = np.clip(arr[:, :total_frames], -1.0, 1.0)
        rms = _rms_db(clipped)
        wav_path = audio_dir / f"{file_stem}.wav"
        sf.write(str(wav_path), clipped.T, target_sr, subtype="PCM_24")
        muted = (not active) or (rms < -60.0)
        comment = f"{group_tag} | RMS: {rms:.1f} dB" + (" (near-silent, auto-muted)" if rms < -60.0 else "")
        track_entries.append(
            {
                "key": file_stem,
                "name": display,
                "wav_path": wav_path,
                "color": color,
                "muted": muted,
                "rms_db": rms,
                "group": group_tag,
                "comment": comment,
                "is_mashup_vocal": (file_stem == f"a_{vocal_lead_key}"),
            }
        )

    # 1. Active Mashup Vocal from Song A
    _write_stem(
        f"a_{vocal_lead_key}",
        a_warped[vocal_lead_key],
        f"[A] Vocals (Dry)" if vocal_lead_key == "vocals_dry" else "[A] Vocals",
        [240, 118, 142],
        active=True,
        group_tag=f"Song A ({proj_a.title[:28]})",
    )

    # 2. Active Instrumental Bed from Song B
    b_inst_specs = [
        ("drums", "[B] Drums", [86, 132, 214]),
        ("bass", "[B] Bass", [152, 102, 214]),
        ("guitar", "[B] Guitar", [224, 152, 78]),
        ("piano", "[B] Piano", [92, 178, 146]),
        ("other", "[B] Other / Synths", [86, 174, 182]),
    ]
    for k, disp, col in b_inst_specs:
        if k in b_warped:
            arr = b_warped[k][:, :total_frames]
            _write_stem(f"b_{k}", arr, disp, col, active=True, group_tag=f"Song B ({proj_b.title[:28]})")
            if _rms_db(arr) >= -60.0:
                active_inst_arrays.append(arr)

    # 3. Muted Remix Palette (extra non-silent stems from Song A + Song B vocals + references)
    if vocal_lead_key == "vocals_dry" and "vocals" in a_warped:
        _write_stem("a_vocals", a_warped["vocals"], "[A] Vocals (Original)", [196, 98, 128], active=False, group_tag="Song A")
    for k, disp, col in [
        ("drums", "[A] Drums", [72, 108, 168]),
        ("bass", "[A] Bass", [124, 86, 172]),
        ("guitar", "[A] Guitar", [186, 128, 68]),
        ("piano", "[A] Piano", [76, 142, 118]),
        ("other", "[A] Other", [72, 142, 152]),
    ]:
        if k in a_warped and _rms_db(a_warped[k]) >= -60.0:
            _write_stem(f"a_{k}", a_warped[k], disp, col, active=False, group_tag="Song A Palette")

    b_voc_key = "vocals_dry" if "vocals_dry" in b_warped else ("vocals" if "vocals" in b_warped else None)
    if b_voc_key:
        _write_stem(f"b_{b_voc_key}", b_warped[b_voc_key], "[B] Vocals (Muted)", [188, 102, 164], active=False, group_tag="Song B Palette")

    _write_stem("b_reference_mix", b_warped["reference_mix"], "[B] Reference Mix", [120, 120, 120], active=False, group_tag="Song B Reference")
    _write_stem("a_reference_mix", a_warped["reference_mix"], "[A] Reference Mix", [105, 105, 105], active=False, group_tag="Song A Reference")

    # 4. Render polished stereo mashup preview WAV + 25s chorus MP3
    notify("Rendering polished stereo mashup preview (Pedalboard DSP)...")
    preview_wav, chorus_mp3 = render_mashup_preview(
        vocal_audio=a_warped[vocal_lead_key][:, :total_frames],
        inst_tracks=active_inst_arrays,
        sr=target_sr,
        out_wav=audio_dir / "mashup_preview.wav",
        chorus_sec=b_anchor_warped_sec,
        out_chorus_mp3=project_dir / "mashup_chorus_preview.mp3",
    )

    # 5. Export combined .scraft + metadata.json
    scraft_path = export_mashup_scraft(
        project_dir=project_dir,
        project_name=project_name,
        track_entries=track_entries,
        frames=total_frames,
        sample_rate=target_sr,
        proj_a=proj_a,
        proj_b=proj_b,
        plan=plan,
        preview_wav=preview_wav,
        chorus_lock_sec=b_anchor_warped_sec,
    )

    return scraft_path, plan, preview_wav, chorus_mp3
