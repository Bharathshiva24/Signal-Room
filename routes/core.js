// JSON API shared by the dashboard (mounted at /ui, session login)
// and external scripts (mounted at /api, X-API-Key header).

const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const bcrypt = require("bcryptjs");
const db = require("../services/db");
const bus = require("../services/bus");
const media = require("../services/media");
const live = require("../services/live");
const streams = require("../services/streams");
const system = require("../services/system");

const UPLOAD_DIR = path.join(__dirname, "..", "uploads");
const VIDEO_EXT = new Set([".mp4", ".mov", ".mkv", ".flv", ".webm", ".m4v", ".ts"]);
const MAX_UPLOAD = 20 * 1024 ** 3;

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      cb(null, UPLOAD_DIR);
    },
    filename: (req, file, cb) => cb(null, `${db.newId()}${path.extname(file.originalname).toLowerCase() || ".mp4"}`),
  }),
  limits: { fileSize: MAX_UPLOAD },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!VIDEO_EXT.has(ext)) {
      return cb(new Error(`${ext ? `"${ext}" files aren't` : "This file isn't"} supported. Use MP4, MOV, MKV, WebM, FLV, M4V or TS.`));
    }
    cb(null, true);
  },
});

const changed = (scope) => bus.emit("changed", { scope });
const cleanName = (s) => (typeof s === "string" ? s.trim().replace(/\s+/g, " ").slice(0, 120) : "");
const formatBytes = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;

function publicStream(s) {
  const { streamKey, ...rest } = s;
  return {
    ...rest,
    streamKeySet: !!streamKey,
    streamKeyHint: streamKey ? streamKey.slice(-4) : "",
    runtime: streams.snapshot(s.id),
  };
}

function publicVideo(v) {
  const { location, ...rest } = v;
  return {
    ...rest,
    url: v.type === "url" || (v.type === "live" && live.isYouTube(location)) ? location : null,
    streamReady: media.isStreamReady(v),
    readiness: media.readiness(v).reasons,
  };
}

function validIds(ids) {
  if (!Array.isArray(ids)) return [];
  const known = new Set(db.get().videos.map((v) => v.id));
  return ids.filter((id) => typeof id === "string" && known.has(id));
}

function validateStream(b) {
  if (b.encoding !== undefined && !db.ENCODINGS.includes(b.encoding)) return "Quality must be copy, 1080p or 720p.";
  if (b.rtmpBase !== undefined && !/^rtmps?:\/\/\S+$/i.test(String(b.rtmpBase).trim())) {
    return "The server URL must start with rtmp:// or rtmps://.";
  }
  if (b.watchUrl && !/^https?:\/\/\S+$/i.test(String(b.watchUrl).trim())) return "The watch link must start with https://.";
  if (b.playlist !== undefined && !Array.isArray(b.playlist)) return "Videos must be a list of video ids.";
  return null;
}

function findStream(req, res) {
  const s = db.get().streams.find((x) => x.id === req.params.id);
  if (!s) res.status(404).json({ error: "Stream not found." });
  return s;
}

function createCoreRouter({ ui }) {
  const r = express.Router();
  r.use(express.json({ limit: "1mb" }));

  // ---- Everything at once (what the dashboard loads) ----
  r.get("/state", (req, res) => {
    const d = db.get();
    res.json({
      streams: d.streams.map(publicStream),
      videos: d.videos.map(publicVideo),
      settings: d.settings,
      system: system.get(),
    });
  });

  r.get("/status", (req, res) => {
    const list = db.get().streams.map((s) => ({ id: s.id, name: s.name, ...streams.snapshot(s.id) }));
    res.json({ live: list.filter((s) => s.status === "live").length, streams: list, system: system.get() });
  });

  // ---- Streams ----
  r.get("/streams", (req, res) => res.json({ streams: db.get().streams.map(publicStream) }));

  r.post("/streams", async (req, res) => {
    const b = req.body || {};
    const error = validateStream(b);
    if (error) return res.status(400).json({ error });
    const stream = db.makeStream({
      name: cleanName(b.name) || `Stream ${db.get().streams.length + 1}`,
      rtmpBase: b.rtmpBase,
      streamKey: b.streamKey,
      encoding: b.encoding,
      playlist: validIds(b.playlist),
      watchUrl: b.watchUrl,
      resumeOnBoot: b.resumeOnBoot,
      standbyFirst: b.standbyFirst,
    });
    await db.update((d) => d.streams.push(stream));
    changed("streams");
    res.status(201).json({ stream: publicStream(stream) });
  });

  r.get("/streams/:id", (req, res) => {
    const s = findStream(req, res);
    if (s) res.json({ stream: publicStream(s) });
  });

  r.patch("/streams/:id", async (req, res) => {
    const s = findStream(req, res);
    if (!s) return;
    const b = req.body || {};
    const error = validateStream(b);
    if (error) return res.status(400).json({ error });
    await db.update(() => {
      if (b.name !== undefined) s.name = cleanName(b.name) || s.name;
      if (b.rtmpBase !== undefined) s.rtmpBase = String(b.rtmpBase).trim();
      if (typeof b.streamKey === "string" && b.streamKey.trim()) s.streamKey = b.streamKey.trim();
      if (b.encoding !== undefined) s.encoding = b.encoding;
      if (b.playlist !== undefined) s.playlist = validIds(b.playlist);
      if (b.watchUrl !== undefined) s.watchUrl = String(b.watchUrl || "").trim();
      if (b.resumeOnBoot !== undefined) s.resumeOnBoot = !!b.resumeOnBoot;
      if (b.standbyFirst !== undefined) s.standbyFirst = !!b.standbyFirst;
    });
    streams.worker(s.id).emit();
    changed("streams");
    res.json({ stream: publicStream(s) });
  });

  r.delete("/streams/:id", async (req, res) => {
    const s = findStream(req, res);
    if (!s) return;
    streams.remove(s.id);
    await db.update((d) => {
      d.streams = d.streams.filter((x) => x.id !== s.id);
    });
    changed("streams");
    res.json({ ok: true });
  });

  r.post("/streams/:id/:action(start|stop|restart|play)", (req, res) => {
    const s = findStream(req, res);
    if (!s) return;
    const result = streams.worker(s.id)[req.params.action]();
    res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true, stream: publicStream(s) } : { error: result.message });
  });

  r.get("/streams/:id/logs", (req, res) => {
    const s = findStream(req, res);
    if (!s) return;
    const limit = Math.min(Number(req.query.limit) || 200, 400);
    res.json({ logs: streams.worker(s.id).logs.slice(-limit) });
  });

  // ---- Videos ----
  r.get("/videos", (req, res) => res.json({ videos: db.get().videos.map(publicVideo) }));

  r.post("/videos", async (req, res) => {
    const { url, name } = req.body || {};
    // "obs": Signal Room waits for OBS (or any RTMP encoder) to send it a feed.
    if (/^\s*obs(:\/\/)?\s*$/i.test(String(url || ""))) {
      const key = require("crypto").randomBytes(10).toString("hex");
      const video = {
        id: db.newId(),
        name: cleanName(name) || "OBS feed",
        type: "live",
        location: `rtmp://0.0.0.0:1935/live/${key}`,
        addedAt: new Date().toISOString(),
        status: "ready",
        meta: { live: true, source: "OBS", listen: true },
        ingest: { server: `rtmp://${req.hostname}:1935/live`, key },
      };
      await db.update((d) => d.videos.push(video));
      changed("videos");
      return res.status(201).json({ video: publicVideo(video) });
    }
    if (!url || !/^(https?|rtmps?):\/\/\S+$/i.test(String(url).trim())) {
      return res.status(400).json({ error: "Enter a direct video link that starts with https://, or a live feed link." });
    }
    const clean = String(url).trim();
    if (live.isLiveSource(clean)) {
      const ytId = live.youtubeId(clean);
      const video = {
        id: db.newId(),
        name: cleanName(name) || (ytId ? `YouTube live ${ytId}` : "Live feed"),
        type: "live",
        location: clean,
        addedAt: new Date().toISOString(),
        status: "ready",
        meta: { live: true, source: live.isYouTube(clean) ? "YouTube" : /^rtmp/i.test(clean) ? "RTMP" : "HLS" },
        thumbUrl: ytId ? `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg` : null,
      };
      await db.update((d) => d.videos.push(video));
      changed("videos");
      return res.status(201).json({ video: publicVideo(video) });
    }
    const fallback = decodeURIComponent(clean.split("?")[0].split("/").pop() || "Linked video").replace(/\.[^.]+$/, "");
    const video = {
      id: db.newId(),
      name: cleanName(name) || cleanName(fallback) || "Linked video",
      type: "url",
      location: clean,
      addedAt: new Date().toISOString(),
      status: "processing",
    };
    await db.update((d) => d.videos.push(video));
    media.enqueue(video.id);
    changed("videos");
    res.status(201).json({ video: publicVideo(video) });
  });

  r.post("/videos/upload", (req, res) => {
    const length = Number(req.headers["content-length"] || 0);
    const sys = system.get();
    if (length && sys && sys.disk && length > sys.disk.free - 512 * 1024 ** 2) {
      return res.status(507).json({ error: `Not enough space on the server — ${formatBytes(sys.disk.free)} free.` });
    }
    upload.single("video")(req, res, async (err) => {
      if (err) {
        const message = err.code === "LIMIT_FILE_SIZE" ? "This file is larger than 20 GB." : err.message;
        return res.status(400).json({ error: message });
      }
      if (!req.file) return res.status(400).json({ error: "Choose a video file to upload." });
      const original = db.fixMojibake(req.file.originalname);
      const video = {
        id: db.newId(),
        name: cleanName(req.body && req.body.name) || cleanName(original.replace(/\.[^.]+$/, "")) || "Untitled video",
        type: "upload",
        location: req.file.path,
        size: req.file.size,
        addedAt: new Date().toISOString(),
        status: "processing",
      };
      await db.update((d) => d.videos.push(video));
      media.enqueue(video.id);
      changed("videos");
      res.status(201).json({ video: publicVideo(video) });
    });
  });

  r.patch("/videos/:id", async (req, res) => {
    const v = db.get().videos.find((x) => x.id === req.params.id);
    if (!v) return res.status(404).json({ error: "Video not found." });
    const name = cleanName(req.body && req.body.name);
    if (!name) return res.status(400).json({ error: "Enter a name." });
    await db.update(() => {
      v.name = name;
    });
    changed("videos");
    res.json({ video: publicVideo(v) });
  });

  r.delete("/videos/:id", async (req, res) => {
    const d = db.get();
    const v = d.videos.find((x) => x.id === req.params.id);
    if (!v) return res.status(404).json({ error: "Video not found." });
    const busy = d.streams.filter((s) => s.playlist.includes(v.id) && streams.isActive(s.id));
    if (busy.length) {
      return res.status(409).json({
        error: `"${v.name}" is playing on ${busy.map((s) => s.name).join(", ")}. Stop that stream or remove the video from it first.`,
      });
    }
    if (v.convert) await media.cancelConvert(v.id);
    await db.update((data) => {
      data.videos = data.videos.filter((x) => x.id !== v.id);
      for (const s of data.streams) s.playlist = s.playlist.filter((id) => id !== v.id);
    });
    if (v.type === "upload") fs.rm(v.location, { force: true }, () => {});
    media.removeThumb(v.id);
    changed("videos");
    changed("streams");
    res.json({ ok: true });
  });

  // Make a YouTube-ready copy (keyframes every 2 s, H.264 + AAC, steady bitrate).
  r.post("/videos/:id/convert", (req, res) => {
    const v = db.get().videos.find((x) => x.id === req.params.id);
    if (!v) return res.status(404).json({ error: "Video not found." });
    if (v.status !== "ready" || !v.meta) return res.status(409).json({ error: "This video is still being read. Try again in a moment." });
    if (v.convert && (v.convert.state === "queued" || v.convert.state === "running")) return res.json({ ok: true });
    media.enqueueConvert(v.id);
    res.json({ ok: true });
  });

  r.delete("/videos/:id/convert", async (req, res) => {
    const v = db.get().videos.find((x) => x.id === req.params.id);
    if (!v) return res.status(404).json({ error: "Video not found." });
    await media.cancelConvert(v.id);
    res.json({ ok: true });
  });

  // ---- Settings ----
  r.get("/settings", (req, res) => res.json({ settings: db.get().settings }));

  r.patch("/settings", async (req, res) => {
    const b = req.body || {};
    await db.update((d) => {
      if (b.streamKbps !== undefined) d.settings.streamKbps = Math.min(Math.max(Math.round(Number(b.streamKbps)) || 6800, 1500), 12000);
      if (b.restartDelaySeconds !== undefined) {
        d.settings.restartDelaySeconds = Math.min(Math.max(Number(b.restartDelaySeconds) || 10, 1), 600);
      }
      if (b.maxRestartDelaySeconds !== undefined) {
        d.settings.maxRestartDelaySeconds = Math.min(Math.max(Number(b.maxRestartDelaySeconds) || 300, 5), 3600);
      }
      if (b.autoConvert !== undefined) d.settings.autoConvert = !!b.autoConvert;
    });
    if (b.autoConvert || (b.streamKbps !== undefined && db.get().settings.autoConvert !== false)) media.convertAllNeeded();
    if (b.streamKbps !== undefined) changed("videos");
    changed("settings");
    res.json({ settings: db.get().settings });
  });

  if (ui) {
    r.get("/settings/api-key", (req, res) => res.json({ apiKey: db.get().apiKey }));

    r.post("/settings/api-key", async (req, res) => {
      await db.update((d) => {
        d.apiKey = db.newId();
      });
      res.json({ apiKey: db.get().apiKey });
    });

    r.post("/settings/password", async (req, res) => {
      const { currentPassword, newPassword } = req.body || {};
      const user = db.get().users.find((u) => u.id === req.session.userId);
      if (!user || !(await bcrypt.compare(currentPassword || "", user.passwordHash))) {
        return res.status(400).json({ error: "Your current password is incorrect." });
      }
      if (!newPassword || newPassword.length < 10) {
        return res.status(400).json({ error: "Use at least 10 characters for the new password." });
      }
      await db.update(() => {
        user.passwordHash = bcrypt.hashSync(newPassword, 10);
      });
      res.json({ ok: true });
    });
  }

  return r;
}

module.exports = { createCoreRouter };
