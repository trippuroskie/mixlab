# stem-remix

Native Apple Silicon (**MLX**) music stem extraction, musical structure/key analysis, tempo/pitch warping, reproducible quality benchmarking, and **Artcraft (`.scraft`)** DAW project builder.

## What It Does

1. **YouTube / Local Ingestion (`yt-dlp` + `ffmpeg`)**: Downloads highest-quality audio (with automatic EJS challenge solving via `deno`/`node`) or ingests local WAV/FLAC/MP3 files into 44.1 kHz 24-bit stereo WAV.
2. **Multi-Pass SOTA Separation (`mlx-audio-separator` on Apple Silicon Metal)**:
   - **`studio` mode (highest fidelity & bleed rejection)**:
     - **Pass 1A + 1B**: Dual-architecture vocal STFT ensemble combining `mel_band_roformer_kim_ft2_bleedless_unwa.ckpt` (`0.55`) and BS-RoFormer ViperX-1297 (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`, `0.45`) with an air-preserving `11.5 kHz` consensus crossover and float32 `-6 dB` headroom.
     - **Exact Float32 Phase Subtraction**: Computes `Instrumental = Original - Vocals` with zero peak-normalization drift.
     - **Pass 2**: `BS-Roformer-SW.ckpt` (`overlap=12`) splits the vocal-free instrumental into **drums, bass, guitar, piano, and other**.
     - **Lossless STFT Wiener Closure**: Redistributes reconstruction residuals by time-frequency power ownership (`Original - sum(stems) < -150 dB` in float32, `-129 dB` in 24-bit WAV).
   - **`pro` mode (default, faster)**:
     - **Pass 1**: `mel_band_roformer_kim_ft2_bleedless_unwa.ckpt` (float32 headroom) → exact phase subtraction → **Pass 2**: `BS-Roformer-SW.ckpt` (`overlap=12`) → lossless STFT Wiener closure.
   - **Optional Cleanup**:
     - `--dereverb`: `dereverb_mel_band_roformer_anvuew_sdr_19.1729.ckpt` isolates dry vocals (`vocals_dry`) + exact phase-consistent reverb tail (`vocals_reverb`).
     - `--karaoke`: `mel_band_roformer_karaoke_becruily.ckpt` splits lead vs. backing vocals.
   - **`fast` mode**: Single-pass 6-stem `BS-Roformer-SW.ckpt` (float32 headroom + Wiener closure).
   - **`4stem` mode**: Lightweight `htdemucs_ft.yaml` fallback.
   - All `.ckpt` checkpoints are converted once and cached permanently as native MLX `.safetensors`.
3. **Musical Analysis (`all-in-one-mlx` + `librosa`)**:
   - Reuses pre-extracted stems (no duplicate Demucs pass) to extract **BPM, beats, downbeats, and song sections** (`intro`, `verse`, `chorus`, `bridge`, `outro`).
   - Runs Krumhansl-Schmuckler key estimation on harmonic stems (`piano + guitar + bass + other`).
4. **48 kHz Int24 Phase-Locked Export & Artcraft (`.scraft`) Project**:
   - Optionally time-stretches (`--target-bpm`) and pitch-shifts (`--pitch`) via `pedalboard.time_stretch` (formant-preserving on vocals, crisp transients on drums).
   - Writes a ready-to-open `.scraft` project with `Audio Files/*.wav` (48 kHz 24-bit stereo), color-coded tracks, auto-muted near-silent stems & reference A/B track, tempo, key signature, structural timeline markers, and `metadata.json`.

## Usage

```bash
cd /Users/trippuroskie/Desktop/projects-new/stem-remix

# Single YouTube track (studio dual-arch ensemble + vocal dereverb)
uv run stem-remix run "https://www.youtube.com/watch?v=uIyae0a22V8" --mode studio --dereverb

# Batch multiple YouTube tracks (optionally warped to a unified remix BPM)
uv run stem-remix batch \
  "https://www.youtube.com/watch?v=OZIASU4ZaqM" \
  "https://www.youtube.com/watch?v=uIyae0a22V8" \
  --mode studio --dereverb

# Match a song to 124 BPM and shift up +2 semitones, trimmed to bar 1 downbeat
uv run stem-remix run "https://www.youtube.com/watch?v=..." --target-bpm 124 --pitch 2 --align-downbeat

# Build a tempo-, key-, and chorus-aligned mashup (.scraft + preview mix) from two projects or YouTube URLs
uv run stem-remix mashup \
  projects/arutani_we_don_t_know_rezident_remix_125bpm \
  projects/murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm \
  --bpm 124 --align chorus

# Launch the interactive component Web UI (Original vs. Stems synchronized mixer + waveforms)
uv run stem-remix ui --port 8780

# Run reproducible stem quality benchmarks (cSDR, SIR, Silent-Drop Floor, Air %, Null Residual)
uv run stem-remix benchmark --mode pro --mode studio --real

# List or extract recently liked songs from the local Spotify desktop cache
uv run stem-remix spotify-liked --limit 20

# List available MLX checkpoints
uv run stem-remix models --filter roformer
```
