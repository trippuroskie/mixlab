"""MixLab as an MCP server (stdio), so local agents such as Claude Code can mix live.

Mixer tools are defined once in web/mix/tools.js (schemas exported to web/mix/tools.schema.json)
and run inside the Mix page in the browser, relayed through the local UI server's agent bridge.
Library tools (extraction, jobs, Spotify likes) run here in Python.

Speaks the MCP JSON-RPC protocol over stdin/stdout directly, so it adds no dependencies.
Logs go to stderr; stdout carries protocol messages only.

    uv run mixlab mcp            # starts (or reuses) the UI server on port 8780
"""

from __future__ import annotations

import json
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional


VERSION = "0.1.0"
PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]
SLOW_TOOLS = {"load_track": 240.0, "list_tracks": 20.0, "blend": 240.0, "show_up_next": 240.0, "wait_until": 130.0}

INSTRUCTIONS = """\
MixLab: two-deck DJ mixing of extracted stems (vocals, melody, bass, drums) in the user's browser.

How to mix well with these tools:
- Call open_mixer first if no page is open, then get_state before deciding; it gives each deck's bar,
  beat, BPM, Camelot key, current and next song section, stems, mixer settings, plans and the Up next card.
- You are much slower than a beat. Never rely on call timing: pass `at` ("next_bar", "next_phrase",
  {"bar": N}, {"in_beats": N}) so actions land on the beat (add `clock` to say whose grid), and `beats` to fade.
- For a transition, prefer one `blend` call: it loads the song onto the free deck, preps and syncs it, and
  schedules the whole move as a plan. Styles: blend (stem swap), fade, rise, melt, slam, or auto. Use
  start:"mix_out" to land at the end of the outgoing song. run_plan schedules any custom sequence atomically.
- Pick songs with suggest_next (key + tempo fit) or plan_set (order a whole set). Show your pick to the user
  with show_up_next and a one-line reason; auto_mix:true also schedules the blend. Read their answer with
  wait_until {up_next_response:true}.
- Use wait_until (bar, section, bars_left, plan) instead of polling get_state.
- reset_deck returns a deck to neutral. cancel_scheduled {plan} stops a plan.
- The user can grab any control at any time; that cancels your fade on it. Respect what they change.
"""


def _log(msg: str) -> None:
    print(f"[mixlab mcp] {msg}", file=sys.stderr, flush=True)


class Backend:
    """Talks to the UI server over HTTP; starts one in this process if none is running."""

    def __init__(self, projects_dir: Path, host: str, port: int) -> None:
        self.projects_dir = projects_dir.resolve()
        self.host = host
        self.port = port
        self.base = f"http://{host}:{port}"
        self._server = None

    def ensure_server(self) -> None:
        if self._reachable():
            try:
                self.get("/api/agent/status", timeout=1.5)
            except Exception:
                raise SystemExit(
                    f"The MixLab server at {self.base} is an older version without the agent bridge. "
                    "Restart it (stop `mixlab ui`, then run it again) or pass --port to use another port."
                )
            _log(f"using the MixLab server already running at {self.base}")
            return
        from mixlab.server import create_server

        srv = create_server(projects_dir=self.projects_dir, host=self.host, port=self.port)
        self.port = srv.server_address[1]
        self.base = f"http://{self.host}:{self.port}"
        threading.Thread(target=srv.serve_forever, name="mixlab-ui", daemon=True).start()
        self._server = srv
        _log(f"started the MixLab server at {self.base}")

    def _reachable(self) -> bool:
        try:
            data = self.get("/api/projects", timeout=1.5)
            return "api_version" in data
        except Exception:
            return False

    def get(self, path: str, timeout: float = 10.0) -> Dict[str, Any]:
        with urllib.request.urlopen(self.base + path, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def post(self, path: str, body: Dict[str, Any], timeout: float = 30.0) -> Dict[str, Any]:
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                return json.loads(exc.read().decode("utf-8"))
            except Exception:
                return {"ok": False, "error": f"HTTP {exc.code}"}

    def mixer_call(self, name: str, args: Dict[str, Any]) -> Dict[str, Any]:
        timeout = SLOW_TOOLS.get(name, 30.0)
        result = self.post("/api/agent/call", {"name": name, "args": args, "timeout": timeout}, timeout=timeout + 5)
        if result.get("no_mixer"):
            result["error"] = f"No MixLab page is open. Call open_mixer (or open {self.base}/#mix in a browser)."
        return result


def _schema(properties: Dict[str, Any], required: Optional[List[str]] = None) -> Dict[str, Any]:
    return {"type": "object", "properties": properties, "required": required or []}


class MixLabMCP:
    LIBRARY_WRITE_TOOLS = {"extract_song", "extraction_jobs", "spotify_recent_likes"}

    def __init__(self, backend: Backend, web_dir: Path, mixer_only: bool = False) -> None:
        self.backend = backend
        self._write_lock = threading.Lock()
        self.tools: Dict[str, Dict[str, Any]] = {}
        self.handlers: Dict[str, Callable[[Dict[str, Any]], Dict[str, Any]]] = {}
        self._add_library_tools()
        self._add_mixer_tools(web_dir / "mix" / "tools.schema.json")
        if mixer_only:  # benchmark runs: mix the given library, nothing else
            for name in self.LIBRARY_WRITE_TOOLS:
                self.tools.pop(name, None)
                self.handlers.pop(name, None)

    # ---- tools ----
    def _add(self, name: str, description: str, schema: Dict[str, Any], handler: Callable[[Dict[str, Any]], Dict[str, Any]]) -> None:
        self.tools[name] = {"name": name, "description": description, "inputSchema": schema}
        self.handlers[name] = handler

    def _add_mixer_tools(self, schema_path: Path) -> None:
        for tool in json.loads(schema_path.read_text()):
            if tool["name"] == "list_tools":
                continue
            name = tool["name"]
            self._add(name, tool["description"], tool["inputSchema"], lambda args, n=name: self.backend.mixer_call(n, args))

    def _add_library_tools(self) -> None:
        b = self.backend

        def open_mixer(args: Dict[str, Any]) -> Dict[str, Any]:
            status = b.get("/api/agent/status")
            if status.get("mixers_open"):
                return {"ok": True, "already_open": True, "url": f"{b.base}/#mix"}
            webbrowser.open(f"{b.base}/#mix")
            deadline = time.time() + float(args.get("wait_seconds", 20))
            while time.time() < deadline:
                if b.get("/api/agent/status").get("mixers_open"):
                    return {"ok": True, "opened": True, "url": f"{b.base}/#mix"}
                time.sleep(0.3)
            return {"ok": False, "error": f"Opened {b.base}/#mix but the page has not connected yet. Ask the user to check the browser."}

        self._add(
            "open_mixer",
            "Open the MixLab mixer in the user's browser (if it isn't open already) and wait for it to connect. "
            "Mixer tools need an open page.",
            _schema({"wait_seconds": {"type": "number", "minimum": 1, "maximum": 60}}),
            open_mixer,
        )

        def mixer_status(_: Dict[str, Any]) -> Dict[str, Any]:
            return {"ok": True, "url": f"{b.base}/#mix", **b.get("/api/agent/status")}

        self._add("mixer_status", "Check whether a mixer page is open and connected.", _schema({}), mixer_status)

        def extract_song(args: Dict[str, Any]) -> Dict[str, Any]:
            body = {"source": args["source"], "mode": args.get("mode", "studio")}
            result = b.post("/api/extract", body)
            if "job" in result:
                return {"ok": True, "job": result["job"], "note": "Extraction runs in the background; poll extraction_jobs."}
            return {"ok": False, "error": result.get("error", "Could not queue the extraction")}

        self._add(
            "extract_song",
            "Download a song and split it into stems so it can be mixed. Takes a few minutes; runs in the background. "
            "source is a YouTube URL or 'Artist - Song'. mode: studio (best, slowest), pro, fast.",
            _schema({"source": {"type": "string"}, "mode": {"type": "string", "enum": ["studio", "pro", "fast"]}}, ["source"]),
            extract_song,
        )

        def jobs(args: Dict[str, Any]) -> Dict[str, Any]:
            if args.get("job_id"):
                return {"ok": True, **b.get(f"/api/jobs/{args['job_id']}")}
            return {"ok": True, **b.get("/api/jobs")}

        self._add("extraction_jobs", "Progress of song extractions (all, or one job_id).", _schema({"job_id": {"type": "string"}}), jobs)

        def spotify_likes(args: Dict[str, Any]) -> Dict[str, Any]:
            from mixlab.spotify_local import get_recently_liked_tracks

            tracks = get_recently_liked_tracks(limit=int(args.get("limit", 20)))
            return {
                "ok": True,
                "tracks": [{"artist": t.artist, "title": t.title, "liked_at": t.added_iso, "source": t.search_query} for t in tracks],
                "note": "Pass a track's source to extract_song to add it to the library.",
            }

        self._add(
            "spotify_recent_likes",
            "The user's most recently liked Spotify songs (read from the local Spotify app cache).",
            _schema({"limit": {"type": "integer", "minimum": 1, "maximum": 100}}),
            spotify_likes,
        )

    # ---- JSON-RPC ----
    def _send(self, msg: Dict[str, Any]) -> None:
        line = json.dumps(msg, separators=(",", ":"))
        with self._write_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def _reply(self, msg_id: Any, result: Any = None, error: Optional[Dict[str, Any]] = None) -> None:
        out: Dict[str, Any] = {"jsonrpc": "2.0", "id": msg_id}
        if error is not None:
            out["error"] = error
        else:
            out["result"] = result
        self._send(out)

    def _call_tool(self, msg_id: Any, params: Dict[str, Any]) -> None:
        name = params.get("name", "")
        args = params.get("arguments") or {}
        handler = self.handlers.get(name)
        if handler is None:
            self._reply(msg_id, error={"code": -32602, "message": f"Unknown tool: {name}"})
            return
        try:
            result = handler(args)
        except Exception as exc:  # a broken tool must not take the server down
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        is_error = result.get("ok") is False
        self._reply(msg_id, {"content": [{"type": "text", "text": json.dumps(result, indent=1)}], "isError": is_error})

    def _hello(self, client: str) -> None:
        """Tell the UI which agent connected, so its Connect panel can show it."""
        try:
            self.backend.post("/api/agent/hello", {"client": client}, timeout=3)
        except Exception:
            pass

    def handle(self, msg: Dict[str, Any]) -> None:
        method = msg.get("method")
        msg_id = msg.get("id")
        params = msg.get("params") or {}
        if msg_id is None:
            return  # notifications (initialized, cancelled, ...) need no reply
        if method == "initialize":
            client = (params.get("clientInfo") or {}).get("name") or "agent"
            threading.Thread(target=self._hello, args=(str(client),), daemon=True).start()
            asked = params.get("protocolVersion")
            self._reply(msg_id, {
                "protocolVersion": asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "mixlab", "version": VERSION},
                "instructions": INSTRUCTIONS,
            })
        elif method == "ping":
            self._reply(msg_id, {})
        elif method == "tools/list":
            self._reply(msg_id, {"tools": list(self.tools.values())})
        elif method == "tools/call":
            # Tool calls can take a while (loading stems); run them off the read loop.
            threading.Thread(target=self._call_tool, args=(msg_id, params), daemon=True).start()
        else:
            self._reply(msg_id, error={"code": -32601, "message": f"Method not found: {method}"})

    def serve(self) -> None:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                self._reply(None, error={"code": -32700, "message": "Parse error"})
                continue
            for item in msg if isinstance(msg, list) else [msg]:
                self.handle(item)


def run(projects_dir: Path, host: str = "127.0.0.1", port: int = 8780, mixer_only: bool = False) -> None:
    from mixlab.server import find_web_dir

    backend = Backend(projects_dir, host, port)
    backend.ensure_server()
    MixLabMCP(backend, find_web_dir(), mixer_only=mixer_only).serve()
