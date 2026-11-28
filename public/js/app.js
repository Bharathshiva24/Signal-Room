/* Signal Room dashboard — one screen for streams, library, uploads and server health. */
(() => {
  "use strict";

  // ---------- Helpers ----------
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const icon = (name, cls = "icon") => `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const pad = (n) => String(n).padStart(2, "0");
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

  function fmtDur(sec) {
    if (sec == null || !isFinite(sec)) return "—";
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }
  function fmtBytes(n) {
    if (!n && n !== 0) return "—";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i += 1;
    }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
  }
  function fmtLong(sec) {
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
  }
  const mbps = (kbps) => (kbps / 1000).toFixed(1);
  const codecName = (c) => ({ h264: "H.264", hevc: "HEVC", vp9: "VP9", av1: "AV1", aac: "AAC", mp3: "MP3", opus: "Opus", vorbis: "Vorbis", ac3: "AC-3", mpeg4: "MPEG-4" })[c] || (c ? c.toUpperCase() : "None");
  const qualityName = (e) => ({ copy: "Original quality", "1080p": "1080p", "720p": "720p" })[e] || e;
  const ACTIVE = new Set(["connecting", "live", "reconnecting"]);

  // ---------- State ----------
  const state = { streams: [], videos: [], settings: {}, system: null, uploads: [], search: "", connected: true, loaded: false };
  const logListeners = new Map();
  const videoById = (id) => state.videos.find((v) => v.id === id);
  const streamById = (id) => state.streams.find((s) => s.id === id);
  const isActive = (s) => ACTIVE.has(s.runtime.status);
  const thumbUrl = (v) => (v && v.thumbnail ? `/media/${v.id}/thumb?v=${v.thumbVersion || 1}` : v && v.thumbUrl ? v.thumbUrl : null);

  async function api(path, { method = "GET", body } = {}) {
    const res = await fetch(`/ui${path}`, {
      method,
      credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      location.href = "/login";
      throw new Error("Signed out");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
    return data;
  }

  function stampRuntime(s) {
    s.runtime.receivedAt = Date.now();
    return s;
  }

  async function refresh() {
    try {
      const data = await api("/state");
      state.streams = data.streams.map(stampRuntime);
      state.videos = data.videos;
      state.settings = data.settings;
      if (data.system) state.system = data.system;
      state.loaded = true;
      renderAll();
    } catch (err) {
      if (err.message !== "Signed out") toast(err.message, { error: true });
    }
  }
  let refreshTimer = null;
  const refreshSoon = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
  };

  // ---------- Toasts ----------
  function toast(message, { error = false } = {}) {
    const el = document.createElement("div");
    el.className = `toast${error ? " error" : ""}`;
    el.textContent = message;
    $("#toasts").appendChild(el);
    setTimeout(() => {
      el.classList.add("leaving");
      el.addEventListener("animationend", () => el.remove(), { once: true });
    }, error ? 5000 : 3000);
  }

  // ---------- Status island ----------
  function liveKbps() {
    return state.streams.reduce((sum, s) => sum + (s.runtime.status === "live" && s.runtime.stats ? s.runtime.stats.bitrate || 0 : 0), 0);
  }
  function uploadProgress() {
    const active = state.uploads.filter((u) => u.status === "uploading" || u.status === "queued");
    if (!active.length) return null;
    const total = active.reduce((a, u) => a + u.total, 0);
    const loaded = active.reduce((a, u) => a + u.loaded, 0);
    return { count: active.length, pct: total ? Math.floor((loaded / total) * 100) : 0 };
  }

  function renderIsland() {
    const live = state.streams.filter((s) => s.runtime.status === "live").length;
    const trouble = state.streams.filter((s) => ["reconnecting", "error"].includes(s.runtime.status)).length;
    const connecting = state.streams.filter((s) => s.runtime.status === "connecting").length;
    const kbps = liveKbps();
    const up = uploadProgress();
    const dot = $("#island-dot");
    dot.className = "island-dot";
    let label;
    if (!state.connected) {
      dot.classList.add("offline");
      label = "Reconnecting…";
    } else if (live) {
      dot.classList.add("live");
      label = trouble ? `${live} Live · ${trouble} Issue${trouble > 1 ? "s" : ""}` : `${live} Live`;
    } else if (trouble) {
      dot.classList.add("warn");
      label = `${plural(trouble, "Issue")}`;
    } else if (connecting) {
      dot.classList.add("warn");
      label = "Connecting…";
    } else {
      label = state.loaded ? "Off Air" : "Loading";
    }
    $("#island-label").textContent = label;
    const metrics = [];
    if (kbps) metrics.push(`<span class="up">↑ ${mbps(kbps)} Mbps</span>`);
    if (up) metrics.push(`<span class="up">Uploading ${up.pct}%</span>`);
    if (state.system) metrics.push(`<span class="extra">CPU ${state.system.cpu}%</span>`);
    $("#island-metrics").innerHTML = metrics.join("");
    $("#island").setAttribute("aria-label", `${label}. Show server details`);
    if (!$("#island-panel").hidden) renderIslandPanel();
  }

  function meterClass(pct) {
    return pct >= 90 ? "danger" : pct >= 75 ? "warn" : "";
  }

  function renderIslandPanel() {
    const sys = state.system;
    const live = state.streams.filter((s) => s.runtime.status === "live").length;
    const kbps = liveKbps();
    const tbMonth = (kbps * 1000 / 8) * 30 * 86400 / 1e12;
    const tbPct = Math.min(100, (tbMonth / 10) * 100);
    let html = `<div class="panel-grid">
      <div class="panel-stat"><div class="k">On air</div><div class="v">${live}<small>of ${state.streams.length}</small></div><div class="d">${kbps ? `Sending ${mbps(kbps)} Mbps` : "Nothing streaming"}</div></div>
      <div class="panel-stat"><div class="k">Data this month (est.)</div><div class="v">${tbMonth.toFixed(tbMonth < 1 ? 2 : 1)}<small>TB</small></div><div class="meter"><span class="${meterClass(tbPct)}" style="width:${tbPct}%"></span></div><div class="d">Oracle Free Tier includes 10 TB</div></div>`;
    if (sys) {
      const memPct = Math.round((sys.memory.used / sys.memory.total) * 100);
      const diskUsed = sys.disk ? sys.disk.total - sys.disk.free : 0;
      const diskPct = sys.disk ? Math.round((diskUsed / sys.disk.total) * 100) : 0;
      html += `
      <div class="panel-stat"><div class="k">Processor</div><div class="v">${sys.cpu}<small>%</small></div><div class="meter"><span class="${meterClass(sys.cpu)}" style="width:${sys.cpu}%"></span></div><div class="d">${plural(sys.cores, "core")}</div></div>
      <div class="panel-stat"><div class="k">Memory</div><div class="v">${memPct}<small>%</small></div><div class="meter"><span class="${meterClass(memPct)}" style="width:${memPct}%"></span></div><div class="d">${fmtBytes(sys.memory.used)} of ${fmtBytes(sys.memory.total)}</div></div>
      ${sys.disk ? `<div class="panel-stat"><div class="k">Storage free</div><div class="v">${fmtBytes(sys.disk.free).replace(" ", "<small>")}</small></div><div class="meter"><span class="${meterClass(diskPct)}" style="width:${diskPct}%"></span></div><div class="d">${fmtBytes(diskUsed)} of ${fmtBytes(sys.disk.total)} used</div></div>` : ""}
      <div class="panel-stat"><div class="k">Server running for</div><div class="v">${fmtLong(sys.uptime).replace(/(\d+)([dhm])/g, "$1<small>$2</small>")}</div><div class="d">Restarts keep streams going</div></div>`;
    }
    html += `</div><div class="panel-foot"><span>${state.connected ? "Live updates on" : "Reconnecting to server…"}</span><span>${state.videos.length} videos in library</span></div>`;
    $("#island-panel").innerHTML = html;
  }

  function toggleIsland(force) {
    const panel = $("#island-panel");
    const open = force ?? panel.hidden;
    panel.hidden = !open;
    $("#island").setAttribute("aria-expanded", String(open));
    if (open) renderIslandPanel();
  }

  // ---------- Streams ----------
  function positionNow(s) {
    const np = s.runtime.nowPlaying;
    if (!np || np.position == null) return null;
    const speed = (s.runtime.stats && s.runtime.stats.speed) || 1;
    return Math.min(np.duration, np.position + ((Date.now() - s.runtime.receivedAt) / 1000) * speed);
  }

  function statusPill(status) {
    const map = {
      live: ["live", "LIVE"],
      standby: ["standby", "STANDBY"],
      connecting: ["warn", "CONNECTING"],
      reconnecting: ["warn", "RECONNECTING"],
      error: ["error", "NOT RUNNING"],
      stopped: ["", "OFF AIR"],
    };
    const [cls, text] = map[status] || map.stopped;
    return `<span class="status-pill ${cls}">${status === "live" ? '<span class="dot"></span>' : ""}${text}</span>`;
  }

  function streamCard(s) {
    const rt = s.runtime;
    const st = rt.status;
    const active = ACTIVE.has(st);
    const standby = active && rt.mode === "standby";
    const items = s.playlist.map(videoById).filter(Boolean);
    const np = rt.nowPlaying;
    const npVideo = (np && videoById(np.videoId)) || items[0];
    const thumb = thumbUrl(npVideo);
    const totalDur = items.reduce((a, v) => a + ((v.meta && v.meta.duration) || 0), 0);
    const pos = positionNow(s);

    const caption = npVideo
      ? `<div class="art-caption"><div><div class="np-label">${st === "live" && !standby ? "Now playing" : standby ? "Starts with" : "First up"}</div><div class="np-title">${esc(npVideo.name)}</div></div>
         ${st === "live" && np && np.duration ? `<div class="np-time" data-f="np-time">${fmtDur(pos)} / ${fmtDur(np.duration)}</div>` : ""}</div>`
      : "";
    const progress = st === "live" && np && np.duration
      ? `<div class="art-progress"><span data-f="progress" style="width:${(pos / np.duration) * 100}%"></span></div>`
      : "";
    const artInner = `${thumb ? `<img src="${thumb}" alt="" loading="lazy">` : `<div class="art-empty">${icon("broadcast")}</div>`}
      ${statusPill(standby && st === "live" ? "standby" : st)}
      ${active && rt.startedAt ? `<span class="art-time" data-f="uptime" data-since="${esc(rt.startedAt)}">${fmtDur((Date.now() - Date.parse(rt.startedAt)) / 1000)}</span>` : ""}
      ${caption}${progress}`;
    const art = npVideo && npVideo.status === "ready"
      ? `<button class="art ${st === "live" ? "" : "is-off"}" type="button" data-action="preview-stream" data-id="${s.id}" aria-label="Preview ${esc(npVideo.name)}">${artInner}</button>`
      : `<div class="art ${st === "live" ? "" : "is-off"}">${artInner}</div>`;

    const stats = rt.stats || {};
    const live = st === "live";
    const speedClass = !live || stats.speed == null ? "muted" : stats.speed >= 0.97 ? "ok" : "warn";
    const metrics = `<div class="metrics">
        <div class="metric"><div class="v ${live ? "" : "muted"}" data-f="bitrate">${live && stats.bitrate ? `${mbps(stats.bitrate)}<small>Mbps</small>` : "—"}</div><div class="k">Bitrate</div></div>
        <div class="metric"><div class="v ${speedClass}" data-f="speed">${live && stats.speed != null ? `${stats.speed.toFixed(2)}×` : "—"}</div><div class="k">Speed</div></div>
        <div class="metric"><div class="v">${s.encoding === "copy" ? "Original" : s.encoding}</div><div class="k">Quality</div></div>
      </div>`;

    const shown = items.slice(0, 5);
    const queue = items.length
      ? `<div class="queue">${shown
          .map((v) => `<div class="queue-thumb ${live && np && np.videoId === v.id ? "current" : ""}" title="${esc(v.name)}">${thumbUrl(v) ? `<img src="${thumbUrl(v)}" alt="">` : ""}</div>`)
          .join("")}${items.length > shown.length ? `<span class="queue-more">+${items.length - shown.length}</span>` : ""}
          <span class="queue-meta">${plural(items.length, "video")}${totalDur ? ` · ${fmtDur(totalDur)} loop` : ""}</span></div>`
      : `<div class="queue"><span class="queue-empty">No videos yet</span></div>`;

    const notices = [];
    if (rt.pendingChanges) {
      notices.push(`<div class="notice warn pending">${icon("warn")}<div>Settings changed. Restart to put them on air.</div><button class="btn btn-tinted" type="button" data-action="stream-restart" data-id="${s.id}">Restart</button></div>`);
    }
    const converting = items.filter((v) => v.convert && (v.convert.state === "queued" || v.convert.state === "running"));
    const needsFix = items.filter((v) => v.status === "ready" && !v.streamReady && !(v.convert && v.convert.state !== "failed"));
    if (converting.length) {
      const run = converting.find((v) => v.convert.state === "running");
      notices.push(`<div class="notice info">${icon("restart")}<div>Making ${converting.length === 1 ? `“${esc(converting[0].name)}”` : plural(converting.length, "video")} YouTube-ready${run ? ` · <span data-f="convert-pct" data-video="${run.id}">${run.convert.pct || 0}%</span>${run.convert.paused ? " · paused so your streams keep up" : ""}` : " · waiting"}. ${active ? "You'll be asked to restart when it's done." : ""}</div></div>`);
    } else if (needsFix.length && s.encoding === "copy") {
      notices.push(`<div class="notice warn">${icon("warn")}<div>${needsFix.length === 1 ? `“${esc(needsFix[0].name)}” needs` : `${plural(needsFix.length, "video")} need`} fixing for streaming: ${esc(needsFix[0].readiness[0] || "unsupported format")}.</div><button class="btn btn-tinted" type="button" data-action="convert-stream" data-id="${s.id}">Fix</button></div>`);
    }
    if ((st === "reconnecting" || st === "error") && rt.lastError) {
      notices.push(`<div class="notice error">${icon("warn")}<div>${esc(rt.lastError)}${st === "reconnecting" ? ` Retrying automatically (attempt ${rt.restartAttempt}).` : ""}</div></div>`);
    }
    if (!active && !s.streamKeySet) {
      notices.push(`<div class="notice info">${icon("warn")}<div>Add a stream key to go live.</div><button class="btn btn-tinted" type="button" data-action="stream-edit" data-id="${s.id}">Add</button></div>`);
    } else if (!active && !items.length) {
      notices.push(`<div class="notice info">${icon("warn")}<div>Add videos to this stream.</div><button class="btn btn-tinted" type="button" data-action="stream-edit" data-id="${s.id}">Add</button></div>`);
    }

    if (standby) {
      notices.unshift(`<div class="notice info">${icon("broadcast")}<div><strong>Standby.</strong> ${st === "live" ? "Your platform is getting a still picture. Start the broadcast there (for example <strong>Go Live</strong> in YouTube Studio), then <strong>Start Video</strong> here — it plays from the beginning." : "Getting the standby picture ready…"}</div></div>`);
    }
    const primary = standby
      ? `<button class="btn btn-live btn-primary-action" type="button" data-action="stream-play" data-id="${s.id}">${icon("play")}Start Video</button>`
      : active
      ? `<button class="btn btn-gray btn-primary-action" type="button" data-action="stream-stop" data-id="${s.id}">${icon("stop")}Stop</button>`
      : `<button class="btn btn-live btn-primary-action" type="button" data-action="stream-start" data-id="${s.id}">${icon("play")}Go Live</button>`;

    const sub = [s.streamKeySet ? `Key ••••${esc(s.streamKeyHint)}` : "No stream key", platformFor(s.rtmpBase).id === "custom" ? "Custom server" : platformFor(s.rtmpBase).name];

    return `<article class="stream-card ${live ? "is-live" : ""}" data-stream="${s.id}" data-np="${np ? np.videoId : ""}" data-status="${st}" data-mode="${rt.mode || "video"}">
      ${art}
      <div class="card-body">
        <div class="card-title-row">
          <div style="flex:1;min-width:0"><h3 class="card-title">${esc(s.name)}</h3><p class="card-sub">${sub.join(" · ")}</p></div>
          <button class="icon-btn" type="button" data-action="stream-menu" data-id="${s.id}" aria-label="More options for ${esc(s.name)}">${icon("more")}</button>
        </div>
        ${metrics}
        ${queue}
        ${notices.join("")}
        <div class="card-actions">
          ${primary}
          ${standby
            ? `<button class="icon-btn" type="button" data-action="stream-stop" data-id="${s.id}" aria-label="Stop" title="Stop">${icon("stop")}</button>`
            : `<button class="icon-btn" type="button" data-action="stream-restart" data-id="${s.id}" aria-label="Restart" title="Restart" ${active ? "" : "disabled"}>${icon("restart")}</button>`}
          <button class="icon-btn" type="button" data-action="stream-log" data-id="${s.id}" aria-label="Activity log" title="Activity log">${icon("log")}</button>
          ${s.watchUrl ? `<a class="icon-btn" href="${esc(s.watchUrl)}" target="_blank" rel="noopener" aria-label="Open live page" title="Open live page">${icon("external")}</a>` : ""}
        </div>
      </div>
    </article>`;
  }

  function renderStreams() {
    const grid = $("#stream-grid");
    const live = state.streams.filter((s) => s.runtime.status === "live").length;
    $("#streams-sub").textContent = state.streams.length
      ? `${live} live · ${plural(state.streams.length, "stream")}`
      : "Loop your videos live on YouTube, Facebook, Twitch and more, around the clock.";
    if (!state.streams.length) {
      grid.innerHTML = `<button class="new-card" type="button" data-action="new-stream">
        <div><div class="plus">${icon("plus")}</div><strong>Create your first stream</strong><span>Pick videos, paste your platform's stream key and go live.</span></div></button>`;
      return;
    }
    grid.innerHTML = state.streams.map(streamCard).join("");
  }

  function replaceStreamCard(id) {
    const s = streamById(id);
    const el = $(`[data-stream="${id}"]`);
    if (!s || !el) return renderStreams();
    const tmp = document.createElement("div");
    tmp.innerHTML = streamCard(s);
    el.replaceWith(tmp.firstElementChild);
  }

  // Update numbers in place so images and animations don't flicker.
  function patchStream(id) {
    const s = streamById(id);
    const el = $(`[data-stream="${id}"]`);
    if (!s || !el) return;
    const rt = s.runtime;
    const np = rt.nowPlaying;
    if (el.dataset.status !== rt.status || el.dataset.mode !== (rt.mode || "video") || el.dataset.np !== (np ? np.videoId : "") || !!rt.pendingChanges !== !!$(".notice.pending", el)) {
      return replaceStreamCard(id);
    }
    const stats = rt.stats || {};
    const b = $('[data-f="bitrate"]', el);
    if (b && stats.bitrate) b.innerHTML = `${mbps(stats.bitrate)}<small>Mbps</small>`;
    const sp = $('[data-f="speed"]', el);
    if (sp && stats.speed != null) {
      sp.textContent = `${stats.speed.toFixed(2)}×`;
      sp.className = `v ${stats.speed >= 0.97 ? "ok" : "warn"}`;
    }
  }

  function tick() {
    for (const s of state.streams) {
      const el = $(`[data-stream="${s.id}"]`);
      if (!el) continue;
      const up = $('[data-f="uptime"]', el);
      if (up) up.textContent = fmtDur((Date.now() - Date.parse(up.dataset.since)) / 1000);
      const np = s.runtime.nowPlaying;
      if (s.runtime.status === "live" && np && np.duration) {
        const pos = positionNow(s);
        const t = $('[data-f="np-time"]', el);
        if (t) t.textContent = `${fmtDur(pos)} / ${fmtDur(np.duration)}`;
        const p = $('[data-f="progress"]', el);
        if (p) p.style.width = `${(pos / np.duration) * 100}%`;
      }
    }
  }

  async function streamAction(id, action, button) {
    const s = streamById(id);
    if (!s) return;
    if (action === "stop") {
      const ok = await confirmDialog({
        title: `Stop “${s.name}”?`,
        message: "Viewers will see the stream go offline until you go live again.",
        confirmLabel: "Stop",
        destructive: true,
      });
      if (!ok) return;
    }
    if (button) button.disabled = true;
    try {
      const data = await api(`/streams/${id}/${action}`, { method: "POST" });
      if (data.stream) {
        Object.assign(s, stampRuntime(data.stream));
        replaceStreamCard(id);
        renderIsland();
      }
      if (action === "start") toast(`Going live with “${s.name}”`);
      if (action === "restart") toast(`Restarting “${s.name}”`);
      if (action === "play") toast("Starting the video from the beginning");
    } catch (err) {
      toast(err.message, { error: true });
      if (button) button.disabled = false;
    }
  }

  function streamMenu(anchor, id) {
    const s = streamById(id);
    if (!s) return;
    const active = isActive(s);
    openMenu(anchor, [
      { label: "Edit Stream", icon: "pencil", run: () => openStreamEditor(s) },
      { label: "Activity Log", icon: "log", run: () => openLog(s) },
      { label: "Restart", icon: "restart", disabled: !active, run: () => streamAction(id, "restart") },
      ...(s.watchUrl ? [{ label: "Open live page", icon: "external", run: () => window.open(s.watchUrl, "_blank", "noopener") }] : []),
      { sep: true },
      { label: "Delete Stream", icon: "trash", destructive: true, run: () => deleteStream(s) },
    ]);
  }

  async function deleteStream(s) {
    const ok = await confirmDialog({
      title: `Delete “${s.name}”?`,
      message: isActive(s)
        ? "This stops the stream and removes it. Your videos stay in the library."
        : "Your videos stay in the library.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api(`/streams/${s.id}`, { method: "DELETE" });
      state.streams = state.streams.filter((x) => x.id !== s.id);
      renderAll();
      toast("Stream deleted");
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  // ---------- Library ----------
  // Only the video actually playing right now gets the ON AIR badge.
  function isOnAirNow(videoId) {
    return state.streams.some((s) => {
      if (s.runtime.status !== "live") return false;
      const np = s.runtime.nowPlaying;
      return np ? np.videoId === videoId : s.playlist.length === 1 && s.playlist[0] === videoId;
    });
  }

  function videoTile(v) {
    const thumb = thumbUrl(v);
    const onAir = isOnAirNow(v.id);
    const m = v.meta || {};
    const meta = v.type === "live" ? (v.ingest ? `OBS server: ${v.ingest.server} · Stream key: ${v.ingest.key}` : `Live feed · ${m.source || "link"}`) : [v.type === "url" ? "Link" : fmtBytes(v.size), m.height ? `${m.height}p` : null, m.vcodec ? codecName(m.vcodec) : null].filter(Boolean).join(" · ");
    let chip = "";
    if (v.type === "live") chip = `<span class="chip ok" title="Relayed exactly as it arrives. Only use feeds you have permission to rebroadcast.">Live feed</span>`;
    else if (v.status === "processing") chip = `<span class="chip muted">Processing…</span>`;
    else if (v.status === "error") chip = `<span class="chip error" title="${esc(v.error)}">${esc(v.error || "Couldn't read this video")}</span>`;
    else if (v.convert && v.convert.state === "running") chip = `<span class="chip muted" data-f="convert" ${v.convert.paused ? 'title="Paused so your live streams keep up. It carries on by itself."' : ""}>Making stream-ready · ${v.convert.pct || 0}%${v.convert.paused ? " · paused" : ""}</span>`;
    else if (v.convert && v.convert.state === "queued") chip = `<span class="chip muted">Waiting to convert</span>`;
    else if (v.convert && v.convert.state === "failed") chip = `<span class="chip error" title="${esc(v.convert.error)}">${esc(v.convert.error || "Conversion failed")}</span>`;
    else if (!v.streamReady) chip = `<span class="chip warn" title="${esc((v.readiness || []).join("; "))}. Use “Make stream-ready” in the ⋯ menu.">Needs conversion</span>`;
    else if (v.converted) chip = `<span class="chip ok" title="Converted for streaming: keyframes every 2 s, constant bitrate.">Stream-ready</span>`;
    const media = thumb
      ? `<img src="${thumb}" alt="" loading="lazy">`
      : `<div class="tile-placeholder ${v.status === "processing" ? "shimmer" : ""}">${v.status === "processing" ? "" : icon("film")}</div>`;
    return `<div class="tile" data-video="${v.id}">
      <button class="tile-media" type="button" data-action="preview" data-id="${v.id}" aria-label="Preview ${esc(v.name)}" ${v.status === "ready" && v.type !== "live" ? "" : "disabled"}>
        ${media}
        ${m.duration ? `<span class="tile-badge duration">${fmtDur(m.duration)}</span>` : ""}
        ${onAir ? `<span class="tile-badge onair">● ON AIR</span>` : ""}
      </button>
      <div class="tile-info">
        <div class="tile-text"><div class="tile-name" title="${esc(v.name)}">${esc(v.name)}</div><div class="tile-meta">${esc(meta)}</div>${chip}</div>
        <button class="icon-btn ghost sm" type="button" data-action="video-menu" data-id="${v.id}" aria-label="More options for ${esc(v.name)}">${icon("more")}</button>
      </div>
    </div>`;
  }

  const RING = 2 * Math.PI * 27;
  function uploadTile(u) {
    const pct = u.total ? Math.floor((u.loaded / u.total) * 100) : 0;
    let meta;
    if (u.status === "queued") meta = `Waiting · ${fmtBytes(u.total)}`;
    else if (u.status === "error") meta = u.error;
    else if (u.status === "finishing") meta = "Saving on server…";
    else {
      const eta = u.speed ? (u.total - u.loaded) / u.speed : null;
      const etaText = eta == null ? "" : eta < 60 ? `${Math.max(1, Math.ceil(eta))}s left` : `${fmtLong(eta)} left`;
      meta = `${fmtBytes(u.loaded)} of ${fmtBytes(u.total)}${u.speed ? ` · ${fmtBytes(u.speed)}/s · ${etaText}` : ""}`;
    }
    return `<div class="tile uploading" data-upload="${u.id}">
      <div class="tile-media">
        <div class="ring">
          <svg viewBox="0 0 64 64"><circle class="track" cx="32" cy="32" r="27"/><circle class="bar" cx="32" cy="32" r="27" stroke-dasharray="${RING}" stroke-dashoffset="${RING * (1 - pct / 100)}" data-f="ring"/></svg>
          <span class="pct" data-f="pct">${u.status === "error" ? "!" : `${pct}%`}</span>
        </div>
      </div>
      <div class="tile-info">
        <div class="tile-text">
          <div class="tile-name" title="${esc(u.name)}">${esc(u.name)}</div>
          <div class="tile-progress"><span data-f="bar" style="width:${pct}%"></span></div>
          <div class="tile-meta ${u.status === "error" ? "" : ""}" data-f="meta" ${u.status === "error" ? 'style="color:var(--red);white-space:normal"' : ""}>${esc(meta)}</div>
        </div>
        <button class="icon-btn ghost sm" type="button" data-action="cancel-upload" data-id="${u.id}" aria-label="${u.status === "error" ? "Dismiss" : "Cancel upload"}">${icon("x")}</button>
      </div>
    </div>`;
  }

  function patchUpload(u) {
    const el = $(`[data-upload="${u.id}"]`);
    if (!el) return;
    const tmp = document.createElement("div");
    tmp.innerHTML = uploadTile(u);
    const fresh = tmp.firstElementChild;
    for (const f of ["pct", "meta"]) $(`[data-f="${f}"]`, el).textContent = $(`[data-f="${f}"]`, fresh).textContent;
    $('[data-f="bar"]', el).style.width = $('[data-f="bar"]', fresh).style.width;
    $('[data-f="ring"]', el).setAttribute("stroke-dashoffset", $('[data-f="ring"]', fresh).getAttribute("stroke-dashoffset"));
  }

  function renderLibrary() {
    const grid = $("#library-grid");
    const q = state.search.trim().toLowerCase();
    const videos = state.videos
      .filter((v) => !q || v.name.toLowerCase().includes(q))
      .sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt));
    const uploads = state.uploads.filter((u) => u.status !== "done");
    const totalSize = state.videos.reduce((a, v) => a + (v.type === "upload" ? v.size || 0 : 0), 0);
    const free = state.system && state.system.disk ? ` · ${fmtBytes(state.system.disk.free)} free on server` : "";
    $("#library-sub").textContent = state.videos.length
      ? `${plural(state.videos.length, "video")} · ${fmtBytes(totalSize)}${free}`
      : "Upload videos or drag them anywhere on this page.";

    if (!videos.length && !uploads.length) {
      grid.innerHTML = q
        ? `<div class="empty-state">${icon("search")}<strong>No videos match “${esc(state.search)}”</strong><p>Check the spelling or clear the search.</p></div>`
        : `<div class="empty-state">${icon("film")}<strong>Your library is empty</strong><p>Upload video files from this device, or add a direct link to a video that's already online.</p>
           <div class="head-actions" style="justify-content:center"><button class="btn btn-gray" type="button" data-action="add-link">${icon("link")}Add Link</button><button class="btn btn-filled" type="button" data-action="upload">${icon("upload")}Upload</button></div></div>`;
      return;
    }
    grid.innerHTML = uploads.map(uploadTile).join("") + videos.map(videoTile).join("");
  }

  function videoMenu(anchor, id) {
    const v = videoById(id);
    if (!v) return;
    const items = [
      { label: "Preview", icon: "eye", disabled: v.status !== "ready", run: () => openPreview(v.id) },
      { label: "Rename", icon: "pencil", run: () => renameVideo(v) },
    ];
    const busy = v.convert && (v.convert.state === "queued" || v.convert.state === "running");
    if (busy) items.push({ label: "Stop Converting", icon: "x", run: () => convertVideo(v, false) });
    else if (v.status === "ready" && !v.converted) {
      items.push({ label: "Make stream-ready", icon: "restart", run: () => convertVideo(v, true) });
    }
    if (state.streams.length) {
      items.push({ sep: true }, { heading: "Add to stream" });
      for (const s of state.streams) {
        const included = s.playlist.includes(v.id);
        items.push({ label: s.name, icon: included ? "check" : "plus", run: () => toggleInStream(s, v, !included) });
      }
    }
    items.push({ sep: true }, { label: "Delete", icon: "trash", destructive: true, run: () => deleteVideo(v) });
    openMenu(anchor, items);
  }

  async function convertVideo(v, on) {
    try {
      await api(`/videos/${v.id}/convert`, { method: on ? "POST" : "DELETE" });
      toast(on ? "Converting in the background" : "Conversion stopped");
      refreshSoon();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function convertStreamVideos(id) {
    const s = streamById(id);
    if (!s) return;
    const list = s.playlist.map(videoById).filter((v) => v && v.status === "ready" && !v.streamReady);
    try {
      for (const v of list) await api(`/videos/${v.id}/convert`, { method: "POST" });
      toast(`Converting ${plural(list.length, "video")} in the background`);
      refreshSoon();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function toggleInStream(s, v, add) {
    const playlist = add ? [...s.playlist, v.id] : s.playlist.filter((id) => id !== v.id);
    try {
      await api(`/streams/${s.id}`, { method: "PATCH", body: { playlist } });
      s.playlist = playlist;
      toast(add ? `Added to “${s.name}”` : `Removed from “${s.name}”`);
      refreshSoon();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function renameVideo(v) {
    const name = await promptDialog({ title: "Rename Video", value: v.name, confirmLabel: "Save" });
    if (!name || name === v.name) return;
    try {
      await api(`/videos/${v.id}`, { method: "PATCH", body: { name } });
      v.name = name;
      renderAll();
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  async function deleteVideo(v) {
    const used = state.streams.filter((s) => s.playlist.includes(v.id));
    const ok = await confirmDialog({
      title: `Delete “${v.name}”?`,
      message: `${used.length ? `It will be removed from ${used.map((s) => `“${s.name}”`).join(", ")}. ` : ""}${v.type === "upload" ? "The file is deleted from the server." : ""}`.trim() || "This can't be undone.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api(`/videos/${v.id}`, { method: "DELETE" });
      state.videos = state.videos.filter((x) => x.id !== v.id);
      renderAll();
      toast("Video deleted");
    } catch (err) {
      toast(err.message, { error: true });
    }
  }

  // Hover previews (pointer devices only)
  const canHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  let hoverTimer = null;
  let hoverEl = null;
  function startHover(mediaEl) {
    const id = mediaEl.dataset.id;
    const v = videoById(id);
    if (!v || v.status !== "ready" || v.type === "live" || $("video", mediaEl)) return;
    hoverEl = mediaEl;
    hoverTimer = setTimeout(() => {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.loop = true;
      video.autoplay = true;
      const start = v.meta && v.meta.duration ? Math.min(v.meta.duration * 0.15, 60) : 0;
      video.src = `/media/${id}/file#t=${start.toFixed(1)}`;
      video.addEventListener("playing", () => video.classList.add("playing"), { once: true });
      mediaEl.appendChild(video);
    }, 350);
  }
  function stopHover() {
    clearTimeout(hoverTimer);
    if (hoverEl) {
      const video = $("video", hoverEl);
      if (video) {
        video.pause();
        video.removeAttribute("src");
        video.load();
        video.remove();
      }
    }
    hoverEl = null;
  }
  if (canHover) {
    document.addEventListener("mouseover", (e) => {
      const media = e.target.closest(".tile .tile-media[data-id]");
      if (media && media !== hoverEl) {
        stopHover();
        startHover(media);
      }
    });
    document.addEventListener("mouseout", (e) => {
      if (!hoverEl) return;
      if (!e.relatedTarget || !hoverEl.contains(e.relatedTarget)) {
        if (e.target.closest(".tile-media") === hoverEl) stopHover();
      }
    });
  }

  // ---------- Uploads ----------
  const VIDEO_EXT = /\.(mp4|mov|mkv|flv|webm|m4v|ts)$/i;
  let uploadSeq = 0;

  function addFiles(fileList) {
    const files = Array.from(fileList || []);
    const accepted = files.filter((f) => VIDEO_EXT.test(f.name));
    if (files.length && !accepted.length) {
      toast("Those files aren't videos. Use MP4, MOV, MKV, WebM, FLV, M4V or TS.", { error: true });
      return;
    }
    if (accepted.length < files.length) toast(`${plural(files.length - accepted.length, "file")} skipped — not a video.`);
    for (const file of accepted) {
      state.uploads.push({ id: `u${++uploadSeq}`, file, name: file.name, total: file.size, loaded: 0, status: "queued", speed: 0, samples: [] });
    }
    renderLibrary();
    renderIsland();
    pumpUploads();
  }

  function pumpUploads() {
    if (state.uploads.some((u) => u.status === "uploading" || u.status === "finishing")) return;
    const next = state.uploads.find((u) => u.status === "queued");
    if (next) startUpload(next);
  }

  function finishUpload(u) {
    state.uploads = state.uploads.filter((x) => x !== u);
    renderLibrary();
    renderIsland();
    pumpUploads();
  }

  function startUpload(u) {
    const xhr = new XMLHttpRequest();
    u.xhr = xhr;
    u.status = "uploading";
    patchOrRender(u);
    const form = new FormData();
    form.append("video", u.file, u.file.name);
    xhr.open("POST", "/ui/videos/upload");
    let lastPaint = 0;
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable) return;
      u.loaded = e.loaded;
      u.total = e.total;
      const now = performance.now();
      u.samples.push({ t: now, loaded: e.loaded });
      while (u.samples.length > 2 && now - u.samples[0].t > 4000) u.samples.shift();
      const first = u.samples[0];
      u.speed = now - first.t > 300 ? ((e.loaded - first.loaded) / (now - first.t)) * 1000 : u.speed;
      if (e.loaded >= e.total) u.status = "finishing";
      if (now - lastPaint > 120 || e.loaded >= e.total) {
        lastPaint = now;
        patchOrRender(u);
        renderIsland();
      }
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      if (xhr.status === 401) {
        location.href = "/login";
        return;
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.video) {
        if (!videoById(data.video.id)) state.videos.push(data.video);
        toast(`Uploaded “${data.video.name}”`);
        finishUpload(u);
      } else {
        u.status = "error";
        u.error = data.error || `Upload failed (${xhr.status}).`;
        renderLibrary();
        renderIsland();
        pumpUploads();
      }
    };
    xhr.onerror = () => {
      u.status = "error";
      u.error = "The connection dropped during the upload. Try again.";
      renderLibrary();
      renderIsland();
      pumpUploads();
    };
    xhr.onabort = () => finishUpload(u);
    xhr.send(form);
  }

  function patchOrRender(u) {
    if ($(`[data-upload="${u.id}"]`)) patchUpload(u);
    else renderLibrary();
  }

  function cancelUpload(id) {
    const u = state.uploads.find((x) => x.id === id);
    if (!u) return;
    if (u.status === "uploading" || u.status === "finishing") u.xhr.abort();
    else finishUpload(u);
  }

  window.addEventListener("beforeunload", (e) => {
    if (state.uploads.some((u) => ["uploading", "queued", "finishing"].includes(u.status))) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // Drag and drop anywhere
  let dragDepth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    $("#drop-overlay").hidden = false;
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("#drop-overlay").hidden = true;
  });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $("#drop-overlay").hidden = true;
    addFiles(e.dataTransfer.files);
  });

  // ---------- Menus & dialogs ----------
  const menuEl = $("#menu");
  let menuItems = [];
  function openMenu(anchor, items) {
    menuItems = items;
    menuEl.innerHTML = items
      .map((it, i) => {
        if (it.sep) return '<div class="menu-sep"></div>';
        if (it.heading) return `<div class="menu-label">${esc(it.heading)}</div>`;
        return `<button type="button" role="menuitem" data-i="${i}" class="${it.destructive ? "destructive" : ""}" ${it.disabled ? "disabled" : ""}>${esc(it.label)}${it.icon ? icon(it.icon) : ""}</button>`;
      })
      .join("");
    menuEl.hidden = false;
    const r = anchor.getBoundingClientRect();
    const m = menuEl.getBoundingClientRect();
    let top = r.bottom + 6;
    if (top + m.height > window.innerHeight - 8) top = Math.max(8, r.top - m.height - 6);
    const left = Math.min(Math.max(8, r.right - m.width), window.innerWidth - m.width - 8);
    menuEl.style.top = `${top}px`;
    menuEl.style.left = `${left}px`;
    const first = $("button:not(:disabled)", menuEl);
    if (first) first.focus({ preventScroll: true });
  }
  function closeMenu() {
    menuEl.hidden = true;
  }
  menuEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-i]");
    if (!b) return;
    const item = menuItems[Number(b.dataset.i)];
    closeMenu();
    if (item && item.run) item.run();
  });
  document.addEventListener("pointerdown", (e) => {
    if (!menuEl.hidden && !menuEl.contains(e.target) && !e.target.closest('[data-action$="-menu"]')) closeMenu();
    const panel = $("#island-panel");
    if (!panel.hidden && !panel.contains(e.target) && !e.target.closest("#island")) toggleIsland(false);
  });
  window.addEventListener("resize", closeMenu);
  window.addEventListener("scroll", closeMenu, { passive: true });

  const alertEl = $("#alert");
  function showAlert(html, setup) {
    return new Promise((resolve) => {
      alertEl.innerHTML = html;
      const finish = (value) => {
        alertEl.removeEventListener("close", onClose);
        if (alertEl.open) alertEl.close();
        resolve(value);
      };
      const onClose = () => finish(null);
      alertEl.addEventListener("close", onClose);
      setup(finish);
      alertEl.showModal();
    });
  }

  function confirmDialog({ title, message, confirmLabel = "OK", cancelLabel = "Cancel", destructive = false }) {
    return showAlert(
      `<div class="alert-body"><h3>${esc(title)}</h3>${message ? `<p>${esc(message)}</p>` : ""}</div>
       <div class="alert-actions"><button type="button" data-a="cancel">${esc(cancelLabel)}</button><button type="button" data-a="ok" class="bold ${destructive ? "destructive" : ""}">${esc(confirmLabel)}</button></div>`,
      (finish) => {
        $('[data-a="cancel"]', alertEl).onclick = () => finish(false);
        $('[data-a="ok"]', alertEl).onclick = () => finish(true);
        setTimeout(() => $('[data-a="cancel"]', alertEl).focus(), 0);
      }
    ).then((v) => v === true);
  }

  function promptDialog({ title, message, value = "", placeholder = "", confirmLabel = "OK" }) {
    return showAlert(
      `<form class="alert-form"><div class="alert-body"><h3>${esc(title)}</h3>${message ? `<p>${esc(message)}</p>` : ""}
        <div class="inset-group" style="margin-top:14px;background:var(--fill)"><label class="inset-row" style="min-height:38px"><input type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" aria-label="${esc(title)}" style="height:38px;font-size:15px"></label></div></div>
       <div class="alert-actions"><button type="button" data-a="cancel">Cancel</button><button type="submit" class="bold">${esc(confirmLabel)}</button></div></form>`,
      (finish) => {
        const input = $("input", alertEl);
        $('[data-a="cancel"]', alertEl).onclick = () => finish(null);
        $("form", alertEl).onsubmit = (e) => {
          e.preventDefault();
          finish(input.value.trim());
        };
        setTimeout(() => {
          input.focus();
          input.select();
        }, 0);
      }
    );
  }

  // Each sheet gets a brand-new panel element. Callers attach their event
  // listeners to that panel, so the listeners are thrown away with it when the
  // sheet closes. (Attaching them to the shared <dialog> made them pile up:
  // opening the editor 5 times turned one "Create" click into 5 new streams.)
  const sheet = $("#sheet");
  let sheetCleanup = null;
  function teardownSheet() {
    $$("video", sheet).forEach((v) => {
      v.pause();
      v.removeAttribute("src");
      v.load();
    });
    const fn = sheetCleanup;
    sheetCleanup = null;
    if (fn) fn();
  }
  function openSheet({ title, left = "", right = "", body, wide = false, onClose }) {
    if (sheet.open) {
      teardownSheet();
      sheet.close();
    }
    const panel = document.createElement("div");
    panel.className = "sheet-panel";
    panel.innerHTML = `<div class="sheet-head"><div class="left">${left}</div><h2>${esc(title)}</h2><div class="right">${right}</div></div><div class="sheet-body">${body}</div>`;
    sheet.className = `sheet${wide ? " wide" : ""}`;
    sheet.replaceChildren(panel);
    sheetCleanup = onClose || null;
    sheet.showModal();
    return panel;
  }
  function closeSheet() {
    if (sheet.open) sheet.close();
  }
  // "close" fires asynchronously; if another sheet has already opened in the
  // meantime, leave the new one alone.
  sheet.addEventListener("close", () => {
    if (sheet.open) return;
    teardownSheet();
    sheet.replaceChildren();
  });
  sheet.addEventListener("click", (e) => {
    if (e.target === sheet) closeSheet();
  });

  // ---------- Preview ----------
  function openPreview(id, { at = null, streamName = null } = {}) {
    const v = videoById(id);
    if (!v) return;
    const m = v.meta || {};
    const rows = [
      ["Length", fmtDur(m.duration)],
      ["Resolution", m.width ? `${m.width} × ${m.height}` : "—"],
      ["Frame rate", m.fps ? `${m.fps} fps` : "—"],
      ["Video", codecName(m.vcodec)],
      ["Audio", codecName(m.acodec)],
      ["Size", v.type === "url" ? "Hosted elsewhere" : fmtBytes(v.size)],
      ["Keyframes", m.keyframeInterval ? `Every ${m.keyframeInterval} s${m.keyframeInterval > 4 ? " (platforms need 4 s or less)" : ""}` : "—"],
      ["Stream-ready", v.streamReady ? (v.converted ? "Yes — converted for streaming" : "Yes") : `No — ${(v.readiness || []).join("; ") || "unsupported format"}`],
    ];
    const s = openSheet({
      title: v.name,
      right: `<button class="btn btn-plain strong" type="button" data-sa="close">Done</button>`,
      wide: true,
      body: `${streamName ? `<div class="notice info" style="margin-bottom:12px">${icon("broadcast")}<div>Showing what “${esc(streamName)}” is playing right now, from the original file. The platform runs a few seconds behind.</div></div>` : ""}
        <video class="preview-video" controls autoplay playsinline ${streamName ? "muted" : ""} src="/media/${v.id}/file"></video>
        <div class="inset-group detail-list">${rows.map(([k, val]) => `<div class="inset-row"><span>${k}</span><span class="row-value">${esc(val)}</span></div>`).join("")}</div>
        ${v.url ? `<p class="group-foot">Source: <a href="${esc(v.url)}" target="_blank" rel="noopener">${esc(v.url)}</a></p>` : ""}`,
    });
    $('[data-sa="close"]', s).onclick = closeSheet;
    if (at != null) {
      const video = $("video", s);
      video.addEventListener("loadedmetadata", () => {
        video.currentTime = Math.min(at, video.duration || at);
      }, { once: true });
    }
  }

  function previewStream(id) {
    const s = streamById(id);
    if (!s) return;
    const np = s.runtime.nowPlaying;
    const live = s.runtime.status === "live";
    const videoId = (np && np.videoId) || s.playlist[0];
    if (!videoId) return;
    openPreview(videoId, live ? { at: positionNow(s), streamName: s.name } : {});
  }

  // ---------- Activity log ----------
  async function openLog(s) {
    const sheetEl = openSheet({
      title: `${s.name} — Activity`,
      left: `<button class="btn btn-plain" type="button" data-sa="copy">Copy</button>`,
      right: `<button class="btn btn-plain strong" type="button" data-sa="close">Done</button>`,
      wide: true,
      body: `<pre class="log-view" aria-live="off">Loading…</pre><p class="group-foot">Updates live. Shows the last 400 lines from this stream's encoder.</p>`,
      onClose: () => logListeners.delete(s.id),
    });
    const view = $(".log-view", sheetEl);
    const lineHtml = (line) => {
      const cls = /error|failed|refused|denied|invalid|dropped|can't/i.test(line) ? "err" : /connected|streaming\./i.test(line) ? "ok" : "";
      return `<span class="${cls}">${esc(line)}</span>\n`;
    };
    $('[data-sa="close"]', sheetEl).onclick = closeSheet;
    $('[data-sa="copy"]', sheetEl).onclick = async () => {
      try {
        await navigator.clipboard.writeText(view.textContent);
        toast("Log copied");
      } catch {
        toast("Couldn't copy — select the text instead.", { error: true });
      }
    };
    try {
      const { logs } = await api(`/streams/${s.id}/logs?limit=400`);
      view.innerHTML = logs.length ? logs.map(lineHtml).join("") : "No activity yet. Go live to see the encoder's output here.\n";
      view.scrollTop = view.scrollHeight;
    } catch (err) {
      view.textContent = err.message;
    }
    logListeners.set(s.id, (line) => {
      const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
      if (view.textContent.startsWith("No activity yet")) view.innerHTML = "";
      view.insertAdjacentHTML("beforeend", lineHtml(line));
      if (nearBottom) view.scrollTop = view.scrollHeight;
    });
  }

  // ---------- Stream editor ----------
  const QUALITY_HELP = {
    copy: "Sends your files exactly as they are. Uses almost no processor power, so you can run several streams at once.",
    "1080p": "Converts video to 1080p at 4.5 Mbps while streaming. Smooth loops with mixed files, but uses a lot of processor power.",
    "720p": "Converts video to 720p at 2.5 Mbps while streaming. Lighter than 1080p on the processor and data.",
  };

  function formatNotices(draft, editingId) {
    const items = draft.playlist.map(videoById).filter(Boolean);
    const notes = [];
    if (draft.encoding === "copy") {
      const notReady = items.filter((v) => v.status === "ready" && !v.streamReady);
      if (notReady.length) {
        notes.push(["warn", `${notReady.length === 1 ? `“${notReady[0].name}” isn't` : `${notReady.length} videos aren't`} stream-ready yet (${notReady[0].readiness[0] || "unsupported format"}). Use “Make stream-ready” on the video — it's converted once in the background and then streams in Original quality.`]);
      }
      if (items.length > 1) {
        const sig = (v) => (v.meta ? `${v.meta.width}x${v.meta.height}|${v.meta.vcodec}|${v.meta.acodec}|${Math.round(v.meta.fps || 0)}` : null);
        if (new Set(items.map(sig).filter(Boolean)).size > 1) {
          notes.push(["warn", "These videos have different sizes or formats. In Original quality the switch between them can glitch — choose 1080p or 720p for a seamless loop."]);
        }
      }
    } else {
      const cores = (state.system && state.system.cores) || 1;
      const others = state.streams.filter((s) => s.id !== editingId && s.encoding !== "copy" && isActive(s)).length;
      if (cores <= 2) {
        notes.push(["info", `Your server has ${plural(cores, "processor core")}. Run one converted stream at a time${others ? " — another one is already running" : ""}; keep other streams on Original quality.`]);
      }
    }
    return notes.map(([cls, text]) => `<div class="notice ${cls}" style="margin-top:10px">${icon("warn")}<div>${esc(text)}</div></div>`).join("");
  }

  // Where a stream goes. Any platform that gives you an RTMP/RTMPS server URL
  // and a stream key works; these fill the server in for the common ones.
  const PLATFORMS = [
    { id: "youtube", name: "YouTube", server: "rtmp://a.rtmp.youtube.com/live2", match: /youtube/i,
      help: "In YouTube Studio open Create → Go live → Stream, and copy the stream key. Each stream you run at the same time needs its own key." },
    { id: "facebook", name: "Facebook", server: "rtmps://live-api-s.facebook.com:443/rtmp/", match: /facebook/i,
      help: "In Facebook, open Live Producer → Streaming software, and copy the Stream key. If it shows a different Server URL, paste that here instead." },
    { id: "twitch", name: "Twitch", server: "rtmp://live.twitch.tv/app", match: /twitch|live-video\.net/i,
      help: "In Twitch, open Creator Dashboard → Settings → Stream, and copy the Primary Stream key. Twitch suggests up to about 6000 Kbps, so set Settings → Stream bitrate to 6000 or less." },
    { id: "custom", name: "Other", server: "", match: /./,
      help: "Kick, X, LinkedIn, Instagram and others: open the platform's live or streaming-software page and copy its Server (RTMP/RTMPS) URL and Stream key." },
  ];
  const platformFor = (url) => PLATFORMS.find((p) => p.id !== "custom" && p.match.test(url || "")) || PLATFORMS.at(-1);

  function openStreamEditor(existing) {
    const isNew = !existing;
    const draft = {
      name: existing ? existing.name : "",
      rtmpBase: existing ? existing.rtmpBase : "rtmp://a.rtmp.youtube.com/live2",
      streamKey: "",
      encoding: existing ? existing.encoding : "copy",
      playlist: existing ? [...existing.playlist] : [],
      watchUrl: existing ? existing.watchUrl || "" : "",
      resumeOnBoot: existing ? existing.resumeOnBoot !== false : true,
      standbyFirst: existing ? existing.standbyFirst !== false : true,
    };
    let pickerOpen = isNew && state.videos.length > 0;

    const el = openSheet({
      title: isNew ? "New Stream" : "Edit Stream",
      left: `<button class="btn btn-plain" type="button" data-sa="cancel">Cancel</button>`,
      right: `<button class="btn btn-plain strong" type="button" data-sa="save">${isNew ? "Create" : "Save"}</button>`,
      body: `
        <div class="group-label">Name</div>
        <div class="inset-group"><label class="inset-row"><input type="text" data-f="name" value="${esc(draft.name)}" placeholder="e.g. Lo-fi beats 24/7" maxlength="120" aria-label="Stream name"></label></div>

        <div class="group-label">Destination</div>
        <div class="segmented" role="group" aria-label="Platform" data-f="platform" style="margin-bottom:10px">
          ${PLATFORMS.map((p) => `<button type="button" data-p="${p.id}" aria-pressed="${platformFor(draft.rtmpBase).id === p.id}">${p.name}</button>`).join("")}
        </div>
        <div class="inset-group">
          <label class="inset-row"><span class="row-label">Stream key</span>
            <input type="password" class="mono" data-f="streamKey" autocomplete="off" spellcheck="false" placeholder="${existing && existing.streamKeySet ? `••••${esc(existing.streamKeyHint)} — leave blank to keep` : "Paste from your platform"}">
            <button class="icon-btn ghost sm" type="button" data-sa="reveal" aria-label="Show stream key">${icon("eye")}</button>
          </label>
          <label class="inset-row"><span class="row-label">Server</span><input type="text" class="mono" data-f="rtmpBase" value="${esc(draft.rtmpBase)}" spellcheck="false" aria-label="RTMP server URL" placeholder="rtmp://… or rtmps://…"></label>
        </div>
        <p class="group-foot" data-f="platform-help">${esc(platformFor(draft.rtmpBase).help)} To stream the same videos to several platforms, create one stream per platform.</p>

        <div class="group-label" style="display:flex;justify-content:space-between;align-items:center"><span>Videos · loop in this order</span><span data-f="total" style="text-transform:none"></span></div>
        <div class="inset-group" data-f="queue"></div>
        <div style="display:flex;gap:8px;margin-top:10px"><button class="btn btn-tinted" type="button" data-sa="toggle-picker">${icon("plus")}<span data-f="picker-label">Add Videos</span></button></div>
        <div data-f="picker"></div>
        <div data-f="notices"></div>

        <div class="group-label">Quality</div>
        <div class="segmented" role="group" aria-label="Quality" data-f="quality">
          ${["copy", "1080p", "720p"].map((q) => `<button type="button" data-q="${q}" aria-pressed="${draft.encoding === q}">${q === "copy" ? "Original" : q}</button>`).join("")}
        </div>
        <p class="group-foot" data-f="quality-help">${QUALITY_HELP[draft.encoding]}</p>

        <div class="group-label">Options</div>
        <div class="inset-group">
          <label class="inset-row"><span>Start on standby</span><span class="switch"><input type="checkbox" data-f="standbyFirst" ${draft.standbyFirst ? "checked" : ""}><span></span></span></label>
          <label class="inset-row"><span>Resume after server restarts</span><span class="switch"><input type="checkbox" data-f="resumeOnBoot" ${draft.resumeOnBoot ? "checked" : ""}><span></span></span></label>
          <label class="inset-row"><span class="row-label">Watch link</span><input type="url" data-f="watchUrl" value="${esc(draft.watchUrl)}" placeholder="Optional — link to the live page" spellcheck="false"></label>
        </div>
        <p class="group-foot">Start on standby: Go Live sends a still picture first, so you can start the broadcast on your platform (for example Go Live in YouTube Studio), then press Start Video to play from the beginning. The watch link adds an “Open live page” button to this stream's card.</p>
        ${isNew ? "" : `<div class="inset-group" style="margin-top:28px"><button class="inset-row danger" type="button" data-sa="delete" style="width:100%;border:0;background:none">Delete Stream</button></div>`}
      `,
    });

    const f = (name) => $(`[data-f="${name}"]`, el);
    f("platform").addEventListener("click", (e) => {
      const b = e.target.closest("[data-p]");
      if (!b) return;
      const p = PLATFORMS.find((x) => x.id === b.dataset.p);
      $$("[data-p]", f("platform")).forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
      if (p.server || p.id === "custom") {
        draft.rtmpBase = p.server;
        f("rtmpBase").value = p.server;
      }
      f("platform-help").textContent = `${p.help} To stream the same videos to several platforms, create one stream per platform.`;
      if (p.id === "custom") f("rtmpBase").focus();
    });

    function renderQueue() {
      const items = draft.playlist.map(videoById).filter(Boolean);
      const total = items.reduce((a, v) => a + ((v.meta && v.meta.duration) || 0), 0);
      f("total").textContent = items.length ? `${plural(items.length, "video")}${total ? ` · ${fmtDur(total)}` : ""}` : "";
      f("queue").innerHTML = items.length
        ? items
            .map((v, i) => `<div class="q-row" draggable="true" data-i="${i}">
              <span class="q-grip" aria-hidden="true">${icon("grip")}</span>
              <div class="q-thumb">${thumbUrl(v) ? `<img src="${thumbUrl(v)}" alt="">` : ""}</div>
              <div class="q-text"><div class="q-name">${esc(v.name)}</div><div class="q-meta">${fmtDur(v.meta && v.meta.duration)}${v.meta && v.meta.height ? ` · ${v.meta.height}p` : ""}${v.status === "ready" && !v.streamReady ? " · needs conversion" : ""}</div></div>
              <div class="q-actions">
                <button class="icon-btn ghost sm" type="button" data-sa="up" data-i="${i}" aria-label="Move up" ${i === 0 ? "disabled" : ""}>${icon("up")}</button>
                <button class="icon-btn ghost sm" type="button" data-sa="down" data-i="${i}" aria-label="Move down" ${i === items.length - 1 ? "disabled" : ""}>${icon("down")}</button>
                <button class="icon-btn ghost sm" type="button" data-sa="remove" data-i="${i}" aria-label="Remove from stream">${icon("x")}</button>
              </div></div>`)
            .join("")
        : `<div class="q-empty">No videos yet. Add some from your library.</div>`;
      draft.playlist = items.map((v) => v.id);
      f("notices").innerHTML = formatNotices(draft, existing && existing.id);
      renderPicker();
    }

    function renderPicker() {
      f("picker-label").textContent = pickerOpen ? "Done Adding" : "Add Videos";
      if (!pickerOpen) {
        f("picker").innerHTML = "";
        return;
      }
      const vids = state.videos.filter((v) => v.status !== "error");
      f("picker").innerHTML = vids.length
        ? `<div class="picker">${vids
            .map((v) => `<button class="pick" type="button" data-sa="pick" data-id="${v.id}" aria-pressed="${draft.playlist.includes(v.id)}">
              <span class="pick-check">${icon("check", "icon icon-sm")}</span>
              <span class="tile-media">${thumbUrl(v) ? `<img src="${thumbUrl(v)}" alt="">` : `<span class="tile-placeholder">${icon("film")}</span>`}${v.meta && v.meta.duration ? `<span class="tile-badge duration">${fmtDur(v.meta.duration)}</span>` : ""}</span>
              <div class="pick-name">${esc(v.name)}</div></button>`)
            .join("")}</div>`
        : `<div class="picker" style="display:block"><div class="q-empty">Your library is empty. Close this, upload videos, then come back.</div></div>`;
    }

    renderQueue();

    el.addEventListener("input", (e) => {
      const name = e.target.dataset.f;
      if (!name) return;
      draft[name] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    });

    let dragFrom = null;
    const queueEl = f("queue");
    queueEl.addEventListener("dragstart", (e) => {
      const row = e.target.closest(".q-row");
      if (!row) return;
      dragFrom = Number(row.dataset.i);
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(dragFrom));
    });
    queueEl.addEventListener("dragover", (e) => {
      if (dragFrom == null) return;
      e.preventDefault();
      $$(".q-row", queueEl).forEach((r) => r.classList.remove("drop-before"));
      const row = e.target.closest(".q-row");
      if (row) row.classList.add("drop-before");
    });
    queueEl.addEventListener("drop", (e) => {
      if (dragFrom == null) return;
      e.preventDefault();
      const row = e.target.closest(".q-row");
      const to = row ? Number(row.dataset.i) : draft.playlist.length - 1;
      const [moved] = draft.playlist.splice(dragFrom, 1);
      draft.playlist.splice(to, 0, moved);
      dragFrom = null;
      renderQueue();
    });
    queueEl.addEventListener("dragend", () => {
      dragFrom = null;
      $$(".q-row", queueEl).forEach((r) => r.classList.remove("dragging", "drop-before"));
    });

    el.addEventListener("click", async (e) => {
      const q = e.target.closest("[data-q]");
      if (q) {
        draft.encoding = q.dataset.q;
        $$("[data-q]", el).forEach((b) => b.setAttribute("aria-pressed", String(b === q)));
        f("quality-help").textContent = QUALITY_HELP[draft.encoding];
        f("notices").innerHTML = formatNotices(draft, existing && existing.id);
        return;
      }
      const b = e.target.closest("[data-sa]");
      if (!b) return;
      const i = Number(b.dataset.i);
      switch (b.dataset.sa) {
        case "cancel":
          closeSheet();
          break;
        case "reveal": {
          const input = f("streamKey");
          input.type = input.type === "password" ? "text" : "password";
          break;
        }
        case "up":
          [draft.playlist[i - 1], draft.playlist[i]] = [draft.playlist[i], draft.playlist[i - 1]];
          renderQueue();
          break;
        case "down":
          [draft.playlist[i + 1], draft.playlist[i]] = [draft.playlist[i], draft.playlist[i + 1]];
          renderQueue();
          break;
        case "remove":
          draft.playlist.splice(i, 1);
          renderQueue();
          break;
        case "toggle-picker":
          pickerOpen = !pickerOpen;
          renderPicker();
          break;
        case "pick": {
          const id = b.dataset.id;
          draft.playlist = draft.playlist.includes(id) ? draft.playlist.filter((x) => x !== id) : [...draft.playlist, id];
          renderQueue();
          break;
        }
        case "delete":
          closeSheet();
          deleteStream(existing);
          break;
        case "save":
          await saveStream(b);
          break;
        default:
      }
    });

    async function saveStream(button) {
      const body = {
        name: draft.name.trim(),
        rtmpBase: draft.rtmpBase.trim(),
        encoding: draft.encoding,
        playlist: draft.playlist,
        watchUrl: draft.watchUrl.trim(),
        resumeOnBoot: draft.resumeOnBoot,
        standbyFirst: draft.standbyFirst,
      };
      if (draft.streamKey.trim()) body.streamKey = draft.streamKey.trim();
      if (!body.name) {
        toast("Give this stream a name.", { error: true });
        f("name").focus();
        return;
      }
      button.disabled = true;
      try {
        const { stream } = await api(isNew ? "/streams" : `/streams/${existing.id}`, { method: isNew ? "POST" : "PATCH", body });
        stampRuntime(stream);
        const idx = state.streams.findIndex((s) => s.id === stream.id);
        if (idx >= 0) state.streams[idx] = stream;
        else state.streams.push(stream);
        closeSheet();
        renderAll();
        if (isNew) {
          if (stream.streamKeySet && stream.playlist.length) {
            const go = await confirmDialog({ title: "Go live now?", message: stream.standbyFirst !== false ? `“${stream.name}” starts on a standby picture. Then start the broadcast on your platform, and Start Video here.` : `“${stream.name}” is ready to stream.`, confirmLabel: "Go Live", cancelLabel: "Not Now" });
            if (go) streamAction(stream.id, "start");
          } else toast("Stream created");
        } else if (stream.runtime.pendingChanges) {
          const go = await confirmDialog({
            title: "Restart to apply?",
            message: "The stream is on air. Restarting puts your changes live — viewers see a short pause.",
            confirmLabel: "Restart",
            cancelLabel: "Later",
          });
          if (go) streamAction(stream.id, "restart");
        } else toast("Saved");
      } catch (err) {
        button.disabled = false;
        toast(err.message, { error: true });
      }
    }
  }

  // ---------- Add link ----------
  function openAddLink() {
    const el = openSheet({
      title: "Add Video Link",
      left: `<button class="btn btn-plain" type="button" data-sa="cancel">Cancel</button>`,
      right: `<button class="btn btn-plain strong" type="button" data-sa="add">Add</button>`,
      body: `<div class="inset-group">
          <label class="inset-row"><span class="row-label">Link</span><input type="url" data-f="url" placeholder="https://…/video.mp4" spellcheck="false" autocomplete="off"></label>
          <label class="inset-row"><span class="row-label">Name</span><input type="text" data-f="name" placeholder="Optional"></label>
        </div>
        <p class="group-foot"><strong>Video file:</strong> a direct link that plays or downloads the file (Google Drive and Dropbox page links won't work).<br><strong>Live feed:</strong> type <strong>obs</strong> to receive a feed from OBS on your computer, or paste a YouTube live link, an .m3u8 address or an rtmp:// address. It's relayed as it arrives, and has to be the only video on its stream. Only use feeds you have permission to rebroadcast.</p>`,
    });
    setTimeout(() => $('[data-f="url"]', el).focus(), 50);
    $('[data-sa="cancel"]', el).onclick = closeSheet;
    const add = async (button) => {
      button.disabled = true;
      try {
        const { video } = await api("/videos", { method: "POST", body: { url: $('[data-f="url"]', el).value, name: $('[data-f="name"]', el).value } });
        if (!videoById(video.id)) state.videos.push(video);
        closeSheet();
        renderAll();
        toast("Added — reading the video…");
      } catch (err) {
        button.disabled = false;
        toast(err.message, { error: true });
      }
    };
    $('[data-sa="add"]', el).onclick = (e) => add(e.currentTarget);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target.tagName === "INPUT") {
        e.preventDefault();
        add($('[data-sa="add"]', el));
      }
    });
  }

  // ---------- Settings ----------
  function openSettings() {
    const s = state.settings;
    const username = document.body.dataset.username || "admin";
    const el = openSheet({
      title: "Settings",
      right: `<button class="btn btn-plain strong" type="button" data-sa="close">Done</button>`,
      body: `
        <div class="group-label">Password</div>
        <form class="inset-group" data-f="pw">
          <label class="inset-row"><span class="row-label">Current</span><input type="password" name="currentPassword" autocomplete="current-password" required></label>
          <label class="inset-row"><span class="row-label">New</span><input type="password" name="newPassword" autocomplete="new-password" minlength="10" placeholder="At least 10 characters" required></label>
          <button class="inset-row" type="submit" style="width:100%;border:0;background:none;color:var(--blue);font-weight:500">Change Password</button>
        </form>
        <p class="group-foot">Your dashboard is reachable from the internet, so use a long, unique password.</p>

        <div class="group-label">API access</div>
        <div class="inset-group">
          <div class="inset-row"><span class="row-label">API key</span><span class="mono" data-f="key" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:13px;font-family:var(--mono)">••••••••</span>
            <button class="btn btn-gray" type="button" data-sa="copy-key" style="height:28px;font-size:13px">Copy</button></div>
          <button class="inset-row danger" type="button" data-sa="regen" style="width:100%;border:0;background:none">Create New Key</button>
        </div>
        <p class="group-foot">Send the key in an <span style="font-family:var(--mono)">X-API-Key</span> header, e.g. <span style="font-family:var(--mono)">curl -H "X-API-Key: …" ${esc(location.origin)}/api/status</span>. Creating a new key stops the old one working.</p>

        <div class="group-label">Videos</div>
        <div class="inset-group">
          <label class="inset-row"><span>Stream bitrate</span><input type="number" data-f="streamKbps" min="1500" max="12000" step="100" value="${Number(s.streamKbps) || 6800}" style="text-align:right;max-width:90px"><span class="row-value">Kbps</span></label>
          <label class="inset-row"><span>Make new videos stream-ready</span><span class="switch"><input type="checkbox" data-f="autoConvert" ${s.autoConvert !== false ? "checked" : ""}><span></span></span></label>
        </div>
        <p class="group-foot">Every video is converted once, in the background, to this constant bitrate with a keyframe every 2 seconds, so it streams cleanly in Original quality. 6800 Kbps suits YouTube 1080p; use 6000 or less for Twitch. Changing it re-converts your videos. Conversion uses the processor at low priority; live streams always come first.</p>

        <div class="group-label">When a stream drops</div>
        <div class="inset-group">
          <label class="inset-row"><span>First retry after</span><input type="number" data-f="restartDelaySeconds" min="1" max="600" value="${Number(s.restartDelaySeconds) || 10}" style="text-align:right;max-width:80px"><span class="row-value">sec</span></label>
          <label class="inset-row"><span>Longest wait</span><input type="number" data-f="maxRestartDelaySeconds" min="5" max="3600" value="${Number(s.maxRestartDelaySeconds) || 300}" style="text-align:right;max-width:80px"><span class="row-value">sec</span></label>
        </div>
        <p class="group-foot">Streams reconnect on their own. Each failed try waits a little longer, up to the longest wait.</p>

        <div class="inset-group" style="margin-top:28px">
          <div class="inset-row"><span>Signed in as</span><span class="row-value">${esc(username)}</span></div>
          <form method="POST" action="/logout" style="margin:0"><button class="inset-row danger" type="submit" style="width:100%;border:0;background:none">Sign Out</button></form>
        </div>
        <p class="group-foot" style="text-align:center;margin-top:18px">Signal Room ${esc(document.body.dataset.version || "")}</p>`,
    });

    let apiKey = null;
    const loadKey = async () => {
      if (apiKey) return apiKey;
      apiKey = (await api("/settings/api-key")).apiKey;
      $('[data-f="key"]', el).textContent = `••••${apiKey.slice(-6)}`;
      return apiKey;
    };
    loadKey().catch(() => {});

    $('[data-sa="close"]', el).onclick = closeSheet;
    $('[data-sa="copy-key"]', el).onclick = async () => {
      try {
        await navigator.clipboard.writeText(await loadKey());
        toast("API key copied");
      } catch {
        toast("Couldn't copy the key.", { error: true });
      }
    };
    $('[data-sa="regen"]', el).onclick = async () => {
      const ok = await confirmDialog({ title: "Create a new API key?", message: "Scripts using the current key will stop working until you update them.", confirmLabel: "Create Key", destructive: true });
      if (!ok) return;
      try {
        apiKey = (await api("/settings/api-key", { method: "POST" })).apiKey;
        $('[data-f="key"]', el).textContent = `••••${apiKey.slice(-6)}`;
        toast("New API key created");
      } catch (err) {
        toast(err.message, { error: true });
      }
    };
    $('[data-f="pw"]', el).onsubmit = async (e) => {
      e.preventDefault();
      const form = e.currentTarget;
      try {
        await api("/settings/password", { method: "POST", body: { currentPassword: form.currentPassword.value, newPassword: form.newPassword.value } });
        form.reset();
        toast("Password changed");
      } catch (err) {
        toast(err.message, { error: true });
      }
    };
    let saveTimer = null;
    $('[data-f="autoConvert"]', el).onchange = async (e) => {
      try {
        const { settings } = await api("/settings", { method: "PATCH", body: { autoConvert: e.target.checked } });
        state.settings = settings;
        toast(e.target.checked ? "New videos will be made stream-ready" : "Automatic conversion off");
      } catch (err) {
        toast(err.message, { error: true });
      }
    };
    el.addEventListener("input", (e) => {
      const key = e.target.dataset.f;
      if (!["restartDelaySeconds", "maxRestartDelaySeconds", "streamKbps"].includes(key)) return;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(async () => {
        try {
          const { settings } = await api("/settings", { method: "PATCH", body: { [key]: Number(e.target.value) } });
          state.settings = settings;
          toast("Saved");
        } catch (err) {
          toast(err.message, { error: true });
        }
      }, 700);
    });
  }

  // ---------- Global actions ----------
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el || el.closest("#sheet")) return;
    const id = el.dataset.id;
    switch (el.dataset.action) {
      case "upload":
        $("#file-input").click();
        break;
      case "settings":
        openSettings();
        break;
      case "new-stream":
        openStreamEditor(null);
        break;
      case "add-link":
        openAddLink();
        break;
      case "stream-start":
        streamAction(id, "start", el);
        break;
      case "stream-stop":
        streamAction(id, "stop", el);
        break;
      case "stream-restart":
        streamAction(id, "restart", el);
        break;
      case "stream-play":
        streamAction(id, "play", el);
        break;
      case "stream-edit":
        openStreamEditor(streamById(id));
        break;
      case "stream-log":
        openLog(streamById(id));
        break;
      case "stream-menu":
        if (!menuEl.hidden) closeMenu();
        else streamMenu(el, id);
        break;
      case "preview-stream":
        previewStream(id);
        break;
      case "preview":
        stopHover();
        openPreview(id);
        break;
      case "video-menu":
        if (!menuEl.hidden) closeMenu();
        else videoMenu(el, id);
        break;
      case "cancel-upload":
        cancelUpload(id);
        break;
      case "convert-stream":
        convertStreamVideos(id);
        break;
      default:
    }
  });

  $("#island").addEventListener("click", () => toggleIsland());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMenu();
      toggleIsland(false);
    }
  });
  $("#file-input").addEventListener("change", (e) => {
    addFiles(e.target.files);
    e.target.value = "";
  });
  $("#library-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderLibrary();
  });

  // ---------- Live updates ----------
  function connectEvents() {
    const es = new EventSource("/events");
    es.addEventListener("open", () => {
      if (!state.connected) {
        state.connected = true;
        refresh();
      }
      renderIsland();
    });
    es.addEventListener("error", () => {
      state.connected = false;
      renderIsland();
      // If the session expired, find out and go to sign-in.
      fetch("/ui/status", { credentials: "same-origin" }).then((r) => {
        if (r.status === 401) location.href = "/login";
      }).catch(() => {});
    });
    es.addEventListener("stream", (e) => {
      const { id, snapshot } = JSON.parse(e.data);
      const s = streamById(id);
      if (!s) return refreshSoon();
      const before = s.runtime.status;
      const beforeNp = s.runtime.nowPlaying && s.runtime.nowPlaying.videoId;
      s.runtime = { ...snapshot, receivedAt: Date.now() };
      patchStream(id);
      const nowNp = snapshot.nowPlaying && snapshot.nowPlaying.videoId;
      if (before !== snapshot.status || beforeNp !== nowNp) {
        renderStreamsSub();
        renderLibrary();
      }
      renderIsland();
    });
    es.addEventListener("log", (e) => {
      const { streamId, line } = JSON.parse(e.data);
      const fn = logListeners.get(streamId);
      if (fn) fn(line);
    });
    es.addEventListener("changed", refreshSoon);
    es.addEventListener("video-progress", (e) => {
      const { id, pct } = JSON.parse(e.data);
      const v = videoById(id);
      if (!v) return;
      const wasRunning = v.convert && v.convert.state === "running";
      v.convert = { ...(v.convert || {}), state: "running", pct };
      const chipEl = $(`[data-video="${id}"] [data-f="convert"]`);
      if (chipEl && wasRunning) chipEl.textContent = `Making stream-ready · ${pct}%${v.convert.paused ? " · paused" : ""}`;
      else renderLibrary();
      for (const s of state.streams) {
        if (!s.playlist.includes(id)) continue;
        const pctEl = $(`[data-stream="${s.id}"] [data-f="convert-pct"][data-video="${id}"]`);
        if (pctEl) pctEl.textContent = `${pct}%`;
        else replaceStreamCard(s.id);
      }
    });
    es.addEventListener("system", (e) => {
      const hadDisk = !!(state.system && state.system.disk);
      state.system = JSON.parse(e.data);
      renderIsland();
      if (!hadDisk && state.system.disk) renderLibrary();
    });
  }

  function renderStreamsSub() {
    const live = state.streams.filter((s) => s.runtime.status === "live").length;
    if (state.streams.length) $("#streams-sub").textContent = `${live} live · ${plural(state.streams.length, "stream")}`;
  }

  function renderAll() {
    renderStreams();
    renderLibrary();
    renderIsland();
  }

  renderIsland();
  refresh();
  connectEvents();
  setInterval(tick, 1000);
})();
