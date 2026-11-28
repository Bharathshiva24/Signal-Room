// One supervised ffmpeg process per stream. Each stream has its own
// destination, video queue and quality, and they all run side by side.

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const live = require("./live");
const bus = require("./bus");

const ENCODING = {
  "1080p": { height: 1080, videoKbps: 6800 },
  "720p": { height: 720, videoKbps: 6800 },
};
// ffmpeg progress line. "frame=" only appears when video is re-encoded.
const PROGRESS_RE =
  /(?:frame=\s*(\d+).*?)?time=\s*(-?[\d:.]+).*?bitrate=\s*(-?[\d.]+|N\/A)\s*kbits\/s.*?speed=\s*([\d.]+|N\/A)\s*x/;
const ERROR_RE = /error|failed|invalid|refused|denied|not found|unable|cannot|forbidden|broken pipe/i;
const MAX_LOG_LINES = 400;

function parseTime(t) {
  const parts = String(t).split(":").map(Number);
  if (parts.some(Number.isNaN)) return 0;
  const sec = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0];
  return Math.max(0, sec || 0);
}

// Includes each video's file path, so a stream shows "Restart to apply" once
// one of its videos has been converted to a YouTube-ready file.
function configHash(s) {
  const videos = db.get().videos;
  const files = (s.playlist || []).map((id) => {
    const v = videos.find((x) => x.id === id);
    return v ? v.location : null;
  });
  return crypto
    .createHash("sha1")
    .update(JSON.stringify([s.rtmpBase, s.streamKey, s.encoding, s.playlist, files]))
    .digest("hex");
}

// A short silent clip of one still frame from the first video, with
// keyframes every 2 s. Looping it costs almost no processor.
const STANDBY_DIR = path.join(db.DATA_DIR, "standby");
function run(args) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c) => (err = (err + c).slice(-400)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split("\n").pop() || `exit ${code}`))));
  });
}
async function standbyClip(cfg) {
  const v = db.get().videos.find((x) => x.id === cfg.playlist[0]);
  if (!v) throw new Error("no video");
  const m = v.meta || {};
  const height = Math.min(m.height || 720, 1080);
  const name = crypto.createHash("sha1").update(`${v.location}|${height}|${Number(db.get().settings.streamKbps) || 6800}`).digest("hex").slice(0, 16);
  const clip = path.join(STANDBY_DIR, `${name}.mp4`);
  if (fs.existsSync(clip)) return clip;
  fs.mkdirSync(STANDBY_DIR, { recursive: true });
  const still = path.join(STANDBY_DIR, `${name}.png`);
  const tmp = `${clip}.part.mp4`;
  const at = m.duration ? Math.min(Math.max(m.duration * 0.1, 1), 30) : 1;
  try {
    await run(["-hide_banner", "-y", "-ss", String(at), "-i", v.location, "-frames:v", "1",
      "-vf", `scale=-2:${height}`, still]);
    await run(["-hide_banner", "-y", "-loop", "1", "-framerate", "30", "-i", still,
      "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "6",
      "-c:v", "libx264", "-preset", "veryfast", "-tune", "stillimage", "-pix_fmt", "yuv420p",
      "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
      ...((k) => ["-b:v", k, "-minrate", k, "-maxrate", k, "-bufsize", k])(`${Number(db.get().settings.streamKbps) || 6800}k`),
      "-x264-params", "nal-hrd=cbr",
      "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", tmp]);
    fs.renameSync(tmp, clip);
  } finally {
    fs.rm(still, { force: true }, () => {});
    fs.rm(tmp, { force: true }, () => {});
  }
  return clip;
}

const quote = (p) => `'${String(p).replace(/'/g, "'\\''")}'`;

// YouTube accepts one connection per stream key. Returns the other stream that
// is already running on the same destination, if any.
function keyClash(cfg) {
  if (!cfg || !cfg.streamKey) return null;
  return db.get().streams.find(
    (s) => s.id !== cfg.id && s.streamKey === cfg.streamKey && s.rtmpBase === cfg.rtmpBase && isActive(s.id)
  ) || null;
}

const clashMessage = (other) =>
  `"${other.name}" is already live on this stream key. YouTube allows one stream per key — use a different key, or stop that stream first.`;

class StreamWorker {
  constructor(id) {
    this.id = id;
    this.proc = null;
    this.timer = null;
    this.status = "stopped"; // stopped | connecting | live | reconnecting | error
    // "standby" sends a still picture so YouTube Studio can be started first;
    // "video" plays the queue from the beginning.
    this.mode = "video";
    this.preparing = null;
    this.wantRunning = false;
    this.startedAt = null;
    this.launchedAt = null;
    this.restartAttempt = 0;
    this.stats = null;
    this.lastError = null;
    this.recentError = null;
    this.appliedHash = null;
    this.appliedPlaylist = [];
    this.lastStatsLog = 0;
    this.logs = [];
  }

  config() {
    return db.get().streams.find((s) => s.id === this.id);
  }

  log(line) {
    const stamped = `[${new Date().toISOString()}] ${line}`;
    this.logs.push(stamped);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    bus.emit("log", { streamId: this.id, line: stamped });
  }

  emit() {
    bus.emit("stream", { id: this.id, snapshot: this.snapshot() });
  }

  setStatus(status) {
    this.status = status;
    this.emit();
  }

  // Works out which queued video is on air from ffmpeg's running time.
  nowPlaying() {
    if (this.mode === "standby") return null;
    if (!this.stats || !this.appliedPlaylist.length) return null;
    const videos = db.get().videos;
    const items = this.appliedPlaylist.map((id) => videos.find((v) => v.id === id)).filter(Boolean);
    if (!items.length) return null;
    if (items.some((v) => !v.meta || !v.meta.duration)) {
      return items.length === 1 ? { videoId: items[0].id, position: null, duration: null, loop: null } : null;
    }
    const total = items.reduce((sum, v) => sum + v.meta.duration, 0);
    let t = this.stats.time % total;
    for (const v of items) {
      if (t < v.meta.duration) {
        return { videoId: v.id, position: t, duration: v.meta.duration, loop: Math.floor(this.stats.time / total) + 1 };
      }
      t -= v.meta.duration;
    }
    return null;
  }

  snapshot() {
    const cfg = this.config();
    return {
      status: this.status,
      mode: this.mode,
      startedAt: this.startedAt,
      restartAttempt: this.restartAttempt,
      stats: this.stats,
      lastError: this.lastError,
      nowPlaying: this.status === "live" ? this.nowPlaying() : null,
      pendingChanges: !!(cfg && (this.proc || this.timer) && this.appliedHash && this.appliedHash !== configHash(cfg)),
    };
  }

  buildArgs(cfg) {
    const videos = db.get().videos;
    if (!cfg.streamKey) throw new Error("Add a YouTube stream key to this stream first.");
    const items = cfg.playlist.map((id) => videos.find((v) => v.id === id)).filter(Boolean);
    if (!items.length) throw new Error("Add at least one video to this stream.");
    const url = `${cfg.rtmpBase.replace(/\/+$/, "")}/${cfg.streamKey}`;

    // A live feed is relayed as it arrives (no conversion: too heavy for the
    // server), so it has to be the only item on its stream.
    const feed = items.find((v) => v.type === "live");
    if (feed) {
      if (items.length > 1) throw new Error("A live feed has to be the only video on its stream.");
      const src = live.isYouTube(feed.location) ? this.liveInput || feed.location : feed.location;
      const input = feed.meta && feed.meta.listen
        ? ["-listen", "1", "-i", src] // wait for OBS to connect
        : /^https?:/i.test(src)
        ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10", "-rw_timeout", "15000000", "-i", src]
        : ["-rw_timeout", "15000000", "-i", src];
      return [
        "-hide_banner", "-loglevel", "info", "-stats_period", "2", "-fflags", "+genpts",
        ...input,
        "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy",
        "-f", "flv", "-flvflags", "no_duration_filesize", url,
      ];
    }

    if (this.mode === "standby" && this.standbyClip) {
      return [
        "-hide_banner", "-loglevel", "info", "-stats_period", "2", "-re",
        "-stream_loop", "-1", "-i", this.standbyClip,
        "-c", "copy", "-f", "flv", "-flvflags", "no_duration_filesize", url,
      ];
    }

    const input = [];
    if (items.length === 1) {
      const v = items[0];
      if (v.type === "url") input.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5");
      input.push("-stream_loop", "-1", "-i", v.location);
    } else {
      const listPath = path.join(db.DATA_DIR, `playlist-${cfg.id}.txt`);
      const body = items.map((v) => `file ${quote(v.location)}`).join("\n");
      fs.writeFileSync(listPath, `ffconcat version 1.0\n${body}\n`);
      input.push(
        "-stream_loop", "-1", "-f", "concat", "-safe", "0",
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-i", listPath
      );
    }

    const enc = ENCODING[cfg.encoding] && { ...ENCODING[cfg.encoding], videoKbps: Number(db.get().settings.streamKbps) || 6800 };
    const codec = enc
      ? [
          "-map", "0:v:0", "-map", "0:a:0?",
          "-c:v", "libx264", "-preset", "veryfast",
          "-vf", `scale=-2:'min(${enc.height},ih)',format=yuv420p`,
          "-r", "30", "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
          "-b:v", `${enc.videoKbps}k`, "-minrate", `${enc.videoKbps}k`, "-maxrate", `${enc.videoKbps}k`,
          "-bufsize", `${enc.videoKbps}k`, "-x264-params", "nal-hrd=cbr",
          "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
        ]
      : ["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy"];

    return [
      "-hide_banner", "-loglevel", "info", "-stats_period", "2", "-re",
      ...input, ...codec,
      "-f", "flv", "-flvflags", "no_duration_filesize", url,
    ];
  }

  // standby: undefined = use the stream's setting.
  start({ standby } = {}) {
    if (this.proc || this.timer || this.preparing || this.resolving) return { ok: true, message: "Already running." };
    const cfg = this.config();
    if (!cfg) return { ok: false, message: "Stream not found." };
    const clash = keyClash(cfg);
    if (clash) {
      this.lastError = clashMessage(clash);
      this.log(`Can't start: ${this.lastError}`);
      this.setStatus("error");
      return { ok: false, message: this.lastError };
    }
    let args;
    this.mode = "video";
    try {
      args = this.buildArgs(cfg);
    } catch (err) {
      this.lastError = err.message;
      this.log(`Can't start: ${err.message}`);
      this.setStatus("error");
      return { ok: false, message: err.message };
    }
    this.wantRunning = true;
    this.restartAttempt = 0;
    this.lastError = null;
    this.startedAt = new Date().toISOString();
    this.persistRunning(true);

    const hasFeed = cfg.playlist.some((id) => {
      const v = db.get().videos.find((x) => x.id === id);
      return v && v.type === "live";
    });
    // A live feed has no "beginning" to wait for, so it never uses standby.
    const useStandby = !hasFeed && (standby === undefined ? cfg.standbyFirst !== false : !!standby);
    if (!useStandby) {
      this.launch(cfg, args);
      return { ok: true };
    }

    // Prepare the standby picture (made once per video, then reused).
    this.mode = "standby";
    this.setStatus("connecting");
    this.log("Preparing the standby picture…");
    const job = (this.preparing = standbyClip(cfg)
      .then((clip) => {
        this.standbyClip = clip;
      })
      .catch((err) => {
        this.log(`Couldn't make a standby picture (${err.message}). Starting the video instead.`);
        this.mode = "video";
      })
      .finally(() => {
        if (this.preparing !== job) return;
        this.preparing = null;
        const fresh = this.config();
        if (!this.wantRunning || this.proc || this.timer || !fresh) return;
        try {
          this.launch(fresh, this.buildArgs(fresh));
        } catch (err) {
          this.wantRunning = false;
          this.persistRunning(false);
          this.lastError = err.message;
          this.setStatus("error");
        }
      }));
    return { ok: true };
  }

  // Leave standby: the video queue starts from the very beginning.
  play() {
    if (this.mode !== "standby") return { ok: true, message: "Already playing." };
    if (this.preparing) {
      this.preparing = null;
      this.mode = "video";
      const cfg = this.config();
      try {
        this.launch(cfg, this.buildArgs(cfg));
      } catch (err) {
        return { ok: false, message: err.message };
      }
      return { ok: true };
    }
    this.mode = "video";
    this.log("Starting the video from the beginning.");
    return this.restart({ quiet: true });
  }

  // YouTube feeds are looked up first (their addresses expire), then started.
  launch(cfg, args) {
    const videos = db.get().videos;
    const feed = cfg.playlist.map((id) => videos.find((v) => v.id === id)).find((v) => v && v.type === "live");
    if (!feed || !live.isYouTube(feed.location)) return this.spawn(cfg, args);
    const token = {};
    this.resolving = token;
    this.mode = "video";
    this.setStatus("connecting");
    this.log("Getting the live feed from YouTube…");
    live.resolveYouTube(feed.location).then(
      (hls) => {
        if (this.resolving !== token) return;
        this.resolving = null;
        if (!this.wantRunning) return;
        this.liveInput = hls;
        const fresh = this.config() || cfg;
        let freshArgs;
        try {
          freshArgs = this.buildArgs(fresh);
        } catch (err) {
          this.recentError = err.message;
          return this.failWithoutProcess(err.message);
        }
        this.spawn(fresh, freshArgs);
      },
      (err) => {
        if (this.resolving !== token) return;
        this.resolving = null;
        if (!this.wantRunning) return;
        this.log(err.message);
        this.recentError = err.message;
        this.failWithoutProcess(err.message);
      }
    );
  }

  // Treat a failed lookup like a dropped connection, so it retries with backoff.
  failWithoutProcess() {
    const placeholder = {};
    this.proc = placeholder;
    this.launchedAt = Date.now();
    this.handleExit(placeholder, -1, null);
  }

  spawn(cfg, args) {
    this.appliedHash = configHash(cfg);
    this.appliedPlaylist = [...cfg.playlist];
    const videos = db.get().videos;
    this.appliedFiles = cfg.playlist
      .map((id) => videos.find((v) => v.id === id))
      .filter(Boolean)
      .map((v) => v.location);
    this.stats = null;
    this.recentError = null;
    const key = cfg.streamKey;
    const shown = args.map((a) => (key && a.includes(key) ? a.replace(key, `••••${key.slice(-4)}`) : a));
    this.log(`Starting: ffmpeg ${shown.join(" ")}`);
    this.launchedAt = Date.now();

    const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    this.proc = proc;
    this.setStatus("connecting");

    let buffer = "";
    proc.stderr.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split(/[\r\n]+/);
      buffer = lines.pop();
      for (const line of lines) this.handleLine(line);
    });
    let exited = false;
    const onExit = (code, signal) => {
      if (exited) return;
      exited = true;
      this.handleExit(proc, code, signal);
    };
    proc.on("error", (err) => {
      this.log(`ffmpeg couldn't start: ${err.message}. Is ffmpeg installed?`);
      this.recentError = "ffmpeg isn't installed on the server.";
      onExit(-1, null);
    });
    proc.on("close", onExit);
  }

  handleLine(raw) {
    const line = raw.trim();
    if (!line) return;
    const m = PROGRESS_RE.exec(line);
    if (m) {
      const speed = m[4] === "N/A" ? null : Number(m[4]);
      if (speed == null) return; // header line before data flows
      // ffmpeg's speed is an average since the start; this is the speed over
      // the last few seconds, used to protect streams from conversions.
      const t = parseTime(m[2]);
      const wall = Date.now();
      if (this.lastProgress && wall - this.lastProgress.wall >= 1500 && t >= this.lastProgress.t) {
        this.recentSpeed = (t - this.lastProgress.t) / ((wall - this.lastProgress.wall) / 1000);
        this.lastProgress = { t, wall };
      } else if (!this.lastProgress || t < this.lastProgress.t) {
        this.lastProgress = { t, wall };
      }
      this.stats = {
        frame: m[1] ? Number(m[1]) : null,
        time: parseTime(m[2]),
        bitrate: m[3] === "N/A" || Number(m[3]) < 0 ? null : Number(m[3]),
        speed,
      };
      if (this.status !== "live") {
        this.status = "live";
        this.lastError = null;
        this.log("Connected — streaming.");
      }
      this.emit();
      if (Date.now() - this.lastStatsLog > 60000) {
        this.lastStatsLog = Date.now();
        this.log(line);
      }
      return;
    }
    if (ERROR_RE.test(line)) this.recentError = line.replace(/^\[[^\]]+\]\s*/, "").slice(0, 200);
    this.log(line);
  }

  handleExit(proc, code, signal) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.stats = null;

    if (!this.wantRunning) {
      this.status = "stopped";
      this.startedAt = null;
      this.log("Stream stopped.");
      this.emit();
      return;
    }

    if (Date.now() - this.launchedAt > 60000) this.restartAttempt = 0; // it had been running fine
    this.restartAttempt += 1;
    const s = db.get().settings;
    const delay = Math.min((s.restartDelaySeconds || 10) * this.restartAttempt, s.maxRestartDelaySeconds || 300);
    this.lastError = this.recentError || `The stream dropped (ffmpeg exit code ${code}).`;
    this.log(`Stream dropped (code ${code}${signal ? `, ${signal}` : ""}). Reconnecting in ${delay}s…`);
    this.setStatus("reconnecting");

    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.wantRunning) return;
      const cfg = this.config();
      if (!cfg) return;
      try {
        this.launch(cfg, this.buildArgs(cfg));
      } catch (err) {
        this.wantRunning = false;
        this.persistRunning(false);
        this.lastError = err.message;
        this.log(`Can't reconnect: ${err.message}`);
        this.setStatus("error");
      }
    }, delay * 1000);
  }

  stop({ persist = true } = {}) {
    this.wantRunning = false;
    this.preparing = null;
    this.resolving = null;
    this.mode = "video";
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (persist) this.persistRunning(false);
    if (this.proc) {
      const proc = this.proc;
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (this.proc === proc) proc.kill("SIGKILL");
      }, 5000).unref();
      return { ok: true };
    }
    this.status = "stopped";
    this.startedAt = null;
    this.lastError = null;
    this.emit();
    return { ok: true };
  }

  restart({ quiet = false } = {}) {
    const cfg = this.config();
    if (!cfg) return { ok: false, message: "Stream not found." };
    const clash = keyClash(cfg);
    if (clash) return { ok: false, message: clashMessage(clash) };
    let args;
    try {
      args = this.buildArgs(cfg);
    } catch (err) {
      return { ok: false, message: err.message };
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.wantRunning = true;
    this.restartAttempt = 0;
    this.lastError = null;
    if (!this.startedAt) this.startedAt = new Date().toISOString();
    this.persistRunning(true);
    if (!quiet) this.log("Restarting with the latest settings…");

    const old = this.proc;
    if (old) {
      // Wait for the old connection to close so YouTube doesn't see two at once.
      this.proc = null;
      old.removeAllListeners("close");
      old.removeAllListeners("error");
      old.once("close", () => this.launch(cfg, args));
      old.kill("SIGTERM");
      setTimeout(() => {
        try {
          old.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, 5000).unref();
      this.setStatus("connecting");
    } else {
      this.launch(cfg, args);
    }
    return { ok: true };
  }

  persistRunning(value) {
    db.update((d) => {
      const s = d.streams.find((x) => x.id === this.id);
      if (s) s.wasRunning = value;
    });
  }
}

const workers = new Map();

function worker(id) {
  if (!workers.has(id)) workers.set(id, new StreamWorker(id));
  return workers.get(id);
}

const snapshot = (id) => worker(id).snapshot();

function remove(id) {
  const w = workers.get(id);
  if (w) {
    w.stop({ persist: false });
    workers.delete(id);
  }
  fs.rm(path.join(db.DATA_DIR, `playlist-${id}.txt`), { force: true }, () => {});
}

function isActive(id) {
  const w = workers.get(id);
  return !!(w && (w.proc || w.timer || w.preparing || w.resolving));
}

// Restart streams that were on air when the app or server last stopped.
function resumeOnBoot() {
  for (const s of db.get().streams) {
    if (s.wasRunning && s.resumeOnBoot) {
      console.log(`Resuming "${s.name}"`);
      worker(s.id).start({ standby: false });
    }
  }
}

// Stops ffmpeg without forgetting which streams were running.
function shutdown() {
  const waits = [];
  for (const w of workers.values()) {
    w.wantRunning = false;
    if (w.timer) clearTimeout(w.timer);
    if (w.proc) {
      const proc = w.proc;
      waits.push(new Promise((resolve) => {
        proc.once("close", resolve);
        // Never leave an encoder behind: a leftover connection would clash
        // with the resumed stream on the same YouTube key.
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* already gone */
          }
          resolve();
        }, 3000).unref();
      }));
      proc.kill("SIGTERM");
    }
  }
  return Promise.all(waits);
}

// Slowest recent speed across live streams (null when nothing is live).
function slowestRecentSpeed() {
  let min = null;
  for (const w of workers.values()) {
    if (!w.proc || w.status !== "live" || w.recentSpeed == null) continue;
    if (Date.now() - w.lastProgress.wall > 10000) continue;
    min = min == null ? w.recentSpeed : Math.min(min, w.recentSpeed);
  }
  return min;
}

// Files a running stream still has open (so conversions don't delete them).
function pathInUse(file) {
  for (const w of workers.values()) {
    if ((w.proc || w.timer) && (w.appliedFiles || []).includes(file)) return true;
  }
  return false;
}

module.exports = { slowestRecentSpeed, pathInUse, worker, snapshot, remove, isActive, resumeOnBoot, shutdown };
