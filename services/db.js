// JSON-file data store, held in memory and written atomically.
// Single-operator app: a file is simpler and more portable than a database.
// Also migrates data from version 1 (single stream) on first start.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = path.join(__dirname, "..", "data");
const DB_PATH = path.join(DATA_DIR, "db.json");
const SCHEMA_VERSION = 2;
const ENCODINGS = ["copy", "1080p", "720p"];
const DEFAULT_RTMP = "rtmp://a.rtmp.youtube.com/live2";

let state = null;
let writing = Promise.resolve();

const newId = () => crypto.randomUUID();

// Version 1 stored non-English upload names as UTF-8 bytes read as Latin-1
// (e.g. Tamil names showed as "à®¤à®¿..."). This recovers the real text.
function fixMojibake(str) {
  if (typeof str !== "string" || !str) return str;
  if (/[^\u0000-ÿ]/.test(str)) return str; // already real Unicode
  if (!/[\u0080-ÿ]/.test(str)) return str; // plain ASCII
  const decoded = Buffer.from(str, "latin1").toString("utf8");
  return decoded.includes("�") ? str : decoded;
}

function makeStream(fields = {}) {
  return {
    id: newId(),
    name: fields.name || "New stream",
    rtmpBase: (fields.rtmpBase || DEFAULT_RTMP).trim(),
    streamKey: (fields.streamKey || "").trim(),
    encoding: ENCODINGS.includes(fields.encoding) ? fields.encoding : "copy",
    playlist: Array.isArray(fields.playlist) ? fields.playlist : [],
    watchUrl: (fields.watchUrl || "").trim(),
    resumeOnBoot: fields.resumeOnBoot !== false,
    standbyFirst: fields.standbyFirst !== false,
    wasRunning: false,
    createdAt: new Date().toISOString(),
  };
}

function freshState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    users: [],
    apiKey: newId(),
    videos: [],
    streams: [],
    settings: { restartDelaySeconds: 10, maxRestartDelaySeconds: 300, autoConvert: true, streamKbps: 6800 },
  };
}

function migrate(data) {
  let changed = false;

  if (!data.schemaVersion || data.schemaVersion < 2) {
    if (fs.existsSync(DB_PATH)) {
      fs.copyFileSync(DB_PATH, path.join(DATA_DIR, "db.v1.backup.json"));
    }
    const old = data.settings || {};
    const oldPlaylist = Array.isArray(data.playlist) ? data.playlist : [];
    data.streams = Array.isArray(data.streams) ? data.streams : [];

    if (old.streamKey || oldPlaylist.length) {
      const reencode =
        (old.videoCodec && old.videoCodec !== "copy") || (old.audioCodec && old.audioCodec !== "copy");
      data.streams.push(
        makeStream({
          name: "Main stream",
          rtmpBase: old.rtmpBase,
          streamKey: old.streamKey,
          encoding: reencode ? "1080p" : "copy",
          playlist: oldPlaylist,
        })
      );
    }

    data.settings = {
      restartDelaySeconds: Number(old.restartDelaySeconds) || 10,
      maxRestartDelaySeconds: Number(old.maxRestartDelaySeconds) || 300,
    };
    delete data.playlist;
    data.videos = (data.videos || []).map((v) => ({
      ...v,
      name: (fixMojibake(v.name) || "Untitled video").replace(/\.(mp4|mov|mkv|flv|webm|m4v|ts)$/i, ""),
    }));
    data.schemaVersion = SCHEMA_VERSION;
    changed = true;
    console.log("Migrated data to version 2 (backup saved as data/db.v1.backup.json).");
  }

  const base = freshState();
  for (const key of ["users", "videos", "streams"]) {
    if (!Array.isArray(data[key])) {
      data[key] = [];
      changed = true;
    }
  }
  if (!data.apiKey) {
    data.apiKey = base.apiKey;
    changed = true;
  }
  data.settings = { ...base.settings, ...(data.settings || {}) };
  return changed;
}

function writeSync() {
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, DB_PATH);
}

function init() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const exists = fs.existsSync(DB_PATH);
  state = exists ? JSON.parse(fs.readFileSync(DB_PATH, "utf8")) : freshState();
  if (migrate(state) || !exists) writeSync();
}

function save() {
  writing = writing
    .then(async () => {
      const tmp = `${DB_PATH}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify(state, null, 2));
      await fs.promises.rename(tmp, DB_PATH);
    })
    .catch((err) => console.error("Could not save data:", err.message));
  return writing;
}

const get = () => state;

async function update(mutator) {
  const result = mutator(state);
  await save();
  return result;
}

module.exports = {
  init,
  get,
  update,
  save,
  newId,
  makeStream,
  fixMojibake,
  ENCODINGS,
  DATA_DIR,
  DEFAULT_RTMP,
};
