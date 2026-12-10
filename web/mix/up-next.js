// The "Up next" card: a suggested next song in the bottom-right corner of Mix mode, with why it
// fits and a progress bar that counts down to the blend (or to the end of the playing song).
// Pure DOM; MixTools decides what it shows and what its buttons do.
export class UpNextCard {
  constructor(host, { mix, load, dismiss }) {
    this.el = document.createElement("aside");
    this.el.className = "mx-upnext";
    this.el.hidden = true;
    this.el.setAttribute("aria-label", "Up next");
    this.el.innerHTML = `
      <div class="mx-upnext-top">
        <span><span class="mx-upnext-label">Up next</span><span class="mx-upnext-queue"></span></span>
        <button type="button" class="mx-upnext-close" aria-label="Dismiss suggestion">
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        </button>
      </div>
      <strong class="mx-upnext-title"></strong>
      <div class="mx-upnext-meta"><span class="mx-upnext-key"></span><span class="mx-upnext-bpm"></span></div>
      <p class="mx-upnext-reason"></p>
      <div class="mx-upnext-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><i></i></div>
      <div class="mx-upnext-foot">
        <span class="mx-upnext-time"></span>
        <span class="mx-upnext-actions">
          <button type="button" class="mx-upnext-load">Load</button>
          <button type="button" class="mx-upnext-mix selected">Mix in</button>
        </span>
      </div>`;
    // On <body>, so no transformed ancestor traps the fixed position; hidden outside Mix mode.
    document.body.append(this.el);
    this.host = host;
    this.el.querySelector(".mx-upnext-mix").addEventListener("click", mix);
    this.el.querySelector(".mx-upnext-load").addEventListener("click", load);
    this.el.querySelector(".mx-upnext-close").addEventListener("click", dismiss);
    this._bar = this.el.querySelector(".mx-upnext-bar");
    this._fill = this._bar.querySelector("i");
    this._time = this.el.querySelector(".mx-upnext-time");
  }

  setActive(active) { this.el.classList.toggle("off", !active); }

  show({ title, camelot, bpm, reason, auto, label = "Up next", queue = "" }) {
    this.el.querySelector(".mx-upnext-label").textContent = label;
    this.el.querySelector(".mx-upnext-queue").textContent = queue;
    const [artist, name] = title.includes(" - ") ? title.split(" - ", 2) : ["", title];
    this.el.querySelector(".mx-upnext-title").textContent = name;
    this.el.querySelector(".mx-upnext-title").title = title;
    this.el.querySelector(".mx-upnext-key").textContent = camelot ?? "key ?";
    this.el.querySelector(".mx-upnext-bpm").textContent = [artist, bpm ? `${Math.round(bpm)} BPM` : ""].filter(Boolean).join(" · ");
    this.el.querySelector(".mx-upnext-reason").textContent = reason || "";
    this.el.querySelector(".mx-upnext-mix").textContent = auto ? "Mix now" : "Mix in";
    this.el.classList.toggle("auto", !!auto);
    this.progress(0, "");
    this.el.hidden = false;
    requestAnimationFrame(() => this.el.classList.add("open"));
  }

  progress(frac, text) {
    const pct = Math.max(0, Math.min(100, frac * 100));
    this._fill.style.width = `${pct}%`;
    this._bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    if (this._time.textContent !== text) this._time.textContent = text;
  }

  hide() {
    this.el.classList.remove("open");
    this.el.hidden = true;
  }
}
