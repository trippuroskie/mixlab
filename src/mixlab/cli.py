"""CLI for end-to-end YouTube/local stem extraction into Artcraft (.scraft) projects."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import List, Optional

import typer
from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from mixlab.analyzer import analyze_track, prepare_daw_stems
from mixlab.downloader import ingest_audio
from mixlab.scraft_exporter import export_scraft_project
from mixlab.separator import (
    DEFAULT_SIX_STEM_MODEL,
    DEFAULT_VOCAL_MODEL,
    separate_track,
)

app = typer.Typer(
    name="mixlab",
    help="MixLab: extract stems on Apple Silicon, mix them on two decks in the browser, and let AI agents DJ over MCP.",
    add_completion=False,
)
console = Console()


def _process_single(
    source: str,
    out_root: Path,
    mode: str,
    vocal_model: str,
    multi_stem_model: str,
    dereverb: bool,
    karaoke: bool,
    target_bpm: Optional[float],
    pitch: float,
    align_downbeat: bool,
    max_duration: Optional[int],
    keep_work: bool,
) -> Path:
    t0 = time.perf_counter()
    work_root = out_root / "_work"
    work_root.mkdir(parents=True, exist_ok=True)

    console.rule(f"[bold cyan]Ingesting:[/bold cyan] {source}")
    track = ingest_audio(source=source, work_dir=work_root, sample_rate=44100, max_duration_sec=max_duration)
    console.print(f"[green]Ready:[/green] [bold]{track.title}[/bold] ({track.audio_path.name})")

    stems_work = work_root / "stems" / track.slug
    sep = separate_track(
        audio_path=track.audio_path,
        stems_work_dir=stems_work,
        mode=mode,
        vocal_model=vocal_model,
        multi_stem_model=multi_stem_model,
        dereverb=dereverb,
        karaoke=karaoke,
        on_step=lambda m: console.print(f"  [cyan]▸[/cyan] {m}"),
    )

    analysis = analyze_track(
        audio_path=track.audio_path,
        stems_dir=stems_work / "canonical",
        stems=sep.stems,
        on_step=lambda m: console.print(f"  [cyan]▸[/cyan] {m}"),
    )

    effective_bpm = int(round(target_bpm if target_bpm is not None else analysis.bpm))
    project_name = f"{track.slug}_{effective_bpm}bpm"
    project_dir = out_root / project_name
    trim_sec = analysis.first_downbeat_sec if align_downbeat else 0.0

    console.print(f"  [cyan]▸[/cyan] Preparing 48 kHz 24-bit phase-locked stems in [bold]{project_dir / 'Audio Files'}[/bold]...")
    daw_stems, frames = prepare_daw_stems(
        stems=sep.stems,
        reference_mix=track.audio_path,
        out_audio_dir=project_dir / "Audio Files",
        target_sr=48000,
        source_bpm=analysis.bpm,
        target_bpm=target_bpm,
        pitch_semitones=pitch,
        trim_to_downbeat_sec=trim_sec,
        on_step=lambda m: console.print(f"    [dim]{m}[/dim]"),
    )

    scraft_path = export_scraft_project(
        project_dir=project_dir,
        project_name=project_name,
        daw_stems=daw_stems,
        frames=frames,
        sample_rate=48000,
        source=track,
        separation=sep,
        analysis=analysis,
        target_bpm=target_bpm,
        pitch_semitones=pitch,
        trim_offset_sec=trim_sec,
    )

    elapsed = time.perf_counter() - t0
    table = Table(title=f"Extracted Stems — {track.title}", show_header=True, header_style="bold magenta")
    table.add_column("Stem")
    table.add_column("RMS (dB)", justify="right")
    table.add_column("Output File")
    for k, p in daw_stems.items():
        rms = sep.stem_rms_db.get(k)
        table.add_row(k, f"{rms:.1f}" if rms is not None else "ref", p.name)
    console.print(table)

    seg_summary = ", ".join(f"{s.label}@{s.start:.0f}s" for s in analysis.segments[:8])
    if len(analysis.segments) > 8:
        seg_summary += f" (+{len(analysis.segments) - 8} more)"

    console.print(
        Panel.fit(
            f"[bold green]Artcraft Project Ready[/bold green]\n"
            f"Project:  [bold]{scraft_path}[/bold]\n"
            f"BPM:      {analysis.bpm} (project: {target_bpm or analysis.bpm})  |  Key: {analysis.key} (conf {analysis.key_confidence})\n"
            f"Sections: {seg_summary}\n"
            f"Residual: {sep.residual_null_db} dB  |  Elapsed: {elapsed:.1f}s",
            border_style="green",
        )
    )

    if not keep_work:
        import shutil
        shutil.rmtree(stems_work, ignore_errors=True)

    return scraft_path


@app.command()
def run(
    source: str = typer.Argument(..., help="YouTube URL, ytsearch query, or local audio path"),
    out_dir: Path = typer.Option(Path("projects"), "--out-dir", "-o", help="Root folder for generated Artcraft projects"),
    mode: str = typer.Option("pro", "--mode", "-m", help="Separation mode: 'studio' (dual-arch vocal STFT ensemble + 6-stem + Wiener), 'pro' (bleedless Mel-Band + 6-stem + Wiener), 'fast' (1-pass 6-stem), or '4stem'"),
    vocal_model: str = typer.Option(DEFAULT_VOCAL_MODEL, "--vocal-model", help="Pass-1 vocal separation checkpoint"),
    multi_stem_model: str = typer.Option(DEFAULT_SIX_STEM_MODEL, "--multi-stem-model", help="6-stem separation checkpoint"),
    dereverb: bool = typer.Option(False, "--dereverb", help="Run RoFormer dereverb pass on vocals"),
    karaoke: bool = typer.Option(False, "--karaoke", help="Split lead and backing vocals"),
    target_bpm: Optional[float] = typer.Option(None, "--target-bpm", help="Time-stretch all stems to target BPM"),
    pitch: float = typer.Option(0.0, "--pitch", help="Pitch shift harmonic/vocal stems in semitones (drums untouched)"),
    align_downbeat: bool = typer.Option(False, "--align-downbeat", help="Trim leading silence/pickup before first detected downbeat"),
    max_duration: Optional[int] = typer.Option(None, "--max-duration", help="Optional max duration in seconds (for quick tests)"),
    keep_work: bool = typer.Option(False, "--keep-work", help="Keep intermediate separation pass files"),
) -> None:
    """Download/ingest one song, extract stems via MLX RoFormer, analyze, and export a .scraft project."""
    _process_single(
        source=source,
        out_root=out_dir.resolve(),
        mode=mode,
        vocal_model=vocal_model,
        multi_stem_model=multi_stem_model,
        dereverb=dereverb,
        karaoke=karaoke,
        target_bpm=target_bpm,
        pitch=pitch,
        align_downbeat=align_downbeat,
        max_duration=max_duration,
        keep_work=keep_work,
    )


@app.command()
def batch(
    sources: List[str] = typer.Argument(..., help="List of YouTube URLs or local audio files"),
    out_dir: Path = typer.Option(Path("projects"), "--out-dir", "-o", help="Root folder for generated Artcraft projects"),
    mode: str = typer.Option("pro", "--mode", "-m", help="Separation mode: 'studio', 'pro', 'fast', or '4stem'"),
    dereverb: bool = typer.Option(False, "--dereverb", help="Run RoFormer dereverb pass on vocals"),
    karaoke: bool = typer.Option(False, "--karaoke", help="Split lead and backing vocals"),
    target_bpm: Optional[float] = typer.Option(None, "--target-bpm", help="Optional unified BPM for remix-ready stem matching"),
    align_downbeat: bool = typer.Option(False, "--align-downbeat", help="Trim leading pickup before first downbeat"),
) -> None:
    """Process multiple songs into Artcraft (.scraft) stem projects."""
    created: List[Path] = []
    for src in sources:
        p = _process_single(
            source=src,
            out_root=out_dir.resolve(),
            mode=mode,
            vocal_model=DEFAULT_VOCAL_MODEL,
            multi_stem_model=DEFAULT_SIX_STEM_MODEL,
            dereverb=dereverb,
            karaoke=karaoke,
            target_bpm=target_bpm,
            pitch=0.0,
            align_downbeat=align_downbeat,
            max_duration=None,
            keep_work=False,
        )
        created.append(p)
    console.print(f"\n[bold green]Completed {len(created)} Artcraft project(s).[/bold green]")


@app.command()
def mashup(
    vocal_source: str = typer.Argument(..., help="Song A (vocal source): existing project folder, YouTube URL, or local audio"),
    inst_source: str = typer.Argument(..., help="Song B (instrumental source): existing project folder, YouTube URL, or local audio"),
    out_dir: Path = typer.Option(Path("projects"), "--out-dir", "-o", help="Root folder for generated Artcraft mashup project"),
    bpm: Optional[float] = typer.Option(None, "--bpm", help="Target BPM (auto-picks optimal BPM if omitted)"),
    vocal_pitch: Optional[int] = typer.Option(None, "--vocal-pitch", help="Manual vocal pitch shift in semitones (auto Camelot key-matched if omitted)"),
    inst_pitch: int = typer.Option(0, "--inst-pitch", help="Optional pitch shift on Song B harmonic stems in semitones"),
    align: str = typer.Option("chorus", "--align", help="Alignment anchor: 'chorus' (lock first choruses) or 'downbeat' (bar 1)"),
    mode: str = typer.Option("pro", "--mode", "-m", help="Extraction mode if downloading new URLs: 'studio', 'pro', or 'fast'"),
) -> None:
    """Create a tempo-, key-, and chorus-aligned mashup Artcraft (.scraft) project from two songs."""
    from mixlab.mashup import create_mashup

    t0 = time.perf_counter()
    console.rule("[bold magenta]MixLab Mashup Builder[/bold magenta]")
    scraft_path, plan, preview_wav, chorus_mp3 = create_mashup(
        vocal_source=vocal_source,
        inst_source=inst_source,
        out_root=out_dir.resolve(),
        target_bpm=bpm,
        vocal_pitch=vocal_pitch,
        inst_pitch=inst_pitch,
        align_mode=align,
        mode=mode,
        on_step=lambda m: console.print(f"  [cyan]▸[/cyan] {m}"),
    )
    elapsed = time.perf_counter() - t0
    console.print(
        Panel.fit(
            f"[bold green]Mashup Artcraft Project Ready[/bold green]\n"
            f"Project:  [bold]{scraft_path}[/bold]\n"
            f"BPM:      {plan.target_bpm} (Vocal x{plan.vocal_stretch} | Inst x{plan.inst_stretch})\n"
            f"Key:      {plan.key_explanation} -> [bold]{plan.target_key}[/bold]\n"
            f"Preview:  {preview_wav}\n"
            f"Chorus:   {chorus_mp3 or 'n/a'}  |  Elapsed: {elapsed:.1f}s",
            border_style="magenta",
        )
    )


@app.command()
def ui(
    projects_dir: Path = typer.Option(Path("projects"), "--projects-dir", "-p", help="Folder containing extracted stem/mashup projects"),
    host: str = typer.Option("127.0.0.1", "--host", help="Bind host"),
    port: int = typer.Option(8780, "--port", help="HTTP port (auto-increments if busy)"),
    open_browser: bool = typer.Option(True, "--open/--no-open", help="Open the Web UI in your default browser"),
    open_soundcraft: Optional[Path] = typer.Option(None, "--open-soundcraft", help="Also open a .scraft project in SoundCraft.app"),
) -> None:
    """Launch the local component Web UI to audition original songs alongside extracted stems."""
    import webbrowser
    from mixlab.server import create_server

    srv = create_server(projects_dir=projects_dir.resolve(), host=host, port=port)
    bound_port = srv.server_address[1]
    url = f"http://{host}:{bound_port}"
    port_note = f" [dim](requested {port} was busy)[/dim]" if bound_port != port else ""
    console.print(
        Panel.fit(
            f"[bold cyan]MixLab Web UI[/bold cyan]\n"
            f"URL:      [bold]{url}[/bold]{port_note}\n"
            f"Mix:      [bold]{url}/#mix[/bold]\n"
            f"Projects: {projects_dir.resolve()}\n"
            f"Press [bold]Ctrl+C[/bold] to stop.",
            border_style="cyan",
        )
    )
    if open_soundcraft is not None:
        scraft_target = open_soundcraft.expanduser().resolve()
        if scraft_target.exists():
            from mixlab.soundcraft import launch_soundcraft

            launch_soundcraft(scraft_target)
    if open_browser:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        console.print("\n[dim]Shutting down MixLab Web UI.[/dim]")
        srv.shutdown()


@app.command("mcp")
def mcp(
    projects_dir: Path = typer.Option(Path("projects"), "--projects-dir", "-p", help="Folder containing extracted stem/mashup projects"),
    host: str = typer.Option("127.0.0.1", "--host", help="UI server host"),
    port: int = typer.Option(8780, "--port", help="UI server port: reuses a running MixLab server there, or starts one"),
    mixer_only: bool = typer.Option(False, "--mixer-only", help="Offer only mixing tools (no extraction or Spotify), as in benchmark runs"),
) -> None:
    """Run MixLab as an MCP server over stdio so agents (e.g. Claude Code) can mix live in the browser."""
    from mixlab.mcp_server import run

    run(projects_dir=projects_dir, host=host, port=port, mixer_only=mixer_only)


@app.command("spotify-liked")
def spotify_liked(
    limit: int = typer.Option(15, "--limit", "-n", help="Number of recently liked Spotify tracks to list"),
    extract: Optional[int] = typer.Option(None, "--extract", "-e", help="Extract the N-th liked song (1-indexed) into an Artcraft project"),
    out_dir: Path = typer.Option(Path("projects"), "--out-dir", "-o", help="Root folder for generated Artcraft project"),
    mode: str = typer.Option("pro", "--mode", "-m", help="Separation mode: 'studio', 'pro', or 'fast'"),
    dereverb: bool = typer.Option(True, "--dereverb/--no-dereverb", help="Run RoFormer vocal dereverb"),
) -> None:
    """List (and optionally extract) your recently liked songs from the local Spotify desktop cache."""
    from mixlab.spotify_local import get_recently_liked_tracks

    tracks = get_recently_liked_tracks(limit=limit)
    table = Table(title="Recently Liked Songs (Local Spotify Cache)", header_style="bold green")
    table.add_column("#", justify="right")
    table.add_column("Liked At")
    table.add_column("Artist")
    table.add_column("Title")
    for idx, tr in enumerate(tracks, start=1):
        table.add_row(str(idx), tr.added_iso, tr.artist, tr.title)
    console.print(table)

    if extract is not None:
        if extract < 1 or extract > len(tracks):
            raise typer.BadParameter(f"--extract must be between 1 and {len(tracks)}")
        chosen = tracks[extract - 1]
        console.print(f"\n[bold cyan]Extracting #{extract}:[/bold cyan] {chosen.artist} — {chosen.title}")
        _process_single(
            source=chosen.search_query,
            out_root=out_dir.resolve(),
            mode=mode,
            vocal_model=DEFAULT_VOCAL_MODEL,
            multi_stem_model=DEFAULT_SIX_STEM_MODEL,
            dereverb=dereverb,
            karaoke=False,
            target_bpm=None,
            pitch=0.0,
            align_downbeat=False,
            max_duration=None,
            keep_work=False,
        )


@app.command()
def benchmark(
    modes: List[str] = typer.Option(["studio"], "--mode", "-m", help="Separation mode(s) to evaluate (repeatable: fast, pro, studio)"),
    fixture: str = typer.Option("both", "--fixture", "-f", help="Ground-truth suite: 'club', 'studio', or 'both'"),
    include_real: bool = typer.Option(False, "--real", help="Also run reference-free diagnostics on 30s Antidote house excerpt"),
    work_dir: Path = typer.Option(Path("projects/_benchmark/cli_runs"), "--work-dir", help="Scratch folder for benchmark artifacts"),
) -> None:
    """Run reproducible cSDR / SIR / Silent-Floor / Air / Null-Residual stem benchmarks."""
    import json
    from mixlab.benchmark import (
        build_dense_club_fixture,
        build_ground_truth_house_fixture,
        build_real_house_excerpt,
        evaluate_ground_truth,
        evaluate_real_house,
    )

    bench_root = work_dir.resolve()
    bench_root.mkdir(parents=True, exist_ok=True)
    fixtures_root = bench_root.parent

    gt_suites: list[tuple[str, dict[str, Path]]] = []
    if fixture in ("club", "both"):
        gt_suites.append(("Dense Club GT", build_dense_club_fixture(fixtures_root / "fixture_gt_club")))
    if fixture in ("studio", "both"):
        gt_suites.append(("Studio House GT", build_ground_truth_house_fixture(fixtures_root / "fixture_gt_house")))
    if not gt_suites:
        raise typer.BadParameter("--fixture must be 'club', 'studio', or 'both'")

    real_path = build_real_house_excerpt(fixtures_root / "fixture_real_antidote_30s.wav") if include_real else None

    results: dict[str, dict[str, object]] = {}
    table = Table(title="Stem Separation Quality Benchmark", header_style="bold cyan")
    table.add_column("Mode")
    table.add_column("Suite")
    table.add_column("Mean cSDR", justify="right")
    table.add_column("Vox / Dr / Bs / Oth", justify="right")
    table.add_column("Vox SIR", justify="right")
    table.add_column("Silent Vox", justify="right")
    table.add_column("Air 8-16k", justify="right")
    table.add_column("Null Res", justify="right")
    table.add_column("Time", justify="right")

    for m in modes:
        results[m] = {}
        for label, gt_paths in gt_suites:
            console.print(f"[cyan]▸[/cyan] Benchmarking [bold]{m}[/bold] on [bold]{label}[/bold]...")
            out_dir = bench_root / f"{m}_{label.lower().replace(' ', '_')}"
            t0 = time.perf_counter()
            sep = separate_track(gt_paths["mix"], out_dir, mode=m)
            elapsed = time.perf_counter() - t0
            ev = evaluate_ground_truth(gt_paths, sep.stems, elapsed)
            results[m][label] = ev
            cs = ev["csdr"]
            sr_m = ev["sir"]
            table.add_row(
                m,
                label,
                f"[bold green]{cs['mean_4stem']:.2f} dB[/bold green]",
                f"{cs['vocals']:.1f} / {cs['drums']:.1f} / {cs['bass']:.1f} / {cs['other']:.1f}",
                f"{sr_m['vocals']:.1f} dB",
                f"{ev['silent_vocal_floor_db']:.1f} dB",
                f"{ev['vocal_air_8_16khz_pct']:.1f}%",
                f"{ev['null_residual_db']:.1f} dB",
                f"{ev['elapsed_sec']:.1f}s",
            )

        if real_path is not None:
            console.print(f"[cyan]▸[/cyan] Running real-track diagnostics ([bold]{m}[/bold] on Antidote 30s)...")
            out_dir = bench_root / f"{m}_real_antidote"
            t0 = time.perf_counter()
            sep = separate_track(real_path, out_dir, mode=m)
            elapsed = time.perf_counter() - t0
            ev_r = evaluate_real_house(real_path, sep.stems, elapsed)
            results[m]["Real Antidote 30s"] = ev_r
            console.print(
                f"  [dim]Real Antidote ({m}): drop bleed {ev_r['drop_vocal_bleed_db']} dB "
                f"(rejection +{ev_r['vocal_drop_rejection_db']} dB), null {ev_r['null_residual_db']} dB, "
                f"D/B corr {ev_r['drums_bass_corr']}, {ev_r['elapsed_sec']}s[/dim]"
            )

    console.print(table)
    out_json = bench_root / "latest_benchmark.json"
    out_json.write_text(json.dumps(results, indent=2), encoding="utf-8")
    console.print(f"[dim]Saved benchmark JSON -> {out_json}[/dim]")


@app.command()
def models(
    query: str = typer.Option("roformer", "--filter", "-f", help="Substring filter for model names"),
    limit: int = typer.Option(25, "--limit", "-n", help="Max rows to display"),
) -> None:
    """List available MLX audio separation checkpoints."""
    from mlx_audio_separator.core import Separator

    sep = Separator(info_only=True)
    all_models = sep.get_simplified_model_list()
    table = Table(title=f"MLX Separation Models (filter='{query}')")
    table.add_column("Checkpoint")
    table.add_column("Type")
    table.add_column("Stems")
    count = 0
    for ckpt, meta in all_models.items():
        if query.lower() in ckpt.lower() or query.lower() in str(meta.get("Name", "")).lower():
            table.add_row(ckpt, str(meta.get("Type", "")), ", ".join(meta.get("Stems", [])))
            count += 1
            if count >= limit:
                break
    console.print(table)


mixbench_app = typer.Typer(help="MixBench: have AI agents DJ in MixLab under identical conditions and record each mix for comparison.", no_args_is_help=True)
app.add_typer(mixbench_app, name="mixbench")


@mixbench_app.command("run")
def mixbench_run(
    entries: List[str] = typer.Option([], "--entry", "-e", help="agent:model to compare, repeatable (e.g. -e claude:opus -e codex:gpt-5.1; 'codex' alone = its default model)"),
    agent: Optional[str] = typer.Option(None, "--agent", "-a", help="Shorthand: one agent CLI ('claude' or 'codex'), combined with each --model"),
    models: List[str] = typer.Option([], "--model", "-m", help="With --agent: model(s) to run"),
    mode: str = typer.Option("handoff", "--mode", help="'handoff' (short: mix out of a song that is about to end) or 'set' (one long continuous set)"),
    tasks: int = typer.Option(3, "--tasks", "-t", help="handoff: how many handoffs per entry (each a different song)"),
    lead: float = typer.Option(90.0, "--lead", help="handoff: seconds left in the playing song when the agent starts"),
    tail: float = typer.Option(25.0, "--tail", help="handoff: seconds to keep recording after the song would have ended"),
    minutes: float = typer.Option(15.0, "--minutes", help="set: length of the set in real time"),
    runs: int = typer.Option(1, "--runs", "-n", help="Repeat everything this many times (mixes vary, so 3+ is fairer)"),
    sequential: bool = typer.Option(False, "--sequential", help="Run entries one after another instead of side by side"),
    songs: int = typer.Option(12, "--songs", help="Size of the song pool the agent can pick from"),
    pool: Optional[str] = typer.Option(None, "--pool", help="Comma-separated project ids to use as the pool instead of a seeded pick"),
    opener: Optional[str] = typer.Option(None, "--opener", help="Project id to start with (default: first in the pool)"),
    seed: int = typer.Option(0, "--seed", help="Seed for the pool pick; same library + same seed = same pool and openers"),
    prompt_file: Optional[Path] = typer.Option(None, "--prompt-file", help="set: custom prompt; may use {minutes} and {opener}"),
    projects_dir: Path = typer.Option(Path("projects"), "--projects-dir", "-p", help="Folder containing extracted projects"),
    out_dir: Path = typer.Option(Path("bench/runs"), "--out", "-o", help="Where results are written"),
    port: int = typer.Option(8790, "--port", help="First port for the private MixLab servers (each entry uses its own)"),
    headed: bool = typer.Option(False, "--headed", help="Show the browsers (and play the audio) instead of running headless"),
    dry_run: bool = typer.Option(False, "--dry-run", help="Print the pool, tasks and agent commands, then stop"),
) -> None:
    """Run agents/models through the same timed DJ tasks and save audio + timeline for each."""
    import tempfile

    from mixlab.bench import SET_PROMPT, BenchConfig, Entry, agent_command, choose_pool, handoff_tasks, run_bench, set_task
    from mixlab.server import _list_projects

    try:
        chosen_entries = [Entry.parse(e) for e in entries]
        if agent:
            chosen_entries += [Entry.parse(f"{agent}:{m}") for m in models] or [Entry.parse(agent)]
    except ValueError as exc:
        raise typer.BadParameter(str(exc))
    if not chosen_entries:
        raise typer.BadParameter("Name at least one entry, e.g. --entry claude:sonnet --entry codex")
    if mode not in ("handoff", "set"):
        raise typer.BadParameter("--mode must be 'handoff' or 'set'")

    library = _list_projects(projects_dir.resolve())
    chosen = [p.strip() for p in pool.split(",")] if pool else choose_pool(library, songs, seed, opener)
    known = {p["id"] for p in library}
    missing = [p for p in chosen if p not in known]
    if missing:
        raise typer.BadParameter(f"Not in the library: {', '.join(missing)}")
    if opener and opener in chosen:
        chosen = [opener] + [p for p in chosen if p != opener]
    if mode == "handoff":
        task_list = handoff_tasks(chosen, library, tasks, lead, tail)
    else:
        task_list = [set_task(chosen, library, minutes, prompt_file.read_text() if prompt_file else SET_PROMPT)]
    repo_dir = Path(__file__).resolve().parents[2]

    info = {p["id"]: p for p in library}
    openers = {t.opener for t in task_list}
    table = Table(title=f"MixBench pool (seed {seed})", header_style="bold cyan")
    for col, just in (("#", "right"), ("Project", "left"), ("BPM", "right"), ("Key", "left")):
        table.add_column(col, justify=just)
    for i, pid in enumerate(chosen, 1):
        p = info[pid]
        table.add_row(str(i) + (" ▶" if pid in openers else ""), p.get("title") or pid, f"{p.get('bpm') or 0:.0f}", str(p.get("key") or ""))
    console.print(table)
    per_entry = sum(t.seconds for t in task_list) * runs
    console.print(
        f"[bold]{len(chosen_entries)} entr{'y' if len(chosen_entries) == 1 else 'ies'}[/bold] "
        f"({', '.join(e.label for e in chosen_entries)}) × {len(task_list)} task{'s' if len(task_list) != 1 else ''} × {runs} run{'s' if runs != 1 else ''} · "
        f"about {per_entry * (1 if not sequential else len(chosen_entries)) / 60 + 0.5 * len(task_list) * runs:.0f} min "
        f"{'side by side' if not sequential and len(chosen_entries) > 1 else ''}"
    )

    if dry_run:
        mcp = ["--directory", str(repo_dir), "run", "mixlab", "mcp", "--mixer-only", "--port", str(port)]
        for t in task_list:
            console.print(f"[bold]{t.name}[/bold] opener {info[t.opener].get('title')} · {t.seconds:.0f} s" + (f" · starts {t.start_left:.0f} s before the end" if t.start_left else ""))
        console.print(f"[dim]{task_list[0].prompt}[/dim]")
        for e in chosen_entries:
            console.print(f"[bold]{e.label}:[/bold] {' '.join(agent_command(e, '<prompt>', mcp, Path(tempfile.mkdtemp())))}")
        return

    cfg = BenchConfig(projects_dir=projects_dir, out_dir=out_dir, port=port, headed=headed)
    root = run_bench(chosen_entries, task_list, runs, chosen, cfg, repo_dir, parallel=not sequential)
    results = json.loads((root / "results.json").read_text())

    summary = Table(title="MixBench results", header_style="bold cyan")
    for col in ("Entry", "Task", "Calls", "Errors", "First move", "Songs loaded", "Agent quit", "Cost"):
        summary.add_column(col)
    for r in sorted(results, key=lambda r: (r["entry"], r["run"], r["task"])):
        usage = r.get("usage") or {}
        cost = f"${usage['cost_usd']:.3f}" if usage.get("cost_usd") is not None else (
            f"{(usage.get('input_tokens') or 0) // 1000}k in / {(usage.get('output_tokens') or 0) // 1000}k out" if usage else "")
        summary.add_row(
            r["entry"], r["task"] + (f" r{r['run']}" if runs > 1 else ""),
            "[red]failed[/red]" if r.get("error") or (r.get("agent_error") and not r.get("tool_calls")) else str(r.get("tool_calls", 0)), str(r.get("tool_errors", 0)),
            f"{r['first_call_s']:.0f} s" if r.get("first_call_s") is not None else "—",
            str(len(r.get("songs_loaded") or [])),
            f"{r['agent_exited_s']:.0f} s" if r.get("agent_exited_s") is not None else "ran to the end",
            cost,
        )
    console.print(summary)
    for r in results:
        if r.get("error") or r.get("agent_error"):
            console.print(f"[red]{r['entry']} {r['task']}:[/red] {r.get('error') or r.get('agent_error')}")
    console.print(f"[green]Saved[/green] {root}")


if __name__ == "__main__":
    app()
