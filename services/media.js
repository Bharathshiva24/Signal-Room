// Reads video details (duration, resolution, codecs, keyframe spacing) with
// ffprobe, makes a preview thumbnail, and converts files that YouTube would
// reject or flag into a YouTube-ready copy.
//
// Why convert files instead of streams: streams run in "copy" mode so a small
// server can carry several at once. That means a stream inherits whatever its
// file contains - including keyframes spaced too far apart, which YouTube
// reports as an error and buffers on. Converting each file once, in the
// background, fixes that for good while streaming stays cheap.

const { execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const db = require("./db");
const bus = require("./bus");

const THUMB_DIR = path.join(db.DATA_DIR, "thumbs");
const UPLOAD_DIR = path.join(__dirname, "..", "uploads");
const MAX_KEYFRAME_SECONDS = 4; // YouTube's limit
const TARGET_KEYFRAME_SECONDS = 2; // YouTube's recommendation
// Every video streams at exactly this video bitrate (YouTube's 1080p
// recommendation), made constant with CBR padding when the picture is simple.
// Settings → Stream bitrate changes it (e.g. 6000 for Twitch).
const DEFAULT_KBPS = 6800;
const streamKbps = () => Number(db.get().settings.streamKbps) || DEFAULT_KBPS;

const probeQueue = [];
const convertQueue = [];
let probing = false;
let converting = null; // { id, proc }

// streams.js tells us which files a running stream still has open.
let pathInUse = () => false;
function setPathInUse(fn) {
  pathInUse = fn;
}

// Live streams come first: a conversion is paused whenever any live stream
// falls behind real time, and carries on once they've caught up.
let slowestSpeed = () => null;
function setSlowestSpeed(fn) {
  slowestSpeed = fn;
}
function guardStreams() {
  if (!converting || !converting.proc || converting.cancelled) return;
  const speed = slowestSpeed();
  const cur = db.get().videos.find((x) => x.id === converting.id);
  if (!converting.paused && speed != null && speed < 0.98) {
    converting.paused = true;
    converting.proc.kill("SIGSTOP");
    if (cur && cur.convert) cur.convert.paused = true;
    bus.emit("changed", { scope: "videos" });
  } else if (converting.paused && (speed == null || speed >= 1.0)) {
    converting.paused = false;
    converting.proc.kill("SIGCONT");
    if (cur && cur.convert) cur.convert.paused = false;
    bus.emit("changed", { scope: "videos" });
  }
}

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else resolve(stdout);
    });
  });
}

function evalRate(rate) {
  if (!rate) return null;
  const [n, d] = rate.split("/").map(Number);
  if (!n) return null;
  return d ? Math.round((n / d) * 100) / 100 : n;
}

// Largest gap between keyframes in the first two minutes (only keyframes are
// decoded, so this is quick).
async function keyframeInterval(location) {
  try {
    const out = await run(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-skip_frame", "nokey", "-read_intervals", "%+120",
        "-show_entries", "frame=pts_time,best_effort_timestamp_time", "-of", "csv=p=0", location],
      90000
    );
    const times = out
      .split("\n")
      .map((l) => parseFloat(l.split(",").find((x) => x && x !== "N/A")))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b);
    if (times.length < 2) return null;
    let max = 0;
    for (let i = 1; i < times.length; i += 1) max = Math.max(max, times.at(i) - times.at(i - 1));
    return Math.round(max * 10) / 10;
  } catch {
    return null;
  }
}

async function probe(location) {
  const out = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", location], 60000);
  const info = JSON.parse(out);
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === "video" && !(s.disposition && s.disposition.attached_pic));
  const a = streams.find((s) => s.codec_type === "audio");
  const format = info.format || {};
  return {
    duration: parseFloat(format.duration) || null,
    size: Number(format.size) || null,
    bitrate: Number(format.bit_rate) || null,
    width: v ? v.width : null,
    height: v ? v.height : null,
    fps: v ? evalRate(v.avg_frame_rate || v.r_frame_rate) : null,
    vcodec: v ? v.codec_name : null,
    acodec: a ? a.codec_name : null,
    keyframeInterval: v ? await keyframeInterval(location) : null,
  };
}

const thumbPath = (id) => path.join(THUMB_DIR, `${id}.jpg`);

async function makeThumb(location, id, duration) {
  const at = duration ? Math.min(Math.max(duration * 0.1, 1), 30) : 3;
  const out = thumbPath(id);
  await run(
    "ffmpeg",
    ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(at), "-i", location, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", out],
    90000
  );
  return fs.existsSync(out);
}

function friendlyError(err) {
  const text = String((err && (err.stderr || err.message)) || "");
  if (/403|404|forbidden|not found/i.test(text)) return "The link didn't return a video. Make sure it's a direct, public file link.";
  if (err && err.killed) return "Timed out while reading the video.";
  if (/no video track/i.test(text)) return "This file has no video track.";
  return "Couldn't read this video file.";
}

// What, if anything, stops this file from streaming cleanly to YouTube as-is.
function readiness(v) {
  if (v && v.type === "live") return { ready: true, reasons: [] }; // relayed as-is
  const m = v && v.meta;
  if (!m) return { ready: false, reasons: [] };
  const reasons = [];
  if (m.vcodec !== "h264") reasons.push(`video is ${String(m.vcodec || "unknown").toUpperCase()}, not H.264`);
  if (m.acodec && !["aac", "mp3"].includes(m.acodec)) reasons.push(`audio is ${m.acodec.toUpperCase()}, not AAC`);
  if (m.keyframeInterval != null && m.keyframeInterval > MAX_KEYFRAME_SECONDS) {
    reasons.push(`keyframes every ${m.keyframeInterval} s (platforms need ${MAX_KEYFRAME_SECONDS} s or less)`);
  }
  const c = v.converted;
  const constant = c && c.kbps === streamKbps();
  if (!constant) {
    const now = m.bitrate ? `${(m.bitrate / 1e6).toFixed(1)} Mbps` : "not constant";
    reasons.push(`bitrate is ${now}, not a constant ${streamKbps() / 1000} Mbps`);
  }
  return { ready: reasons.length === 0, reasons };
}

const isStreamReady = (v) => readiness(v).ready;

async function processVideo(id) {
  const video = db.get().videos.find((v) => v.id === id);
  if (!video) return;
  let meta = null;
  let error = null;
  let thumbnail = false;
  try {
    meta = await probe(video.location);
    if (!meta.vcodec) throw new Error("No video track");
    thumbnail = await makeThumb(video.location, id, meta.duration).catch(() => false);
  } catch (err) {
    error = friendlyError(err);
  }
  await db.update((d) => {
    const v = d.videos.find((x) => x.id === id);
    if (!v) return;
    if (meta) {
      v.meta = meta;
      if (meta.size) v.size = meta.size;
    }
    v.thumbnail = thumbnail;
    v.thumbVersion = Date.now();
    v.status = error ? "error" : "ready";
    v.error = error;
  });
  bus.emit("changed", { scope: "videos" });

  const fresh = db.get().videos.find((v) => v.id === id);
  if (fresh && fresh.status === "ready" && !isStreamReady(fresh) && db.get().settings.autoConvert !== false && !fresh.convert) {
    enqueueConvert(id);
  }
}

async function pumpProbe() {
  if (probing) return;
  const id = probeQueue.shift();
  if (!id) return;
  probing = true;
  try {
    await processVideo(id);
  } catch (err) {
    console.error("Video processing failed:", err.message);
  } finally {
    probing = false;
    pumpProbe();
  }
}

function enqueue(id) {
  const v = db.get().videos.find((x) => x.id === id);
  if (v && v.type === "live") return;
  if (!probeQueue.includes(id)) probeQueue.push(id);
  pumpProbe();
}

// ---------- Conversion ----------

function targetVideoKbps() {
  return streamKbps();
}

function setConvert(id, value) {
  return db.update((d) => {
    const v = d.videos.find((x) => x.id === id);
    if (v) v.convert = value;
  });
}

function enqueueConvert(id) {
  const v = db.get().videos.find((x) => x.id === id);
  if (!v || !v.meta || convertQueue.includes(id) || (converting && converting.id === id)) return false;
  convertQueue.push(id);
  setConvert(id, { state: "queued", pct: 0 }).then(() => bus.emit("changed", { scope: "videos" }));
  pumpConvert();
  return true;
}

function cancelConvert(id) {
  const i = convertQueue.indexOf(id);
  if (i >= 0) convertQueue.splice(i, 1);
  if (converting && converting.id === id) {
    converting.cancelled = true;
    converting.proc.kill("SIGTERM");
    converting.proc.kill("SIGCONT");
  }
  return setConvert(id, null).then(() => bus.emit("changed", { scope: "videos" }));
}

async function pumpConvert() {
  if (converting) return;
  // Videos that are on a stream go first.
  const onStream = new Set(db.get().streams.flatMap((s) => s.playlist || []));
  const next = convertQueue.findIndex((x) => onStream.has(x));
  const id = next > 0 ? convertQueue.splice(next, 1)[0] : convertQueue.shift();
  if (!id) return;
  try {
    await convertVideo(id);
  } catch (err) {
    console.error("Conversion failed:", err.message);
  } finally {
    converting = null;
    pumpConvert();
  }
}

function convertVideo(id) {
  const v = db.get().videos.find((x) => x.id === id);
  if (!v || !v.meta) return Promise.resolve();
  const m = v.meta;
  const fps = Math.min(Math.max(Math.round(m.fps || 30), 1), 60);
  const gop = fps * TARGET_KEYFRAME_SECONDS;
  const height = Math.min(m.height || 1080, 1080);
  const kbps = targetVideoKbps(height);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const out = path.join(UPLOAD_DIR, `${id}-yt-${Date.now()}.mp4`);
  const tmp = `${out}.part`;

  const args = ["-hide_banner", "-nostdin", "-y", "-i", v.location];
  if (!m.acodec) args.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo");
  args.push(
    "-map", "0:v:0", "-map", m.acodec ? "0:a:0" : "1:a:0",
    "-c:v", "libx264", "-preset", "superfast", "-profile:v", "high", "-pix_fmt", "yuv420p",
    "-vf", `scale=-2:${height}:flags=bicubic`, "-r", String(fps),
    "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0",
    "-b:v", `${kbps}k`, "-minrate", `${kbps}k`, "-maxrate", `${kbps}k`, "-bufsize", `${kbps}k`,
    "-x264-params", "nal-hrd=cbr",
    "-c:a", "aac", "-b:a", "128k", "-ar", "44100", "-ac", "2",
    "-shortest", "-movflags", "+faststart", "-f", "mp4", tmp
  );

  return new Promise((resolve) => {
    // Lowest CPU priority: live streams always come first.
    const proc = spawn("nice", ["-n", "19", "ffmpeg", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    converting = { id, proc, cancelled: false };
    setConvert(id, { state: "running", pct: 0 }).then(() => bus.emit("changed", { scope: "videos" }));

    let lastPct = -1;
    let tail = "";
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-2000);
      const match = /time=\s*(\d+):(\d+):([\d.]+)/.exec(text);
      if (match && m.duration) {
        const t = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        const pct = Math.min(99, Math.floor((t / m.duration) * 100));
        if (pct !== lastPct) {
          lastPct = pct;
          const cur = db.get().videos.find((x) => x.id === id);
          if (cur) cur.convert = { state: "running", pct, paused: !!(converting && converting.paused) };
          bus.emit("video-progress", { id, pct });
        }
      }
    });

    proc.on("close", async (code) => {
      const job = converting;
      if (job && job.cancelled) {
        fs.rm(tmp, { force: true }, () => {});
        return resolve();
      }
      if (code !== 0 || !fs.existsSync(tmp)) {
        fs.rm(tmp, { force: true }, () => {});
        const reason = /No space left/i.test(tail) ? "Not enough space on the server." : "Conversion failed. Try re-exporting the video as MP4.";
        await setConvert(id, { state: "failed", error: reason });
        bus.emit("changed", { scope: "videos" });
        return resolve();
      }
      fs.renameSync(tmp, out);
      const previous = v.location;
      const wasUpload = v.type === "upload";
      let kept = false;
      await db.update((d) => {
        const cur = d.videos.find((x) => x.id === id);
        if (!cur) return; // deleted while converting
        kept = true;
        if (cur.type === "url") cur.sourceUrl = cur.location;
        cur.type = "upload";
        cur.location = out;
        cur.convert = null;
        cur.converted = { at: new Date().toISOString(), from: m.keyframeInterval, kbps };
        // Known values for the new file right away, so the dashboard doesn't
        // show the old file's problems while it's re-read below.
        cur.meta = { ...cur.meta, vcodec: "h264", acodec: "aac", height, fps, keyframeInterval: TARGET_KEYFRAME_SECONDS };
        if (wasUpload) {
          d.staleFiles = Array.from(new Set([...(d.staleFiles || []), previous]));
        }
      });
      if (!kept) {
        fs.rm(out, { force: true }, () => {});
        return resolve();
      }
      cleanupStale();
      enqueue(id); // re-read details from the new file
      bus.emit("changed", { scope: "streams" });
      resolve();
    });
  });
}

// Old files are deleted once no running stream still has them open.
function cleanupStale() {
  const d = db.get();
  if (!d.staleFiles || !d.staleFiles.length) return;
  const keep = [];
  for (const file of d.staleFiles) {
    if (pathInUse(file)) keep.push(file);
    else fs.rm(file, { force: true }, () => {});
  }
  if (keep.length !== d.staleFiles.length) {
    db.update((x) => {
      x.staleFiles = keep;
    });
  }
}

function init() {
  fs.mkdirSync(THUMB_DIR, { recursive: true });
  // Interrupted conversions start again; half-written files are discarded.
  for (const f of fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []) {
    if (f.endsWith(".part")) fs.rm(path.join(UPLOAD_DIR, f), { force: true }, () => {});
  }
  for (const v of db.get().videos) {
    if (v.convert && (v.convert.state === "queued" || v.convert.state === "running")) {
      v.convert = null;
      convertQueue.push(v.id);
    }
  }
  for (const v of db.get().videos) {
    if (v.type === "live") continue;
    const needsProbe =
      !v.meta || v.status === "processing" || !v.status || v.meta.keyframeInterval === undefined ||
      (v.status === "ready" && !fs.existsSync(thumbPath(v.id)));
    if (needsProbe) enqueue(v.id);
    else if (!isStreamReady(v) && db.get().settings.autoConvert !== false && !v.convert && !convertQueue.includes(v.id)) {
      convertQueue.push(v.id);
    }
  }
  convertQueue.forEach((id) => setConvert(id, { state: "queued", pct: 0 }));
  setTimeout(pumpConvert, 5000).unref();
  setInterval(cleanupStale, 60000).unref();
  setInterval(guardStreams, 2000).unref();
}

function convertAllNeeded() {
  for (const v of db.get().videos) {
    if (v.status === "ready" && !isStreamReady(v) && !v.convert) enqueueConvert(v.id);
  }
}

function removeThumb(id) {
  fs.rm(thumbPath(id), { force: true }, () => {});
}

module.exports = {
  init,
  enqueue,
  enqueueConvert,
  streamKbps,
  convertAllNeeded,
  cancelConvert,
  cleanupStale,
  setPathInUse,
  setSlowestSpeed,
  thumbPath,
  removeThumb,
  isStreamReady,
  readiness,
};
