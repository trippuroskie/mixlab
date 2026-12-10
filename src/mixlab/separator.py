"""Apple Silicon MLX multi-pass stem separation with float32 headroom, STFT ensembling, and lossless Wiener conservation."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Optional

import numpy as np
import soundfile as sf
from mlx_audio_separator.core import Separator
from scipy import signal

# Curated top MLX-native RoFormer checkpoints (Apple Silicon Metal)
DEFAULT_VOCAL_MODEL = "mel_band_roformer_kim_ft2_bleedless_unwa.ckpt"
DEFAULT_ENSEMBLE_VOCAL_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
DEFAULT_SIX_STEM_MODEL = "BS-Roformer-SW.ckpt"
DEFAULT_DEREVERB_MODEL = "dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt"
DEFAULT_KARAOKE_MODEL = "mel_band_roformer_karaoke_becruily.ckpt"
DEFAULT_FOUR_STEM_MODEL = "htdemucs_ft.yaml"


@dataclass
class SeparationResult:
    """Extracted stem file paths and diagnostic metrics."""

    stems: Dict[str, Path]
    mode: str
    models_used: list[str] = field(default_factory=list)
    stem_rms_db: Dict[str, float] = field(default_factory=dict)
    residual_null_db: Optional[float] = None


def _read_stereo_float(path: Path) -> tuple[np.ndarray, int]:
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    elif data.shape[1] > 2:
        data = data[:, :2]
    return data, sr


def _rms_db(audio: np.ndarray) -> float:
    rms = float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))
    if rms <= 1e-12:
        return -120.0
    return round(20.0 * float(np.log10(rms)), 2)


def _classify_stem_filename(path: Path) -> str:
    """Extract canonical stem label from mlx-audio-separator output naming `..._(Stem)_...`."""
    name = path.stem.lower()
    # Use the LAST parenthesized tag so chained passes don't match an earlier pass's stem tag.
    matches = re.findall(r"_\(([^)]+)\)", name)
    tag = matches[-1].strip().lower() if matches else name

    aliases = {
        "no drum-bass": "no_drum_bass",
        "drum-bass": "drum_bass",
        "no vocals": "instrumental",
        "no reverb": "noreverb",
        "no dry": "wet",
        "vocals": "vocals",
        "vocal": "vocals",
        "instrumental": "instrumental",
        "inst": "instrumental",
        "drums": "drums",
        "drum": "drums",
        "bass": "bass",
        "guitar": "guitar",
        "piano": "piano",
        "other": "other",
        "noreverb": "noreverb",
        "reverb": "reverb",
        "dry": "dry",
        "karaoke": "backing",
    }
    for key, canonical in aliases.items():
        if tag == key:
            return canonical
    for key, canonical in aliases.items():
        if key in tag:
            return canonical
    return re.sub(r"[^a-z0-9]+", "_", tag).strip("_")


def _run_model_headroom(
    audio: np.ndarray,
    sr: int,
    model_filename: str,
    out_dir: Path,
    headroom_scale: float = 0.5,
    overlap: int = 8,
) -> Dict[str, np.ndarray]:
    """Run an MLX separation model with -6 dB float32 headroom.

    Scaling the input by 0.5 into a 32-bit float WAV forces mlx-audio-separator to:
      1. Preserve float32 precision on output (avoiding 16-bit quantization), and
      2. Avoid internal peak-normalization gain shifts that otherwise corrupt phase subtraction.
    """
    out_dir = out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    in_wav = out_dir / "_input_f32.wav"
    sf.write(str(in_wav), (audio * headroom_scale).astype(np.float32), sr, subtype="FLOAT")

    sep = Separator(
        log_level=logging.WARNING,
        output_dir=str(out_dir),
        output_format="WAV",
        normalization_threshold=1.0,
        sample_rate=sr,
        mdxc_params={
            "segment_size": 256,
            "override_model_segment_size": False,
            "batch_size": 1,
            "overlap": overlap,
            "pitch_shift": 0,
        },
        save_converted_safetensors=True,
    )
    sep.load_model(model_filename=model_filename)
    raw_outputs = sep.separate(str(in_wav))

    n = len(audio)
    result: Dict[str, np.ndarray] = {}
    for item in raw_outputs:
        p = Path(item)
        if not p.is_absolute():
            p = out_dir / p
        label = _classify_stem_filename(p)
        data, _ = _read_stereo_float(p)
        aligned = np.zeros((n, 2), dtype=np.float32)
        m = min(n, len(data))
        aligned[:m] = data[:m] / headroom_scale
        result[label] = aligned
    return result


def _stft_vocal_ensemble(
    v_mel: np.ndarray,
    v_bs: np.ndarray,
    sr: int = 44100,
    w_mel: float = 0.55,
    n_fft: int = 4096,
    hop: int = 1024,
    high_min_hz: float = 11500.0,
) -> np.ndarray:
    """Air-preserving dual-architecture vocal ensemble (Mel-Band Bleedless + BS-RoFormer ViperX-1297).

    - Vocal core + air (120 Hz – 11.5 kHz): weighted complex average (0.55 Mel-Band + 0.45 ViperX-1297)
      to maximize cSDR and vocal air without hollowness.
    - Sub-bass (<120 Hz) & ultra-high cymbal zone (>11.5 kHz): blends toward min-magnitude consensus so
      kick/bass thumps and hi-hat/shaker bleed present in only one model are cleanly rejected.
    """
    n = min(len(v_mel), len(v_bs))
    out = np.zeros((n, 2), dtype=np.float32)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    low_t = np.clip((freqs - 85.0) / 70.0, 0.0, 1.0)
    high_t = np.clip((high_min_hz + 2500.0 - freqs) / 2500.0, 0.0, 1.0)
    core_w = (low_t * high_t)[:, None]
    w_bs = 1.0 - w_mel

    for ch in range(2):
        _, _, Z1 = signal.stft(v_mel[:n, ch], fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
        _, _, Z2 = signal.stft(v_bs[:n, ch], fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
        Z_avg = w_mel * Z1 + w_bs * Z2
        mag_min = np.minimum(np.abs(Z1), np.abs(Z2))
        mag_avg = np.abs(Z_avg)
        phase = np.exp(1j * np.angle(Z_avg))
        mag_out = core_w * mag_avg + (1.0 - core_w) * (0.20 * mag_avg + 0.80 * mag_min)
        _, rec = signal.istft(mag_out * phase, fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
        out[:n, ch] = rec[:n].astype(np.float32)
    return out


def _wiener_conserve_energy(
    mix: np.ndarray,
    stems: Dict[str, np.ndarray],
    sr: int = 44100,
    n_fft: int = 4096,
    hop: int = 1024,
) -> Dict[str, np.ndarray]:
    """Redistribute exact reconstruction residual across primary stems via STFT Wiener power weights.

    Recovers faint transients/harmonics into whichever stem owns each time-frequency bin and
    closes the sum to machine precision (`Original - sum(stems) < -150 dB`).
    """
    keys = list(stems.keys())
    n = len(mix)
    sum_stems = sum(stems[k][:n] for k in keys)
    residual = mix[:n] - sum_stems
    out = {k: stems[k][:n].copy() for k in keys}

    for ch in range(2):
        _, _, Z_res = signal.stft(residual[:, ch], fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
        Z_list = []
        pow_list = []
        for k in keys:
            _, _, Zk = signal.stft(out[k][:, ch], fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
            Z_list.append(Zk)
            pow_list.append((np.abs(Zk) ** 2) + 1e-12)
        pow_sum = sum(pow_list)
        for idx, k in enumerate(keys):
            w = pow_list[idx] / pow_sum
            Z_new = Z_list[idx] + w * Z_res
            _, rec = signal.istft(Z_new, fs=sr, nperseg=n_fft, noverlap=n_fft - hop)
            out[k][:, ch] = rec[:n].astype(np.float32)

    # Exact time-domain closure eliminates tiny STFT edge epsilon
    final_res = mix[:n] - sum(out[k] for k in keys)
    target_k = "other" if "other" in out else keys[-1]
    out[target_k] = (out[target_k] + final_res).astype(np.float32)
    return out


def separate_track(
    audio_path: Path,
    stems_work_dir: Path,
    mode: str = "pro",
    vocal_model: str = DEFAULT_VOCAL_MODEL,
    multi_stem_model: str = DEFAULT_SIX_STEM_MODEL,
    dereverb: bool = False,
    karaoke: bool = False,
    on_step=None,
) -> SeparationResult:
    """Extract remix-ready stems using Apple Silicon MLX RoFormer models.

    Modes:
      - `studio`: Pass 1 dual-architecture vocal STFT ensemble (Mel-Band Kim FT2 Bleedless +
        BS-RoFormer ViperX-1297, air-tuned 11.5 kHz crossover) with float32 headroom → exact phase
        subtraction → Pass 2 BS-Roformer-SW 6-stem split (`overlap=12`) → lossless STFT Wiener
        energy conservation.
      - `pro`: Pass 1 Mel-Band RoFormer Kim FT2 Bleedless vocal extraction (float32 headroom) →
        exact phase subtraction → Pass 2 BS-Roformer-SW 6-stem split (`overlap=12`) → lossless
        Wiener conservation.
      - `fast`: Single-pass BS-RoFormer-SW 6-stem split (float32 headroom + Wiener conservation).
      - `4stem`: Single-pass HTDemucs-FT 4-stem split.
    """
    stems_work_dir = stems_work_dir.resolve()
    stems_work_dir.mkdir(parents=True, exist_ok=True)
    final_dir = stems_work_dir / "canonical"
    final_dir.mkdir(parents=True, exist_ok=True)

    def notify(msg: str) -> None:
        if on_step:
            on_step(msg)

    models_used: list[str] = []
    primary_arrays: Dict[str, np.ndarray] = {}
    extra_arrays: Dict[str, np.ndarray] = {}

    orig_audio, orig_sr = _read_stereo_float(audio_path)

    if mode == "4stem":
        notify(f"Separating 4 stems with {DEFAULT_FOUR_STEM_MODEL} (MLX)...")
        out = _run_model_headroom(orig_audio, orig_sr, DEFAULT_FOUR_STEM_MODEL, stems_work_dir / "pass1_4stem")
        models_used.append(DEFAULT_FOUR_STEM_MODEL)
        for name in ("vocals", "drums", "bass", "other"):
            if name in out:
                primary_arrays[name] = out[name]

    elif mode == "fast":
        notify(f"Separating 6 stems in single pass with {multi_stem_model} (MLX, float32 headroom)...")
        out = _run_model_headroom(orig_audio, orig_sr, multi_stem_model, stems_work_dir / "pass1_6stem")
        models_used.append(multi_stem_model)
        for name in ("vocals", "drums", "bass", "guitar", "piano", "other"):
            if name in out:
                primary_arrays[name] = out[name]

    elif mode in ("pro", "studio"):
        if mode == "studio":
            notify(f"Pass 1A/3: Extracting bleedless vocals with {vocal_model} (MLX)...")
            p1_mel = _run_model_headroom(orig_audio, orig_sr, vocal_model, stems_work_dir / "pass1a_vocals_mel")
            models_used.append(vocal_model)

            notify(f"Pass 1B/3: Extracting full-body vocals with {DEFAULT_ENSEMBLE_VOCAL_MODEL} (MLX)...")
            p1_bs = _run_model_headroom(
                orig_audio, orig_sr, DEFAULT_ENSEMBLE_VOCAL_MODEL, stems_work_dir / "pass1b_vocals_bs"
            )
            models_used.append(DEFAULT_ENSEMBLE_VOCAL_MODEL)

            notify("Blending dual-architecture vocal STFT ensemble (Mel-Band + ViperX-1297, 11.5 kHz air)...")
            vocals_arr = _stft_vocal_ensemble(p1_mel["vocals"], p1_bs["vocals"], orig_sr)
        else:
            notify(f"Pass 1/2: Extracting bleedless vocals with {vocal_model} (MLX, float32 headroom)...")
            p1_out = _run_model_headroom(orig_audio, orig_sr, vocal_model, stems_work_dir / "pass1_vocals")
            models_used.append(vocal_model)
            if "vocals" not in p1_out:
                raise RuntimeError(f"Expected vocals output from {vocal_model}, got: {list(p1_out.keys())}")
            vocals_arr = p1_out["vocals"]

        primary_arrays["vocals"] = vocals_arr

        # Exact float32 phase-inverted residual subtraction (zero peak-normalization drift)
        notify("Computing exact float32 phase-inverted instrumental residual...")
        inst_clean = (orig_audio - vocals_arr).astype(np.float32)

        step_label = "Pass 2/3" if mode == "studio" else "Pass 2/2"
        notify(f"{step_label}: Splitting clean instrumental into 5 stems with {multi_stem_model} (MLX, overlap=12)...")
        p2_out = _run_model_headroom(
            inst_clean, orig_sr, multi_stem_model, stems_work_dir / "pass2_inst_6stem", overlap=12
        )
        models_used.append(multi_stem_model)

        for name in ("drums", "bass", "guitar", "piano", "other"):
            if name in p2_out:
                primary_arrays[name] = p2_out[name]

        # Fold any tiny vocal-slot residual from Pass 2 into `other`
        if "vocals" in p2_out and "other" in primary_arrays:
            primary_arrays["other"] = (primary_arrays["other"] + p2_out["vocals"]).astype(np.float32)
    else:
        raise ValueError(f"Unknown mode '{mode}'. Choose 'studio', 'pro', 'fast', or '4stem'.")

    # Lossless STFT Wiener residual conservation across primary stems
    if primary_arrays:
        notify("Applying STFT Wiener energy-conserving residual closure...")
        primary_arrays = _wiener_conserve_energy(orig_audio, primary_arrays, orig_sr)

    # Optional Pass 3A: Vocal dereverb (float32 headroom)
    if dereverb and "vocals" in primary_arrays:
        notify(f"Cleanup: De-reverbing vocals with {DEFAULT_DEREVERB_MODEL} (MLX)...")
        dv_out = _run_model_headroom(
            primary_arrays["vocals"], orig_sr, DEFAULT_DEREVERB_MODEL, stems_work_dir / "pass3_dereverb"
        )
        models_used.append(DEFAULT_DEREVERB_MODEL)
        dry_arr = dv_out.get("noreverb") if "noreverb" in dv_out else dv_out.get("dry")
        if dry_arr is not None:
            extra_arrays["vocals_dry"] = dry_arr
            # Exact phase-consistent reverb tail (`vocals - vocals_dry`)
            extra_arrays["vocals_reverb"] = (primary_arrays["vocals"] - dry_arr).astype(np.float32)

    # Optional Pass 3B: Lead vs. Backing vocals (Karaoke split)
    if karaoke and "vocals" in primary_arrays:
        notify(f"Cleanup: Splitting lead/backing vocals with {DEFAULT_KARAOKE_MODEL} (MLX)...")
        kar_input = extra_arrays.get("vocals_dry", primary_arrays["vocals"])
        k_out = _run_model_headroom(kar_input, orig_sr, DEFAULT_KARAOKE_MODEL, stems_work_dir / "pass3_karaoke")
        models_used.append(DEFAULT_KARAOKE_MODEL)
        if "vocals" in k_out:
            extra_arrays["vocals_lead"] = k_out["vocals"]
        backing = k_out.get("instrumental") if "instrumental" in k_out else k_out.get("backing")
        if backing is not None:
            extra_arrays["vocals_backing"] = backing

    # Write standardized canonical 24-bit WAVs (44.1 kHz) so all-in-one-mlx & exporter consume them directly
    canonical_stems: Dict[str, Path] = {}
    stem_rms_db: Dict[str, float] = {}
    primary_sum = np.zeros_like(orig_audio, dtype=np.float64)

    for name, arr in {**primary_arrays, **extra_arrays}.items():
        if name in primary_arrays:
            primary_sum += arr.astype(np.float64)
        out_path = final_dir / f"{name}.wav"
        sf.write(str(out_path), np.clip(arr, -1.0, 1.0), orig_sr, subtype="PCM_24")
        canonical_stems[name] = out_path
        stem_rms_db[name] = _rms_db(arr)

    residual_null_db = _rms_db((orig_audio.astype(np.float64) - primary_sum).astype(np.float32))

    return SeparationResult(
        stems=canonical_stems,
        mode=mode,
        models_used=models_used,
        stem_rms_db=stem_rms_db,
        residual_null_db=residual_null_db,
    )
