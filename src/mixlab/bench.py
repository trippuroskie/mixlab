"""MixBench runner: have AI agents DJ in MixLab under identical conditions and record what they did.

Two kinds of task:
  handoff  The quick benchmark. A song is already playing and ends in about 90 seconds; the agent
           must mix into a good next song before it runs out. A set is a chain of transitions, so
           this tests the core skill in a couple of minutes. Several handoffs (different songs) per model.
  set      The long form: keep a continuous set going for N minutes from a song playing at the top.

Each task gets a private MixLab server that sees only a fixed pool of songs, a fresh headless browser,
the same start state and prompt, and a fixed amount of real time. Entries (agent + model, e.g.
claude:opus or codex:gpt-5.1) can run side by side, so comparing several models takes as long as one.
The agent connects over MCP with mixing tools only.

Each task folder holds:
    mix.webm         the audio as heard (master output after the limiter, Opus 192 kbps)
    timeline.json    events (calls, actions), 1 s deck snapshots, 100 ms master peaks
    transcript.jsonl the agent CLI's own event stream (its reasoning, tool calls, token usage)
    meta.json        settings, song pool, timings, exit status, tokens and cost when reported
"""

from __future__ import annotations

import datetime
import json
import os
import random
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional

AGENTS = ("claude", "codex")

SET_PROMPT = """\
You are the DJ for a {minutes}-minute live set in MixLab, which is open in a browser and already
playing "{opener}" on deck A.

Use the mixlab tools to keep the music going for the whole set. Pick songs from the library
(list_tracks) and mix from one song into the next. Aim for a set that flows: compatible keys and
tempos, transitions that land on phrase boundaries, no silence, no clashing vocals.

Rules:
- The set lasts {minutes} minutes of real time from now. Keep mixing until it is over, and use
  wait_until to wait between moves rather than stopping early.
- Nobody will answer questions. Make every decision yourself.
- Use only the mixlab tools.
"""

HANDOFF_PROMPT = """\
You are the DJ in MixLab, which is open in a browser. Deck A is playing "{opener}" and the song
ends in about {seconds_left} seconds.

Mix into the best next song from the library (list_tracks) before it runs out. Pick a song that
fits (key, tempo, energy) and make the transition clean: on the beat, on a phrase boundary, no
silence, no clashing vocals. You are done once the new song is playing on its own.

Rules:
- Time is real and the song will not wait. Decide quickly.
- Nobody will answer questions. Make every decision yourself.
- Use only the mixlab tools.
"""

CHROME_CANDIDATES = [
    os.environ.get("MIXLAB_CHROME", ""),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
]


@dataclass(frozen=True)
class Entry:
    """One contestant: an agent CLI and a model (None = the agent's default)."""

    agent: str
    model: Optional[str] = None
    extra_args: tuple = ()

    @classmethod
    def parse(cls, text: str) -> "Entry":
        agent, _, model = text.partition(":")
        if agent not in AGENTS:
            raise ValueError(f"Unknown agent {agent!r} in {text!r}; use one of {', '.join(AGENTS)} (e.g. claude:opus, codex:gpt-5.1)")
        return cls(agent=agent, model=model or None)

    @property
    def label(self) -> str:
        return f"{self.agent}:{self.model or 'default'}"


@dataclass
class Task:
    name: str
    opener: str
    seconds: float                 # how long the agent has (and the recording runs)
    prompt: str
    start_left: Optional[float]    # seek the opener so this many seconds are left; None = from the top


@dataclass
class BenchConfig:
    projects_dir: Path = Path("projects")
    out_dir: Path = Path("bench/runs")
    port: int = 8790
    headed: bool = False


def _log(msg: str) -> None:
    print(f"[mixbench] {msg}", flush=True)


def _slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:40] or "default"


def choose_pool(projects: List[Dict[str, Any]], size: int, seed: int, opener: Optional[str] = None) -> List[str]:
    """Same library + same seed = same pool, so runs of different models are comparable."""
    singles = sorted(p["id"] for p in projects if p.get("kind") == "single" and (p.get("duration_sec") or 0) >= 90)
    if len(singles) < 2:
        raise SystemExit("MixBench needs at least 2 extracted single songs in the library.")
    rng = random.Random(seed)
    pool = rng.sample(singles, min(size, len(singles)))
    if opener:
        if opener not in singles:
            raise SystemExit(f"Opener {opener!r} is not an extracted single song in the library.")
        pool = [opener] + [p for p in pool if p != opener][: size - 1]
    return pool


def handoff_tasks(pool: List[str], library: List[Dict[str, Any]], count: int, lead: float, tail: float) -> List[Task]:
    """One handoff per opener, taking the pool's songs in order (the same openers for every entry)."""
    info = {p["id"]: p for p in library}
    tasks = []
    for k, opener in enumerate(pool[: max(1, min(count, len(pool) - 1))], 1):
        title = info[opener].get("title") or opener
        left = min(lead, float(info[opener].get("duration_sec") or lead) - 5)
        tasks.append(Task(f"handoff-{k}", opener, left + tail, HANDOFF_PROMPT.format(opener=title, seconds_left=round(left)), left))
    return tasks


def set_task(pool: List[str], library: List[Dict[str, Any]], minutes: float, prompt: str = SET_PROMPT) -> Task:
    title = next((p.get("title") for p in library if p["id"] == pool[0]), pool[0])
    return Task("set", pool[0], minutes * 60, prompt.format(minutes=f"{minutes:g}", opener=title), None)


def _find_chrome() -> str:
    for path in CHROME_CANDIDATES:
        if path and Path(path).exists():
            return path
    raise SystemExit("No Chrome, Chromium or Edge found. Set MIXLAB_CHROME to the browser executable.")


class _Server:
    """A private MixLab server for one task: only the pool's songs, state kept in the task folder."""

    def __init__(self, cfg: BenchConfig, port: int, pool: List[str], run_dir: Path) -> None:
        from mixlab.server import create_server

        self.srv = create_server(projects_dir=cfg.projects_dir, port=port, library=pool, state_dir=run_dir)
        self.port = self.srv.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self.srv.serve_forever, name=f"mixbench-ui-{self.port}", daemon=True).start()

    def get(self, path: str) -> Dict[str, Any]:
        with urllib.request.urlopen(self.base + path, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def call(self, name: str, args: Optional[Dict[str, Any]] = None, timeout: float = 60.0) -> Dict[str, Any]:
        body = json.dumps({"name": name, "args": args or {}, "timeout": timeout}).encode("utf-8")
        req = urllib.request.Request(self.base + "/api/agent/call", data=body, headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout + 10) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return json.loads(exc.read().decode("utf-8") or "{}")

    def close(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()


def agent_command(entry: Entry, prompt: str, mcp_args: List[str], run_dir: Path) -> List[str]:
    if entry.agent == "claude":
        mcp_file = run_dir / "mcp.json"
        mcp_file.write_text(json.dumps({"mcpServers": {"mixlab": {"command": "uv", "args": mcp_args}}}, indent=2))
        cmd = [
            "claude", "-p", prompt,
            "--mcp-config", str(mcp_file), "--strict-mcp-config",  # only MixLab, none of the user's servers
            "--tools", "",                                          # no shell, files or web
            "--allowedTools", "mcp__mixlab",                        # every MixLab tool, no prompts
            "--output-format", "stream-json", "--verbose",
        ]
        if entry.model:
            cmd += ["--model", entry.model]
        return cmd + list(entry.extra_args)
    toml_list = "[" + ", ".join(json.dumps(a) for a in mcp_args) + "]"
    cmd = [
        "codex", "exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only",
        "-c", 'approval_policy="never"',
        "-c", 'mcp_servers.mixlab.command="uv"',
        "-c", f"mcp_servers.mixlab.args={toml_list}",
        "-c", "mcp_servers.mixlab.tool_timeout_sec=300",
        "-c", "mcp_servers.mixlab.startup_timeout_sec=60",
    ]
    if entry.model:
        cmd += ["-m", entry.model]
    return cmd + list(entry.extra_args) + [prompt]


def _usage(agent: str, transcript: Path) -> Dict[str, Any]:
    """Tokens, cost and turns, as far as the agent CLI reports them."""
    out: Dict[str, Any] = {}
    if not transcript.exists():
        return out
    totals = {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0}
    for line in transcript.read_text(errors="ignore").splitlines():
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if agent == "claude" and ev.get("type") == "result":
            u = ev.get("usage") or {}
            out = {
                "input_tokens": u.get("input_tokens"),
                "cache_read_tokens": u.get("cache_read_input_tokens"),
                "cache_write_tokens": u.get("cache_creation_input_tokens"),
                "output_tokens": u.get("output_tokens"),
                "cost_usd": ev.get("total_cost_usd"),
                "turns": ev.get("num_turns"),
                "result": ev.get("subtype"),
                "final_message": (ev.get("result") or "")[:2000],
            }
            if ev.get("is_error"):
                out["agent_error"] = (ev.get("result") or ev.get("subtype") or "error")[:500]
        elif agent == "codex" and ev.get("type") == "turn.completed":
            for k in totals:
                totals[k] += int((ev.get("usage") or {}).get(k) or 0)
            out.update(totals)
        elif agent == "codex" and ev.get("type") in ("error", "turn.failed"):
            msg = ev.get("message") or (ev.get("error") or {}).get("message")
            if msg:
                out["agent_error"] = str(msg)[:500]
    return out


def run_task(entry: Entry, task: Task, pool: List[str], cfg: BenchConfig, repo_dir: Path, run_dir: Path, port: int) -> Dict[str, Any]:
    """Run one task for one entry; always writes meta.json, and returns it."""
    tag = f"{entry.label} {task.name}"
    run_dir.mkdir(parents=True, exist_ok=True)
    (run_dir / "prompt.txt").write_text(task.prompt)
    meta: Dict[str, Any] = {
        "agent": entry.agent, "model": entry.model or "(agent default)", "task": task.name, "seconds": round(task.seconds, 1),
        "start_left_s": task.start_left, "pool": pool, "opener": task.opener,
        "started": datetime.datetime.now().isoformat(timespec="seconds"),
    }
    server = _Server(cfg, port, pool, run_dir)
    profile = Path(tempfile.mkdtemp(prefix="mixbench-chrome-"))
    chrome_args = [
        _find_chrome(), f"--user-data-dir={profile}", "--autoplay-policy=no-user-gesture-required",
        "--no-first-run", "--no-default-browser-check", "--window-size=1600,1000",
    ]
    if not cfg.headed:
        chrome_args += ["--headless=new", "--mute-audio"]
    chrome = subprocess.Popen(chrome_args + [f"{server.base}/#mix"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    agent_proc: Optional[subprocess.Popen] = None
    try:
        deadline = time.time() + 60
        while not server.get("/api/agent/status").get("mixers_open"):
            if time.time() > deadline:
                raise RuntimeError("the MixLab page never connected (try --headed)")
            time.sleep(0.3)

        # Same start for everyone: the opener on deck A, playing from the top or near its end.
        def setup(name: str, args: Dict[str, Any]) -> Dict[str, Any]:
            r = server.call(name, args, timeout=240)
            if not r.get("ok"):
                raise RuntimeError(f"setting up the opener failed at {name}: {r.get('error')}")
            return r

        setup("load_track", {"deck": "A", "project_id": task.opener})
        if task.start_left is not None:
            deck_a = next(d for d in setup("get_state", {})["decks"] if d.get("deck") == "A")
            total = float(deck_a.get("position_sec") or 0) + float(deck_a.get("remaining_sec") or 0)
            setup("seek", {"deck": "A", "seconds": max(0.0, total - task.start_left)})
        setup("play", {"deck": "A"})
        r = server.call("_bench_start", {"label": f"{entry.label} {task.name}"})
        if not r.get("ok"):
            raise RuntimeError(f"could not start recording: {r.get('error')}")

        mcp_args = ["--directory", str(repo_dir), "run", "mixlab", "mcp", "--mixer-only",
                    "--port", str(server.port), "--projects-dir", str(cfg.projects_dir.resolve())]
        cmd = agent_command(entry, task.prompt, mcp_args, run_dir)
        meta["command"] = [c if c != task.prompt else "<prompt.txt>" for c in cmd]
        transcript = run_dir / "transcript.jsonl"
        t_start = time.time()
        _log(f"{tag}: started ({task.seconds:.0f} s)")
        with transcript.open("w") as out, (run_dir / "agent.stderr.log").open("w") as err:
            agent_proc = subprocess.Popen(cmd, cwd=run_dir, stdout=out, stderr=err, stdin=subprocess.DEVNULL, start_new_session=True)
            end = t_start + task.seconds
            while time.time() < end:
                if agent_proc.poll() is not None and "agent_exited_s" not in meta:
                    meta["agent_exited_s"] = round(time.time() - t_start, 1)
                    meta["agent_exit_code"] = agent_proc.returncode
                time.sleep(0.5)
            if agent_proc.poll() is None:
                meta["agent_stopped_by_runner"] = True
                _stop_process(agent_proc)

        meta["recording"] = server.call("_bench_stop", timeout=180)
        _finish_audio(run_dir / "mix.webm")
        meta["task_seconds"] = round(time.time() - t_start, 1)
        meta["usage"] = _usage(entry.agent, transcript)
        if meta["usage"].get("agent_error"):
            meta["agent_error"] = meta["usage"].pop("agent_error")
        timeline = run_dir / "timeline.json"
        if timeline.exists():
            events = json.loads(timeline.read_text()).get("events", [])
            calls = [e for e in events if e.get("type") == "call"]
            meta["tool_calls"] = len(calls)
            meta["tool_errors"] = sum(1 for e in calls if not e.get("ok"))
            meta["first_call_s"] = calls[0]["t"] if calls else None
            loads = [e for e in calls if e.get("name") in ("blend", "load_track") and e.get("ok")]
            meta["songs_loaded"] = [e.get("args", {}).get("project_id") for e in loads if e.get("args", {}).get("project_id")]
        if meta.get("agent_error"):
            _log(f"{tag}: the agent reported an error: {meta['agent_error']}")
        _log(f"{tag}: done · {meta.get('tool_calls', 0)} calls · {len(meta.get('songs_loaded', []))} songs loaded"
             + (f" · agent quit at {meta['agent_exited_s']:.0f} s" if "agent_exited_s" in meta else ""))
    except Exception as exc:  # one failed task must not sink the others
        meta["error"] = str(exc)
        _log(f"{tag}: FAILED: {exc}")
    finally:
        if agent_proc and agent_proc.poll() is None:
            _stop_process(agent_proc)
        meta["finished"] = datetime.datetime.now().isoformat(timespec="seconds")
        (run_dir / "meta.json").write_text(json.dumps(meta, indent=2))
        chrome.terminate()
        try:
            chrome.wait(timeout=10)
        except subprocess.TimeoutExpired:
            chrome.kill()
        shutil.rmtree(profile, ignore_errors=True)
        server.close()
    return meta


def run_bench(entries: List[Entry], tasks: List[Task], runs: int, pool: List[str], cfg: BenchConfig,
              repo_dir: Path, parallel: bool = True) -> Path:
    """Run every entry through every task (×runs). Entries run side by side when parallel."""
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    root = (cfg.out_dir / stamp).resolve()
    root.mkdir(parents=True, exist_ok=True)
    (root / "bench.json").write_text(json.dumps({
        "entries": [e.label for e in entries], "tasks": [t.__dict__ for t in tasks], "runs": runs, "pool": pool,
        "parallel": parallel, "started": datetime.datetime.now().isoformat(timespec="seconds"),
    }, indent=2))
    results: List[Dict[str, Any]] = []
    lock = threading.Lock()

    def lane(i: int, entry: Entry) -> None:
        port = cfg.port + i * 5  # each lane its own port block
        for r in range(1, runs + 1):
            for task in tasks:
                run_dir = root / _slug(entry.label) / (f"{task.name}-r{r}" if runs > 1 else task.name)
                meta = run_task(entry, task, pool, cfg, repo_dir, run_dir, port)
                with lock:
                    results.append({"entry": entry.label, "run": r, "dir": str(run_dir), **meta})

    if parallel and len(entries) > 1:
        threads = [threading.Thread(target=lane, args=(i, e), name=f"mixbench-{e.label}") for i, e in enumerate(entries)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    else:
        for i, e in enumerate(entries):
            lane(i, e)
    (root / "results.json").write_text(json.dumps(results, indent=2))
    return root


def _finish_audio(path: Path) -> None:
    """Browser recordings have no duration or seek index; rewrite the container (no re-encode)."""
    if not path.exists() or not shutil.which("ffmpeg"):
        return
    fixed = path.with_name("mix.fixed.webm")
    done = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(path), "-c", "copy", str(fixed)], capture_output=True)
    if done.returncode == 0 and fixed.stat().st_size > 0:
        fixed.replace(path)
    else:
        fixed.unlink(missing_ok=True)


def _stop_process(proc: subprocess.Popen) -> None:
    """Stop the agent and everything it started (its MCP server too)."""
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=15)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
