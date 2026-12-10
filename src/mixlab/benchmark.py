"""Reproducible stem-separation quality benchmark suite (ground-truth + blind real-track)."""

from __future__ import annotations

import json
import os
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf
from scipy import signal


# Benchmark inputs live outside the repo (the fixture samples and the real tracks are not ours to ship).
# Point at your own copies with these environment variables; the defaults are relative to the checkout.
_REPO = Path(__file__).resolve().parents[2]
SAMPLES_DIR = Path(os.environ.get("MIXLAB_BENCHMARK_SAMPLES", _REPO / "benchmark_samples"))
_PROJECTS = Path(os.environ.get("MIXLAB_PROJECTS_DIR", _REPO / "projects"))
BUNT_VOCAL_PATH = Path(os.environ.get(
    "MIXLAB_BENCHMARK_VOCAL",
    _PROJECTS / "bunt_the_temper_trap_what_if_you_fly_sweet_disposition_87bpm" / "Audio Files" / "vocals_dry.wav",
))
ANTIDOTE_RAW_PATH = Path(os.environ.get(
    "MIXLAB_BENCHMARK_REAL_TRACK",
    _PROJECTS / "_work" / "downloads" / "murmur_tooth_lars_moston_antidote_chris_luno_remix.wav",
))


def _read_resample_stereo(path: Path, target_sr: int = 44100) -> np.ndarray:
    if not path.exists():
        raise FileNotFoundError(
            f"Benchmark input not found: {path}. Set MIXLAB_BENCHMARK_SAMPLES (fixture samples folder), "
            "MIXLAB_BENCHMARK_VOCAL and MIXLAB_BENCHMARK_REAL_TRACK to your own files."
        )
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    elif data.shape[1] > 2:
        data = data[:, :2]
    if sr != target_sr:
        gcd = int(np.gcd(sr, target_sr))
        data = signal.resample_poly(data, target_sr // gcd, sr // gcd, axis=0).astype(np.float32)
    return data


def _rms_db(x: np.ndarray) -> float:
    rms = float(np.sqrt(np.mean(np.square(x, dtype=np.float64))))
    if rms <= 1e-12:
        return -120.0
    return round(20.0 * float(np.log10(rms)), 2)


def build_ground_truth_house_fixture(fixture_dir: Path, sr: int = 44100) -> Dict[str, Path]:
    """Build a 24s 118 BPM house ground-truth mix from real studio DAW samples + dry vocals.

    - 0..16s: Active vocals + 4-on-the-floor drums + analog house bass + Juno/piano pads
    - 16..24s: Pure vocal-free house drop (vocals_gt == 0.0) to measure false vocal bleed
    """
    fixture_dir.mkdir(parents=True, exist_ok=True)
    dur_sec = 24.0
    n = int(dur_sec * sr)
    beat_s = 60.0 / 118.0
    beat_n = int(round(beat_s * sr))

    # 1. Drums (un-separated studio one-shots & loops from artcraft/audio/samples)
    drums = np.zeros((n, 2), dtype=np.float32)
    kick = _read_resample_stereo(SAMPLES_DIR / "real_pillow_kick_41hz.wav", sr)
    clap = _read_resample_stereo(SAMPLES_DIR / "real_clap_house.wav", sr)
    snare = _read_resample_stereo(SAMPLES_DIR / "v5_snare_brushed.wav", sr)
    shaker = _read_resample_stereo(SAMPLES_DIR / "real_shaker_loop_8bar_118bpm.wav", sr)

    def _add(dst: np.ndarray, src: np.ndarray, pos: int, gain: float = 1.0) -> None:
        if pos >= len(dst):
            return
        k = min(len(src), len(dst) - pos)
        dst[pos : pos + k] += src[:k] * gain

    num_beats = int(dur_sec / beat_s)
    for b in range(num_beats):
        pos = int(round(b * beat_s * sr))
        _add(drums, kick, pos, 0.88)  # 4-on-the-floor kick
        if b % 2 == 1:
            _add(drums, clap, pos, 0.62)  # house clap on 2 & 4
        if b % 4 == 3:
            _add(drums, snare, pos + beat_n // 2, 0.25)  # ghost snare

    # Tile real studio shaker loop across the whole 24s
    pos = 0
    while pos < n:
        _add(drums, shaker, pos, 0.42)
        pos += len(shaker)

    # 2. Analog sidechained house bass (118 BPM, warm sub + filtered sawtooth harmonics)
    t = np.arange(n, dtype=np.float64) / sr
    # 4-bar chord roots in Eb major / C minor feel: C2 (65.41), Ab1 (51.91), Bb1 (58.27), G1 (49.00)
    bar_s = 4.0 * beat_s
    notes_hz = [65.41, 51.91, 58.27, 49.00]
    freq = np.zeros(n, dtype=np.float64)
    for i in range(n):
        bar_idx = int((i / sr) / bar_s) % len(notes_hz)
        freq[i] = notes_hz[bar_idx]
    phase = 2.0 * np.pi * np.cumsum(freq) / sr
    # Sub + warm analog harmonics (2nd, 3rd, 4th)
    bass_mono = (
        0.65 * np.sin(phase)
        + 0.30 * np.sin(2.0 * phase + 0.2)
        + 0.14 * np.sin(3.0 * phase)
        + 0.06 * np.sin(4.0 * phase)
    )
    # 8th-note syncopated groove + subtle kick sidechain ducking
    beat_phase = ((t % beat_s) / beat_s)
    sidechain = 0.25 + 0.75 * np.clip(beat_phase / 0.22, 0.0, 1.0)
    eighth_env = 0.55 + 0.45 * np.exp(-((t % (beat_s * 0.5)) / 0.14))
    bass_mono = (bass_mono * sidechain * eighth_env).astype(np.float32) * 0.34
    bass = np.stack([bass_mono, bass_mono], axis=1)

    # 3. Other (real Juno-60 pad + vinyl strings + felt piano chords)
    other = np.zeros((n, 2), dtype=np.float32)
    juno = _read_resample_stereo(SAMPLES_DIR / "juno60_pad_c4.wav", sr)
    strings = _read_resample_stereo(SAMPLES_DIR / "vinyl_string_pad_c3.wav", sr)
    piano = _read_resample_stereo(SAMPLES_DIR / "felt_piano_c4.wav", sr)
    for bar in range(int(dur_sec / bar_s) + 1):
        p0 = int(round(bar * bar_s * sr))
        _add(other, juno, p0, 0.38)
        _add(other, strings, p0, 0.26)
        _add(other, piano, p0, 0.30)
        _add(other, piano, p0 + int(round(2.5 * beat_s * sr)), 0.22)

    # 4. Real dry vocals (active 0..16s, pure digital silence 16..24s)
    vocals = np.zeros((n, 2), dtype=np.float32)
    if BUNT_VOCAL_PATH.exists():
        v_raw = _read_resample_stereo(BUNT_VOCAL_PATH, sr)
        # BUNT chorus has dense rich vocals starting around 54s
        v_start = int(54.0 * sr)
        v_len = int(16.0 * sr)
        v_slice = v_raw[v_start : v_start + v_len].copy()
        # Normalize vocal RMS to realistic club vocal presence (-19 dB)
        v_rms = float(np.sqrt(np.mean(v_slice**2)) + 1e-12)
        target_rms = 10 ** (-19.0 / 20.0)
        v_slice *= target_rms / v_rms
        # Smooth 40ms fade-in / fade-out
        fade = int(0.04 * sr)
        v_slice[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)[:, None]
        v_slice[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)[:, None]
        vocals[: len(v_slice)] = v_slice

    inst = drums + bass + other
    mix = vocals + inst
    peak = float(np.max(np.abs(mix)))
    if peak > 0.92:
        scale = 0.92 / peak
        vocals *= scale
        drums *= scale
        bass *= scale
        other *= scale
        inst *= scale
        mix *= scale

    paths: Dict[str, Path] = {}
    for name, arr in [
        ("mix", mix),
        ("vocals", vocals),
        ("drums", drums),
        ("bass", bass),
        ("other", other),
        ("instrumental", inst),
    ]:
        out = fixture_dir / f"{name}.wav"
        sf.write(str(out), arr, sr, subtype="FLOAT")
        paths[name] = out
    return paths


def build_dense_club_fixture(fixture_dir: Path, sr: int = 44100) -> Dict[str, Path]:
    """Hard club-mastered 24s 124 BPM house fixture stressing bleed & dense frequency overlap.

    - Dense 4-on-the-floor kick + crisp clap + loud open hi-hat/shaker (8-16 kHz)
    - Sub + gritty mid-range Reese/acid bassline overlapping kick & synths
    - Bright detuned supersaw synth chords + stereo hall reverb right in the 300 Hz-5 kHz vocal band
    - Real dry vocals (0..16s active, 16..24s pure digital silence under full blasting club drop!)
    - Mastered loud (-9 dB RMS) with dense frequency masking
    """
    from pedalboard import Compressor, HighpassFilter, Pedalboard, Reverb

    fixture_dir.mkdir(parents=True, exist_ok=True)
    dur_sec = 24.0
    n = int(dur_sec * sr)
    beat_s = 60.0 / 124.0
    beat_n = int(round(beat_s * sr))
    bar_s = 4.0 * beat_s
    t = np.arange(n, dtype=np.float64) / sr

    def _add(dst: np.ndarray, src: np.ndarray, pos: int, gain: float = 1.0) -> None:
        if pos >= len(dst):
            return
        k = min(len(src), len(dst) - pos)
        dst[pos : pos + k] += src[:k] * gain

    # 1. Punchy club drums (kick + clap + offbeat bright shaker/hat + snare fills + room verb)
    drums = np.zeros((n, 2), dtype=np.float32)
    kick = _read_resample_stereo(SAMPLES_DIR / "real_pillow_kick_41hz.wav", sr)
    clap = _read_resample_stereo(SAMPLES_DIR / "real_clap_house.wav", sr)
    snare = _read_resample_stereo(SAMPLES_DIR / "v5_snare_brushed.wav", sr)
    shaker = _read_resample_stereo(SAMPLES_DIR / "real_shaker_loop_8bar_118bpm.wav", sr)

    rng = np.random.default_rng(42)
    # Crisp 909-style offbeat open hi-hat (6-15 kHz) — classic vocal-bleed stress test!
    hat_len = int(0.18 * sr)
    hat_noise = rng.standard_normal((hat_len, 2)).astype(np.float32)
    sos_hat = signal.butter(4, [6500.0, 15500.0], btype="bandpass", fs=sr, output="sos")
    hat_noise = signal.sosfilt(sos_hat, hat_noise, axis=0).astype(np.float32)
    hat_env = np.exp(-np.arange(hat_len, dtype=np.float32) / (0.045 * sr))[:, None]
    open_hat = hat_noise * hat_env * 0.55

    for b in range(int(dur_sec / beat_s)):
        pos = int(round(b * beat_s * sr))
        _add(drums, kick, pos, 0.95)
        _add(drums, open_hat, pos + beat_n // 2, 0.72)  # classic offbeat house hat
        if b % 2 == 1:
            _add(drums, clap, pos, 0.75)
        if b % 4 == 3:
            _add(drums, snare, pos + int(beat_n * 0.75), 0.35)
    pos = 0
    while pos < n:
        _add(drums, shaker, pos, 0.48)
        pos += len(shaker)

    drum_fx = Pedalboard([
        Compressor(threshold_db=-14.0, ratio=3.5, attack_ms=4.0, release_ms=70.0),
        Reverb(room_size=0.25, damping=0.5, wet_level=0.10, dry_level=0.95),
    ])
    drums = drum_fx(drums.T, sr).T.astype(np.float32)

    # 2. Gritty analog/Reese club bass (rich harmonics up to 800 Hz — tough bass/other boundary)
    notes_hz = [65.41, 51.91, 58.27, 49.00]
    freq = np.array([notes_hz[int((i / sr) / bar_s) % 4] for i in range(n)], dtype=np.float64)
    p1 = 2.0 * np.pi * np.cumsum(freq) / sr
    p2 = 2.0 * np.pi * np.cumsum(freq * 1.006) / sr  # detuned Reese layer
    raw_saw = np.zeros(n, dtype=np.float64)
    for h in range(1, 9):
        raw_saw += (1.0 / h) * (np.sin(h * p1) + 0.65 * np.sin(h * p2))
    sos_bass = signal.butter(3, 520.0, btype="lowpass", fs=sr, output="sos")
    bass_filt = signal.sosfilt(sos_bass, raw_saw)
    beat_phase = (t % beat_s) / beat_s
    sidechain = 0.18 + 0.82 * np.clip(beat_phase / 0.24, 0.0, 1.0)
    sixteenth_pump = 0.60 + 0.40 * np.exp(-((t % (beat_s * 0.5)) / 0.11))
    bass_l = (bass_filt * sidechain * sixteenth_pump).astype(np.float32) * 0.30
    bass_r = (np.roll(bass_filt, 12) * sidechain * sixteenth_pump).astype(np.float32) * 0.30
    bass = np.stack([bass_l, bass_r], axis=1)

    # 3. Dense stereo supersaw chords + Juno pad + felt piano + lush reverb (heavy 300Hz-6kHz vocal overlap!)
    other = np.zeros((n, 2), dtype=np.float32)
    juno = _read_resample_stereo(SAMPLES_DIR / "juno60_pad_c4.wav", sr)
    strings = _read_resample_stereo(SAMPLES_DIR / "vinyl_string_pad_c3.wav", sr)
    piano = _read_resample_stereo(SAMPLES_DIR / "felt_piano_c4.wav", sr)
    for bar in range(int(dur_sec / bar_s) + 1):
        p0 = int(round(bar * bar_s * sr))
        _add(other, juno, p0, 0.45)
        _add(other, strings, p0, 0.35)
        _add(other, piano, p0, 0.38)
        _add(other, piano, p0 + int(round(1.5 * beat_s * sr)), 0.30)
        _add(other, piano, p0 + int(round(3.0 * beat_s * sr)), 0.30)

    # Detuned supersaw house chord stabs right in the vocal presence range (C4-Eb4-G4-Bb4)
    chord_freqs = [
        [261.63, 311.13, 392.00, 466.16],
        [207.65, 261.63, 311.13, 392.00],
        [233.08, 293.66, 349.23, 466.16],
        [196.00, 246.94, 293.66, 392.00],
    ]
    saw_l = np.zeros(n, dtype=np.float64)
    saw_r = np.zeros(n, dtype=np.float64)
    bar_idx_arr = (t / bar_s).astype(int) % 4
    for v_idx in range(4):
        f_arr = np.array([chord_freqs[b][v_idx] for b in bar_idx_arr], dtype=np.float64)
        for detune, pan in [(-0.008, 0.2), (0.0, 0.5), (0.008, 0.8)]:
            ph = 2.0 * np.pi * np.cumsum(f_arr * (1.0 + detune)) / sr
            wave = sum((1.0 / h) * np.sin(h * ph) for h in range(1, 7))
            saw_l += wave * (1.0 - pan) * 0.035
            saw_r += wave * pan * 0.035
    stab_env = 0.25 + 0.75 * np.exp(-((t % (beat_s * 1.5)) / 0.22))
    saw_stereo = np.stack([saw_l * stab_env * sidechain, saw_r * stab_env * sidechain], axis=1).astype(np.float32)
    other += saw_stereo

    other_fx = Pedalboard([
        HighpassFilter(cutoff_frequency_hz=140.0),
        Reverb(room_size=0.58, damping=0.45, wet_level=0.30, dry_level=0.85, width=1.0),
    ])
    other = other_fx(other.T, sr).T.astype(np.float32)

    # 4. Real vocals with lush hall verb (0..16s active, 16..24s STRICT ZERO silence!)
    vocals = np.zeros((n, 2), dtype=np.float32)
    if BUNT_VOCAL_PATH.exists():
        v_raw = _read_resample_stereo(BUNT_VOCAL_PATH, sr)
        v_slice = v_raw[int(54.0 * sr) : int(70.0 * sr)].copy()
        v_rms = float(np.sqrt(np.mean(v_slice**2)) + 1e-12)
        v_slice *= (10 ** (-16.5 / 20.0)) / v_rms
        fade = int(0.05 * sr)
        v_slice[:fade] *= np.linspace(0.0, 1.0, fade, dtype=np.float32)[:, None]
        v_slice[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)[:, None]
        vocals[: len(v_slice)] = v_slice

    inst = drums + bass + other
    mix = vocals + inst
    peak = float(np.max(np.abs(mix)))
    if peak > 0.96:
        scale = 0.96 / peak
        vocals *= scale
        drums *= scale
        bass *= scale
        other *= scale
        inst *= scale
        mix *= scale

    paths: Dict[str, Path] = {}
    for name, arr in [
        ("mix", mix),
        ("vocals", vocals),
        ("drums", drums),
        ("bass", bass),
        ("other", other),
        ("instrumental", inst),
    ]:
        out = fixture_dir / f"{name}.wav"
        sf.write(str(out), arr, sr, subtype="FLOAT")
        paths[name] = out
    return paths


def build_real_house_excerpt(out_path: Path, sr: int = 44100) -> Path:
    """Slice 30s (15s..45s) of untouched Antidote (Chris Luno Remix): vocal verse + vocal-free drop."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    raw = _read_resample_stereo(ANTIDOTE_RAW_PATH, sr)
    clip = raw[int(15.0 * sr) : int(45.0 * sr)]
    sf.write(str(out_path), clip, sr, subtype="FLOAT")
    return out_path


def compute_csdr(ref: np.ndarray, est: np.ndarray, sr: int = 44100, chunk_sec: float = 1.0) -> float:
    """MDX/SDX-standard chunked SDR (median across active 1s chunks)."""
    n = min(len(ref), len(est))
    ref, est = ref[:n].astype(np.float64), est[:n].astype(np.float64)
    c = int(chunk_sec * sr)
    sdrs: List[float] = []
    for i in range(0, n - c + 1, c):
        r = ref[i : i + c]
        e = est[i : i + c]
        r_pow = float(np.sum(r * r))
        if r_pow < 1e-6 * c:
            continue  # skip silent chunks per museval convention
        err_pow = float(np.sum((r - e) ** 2)) + 1e-12
        sdrs.append(10.0 * float(np.log10(r_pow / err_pow)))
    return round(float(np.median(sdrs)) if sdrs else 0.0, 2)


def compute_si_sdr(ref: np.ndarray, est: np.ndarray) -> float:
    """Global Scale-Invariant SDR (dB)."""
    n = min(len(ref), len(est))
    r = ref[:n].astype(np.float64).reshape(-1)
    e = est[:n].astype(np.float64).reshape(-1)
    r_pow = float(np.dot(r, r))
    if r_pow < 1e-12:
        return 0.0
    alpha = float(np.dot(e, r)) / (r_pow + 1e-12)
    proj = alpha * r
    noise = e - proj
    return round(10.0 * float(np.log10((np.dot(proj, proj) + 1e-12) / (np.dot(noise, noise) + 1e-12))), 2)


def compute_bleed_sir(
    ref_target: np.ndarray,
    ref_interferers: List[np.ndarray],
    est: np.ndarray,
) -> float:
    """Projection-based SIR (dB): ratio of target energy vs interfering-stem leakage in `est`."""
    n = min(len(ref_target), len(est), *(len(x) for x in ref_interferers))
    t = ref_target[:n].astype(np.float64).reshape(-1)
    e = est[:n].astype(np.float64).reshape(-1)
    # Build orthonormal basis of [target, interferers...]
    cols = [t] + [x[:n].astype(np.float64).reshape(-1) for x in ref_interferers]
    # Target projection
    t_proj = (np.dot(e, t) / (np.dot(t, t) + 1e-12)) * t
    # Interference projection via least-squares on interferers orthogonalized against target
    interf_mat = np.column_stack(cols[1:])
    # Remove any accidental target correlation
    t_unit = t / (np.linalg.norm(t) + 1e-12)
    interf_orth = interf_mat - np.outer(t_unit, t_unit @ interf_mat)
    coef, *_ = np.linalg.lstsq(interf_orth, e, rcond=None)
    e_interf = interf_orth @ coef
    p_sig = float(np.dot(t_proj, t_proj)) + 1e-12
    p_int = float(np.dot(e_interf, e_interf)) + 1e-12
    return round(10.0 * float(np.log10(p_sig / p_int)), 2)


def compute_hf_preservation_pct(ref: np.ndarray, est: np.ndarray, sr: int = 44100, cutoff_hz: float = 8000.0) -> float:
    """High-frequency air preservation (8-16 kHz RMS ratio in %)."""
    n = min(len(ref), len(est))
    sos = signal.butter(4, [cutoff_hz, min(16000.0, sr * 0.48)], btype="bandpass", fs=sr, output="sos")
    r_hf = signal.sosfilt(sos, ref[:n], axis=0)
    e_hf = signal.sosfilt(sos, est[:n], axis=0)
    r_rms = float(np.sqrt(np.mean(r_hf**2))) + 1e-12
    e_rms = float(np.sqrt(np.mean(e_hf**2)))
    return round(100.0 * (e_rms / r_rms), 1)


def compute_envelope_corr(a: np.ndarray, b: np.ndarray, sr: int = 44100, hop_ms: float = 50.0) -> float:
    """Pearson correlation of 50ms RMS energy envelopes between two stems (lower = less bleed)."""
    n = min(len(a), len(b))
    hop = max(1, int(sr * hop_ms / 1000.0))
    m = n // hop
    if m < 4:
        return 0.0
    ea = np.sqrt(np.mean(a[: m * hop].reshape(m, hop, -1) ** 2, axis=(1, 2)))
    eb = np.sqrt(np.mean(b[: m * hop].reshape(m, hop, -1) ** 2, axis=(1, 2)))
    if np.std(ea) < 1e-9 or np.std(eb) < 1e-9:
        return 0.0
    return round(float(np.corrcoef(ea, eb)[0, 1]), 3)


def evaluate_ground_truth(
    gt_paths: Dict[str, Path],
    est_stems: Dict[str, Path],
    elapsed_sec: float,
    sr: int = 44100,
) -> Dict[str, object]:
    """Evaluate separated stems against ground-truth stems."""
    gt = {k: _read_resample_stereo(p, sr) for k, p in gt_paths.items()}
    est = {k: _read_resample_stereo(p, sr) for k, p in est_stems.items()}

    # Fold 6-stem guitar/piano into `other` for 4-stem ground-truth parity
    other_est = est.get("other", np.zeros_like(gt["other"])).copy()
    for extra in ("guitar", "piano"):
        if extra in est:
            n = min(len(other_est), len(est[extra]))
            other_est[:n] += est[extra][:n]

    inst_est = np.zeros_like(gt["instrumental"])
    for k in ("drums", "bass", "guitar", "piano", "other"):
        if k in est:
            n = min(len(inst_est), len(est[k]))
            inst_est[:n] += est[k][:n]

    est_4 = {
        "vocals": est["vocals"],
        "drums": est["drums"],
        "bass": est["bass"],
        "other": other_est,
    }

    csdr: Dict[str, float] = {}
    sisdr: Dict[str, float] = {}
    sir: Dict[str, float] = {}

    for k in ("vocals", "drums", "bass", "other"):
        interferers = [gt[j] for j in ("vocals", "drums", "bass", "other") if j != k]
        csdr[k] = compute_csdr(gt[k], est_4[k], sr)
        sisdr[k] = compute_si_sdr(gt[k], est_4[k])
        sir[k] = compute_bleed_sir(gt[k], interferers, est_4[k])

    csdr["instrumental"] = compute_csdr(gt["instrumental"], inst_est, sr)
    sisdr["instrumental"] = compute_si_sdr(gt["instrumental"], inst_est)
    csdr["mean_4stem"] = round(float(np.mean([csdr[k] for k in ("vocals", "drums", "bass", "other")])), 2)
    sir["mean_4stem"] = round(float(np.mean([sir[k] for k in ("vocals", "drums", "bass", "other")])), 2)

    # Silent vocal floor (16.5s..23.5s where gt vocals == 0)
    v_silent = est["vocals"][int(16.5 * sr) : int(23.5 * sr)]
    silent_vocal_floor_db = _rms_db(v_silent)

    # High-freq air preservation on active vocal region (0.5s..15.5s)
    vocal_air_pct = compute_hf_preservation_pct(
        gt["vocals"][int(0.5 * sr) : int(15.5 * sr)],
        est["vocals"][int(0.5 * sr) : int(15.5 * sr)],
        sr,
    )

    # Reconstruction null residual: mix - (vocals + drums + bass + guitar + piano + other)
    recon = np.zeros_like(gt["mix"])
    for k in ("vocals", "drums", "bass", "guitar", "piano", "other"):
        if k in est:
            n = min(len(recon), len(est[k]))
            recon[:n] += est[k][:n]
    null_residual_db = _rms_db(gt["mix"] - recon)

    return {
        "csdr": csdr,
        "sisdr": sisdr,
        "sir": sir,
        "silent_vocal_floor_db": silent_vocal_floor_db,
        "vocal_air_8_16khz_pct": vocal_air_pct,
        "null_residual_db": null_residual_db,
        "elapsed_sec": round(elapsed_sec, 2),
        "rtf": round(elapsed_sec / 24.0, 2),
    }


def evaluate_real_house(
    mix_path: Path,
    est_stems: Dict[str, Path],
    elapsed_sec: float,
    sr: int = 44100,
) -> Dict[str, object]:
    """Reference-free diagnostics on 30s Antidote (Chris Luno Remix): 0-16s verse + 16-30s vocal-free drop."""
    mix = _read_resample_stereo(mix_path, sr)
    est = {k: _read_resample_stereo(p, sr) for k, p in est_stems.items()}

    recon = np.zeros_like(mix)
    for k in ("vocals", "drums", "bass", "guitar", "piano", "other"):
        if k in est:
            n = min(len(recon), len(est[k]))
            recon[:n] += est[k][:n]
    null_residual_db = _rms_db(mix - recon)

    # Antidote drop (17s..29s in our 15..45s excerpt == 32s..44s in song) has NO vocals!
    v_drop = est["vocals"][int(17.0 * sr) : int(29.0 * sr)]
    drop_vocal_bleed_db = _rms_db(v_drop)
    v_verse = est["vocals"][int(1.0 * sr) : int(14.0 * sr)]
    verse_vocal_rms_db = _rms_db(v_verse)
    vocal_drop_rejection_db = round(verse_vocal_rms_db - drop_vocal_bleed_db, 2)

    drums_bass_corr = compute_envelope_corr(est["drums"], est["bass"], sr)
    vocals_other_corr = compute_envelope_corr(est["vocals"], est["other"], sr)

    return {
        "null_residual_db": null_residual_db,
        "drop_vocal_bleed_db": drop_vocal_bleed_db,
        "verse_vocal_rms_db": verse_vocal_rms_db,
        "vocal_drop_rejection_db": vocal_drop_rejection_db,
        "drums_bass_corr": drums_bass_corr,
        "vocals_other_corr": vocals_other_corr,
        "elapsed_sec": round(elapsed_sec, 2),
        "rtf": round(elapsed_sec / 30.0, 2),
    }
