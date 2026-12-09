"""Build compact waveform fixtures from the local Stem Remix project audio."""
import json
from pathlib import Path

import numpy as np
import soundfile as sf

HERE = Path(__file__).resolve().parent
PROJECTS = HERE.parents[2] / "projects"
PROJECT_NAMES = {
    "single": "arutani_we_don_t_know_rezident_remix_125bpm",
    "mashup": "mashup_arutani_we_don_t_know_re_x_murmur_tooth_lars_moston_124bpm",
}


def waveform(path):
    audio, _ = sf.read(path, dtype="float32", always_2d=True)
    combined = np.abs(audio).max(axis=1)
    size = len(combined) // 1120
    blocks = combined[:size * 1120].reshape(-1, size)
    peaks = np.percentile(blocks, 98, axis=1)
    reference = np.percentile(peaks, 98)
    if reference < 0.0006:
        return [0] * len(peaks)
    return np.clip(peaks / reference, 0, 1.22).round(3).tolist()


projects = {}
for kind, project_name in PROJECT_NAMES.items():
    folder = PROJECTS / project_name
    metadata = json.loads((folder / "metadata.json").read_text())
    analysis = metadata["analysis"]
    separation = metadata["separation"]
    projects[kind] = {
        "duration": analysis["duration_sec"],
        "sections": analysis["segments"],
        "bpm": analysis["bpm"],
        "key": analysis["key"],
        "rms": separation["stem_rms_db"],
        "nullResidual": abs(separation.get("residual_null_db", 0)),
        "waveforms": {p.stem: waveform(p) for p in sorted((folder / "Audio Files").glob("*.wav"))},
    }

# The local session has no karaoke export. Use its dry-vocal shape to illustrate both tracks.
dry = np.array(projects["single"]["waveforms"]["vocals_dry"])
phrase = np.arange(len(dry))
projects["single"]["waveforms"]["vocals_lead"] = (dry * (0.76 + 0.12 * np.sin(phrase * 0.031))).round(3).tolist()
projects["single"]["waveforms"]["vocals_backing"] = (dry * (0.18 + 0.56 * np.sin(phrase * 0.026) ** 6)).round(3).tolist()
(HERE / "waveforms.js").write_text("window.PEAK_DATA = " + json.dumps(projects, separators=(",", ":")) + ";\n")
