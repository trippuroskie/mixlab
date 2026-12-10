"""Saved transitions between pairs of songs, so a mix that worked can be replayed the same way.

Stored as one JSON file in the projects folder, keyed by (from project, to project).
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

STYLES = {"blend", "fade", "rise", "melt", "slam"}
_ID = r"[A-Za-z0-9_\-]{1,200}"


class TransitionStore:
    def __init__(self, projects_dir: Path) -> None:
        self.path = projects_dir / "transitions.json"
        self._lock = threading.Lock()

    def _read(self) -> Dict[str, Dict[str, Any]]:
        try:
            data = json.loads(self.path.read_text())
            return {f"{t['from']}>{t['to']}": t for t in data.get("transitions", []) if isinstance(t, dict) and "from" in t and "to" in t}
        except (OSError, ValueError):
            return {}

    def _write(self, items: Dict[str, Dict[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps({"transitions": sorted(items.values(), key=lambda t: t["saved_at"], reverse=True)}, indent=2))
        tmp.replace(self.path)

    def list(self) -> List[Dict[str, Any]]:
        with self._lock:
            return sorted(self._read().values(), key=lambda t: t["saved_at"], reverse=True)

    def save(self, body: Dict[str, Any]) -> Dict[str, Any]:
        import re

        src, dst = body.get("from"), body.get("to")
        if not (isinstance(src, str) and re.fullmatch(_ID, src) and isinstance(dst, str) and re.fullmatch(_ID, dst)) or src == dst:
            raise ValueError("Give two different project ids as from and to")
        style = body.get("style")
        if style not in STYLES:
            raise ValueError(f"style must be one of {', '.join(sorted(STYLES))}")
        item: Dict[str, Any] = {"from": src, "to": dst, "style": style, "saved_at": time.time()}
        for key, lo, hi in (("bars", 1, 64), ("start_bar", 1, 10000), ("mix_in_bar", 1, 10000)):
            v = body.get(key)
            if v is None:
                continue
            if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
                raise ValueError(f"{key} must be a whole number from {lo} to {hi}")
            item[key] = v
        note = body.get("note")
        if isinstance(note, str) and note.strip():
            item["note"] = note.strip()[:200]
        with self._lock:
            items = self._read()
            items[f"{src}>{dst}"] = item
            self._write(items)
        return item

    def delete(self, src: Optional[str], dst: Optional[str]) -> bool:
        with self._lock:
            items = self._read()
            found = items.pop(f"{src}>{dst}", None) is not None
            if found:
                self._write(items)
            return found
