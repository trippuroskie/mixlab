# MixLab

> Split any song into studio-quality stems on your Mac, then mix them on two decks — by hand, or by asking your AI agent to DJ.

[![License: MIT](https://img.shields.io/badge/license-MIT-6e5aff?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon-111827?style=flat-square&logo=apple)](#requirements)
[![Python](https://img.shields.io/badge/python-3.11%20%7C%203.12-3776ab?style=flat-square)](pyproject.toml)
[![MCP](https://img.shields.io/badge/MCP-38%20tools-0ea5e9?style=flat-square)](#connect-an-agent-mcp)

<p align="center">
  <img src="docs/assets/blend.gif" alt="MixLab's Mix view running a 4-bar stem blend from deck A into deck B: the new song's drums come in, the bass swaps over and the old deck fades out, on beat" width="900" />
  <br />
  <sub>A 4-bar <code>blend</code> from deck A into deck B, scheduled on the beat by one agent tool call.</sub>
</p>

> **For music you have the right to use.** MixLab runs entirely on your computer and is meant for
> personal practice, remixing and research. Downloading from YouTube may break its terms or
> copyright law where you live; you are responsible for what you extract and share.

## Overview

MixLab is three things that share one library:

- **An extractor.** Paste a YouTube link or a local file. MLX models on Apple Silicon split it into
  vocals, drums, bass, guitar, piano and other (optionally dry vocals and reverb, or lead and backing),
  then find the tempo, beats, downbeats, key and song sections (intro, verse, chorus, bridge, outro).
- **A Studio.** Every stem on its own lane against the song's sections, with solo, mute, gain and
  meters, and an instant A/B against the original mix to hear what the separation changed.
- **A Mix view.** Two decks with beat sync, key lock, loops, hot cues and per-stem buttons, a
  three-band mixer with filters, and transitions that land on the beat: blend (swap stems across
  songs), fade, rise, melt and slam. Up next suggests songs that fit by key and tempo, and Auto DJ
  keeps a set going.

And a fourth, optional: **an MCP server** that gives a local coding agent (Claude Code, Codex,
Claude Desktop, Cursor and others) the same controls. You can ask it to play a set, and it loads,
syncs and schedules every transition in your open MixLab window while you watch or take over.

<p align="center">
  <img src="docs/assets/studio.jpg" alt="MixLab's Studio view: one song's stems on colour-coded lanes under its sections, with solo, mute, gain and meters" width="900" />
</p>

## Requirements

| | |
|---|---|
| Computer | Mac with Apple Silicon (M1 or newer). Separation runs on the GPU through MLX. |
| Tools | [uv](https://docs.astral.sh/uv/), `ffmpeg`, and `deno` or `node` (YouTube downloads) |
| Browser | Chrome or another Chromium browser (tested); Safari and Firefox should work but are untested |
| Disk | Several GB of models, downloaded on first use (about 10 GB with every mode and cleanup option), plus about 600 MB per extracted song |

## Quick start

```sh
git clone https://github.com/trippuroskie/mixlab.git mixlab
cd mixlab
uv run mixlab ui          # opens MixLab at http://127.0.0.1:8780
```

Paste a YouTube link (or a path to a WAV, FLAC or MP3) into the box at the top left and press
**Extract**. The first run downloads the models. Each song is saved as a folder in `projects/`,
which isn't committed.

**Extraction quality** is the chip under the search box:

| Mode | What it runs | Use it for |
|---|---|---|
| Studio | Two vocal models blended, then a 6-stem pass | The cleanest stems, with the least bleed |
| Pro | One vocal model, then a 6-stem pass | The default balance of quality and speed |
| Fast | One 6-stem pass | Quick previews |

## Connect an agent (MCP)

Click **Agent** in the MixLab header for setup with this checkout's exact path filled in, or add it
yourself:

```sh
# Claude Code (or just open Claude Code in this folder: .mcp.json registers it)
claude mcp add mixlab -- uv --directory /path/to/mixlab run mixlab mcp

# Codex
codex mcp add mixlab -- uv --directory /path/to/mixlab run mixlab mcp
```

For desktop apps (Claude Desktop, Cursor and others), add this to the app's MCP config and restart it:

```json
{
  "mcpServers": {
    "mixlab": {
      "command": "uv",
      "args": ["--directory", "/path/to/mixlab", "run", "mixlab", "mcp"]
    }
  }
}
```

Desktop apps don't always see your shell's `PATH`; if the server doesn't start, use the full path
from `which uv`. Then start a new session and ask something like:

> *Open MixLab and play a 20-minute set from my library, mixing on the phrase.*

<p align="center">
  <img src="docs/assets/agent.jpg" alt="The Connect your agent panel with setup commands, example prompts and live connection status" width="420" />
</p>

**How it works.** The agent is much slower than a beat, so it never relies on timing its calls.
Every action takes an `at` (next bar, next phrase, a bar number, or a number of beats away) and
runs inside the page on the audio clock. A transition is a single `blend` call: MixLab loads the
song onto the free deck, matches tempo and phase, and schedules the whole move as a plan. The agent
can wait for a bar, a section or a plan to finish instead of polling. If you grab a control
during one of its fades, the fade stops and your move wins.

The MCP server uses no SDK (plain JSON-RPC over stdio) and starts MixLab if it isn't already
running. The web server accepts connections only from this machine and your local network.

## MixBench (experimental)

MixBench has AI agents DJ under identical conditions so you can compare how different models mix.
Each task gets a private MixLab server that sees only a fixed pool of songs, a fresh headless
browser, the same start state, the same prompt and the same amount of real time. The agent connects
over MCP with mixing tools only (no downloads, shell or web).

There are two kinds of task:

| Mode | The agent's job | Length |
|---|---|---|
| `handoff` (default) | A song is playing and ends in about 90 seconds. Mix into a good next song before it runs out. | About 2 min per task |
| `set` | Keep one continuous set going from a song playing at the top | `--minutes` (default 15) |

A set is a chain of transitions, so handoffs test the core skill in a fraction of the time. Each
handoff starts from a different song, and every entry gets the same ones.

Name each contestant as `agent:model`. Entries run side by side, so comparing four models takes
about as long as running one:

```sh
# Claude and Codex models, 3 handoffs each (about 7 minutes in total)
uv run mixlab mixbench run -e claude:opus -e claude:sonnet -e codex:gpt-5.1 -e codex

# A longer, fairer comparison: 5 handoffs, repeated 3 times
uv run mixlab mixbench run -e claude:opus -e codex --tasks 5 --runs 3

# The long form: one 15-minute set each
uv run mixlab mixbench run -e claude:sonnet -e codex --mode set --minutes 15

uv run mixlab mixbench run -e claude:haiku --dry-run   # show the pool, tasks and commands only
```

`codex` on its own uses your Codex default model. `--lead` sets how many seconds are left when a
handoff starts, and `--sequential` runs entries one after another if your machine struggles to run
several browsers at once.

Each benchmark writes a folder under `bench/runs/<time>/` (not committed), with `results.json` for
the whole run and one folder per entry and task:

| File | What it holds |
|---|---|
| `mix.webm` | The audio as heard: the master output after the limiter |
| `timeline.json` | Every tool call and every action that fired, a snapshot of both decks each second, and the master peak every 100 ms |
| `transcript.jsonl` | The agent's own event stream: its reasoning, tool calls and token usage |
| `meta.json` | Settings, song pool, timings, songs loaded, whether the agent quit early, tokens and cost |

The same library and `--seed` always give the same song pool and openers. Tasks are live, so a slow
model has less time to react, and that is part of what's measured. Use `--headed` to watch and hear.

> [!NOTE]
> Codex reads your own `~/.codex/config.toml`, so any MCP servers you have configured there also
> load during a Codex run. Claude runs use only MixLab.

## How extraction works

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

## Command line

All commands run from the repo folder.

```bash
# Single YouTube track (studio dual-arch ensemble + vocal dereverb)
uv run mixlab run "https://www.youtube.com/watch?v=uIyae0a22V8" --mode studio --dereverb

# Batch multiple YouTube tracks (optionally warped to a unified remix BPM)
uv run mixlab batch \
  "https://www.youtube.com/watch?v=OZIASU4ZaqM" \
  "https://www.youtube.com/watch?v=uIyae0a22V8" \
  --mode studio --dereverb

# Match a song to 124 BPM and shift up +2 semitones, trimmed to bar 1 downbeat
uv run mixlab run "https://www.youtube.com/watch?v=..." --target-bpm 124 --pitch 2 --align-downbeat

# Build a tempo-, key-, and chorus-aligned mashup (.scraft + preview mix) from two projects or YouTube URLs
uv run mixlab mashup \
  projects/arutani_we_don_t_know_rezident_remix_125bpm \
  projects/murmur_tooth_lars_moston_antidote_chris_luno_remix_125bpm \
  --bpm 124 --align chorus

# Launch the interactive component Web UI (Original vs. Stems synchronized mixer + waveforms)
uv run mixlab ui --port 8780

# Run reproducible stem quality benchmarks (cSDR, SIR, Silent-Drop Floor, Air %, Null Residual)
uv run mixlab benchmark --mode pro --mode studio --real

# List or extract recently liked songs from the local Spotify desktop cache
uv run mixlab spotify-liked --limit 20

# List available MLX checkpoints
uv run mixlab models --filter roformer
```

### Separation benchmark

`mixlab benchmark` scores separation quality (cSDR, SIR, silent-drop floor, air %, null
residual) on synthetic fixtures with known stems, plus reference-free checks on a real track.
The benchmark's fixture samples and reference tracks aren't included. Point it at your own copies:

| Variable | What it is | Default |
| --- | --- | --- |
| `MIXLAB_BENCHMARK_SAMPLES` | Folder of one-shot and pad samples used to build the ground-truth fixtures | `./benchmark_samples` |
| `MIXLAB_BENCHMARK_VOCAL` | A dry vocal WAV mixed into the fixtures | a song in `projects/` |
| `MIXLAB_BENCHMARK_REAL_TRACK` | A full track for the `--real` reference-free checks | a song in `projects/_work/downloads/` |

## Development

The web app is plain web components with no build step: edit `web/` and reload. Audio runs in an
AudioWorklet. End-to-end tests drive headless Chrome over the DevTools protocol with
[Deno](https://deno.com/):

```sh
deno run -A tests/mix_test.js     # decks, library, Studio
deno run -A tests/sync_test.js    # beat sync and tempo holds
deno run -A tests/tools_test.js   # the agent tool registry
deno run -A tests/mcp_test.js     # the MCP server end to end
deno run -A tests/agent_test.js   # scheduled transitions and Auto DJ
```

The tests load songs from `projects/` by name, so they need your own extracted library.

## Contributing

This is a personal project shared publicly for reference and inspiration. **I am not actively
accepting pull requests, issues, or feature requests** (see [`CONTRIBUTING.md`](CONTRIBUTING.md)).
Feel free to fork it and make it your own under the MIT License.

## Credits

- Separation: [mlx-audio-separator](https://pypi.org/project/mlx-audio-separator/), running
  BS-RoFormer and Mel-Band RoFormer checkpoints from the open-source separation community, and
  HTDemucs as a fallback
- Structure and beats: [all-in-one-mlx](https://pypi.org/project/all-in-one-mlx/) and
  [librosa](https://librosa.org/)
- Time-stretching and pitch: [Pedalboard](https://github.com/spotify/pedalboard)
- Downloads: [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [FFmpeg](https://ffmpeg.org/)

## License

[MIT](LICENSE) • Tripp Uroskie
