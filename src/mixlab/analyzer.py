"""Musical analysis (BPM, beats, structure, key) and high-quality 48kHz stem preparation."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Dict, List, Optional

import librosa
import numpy as np
import soundfile as sf
from pedalboard import time_stretch
from pedalboard.io import AudioFile

# Krumhansl-Schmuckler key profiles (major & minor)
_MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
_PITCH_CLASSES_FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
_PITCH_CLASSES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


@dataclass
class SegmentInfo:
    start: float
    end: float
    label: str


@dataclass
class TrackAnalysis:
    bpm: float
    key: str
    key_confidence: float
    beats: List[float]
    downbeats: List[float]
    segments: List[SegmentInfo]
    first_downbeat_sec: float
    duration_sec: float

    def to_dict(self) -> dict:
        return {
            "bpm": self.bpm,
            "key": self.key,
            "key_confidence": self.key_confidence,
            "first_downbeat_sec": self.first_downbeat_sec,
            "duration_sec": self.duration_sec,
            "num_beats": len(self.beats),
            "num_downbeats": len(self.downbeats),
            "segments": [asdict(s) for s in self.segments],
            "beats": self.beats,
            "downbeats": self.downbeats,
        }


def detect_key(audio_paths: List[Path]) -> tuple[str, float]:
    """Detect musical key from harmonic stems (piano/guitar/bass/other) via CQT chroma."""
    mixed: Optional[np.ndarray] = None
    sr = 22050
    for path in audio_paths:
        if not path.exists():
            continue
        y, _ = librosa.load(str(path), sr=sr, mono=True)
        if mixed is None:
            mixed = y
        else:
            n = min(len(mixed), len(y))
            mixed = mixed[:n] + y[:n]

    if mixed is None or len(mixed) == 0:
        return "C major", 0.0

    chroma = librosa.feature.chroma_cqt(y=mixed, sr=sr)
    chroma_mean = np.mean(chroma, axis=1)
    if np.allclose(chroma_mean, 0):
        return "C major", 0.0

    best_score = -1e9
    best_key = "C major"
    for i in range(12):
        maj_rot = np.roll(_MAJOR_PROFILE, i)
        min_rot = np.roll(_MINOR_PROFILE, i)
        maj_corr = float(np.corrcoef(chroma_mean, maj_rot)[0, 1])
        min_corr = float(np.corrcoef(chroma_mean, min_rot)[0, 1])
        if maj_corr > best_score:
            best_score = maj_corr
            note = _PITCH_CLASSES_FLAT[i] if i in (1, 3, 6, 8, 10) else _PITCH_CLASSES_SHARP[i]
            best_key = f"{note} major"
        if min_corr > best_score:
            best_score = min_corr
            note = _PITCH_CLASSES_SHARP[i] if i in (1, 6, 8) else _PITCH_CLASSES_FLAT[i]
            best_key = f"{note} minor"

    return best_key, round(max(0.0, best_score), 3)


def analyze_track(
    audio_path: Path,
    stems_dir: Path,
    stems: Dict[str, Path],
    on_step=None,
) -> TrackAnalysis:
    """Run all-in-one-mlx structure/beat analysis (reusing pre-computed stems) + key detection."""
    if on_step:
        on_step("Analyzing BPM, beats, downbeats, and song structure (all-in-one-mlx)...")

    info = sf.info(str(audio_path))
    duration_sec = float(info.frames) / float(info.samplerate)

    bpm: float
    beats: List[float]
    downbeats: List[float]
    segments: List[SegmentInfo]

    try:
        import allin1_mlx

        # Pass pre-extracted stems so all-in-one-mlx skips Demucs completely!
        res = allin1_mlx.analyze(
            paths=audio_path,
            stems_dir=stems_dir,
            keep_byproducts=False,
            multiprocess=False,
        )
        bpm = round(float(res.bpm), 2)
        beats = [round(float(b), 4) for b in res.beats]
        downbeats = [round(float(d), 4) for d in res.downbeats]
        segments = [
            SegmentInfo(
                start=round(float(seg.start), 4),
                end=round(float(seg.end), 4),
                label=str(seg.label),
            )
            for seg in res.segments
        ]
    except Exception as exc:
        # Graceful fallback using librosa beat tracking if all-in-one-mlx hits an issue
        if on_step:
            on_step(f"all-in-one-mlx fallback ({exc}); running librosa beat tracker...")
        y, sr = librosa.load(str(audio_path), sr=22050, mono=True)
        tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
        bpm_val = float(np.asarray(tempo).reshape(-1)[0])
        bpm = round(bpm_val, 2)
        beats = [round(float(t), 4) for t in librosa.frames_to_time(beat_frames, sr=sr)]
        downbeats = beats[::4]
        segments = [SegmentInfo(start=0.0, end=round(duration_sec, 4), label="full")]

    # Key detection on harmonic stems (excludes drums & vocal pitch bends for sharper accuracy)
    if on_step:
        on_step("Detecting musical key from harmonic stems...")
    harmonic_paths = [stems[k] for k in ("piano", "guitar", "bass", "other") if k in stems]
    if not harmonic_paths:
        harmonic_paths = [audio_path]
    key, key_conf = detect_key(harmonic_paths)

    first_downbeat = downbeats[0] if downbeats else (beats[0] if beats else 0.0)

    return TrackAnalysis(
        bpm=bpm,
        key=key,
        key_confidence=key_conf,
        beats=beats,
        downbeats=downbeats,
        segments=segments,
        first_downbeat_sec=first_downbeat,
        duration_sec=round(duration_sec, 4),
    )


def prepare_daw_stems(
    stems: Dict[str, Path],
    reference_mix: Path,
    out_audio_dir: Path,
    target_sr: int = 48000,
    source_bpm: float = 120.0,
    target_bpm: Optional[float] = None,
    pitch_semitones: float = 0.0,
    trim_to_downbeat_sec: Optional[float] = None,
    on_step=None,
) -> tuple[Dict[str, Path], int]:
    """Resample (and optionally time-stretch/pitch-shift) all stems to phase-locked 48kHz Int24 WAVs.

    Returns:
        (mapping of stem_name -> output WAV path in out_audio_dir, exact_frame_count)
    """
    out_audio_dir.mkdir(parents=True, exist_ok=True)
    stretch_factor = 1.0
    if target_bpm is not None and source_bpm > 0:
        stretch_factor = float(target_bpm) / float(source_bpm)

    needs_warp = abs(stretch_factor - 1.0) > 1e-4 or abs(pitch_semitones) > 1e-4

    all_inputs: Dict[str, Path] = dict(stems)
    all_inputs["reference_mix"] = reference_mix

    rendered: Dict[str, np.ndarray] = {}
    for name, src in all_inputs.items():
        if on_step and needs_warp:
            on_step(f"Warping & resampling '{name}' to {target_sr} Hz...")
        with AudioFile(str(src)).resampled_to(target_sr) as f:
            audio = f.read(f.frames)  # shape: (channels, samples), float32
        if audio.shape[0] == 1:
            audio = np.repeat(audio, 2, axis=0)
        elif audio.shape[0] > 2:
            audio = audio[:2, :]

        if trim_to_downbeat_sec and trim_to_downbeat_sec > 0.0:
            trim_samples = int(round(trim_to_downbeat_sec * target_sr))
            if trim_samples < audio.shape[1]:
                audio = audio[:, trim_samples:]

        if needs_warp:
            is_vocal = "vocal" in name
            is_drums = name == "drums"
            stem_pitch = 0.0 if is_drums else pitch_semitones
            audio = time_stretch(
                audio,
                samplerate=target_sr,
                stretch_factor=stretch_factor,
                pitch_shift_in_semitones=stem_pitch,
                preserve_formants=is_vocal,
                transient_mode="crisp" if is_drums else "mixed",
            )

        rendered[name] = audio

    # Guarantee 100% identical frame counts across all stems for phase-locked DAW editing
    min_frames = min(arr.shape[1] for arr in rendered.values())
    out_paths: Dict[str, Path] = {}
    for name, arr in rendered.items():
        clipped = np.clip(arr[:, :min_frames], -1.0, 1.0)
        out_path = out_audio_dir / f"{name}.wav"
        # soundfile expects (samples, channels)
        sf.write(str(out_path), clipped.T, target_sr, subtype="PCM_24")
        out_paths[name] = out_path

    return out_paths, int(min_frames)
