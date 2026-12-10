"""Relay between agents and the Mix page open in a browser.

The browser holds a server-sent-events stream (GET /api/agent/stream). An agent (the MCP server,
or anything that can POST) sends POST /api/agent/call {name, args}; the bridge pushes it down the
newest open stream, the page runs the tool from web/mix/tools.js and POSTs the reply to
/api/agent/result, and the original call returns it.
"""

from __future__ import annotations

import json
import queue
import threading
import time
import uuid
from typing import Any, Dict, List, Optional

KEEPALIVE_SEC = 15.0


class NoMixerOpen(RuntimeError):
    pass


class _Client:
    def __init__(self) -> None:
        self.id = uuid.uuid4().hex[:8]
        self.outbox: "queue.Queue[Optional[str]]" = queue.Queue()
        self.connected_at = time.time()


class AgentBridge:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: List[_Client] = []
        self._waiting: Dict[str, Dict[str, Any]] = {}
        self._agent: Optional[Dict[str, Any]] = None  # last MCP client that said hello or made a call

    # ---- agent side ----
    def agent_seen(self, client: Optional[str] = None) -> None:
        with self._lock:
            name = client or (self._agent or {}).get("client") or "agent"
            self._agent = {"client": name, "seen": time.time()}

    # ---- browser side ----
    def attach(self) -> _Client:
        client = _Client()
        with self._lock:
            self._clients.append(client)
        return client

    def detach(self, client: _Client) -> None:
        with self._lock:
            if client in self._clients:
                self._clients.remove(client)
            # Calls sent to this page will never be answered: fail them now.
            for call in self._waiting.values():
                if call["client"] is client and call["result"] is None:
                    call["result"] = {"ok": False, "error": "The MixLab page closed before answering"}
                    call["done"].set()

    def stream(self, client: _Client, write) -> None:
        """Pump events to one browser until its connection drops. `write(bytes)` raises on close."""
        write(f"event: hello\ndata: {json.dumps({'client': client.id})}\n\n".encode())
        while True:
            try:
                msg = client.outbox.get(timeout=KEEPALIVE_SEC)
            except queue.Empty:
                write(b": keepalive\n\n")
                continue
            if msg is None:
                return
            write(f"event: call\ndata: {msg}\n\n".encode())

    def resolve(self, call_id: str, result: Any) -> bool:
        with self._lock:
            call = self._waiting.get(call_id)
            if call is None:
                return False
            call["result"] = result if isinstance(result, dict) else {"ok": True, "value": result}
            call["done"].set()
            return True

    # ---- agent side ----
    def status(self) -> Dict[str, Any]:
        with self._lock:
            agent = None
            if self._agent:
                agent = {"client": self._agent["client"], "seconds_ago": round(time.time() - self._agent["seen"], 1)}
            return {
                "mixers_open": len(self._clients),
                "pending_calls": sum(1 for c in self._waiting.values() if c["result"] is None),
                "agent": agent,
            }

    def wait_for_mixer(self, timeout: float) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            with self._lock:
                if self._clients:
                    return True
            time.sleep(0.2)
        return False

    def call(self, name: str, args: Dict[str, Any], timeout: float = 30.0) -> Dict[str, Any]:
        self.agent_seen()
        call_id = uuid.uuid4().hex[:12]
        done = threading.Event()
        with self._lock:
            if not self._clients:
                raise NoMixerOpen("No MixLab page is open in a browser")
            client = self._clients[-1]  # the most recently opened tab gets the controls
            self._waiting[call_id] = {"client": client, "done": done, "result": None}
        client.outbox.put(json.dumps({"id": call_id, "name": name, "args": args or {}}))
        try:
            if not done.wait(timeout):
                return {"ok": False, "error": f"The MixLab page did not answer within {timeout:.0f} s"}
            with self._lock:
                return self._waiting[call_id]["result"]
        finally:
            with self._lock:
                self._waiting.pop(call_id, None)
