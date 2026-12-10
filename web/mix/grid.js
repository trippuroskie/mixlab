// Beat-grid maths on the analyser's real beat list (not a straight-line tempo), so songs whose
// tempo drifts or that have breaks still line up beat for beat.

export function makeGrid(beats, downbeat) {
  const b = Float64Array.from(smoothBeats(repairBeats(beats)));
  let bar0 = 0, best = Infinity;
  for (let k = 0; k < b.length; k++) {
    const d = Math.abs(b[k] - downbeat);
    if (d < best) { best = d; bar0 = k; }
  }
  return { beats: b, bar0, period: songPeriod(b) };
}

// Beat times come from the analyser rounded to 10 ms, so a single gap at 125 BPM reads as
// 0.47, 0.48 or 0.49 s (±2%). Average over spans of SPAN beats instead: the rounding error
// shrinks to about 0.03% while real tempo changes still show.
const SPAN = 32;

function songPeriod(b) {
  const n = b.length;
  if (n < 2) return 0.5;
  if (n <= SPAN) return (b[n - 1] - b[0]) / (n - 1);
  const spans = [];
  for (let k = 0; k + SPAN < n; k += 4) spans.push((b[k + SPAN] - b[k]) / SPAN);
  spans.sort((x, y) => x - y);
  return spans[Math.floor(spans.length / 2)];
}

// The analyser sometimes skips a beat (a gap twice as long) or adds one (a gap far too short).
// Every skip shifts the bar count by a beat for the rest of the song, so fill skipped beats back
// in evenly and drop extra ones, against the song's typical beat length.
export function repairBeats(beats) {
  if (beats.length < 8) return beats.slice();
  const gaps = [];
  for (let k = 1; k < beats.length; k++) gaps.push(beats[k] - beats[k - 1]);
  const med = [...gaps].sort((x, y) => x - y)[Math.floor(gaps.length / 2)];
  const normal = g => Math.abs(g / med - 1) < 0.12;
  const out = [beats[0]];
  let k = 1;
  while (k < beats.length) {
    if (normal(beats[k] - beats[k - 1])) { out.push(beats[k]); k++; continue; }
    // A run of odd gaps (a skipped, extra or misplaced beat): find where normal beats resume and
    // spread however many whole beats fit in between evenly.
    let j = k;
    while (j < beats.length && !normal(beats[j] - beats[j - 1])) j++;
    const from = beats[k - 1], to = beats[j - 1];
    const n = Math.max(1, Math.round((to - from) / med));
    if (Math.abs((to - from) / med - n) < 0.35) {
      for (let i = 1; i <= n; i++) out.push(from + ((to - from) * i) / n);
    } else {
      for (let i = k; i < j; i++) out.push(beats[i]); // not a whole number of beats: leave as found
    }
    k = j;
  }
  return out;
}

// The analyser's beats wobble where the beat is hard to hear (a drumless intro, a break): runs of
// gaps 5-9% short or long that the music doesn't have. Sync follows the grid beat for beat, so it
// drifted tens of ms against a steady song there. Replace each beat by a straight-line fit over the
// SMOOTH beats either side: jitter averages out, while slow real tempo drift (live drummers) stays.
const SMOOTH = 16;

export function smoothBeats(beats) {
  const n = beats.length, w = 2 * SMOOTH + 1;
  if (n < w) return beats.slice();
  // prefix sums for least squares over any window of (k, t)
  const S = new Float64Array(n + 1), SK = new Float64Array(n + 1);
  for (let k = 0; k < n; k++) { S[k + 1] = S[k] + beats[k]; SK[k + 1] = SK[k] + k * beats[k]; }
  const out = new Array(n);
  for (let k = 0; k < n; k++) {
    const lo = Math.max(0, Math.min(n - w, k - SMOOTH)), hi = lo + w; // full-width window, also at the edges
    const m = w, sk = ((lo + hi - 1) * m) / 2;
    let skk = 0; for (let i = lo; i < hi; i++) skk += i * i;
    const st = S[hi] - S[lo], skt = SK[hi] - SK[lo];
    const slope = (m * skt - sk * st) / (m * skk - sk * sk);
    out[k] = (st - slope * sk) / m + slope * k;
  }
  return out;
}

// A constant grid for songs without a beat list (mashups).
export function constantBeats(bpm, downbeat, duration) {
  const period = 60 / bpm;
  const first = downbeat - Math.ceil(downbeat / period) * period;
  const out = [];
  for (let t = first; t <= duration + period; t += period) out.push(t);
  return out;
}

// Fractional beat index at time t (extrapolates with the edge spacing).
export function beatPos(grid, t) {
  const b = grid.beats, n = b.length;
  if (t <= b[0]) return (t - b[0]) / (b[1] - b[0] || grid.period);
  if (t >= b[n - 1]) return n - 1 + (t - b[n - 1]) / (b[n - 1] - b[n - 2] || grid.period);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (b[mid] <= t) lo = mid; else hi = mid; }
  return lo + (t - b[lo]) / (b[hi] - b[lo]);
}

// Time of fractional beat index k (inverse of beatPos).
export function timeAt(grid, k) {
  const b = grid.beats, n = b.length;
  if (k <= 0) return b[0] + k * (b[1] - b[0] || grid.period);
  if (k >= n - 1) return b[n - 1] + (k - n + 1) * (b[n - 1] - b[n - 2] || grid.period);
  const i = Math.floor(k);
  return b[i] + (k - i) * (b[i + 1] - b[i]);
}

// Beat length around t: the average over SPAN beats centred on t. Songs that hold one tempo
// (almost all dance music) read as exactly their song tempo, so sync never wobbles.
export function localPeriod(grid, t) {
  const b = grid.beats, n = b.length;
  const k = Math.round(beatPos(grid, t));
  const lo = Math.max(1, Math.min(n - 1, k - SPAN / 2)), hi = Math.max(1, Math.min(n - 1, k + SPAN / 2));
  // mean of the gaps that look like real beats (a fill or a mis-detected beat is left out)
  let sum = 0, count = 0;
  for (let i = lo; i <= hi; i++) {
    const g = b[i] - b[i - 1];
    if (Math.abs(g / grid.period - 1) < 0.12) { sum += g; count++; }
  }
  if (count < 8) return grid.period;
  const p = sum / count;
  const dev = p / grid.period - 1;
  if (Math.abs(dev) < 0.004) return grid.period; // steady song: rounding noise, not a tempo change
  return Math.abs(dev) < 0.15 ? p : grid.period;  // a missed or doubled beat: ignore it
}
