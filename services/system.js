// Server health for the status island: CPU, memory, disk, uptime.
const os = require("os");
const fs = require("fs");
const db = require("./db");
const bus = require("./bus");

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const k of Object.keys(c.times)) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

let prev = cpuTimes();
let latest = null;

function sampleCpu() {
  const cur = cpuTimes();
  const di = cur.idle - prev.idle;
  const dt = cur.total - prev.total;
  prev = cur;
  return dt > 0 ? Math.max(0, Math.min(100, (1 - di / dt) * 100)) : 0;
}

function memory() {
  try {
    const text = fs.readFileSync("/proc/meminfo", "utf8");
    const read = (key) => Number((text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m")) || [])[1]) * 1024;
    const total = read("MemTotal");
    const available = read("MemAvailable");
    if (total) return { total, used: total - available };
  } catch {
    // not Linux - fall through
  }
  return { total: os.totalmem(), used: os.totalmem() - os.freemem() };
}

async function disk() {
  try {
    const s = await fs.promises.statfs(db.DATA_DIR);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

async function collect() {
  latest = {
    cpu: Math.round(sampleCpu()),
    cores: os.cpus().length,
    memory: memory(),
    disk: await disk(),
    uptime: Math.round(os.uptime()),
    at: Date.now(),
  };
  bus.emit("system", latest);
  return latest;
}

function start() {
  collect();
  setInterval(collect, 5000).unref();
}

const get = () => latest;

module.exports = { start, get };
