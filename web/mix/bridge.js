// Browser end of the agent bridge: receives tool calls from the local server (sent by the MCP
// server or any local agent) over server-sent events, runs them with the Mix tool registry and
// posts the result back. EventSource reconnects by itself if the server restarts.
// `internal` handles runner-only commands (names starting with "_"), such as the benchmark
// recorder's _bench_start/_bench_stop; `onCall` sees every finished call (for the recorder's log).
export function connectAgentBridge(tools, { onStatus, internal = {}, onCall } = {}) {
  let source = null;
  const open = () => {
    source = new EventSource("/api/agent/stream");
    source.addEventListener("hello", () => onStatus?.(true));
    source.addEventListener("error", () => onStatus?.(false));
    source.addEventListener("call", async event => {
      let call;
      try { call = JSON.parse(event.data); } catch { return; }
      let result;
      const started = performance.now();
      try {
        const own = call.name?.startsWith("_") ? internal[call.name] : null;
        result = own ? await own(call.args ?? {}) : await tools.call(call.name, call.args);
      } catch (err) { result = { ok: false, error: err.message }; }
      try { onCall?.(call.name, call.args, result, performance.now() - started); } catch { /* logging must not break calls */ }
      await fetch("/api/agent/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: call.id, result }),
      }).catch(() => {});
    });
  };
  open();
  return { close: () => source?.close() };
}
