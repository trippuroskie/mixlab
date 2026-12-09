"""Generate schema-valid Artcraft / Soundcraft (.scraft) DAW projects from separated stems."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional

from stem_remix.analyzer import SegmentInfo, TrackAnalysis
from stem_remix.downloader import TrackSource
from stem_remix.separator import SeparationResult

# Canonical DAW ordering, display names, RGB colors, and default mute states
STEM_TRACK_SPECS = [
    ("vocals_lead", "Lead Vocals", [235, 112, 145], False),
    ("vocals_backing", "Backing Vocals", [214, 96, 178], False),
    ("vocals_dry", "Vocals (Dry)", [240, 128, 128], False),
    ("vocals", "Vocals", [228, 102, 130], False),
    ("vocals_reverb", "Vocals (Reverb)", [180, 112, 168], True),
    ("drums", "Drums", [86, 132, 214], False),
    ("bass", "Bass", [152, 102, 214], False),
    ("guitar", "Guitar", [224, 152, 78], False),
    ("piano", "Piano", [92, 178, 146], False),
    ("other", "Other / Synths", [86, 174, 182], False),
    ("reference_mix", "Reference Mix (A/B)", [130, 130, 130], True),
]

MARKER_COLORS = {
    "intro": [68, 96, 142],
    "verse": [86, 142, 178],
    "chorus": [214, 112, 92],
    "bridge": [168, 112, 196],
    "solo": [214, 168, 78],
    "inst": [92, 168, 132],
    "break": [142, 142, 142],
    "outro": [78, 92, 118],
}


class _IdGen:
    def __init__(self, start: int = 1):
        self._next = start

    def take(self) -> int:
        val = self._next
        self._next += 1
        return val

    @property
    def next_id(self) -> int:
        return self._next


def _empty_slots(n: int = 10) -> list:
    return [None] * n


def _make_audio_track(
    track_id: int,
    clip_id: int,
    source_id: int,
    display_name: str,
    clip_name: str,
    frames: int,
    color: List[int],
    muted: bool = False,
    comment: str = "",
) -> dict:
    return {
        "id": track_id,
        "name": display_name,
        "kind": "Audio",
        "format": "Stereo",
        "color": color,
        "height": "Medium",
        "playlists": [
            {
                "name": display_name,
                "clips": [
                    {
                        "id": clip_id,
                        "name": clip_name,
                        "start": 0,
                        "length": frames,
                        "content": {
                            "Audio": {
                                "source": source_id,
                                "offset": 0,
                            }
                        },
                        "gain_db": 0.0,
                        "gain_env": [],
                        "fade_in": {"len": 0, "shape": "EqualPower", "curvature": 0.0},
                        "fade_out": {"len": 0, "shape": "EqualPower", "curvature": 0.0},
                        "muted": False,
                        "edit_locked": False,
                        "time_locked": False,
                        "rating": 0,
                        "sync_point": 0,
                        "color": None,
                        "auto_name": None,
                        "stretch": 1.0,
                        "group": None,
                        "loop_id": None,
                    }
                ],
            }
        ],
        "active_playlist": 0,
        "mixer": {
            "volume_db": 0.0,
            "pan": [-1.0, 1.0],
            "mute": muted,
            "solo": False,
            "solo_safe": False,
            "phase_invert": False,
            "input": {"Hardware": "In 1-2"},
            "output": "Main",
            "inserts": _empty_slots(10),
            "sends": _empty_slots(10),
            "automation_mode": "Read",
            "trim_db": 0.0,
            "vca": None,
            "surround": None,
        },
        "automation": [],
        "view": "waveform",
        "hidden": False,
        "inactive": False,
        "frozen": False,
        "comments": comment,
        "folder": None,
        "folder_open": True,
        "instrument": None,
        "ticks_timebase": False,
        "elastic": None,
        "pinned": False,
    }


def _make_master_track(track_id: int) -> dict:
    inserts = _empty_slots(10)
    inserts[0] = {
        "plugin": "maximizer",
        "params": {
            "ceiling": -1.0,
            "release": 95.0,
            "threshold": -0.5,
        },
        "bypass": False,
        "active": True,
        "preset": "<factory default>",
    }
    return {
        "id": track_id,
        "name": "Master 1",
        "kind": "Master",
        "format": "Stereo",
        "color": [140, 140, 140],
        "height": "Medium",
        "playlists": [{"name": "Master 1", "clips": []}],
        "active_playlist": 0,
        "mixer": {
            "volume_db": 0.0,
            "pan": [-1.0, 1.0],
            "mute": False,
            "solo": False,
            "solo_safe": False,
            "phase_invert": False,
            "input": "Main",
            "output": "Main",
            "inserts": inserts,
            "sends": _empty_slots(10),
            "automation_mode": "Read",
            "trim_db": 0.0,
            "vca": None,
            "surround": None,
        },
        "automation": [],
        "view": "volume",
        "hidden": False,
        "inactive": False,
        "frozen": False,
        "comments": "",
        "folder": None,
        "folder_open": True,
        "instrument": None,
        "ticks_timebase": False,
        "elastic": None,
        "pinned": False,
    }


def _build_markers(
    id_gen: _IdGen,
    segments: List[SegmentInfo],
    sample_rate: int,
    stretch_factor: float,
    trim_offset_sec: float,
    max_frames: int,
) -> list:
    markers = []
    for idx, seg in enumerate(segments, start=1):
        adj_start = (seg.start - trim_offset_sec) / stretch_factor
        if adj_start < 0:
            adj_start = 0.0
        sample_pos = min(int(round(adj_start * sample_rate)), max(0, max_frames - 1))
        label_clean = seg.label.strip().lower()
        color = MARKER_COLORS.get(label_clean, [112, 138, 168])
        markers.append(
            {
                "id": id_gen.take(),
                "number": idx,
                "name": f"{idx}. {seg.label.title()}",
                "kind": "Marker",
                "start": sample_pos,
                "end": sample_pos,
                "comments": f"Auto-detected section ({seg.start:.1f}s - {seg.end:.1f}s)",
                "color": color,
                "ruler": 1,
                "track": None,
            }
        )
    return markers


def export_scraft_project(
    project_dir: Path,
    project_name: str,
    daw_stems: Dict[str, Path],
    frames: int,
    sample_rate: int,
    source: TrackSource,
    separation: SeparationResult,
    analysis: TrackAnalysis,
    target_bpm: Optional[float] = None,
    pitch_semitones: float = 0.0,
    trim_offset_sec: float = 0.0,
) -> Path:
    """Write a complete Artcraft (.scraft) project + metadata.json referencing `Audio Files/*.wav`."""
    project_dir.mkdir(parents=True, exist_ok=True)
    id_gen = _IdGen(1)

    effective_bpm = round(float(target_bpm if target_bpm is not None else analysis.bpm), 2)
    stretch_factor = (effective_bpm / analysis.bpm) if (analysis.bpm > 0 and target_bpm) else 1.0

    # If dereverb or karaoke stems exist, mute raw overlapping vocal stems so playback doesn't double!
    has_lead_backing = "vocals_lead" in daw_stems and "vocals_backing" in daw_stems
    has_dry_vocal = "vocals_dry" in daw_stems

    sources_list = []
    tracks_list = []

    ordered_keys = [spec[0] for spec in STEM_TRACK_SPECS]
    extra_keys = [k for k in daw_stems.keys() if k not in ordered_keys]

    spec_map = {k: (disp, col, muted) for k, disp, col, muted in STEM_TRACK_SPECS}

    for stem_key in ordered_keys + extra_keys:
        if stem_key not in daw_stems:
            continue
        wav_path = daw_stems[stem_key]
        disp_name, color, default_muted = spec_map.get(
            stem_key,
            (stem_key.replace("_", " ").title(), [140, 160, 180], False),
        )

        # Prevent double-playing vocal passes on load
        muted = default_muted
        if stem_key == "vocals" and (has_dry_vocal or has_lead_backing):
            muted = True
            disp_name = "Vocals (Original)"
        elif stem_key == "vocals_dry" and has_lead_backing:
            muted = True

        src_id = id_gen.take()
        trk_id = id_gen.take()
        clp_id = id_gen.take()

        rel_path = f"Audio Files/{wav_path.name}"
        sources_list.append(
            {
                "id": src_id,
                "name": wav_path.stem,
                "path": rel_path,
                "channels": 2,
                "frames": frames,
                "sample_rate": sample_rate,
                "format": "Wav",
                "time_reference": 0,
                "unsaved": False,
            }
        )

        rms = separation.stem_rms_db.get(stem_key)
        if rms is not None and rms < -60.0:
            muted = True
            comment = f"RMS: {rms:.1f} dB (near-silent, auto-muted)"
        elif rms is not None:
            comment = f"RMS: {rms:.1f} dB"
        else:
            comment = "Original full mix reference"
        tracks_list.append(
            _make_audio_track(
                track_id=trk_id,
                clip_id=clp_id,
                source_id=src_id,
                display_name=disp_name,
                clip_name=wav_path.stem,
                frames=frames,
                color=color,
                muted=muted,
                comment=comment,
            )
        )

    master_id = id_gen.take()
    tracks_list.append(_make_master_track(master_id))

    markers = _build_markers(
        id_gen=id_gen,
        segments=analysis.segments,
        sample_rate=sample_rate,
        stretch_factor=stretch_factor,
        trim_offset_sec=trim_offset_sec,
        max_frames=frames,
    )

    comment_lines = [
        f"Source: {source.title}",
        f"URL: {source.source_url or 'local file'}",
        f"Pipeline Mode: {separation.mode} | Models: {', '.join(separation.models_used)}",
        f"Original BPM: {analysis.bpm} | Project BPM: {effective_bpm} | Key: {analysis.key} (conf {analysis.key_confidence})",
    ]
    if separation.residual_null_db is not None:
        comment_lines.append(f"Sum Reconstruction Residual: {separation.residual_null_db} dB")

    scraft_doc = {
        "format_version": 1,
        "name": project_name,
        "sample_rate": sample_rate,
        "bit_depth": "Int24",
        "frame_rate": "Fps30",
        "timecode_start": 0,
        "tempo": {
            "tempos": [{"tick": 0, "bpm": effective_bpm}],
            "meters": [{"tick": 0, "numerator": 4, "denominator": 4}],
        },
        "key_signatures": [[0, analysis.key]],
        "tracks": tracks_list,
        "sources": sources_list,
        "videos": [],
        "busses": [],
        "outputs": [{"name": "Out 1-2", "first_channel": 0, "format": "Stereo"}],
        "markers": markers,
        "groups": [],
        "auto_names": {},
        "edit": {
            "tool": "Smart",
            "edit_mode": "Slip",
            "selection": {"start": 0, "end": 0},
            "selected_tracks": [master_id],
            "selected_clips": [],
            "selected_sources": [],
            "playhead": 0,
            "grid": {"Note": {"value": "Sixteenth", "dotted": False, "triplet": False}},
            "nudge": {"Seconds": 1.0},
            "grid_follow_main": False,
            "nudge_follow_main": False,
            "grid_clips_markers": False,
            "grid_lines": True,
            "main_counter": "BarsBeats",
            "sub_counter": "MinSecs",
            "zoom": {
                "samples_per_px": 4096.0,
                "scroll": 0,
                "waveform_zoom": 1.0,
                "presets": [64.0, 256.0, 1024.0, 4096.0, 16384.0],
            },
            "zoom_toggle": None,
            "rulers": ["bars_beats", "min_secs", "tempo", "meter", "markers"],
            "link_timeline_edit": True,
            "link_track_edit": False,
            "insertion_follows_playback": False,
            "loop_playback": False,
            "pre_post_roll": False,
            "pre_roll": 96000,
            "post_roll": 96000,
            "tab_to_transient": False,
            "automation_follows_edit": True,
            "markers_follow_edit": False,
            "layered_editing": False,
            "mirrored_midi": False,
            "click": False,
            "countoff": False,
            "countoff_bars": 2,
            "midi_merge": False,
            "record_mode": "normal",
            "loop_record": False,
            "quickpunch": False,
            "scrolling": "page",
            "solo_mode": "sip",
            "pre_fader_metering": False,
            "delay_compensation": True,
            "keyboard_focus": "commands",
            "timeline_selection": {"start": 0, "end": 0},
            "flags": [
                "io.none_is_no_input",
                "view.clip.gain_line",
                "view.clip.name",
                "view.clip.overlap_shadows",
                "view.marker.ruler_lines",
                "waveform.peak",
            ],
            "values": {},
        },
        "next_id": id_gen.next_id,
        "comments": "\n".join(comment_lines),
        "midi_originals": {},
    }

    scraft_path = project_dir / f"{project_name}.scraft"
    scraft_path.write_text(json.dumps(scraft_doc, indent=2) + "\n", encoding="utf-8")

    # Write rich machine-readable metadata alongside the .scraft project
    meta = {
        "project_name": project_name,
        "scraft_file": str(scraft_path),
        "sample_rate": sample_rate,
        "frames": frames,
        "effective_bpm": effective_bpm,
        "pitch_semitones": pitch_semitones,
        "trim_offset_sec": trim_offset_sec,
        "source": source.to_dict(),
        "separation": {
            "mode": separation.mode,
            "models_used": separation.models_used,
            "stem_rms_db": separation.stem_rms_db,
            "residual_null_db": separation.residual_null_db,
        },
        "analysis": analysis.to_dict(),
        "daw_stems": {k: str(v) for k, v in daw_stems.items()},
    }
    (project_dir / "metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return scraft_path


def export_mashup_scraft(
    project_dir: Path,
    project_name: str,
    track_entries: List[dict],
    frames: int,
    sample_rate: int,
    proj_a,
    proj_b,
    plan,
    preview_wav: Path,
    chorus_lock_sec: float,
) -> Path:
    """Export a combined two-song Artcraft (.scraft) mashup session + metadata.json."""
    project_dir.mkdir(parents=True, exist_ok=True)
    id_gen = _IdGen(1)

    sources_list = []
    tracks_list = []

    for entry in track_entries:
        src_id = id_gen.take()
        trk_id = id_gen.take()
        clp_id = id_gen.take()
        wav_path: Path = entry["wav_path"]

        sources_list.append(
            {
                "id": src_id,
                "name": wav_path.stem,
                "path": f"Audio Files/{wav_path.name}",
                "channels": 2,
                "frames": frames,
                "sample_rate": sample_rate,
                "format": "Wav",
                "time_reference": 0,
                "unsaved": False,
            }
        )

        trk = _make_audio_track(
            track_id=trk_id,
            clip_id=clp_id,
            source_id=src_id,
            display_name=entry["name"],
            clip_name=wav_path.stem,
            frames=frames,
            color=entry["color"],
            muted=bool(entry["muted"]),
            comment=entry["comment"],
        )

        # Add subtle vocal HPF + glue reverb inserts on the lead mashup vocal track
        if entry.get("is_mashup_vocal"):
            trk["mixer"]["inserts"][0] = {
                "plugin": "eq_7band",
                "params": {
                    "high_mid_freq": 3200.0,
                    "high_mid_gain": 1.0,
                    "high_mid_q": 0.9,
                    "high_shelf_freq": 9500.0,
                    "high_shelf_gain": 0.8,
                    "high_shelf_q": 0.707,
                    "hpf_freq": 95.0,
                    "hpf_on": 1.0,
                    "hpf_slope": 1.0,
                    "input_gain": 0.0,
                    "low_mid_freq": 280.0,
                    "low_mid_gain": -1.5,
                    "low_mid_q": 1.0,
                    "low_shelf_freq": 100.0,
                    "low_shelf_gain": 0.0,
                    "low_shelf_q": 0.707,
                    "lpf_freq": 18000.0,
                    "lpf_on": 0.0,
                    "lpf_slope": 1.0,
                    "mid_freq": 1000.0,
                    "mid_gain": 0.0,
                    "mid_q": 1.0,
                    "output_gain": 0.0,
                },
                "bypass": False,
                "active": True,
                "preset": "<factory default>",
            }
            trk["mixer"]["inserts"][1] = {
                "plugin": "room_reverb",
                "params": {
                    "damping": 5800.0,
                    "decay": 1.15,
                    "diffusion": 70.0,
                    "low_cut": 450.0,
                    "mix": 14.0,
                    "pre_delay": 15.0,
                    "size": 52.0,
                },
                "bypass": False,
                "active": True,
                "preset": "<factory default>",
            }

        tracks_list.append(trk)

    master_id = id_gen.take()
    tracks_list.append(_make_master_track(master_id))

    markers = _build_markers(
        id_gen=id_gen,
        segments=proj_b.analysis.segments,
        sample_rate=sample_rate,
        stretch_factor=plan.inst_stretch,
        trim_offset_sec=0.0,
        max_frames=frames,
    )
    # Add highlighted Chorus/Anchor Lock marker
    lock_sample = min(int(round(chorus_lock_sec * sample_rate)), max(0, frames - 1))
    markers.append(
        {
            "id": id_gen.take(),
            "number": len(markers) + 1,
            "name": f"★ Mashup Lock ({plan.align_mode.title()})",
            "kind": "Marker",
            "start": lock_sample,
            "end": lock_sample,
            "comments": f"Song A ({plan.vocal_anchor_sec:.2f}s) locked to Song B ({plan.inst_anchor_sec:.2f}s)",
            "color": [240, 182, 64],
            "ruler": 1,
            "track": None,
        }
    )

    comment_lines = [
        f"Mashup: [A Vocals] {proj_a.title}  x  [B Inst] {proj_b.title}",
        f"Target BPM: {plan.target_bpm} (A: {proj_a.analysis.bpm} x{plan.vocal_stretch} | B: {proj_b.analysis.bpm} x{plan.inst_stretch})",
        f"Key Alignment: {plan.key_explanation} -> Project Key: {plan.target_key}",
        f"Alignment ({plan.align_mode}): A@{plan.vocal_anchor_sec:.2f}s locked to B@{plan.inst_anchor_sec:.2f}s",
    ]

    scraft_doc = {
        "format_version": 1,
        "name": project_name,
        "sample_rate": sample_rate,
        "bit_depth": "Int24",
        "frame_rate": "Fps30",
        "timecode_start": 0,
        "tempo": {
            "tempos": [{"tick": 0, "bpm": plan.target_bpm}],
            "meters": [{"tick": 0, "numerator": 4, "denominator": 4}],
        },
        "key_signatures": [[0, plan.target_key]],
        "tracks": tracks_list,
        "sources": sources_list,
        "videos": [],
        "busses": [],
        "outputs": [{"name": "Out 1-2", "first_channel": 0, "format": "Stereo"}],
        "markers": markers,
        "groups": [],
        "auto_names": {},
        "edit": {
            "tool": "Smart",
            "edit_mode": "Slip",
            "selection": {"start": 0, "end": 0},
            "selected_tracks": [master_id],
            "selected_clips": [],
            "selected_sources": [],
            "playhead": lock_sample,
            "grid": {"Note": {"value": "Sixteenth", "dotted": False, "triplet": False}},
            "nudge": {"Seconds": 1.0},
            "grid_follow_main": False,
            "nudge_follow_main": False,
            "grid_clips_markers": False,
            "grid_lines": True,
            "main_counter": "BarsBeats",
            "sub_counter": "MinSecs",
            "zoom": {
                "samples_per_px": 4096.0,
                "scroll": 0,
                "waveform_zoom": 1.0,
                "presets": [64.0, 256.0, 1024.0, 4096.0, 16384.0],
            },
            "zoom_toggle": None,
            "rulers": ["bars_beats", "min_secs", "tempo", "meter", "markers"],
            "link_timeline_edit": True,
            "link_track_edit": False,
            "insertion_follows_playback": False,
            "loop_playback": False,
            "pre_post_roll": False,
            "pre_roll": 96000,
            "post_roll": 96000,
            "tab_to_transient": False,
            "automation_follows_edit": True,
            "markers_follow_edit": False,
            "layered_editing": False,
            "mirrored_midi": False,
            "click": False,
            "countoff": False,
            "countoff_bars": 2,
            "midi_merge": False,
            "record_mode": "normal",
            "loop_record": False,
            "quickpunch": False,
            "scrolling": "page",
            "solo_mode": "sip",
            "pre_fader_metering": False,
            "delay_compensation": True,
            "keyboard_focus": "commands",
            "timeline_selection": {"start": 0, "end": 0},
            "flags": [
                "io.none_is_no_input",
                "view.clip.gain_line",
                "view.clip.name",
                "view.clip.overlap_shadows",
                "view.marker.ruler_lines",
                "waveform.peak",
            ],
            "values": {},
        },
        "next_id": id_gen.next_id,
        "comments": "\n".join(comment_lines),
        "midi_originals": {},
    }

    scraft_path = project_dir / f"{project_name}.scraft"
    scraft_path.write_text(json.dumps(scraft_doc, indent=2) + "\n", encoding="utf-8")

    # Unified metadata.json (compatible with the Web UI stem mixer!)
    warped_segments = [
        {
            "label": seg.label,
            "start": round(seg.start / plan.inst_stretch, 3),
            "end": round(seg.end / plan.inst_stretch, 3),
        }
        for seg in proj_b.analysis.segments
    ]
    meta = {
        "kind": "mashup",
        "project_name": project_name,
        "scraft_file": str(scraft_path),
        "sample_rate": sample_rate,
        "frames": frames,
        "effective_bpm": plan.target_bpm,
        "source": {
            "title": f"{proj_a.title.split('|')[0].strip()} x {proj_b.title.split('|')[0].strip()}",
            "vocal_source": proj_a.title,
            "inst_source": proj_b.title,
            "vocal_url": proj_a.source_url,
            "inst_url": proj_b.source_url,
        },
        "mashup": {
            "target_bpm": plan.target_bpm,
            "vocal_bpm_orig": proj_a.analysis.bpm,
            "inst_bpm_orig": proj_b.analysis.bpm,
            "vocal_stretch": plan.vocal_stretch,
            "inst_stretch": plan.inst_stretch,
            "vocal_pitch_semitones": plan.vocal_pitch_semitones,
            "inst_pitch_semitones": plan.inst_pitch_semitones,
            "key_explanation": plan.key_explanation,
            "target_key": plan.target_key,
            "align_mode": plan.align_mode,
            "chorus_lock_sec": round(chorus_lock_sec, 3),
            "preview_wav": str(preview_wav),
        },
        "analysis": {
            "bpm": plan.target_bpm,
            "key": plan.target_key,
            "duration_sec": round(frames / sample_rate, 3),
            "segments": warped_segments,
        },
        "separation": {
            "mode": "mashup",
            "stem_rms_db": {e["key"]: e["rms_db"] for e in track_entries},
        },
        "daw_stems": {
            "mashup_preview": str(preview_wav),
            **{e["key"]: str(e["wav_path"]) for e in track_entries},
        },
        "tracks_meta": [
            {
                "key": e["key"],
                "name": e["name"],
                "color": e["color"],
                "muted": e["muted"],
                "rms_db": e["rms_db"],
                "group": e["group"],
                "file": e["wav_path"].name,
            }
            for e in track_entries
        ],
    }
    (project_dir / "metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return scraft_path

