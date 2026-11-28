// External API (X-API-Key). Same endpoints as the dashboard, plus the
// version 1 single-stream endpoints so older scripts keep working.
const express = require("express");
const db = require("../services/db");
const streams = require("../services/streams");
const { createCoreRouter } = require("./core");

const router = express.Router();

router.post("/stream/:action(start|stop|restart)", (req, res) => {
  const first = db.get().streams[0];
  if (!first) return res.status(404).json({ error: "No streams exist yet." });
  const result = streams.worker(first.id)[req.params.action]();
  res.status(result.ok ? 200 : 400).json(result.ok ? { ok: true } : { error: result.message });
});

router.get("/logs", (req, res) => {
  const first = db.get().streams[0];
  if (!first) return res.json({ logs: [] });
  const limit = Math.min(Number(req.query.limit) || 100, 400);
  res.json({ logs: streams.worker(first.id).logs.slice(-limit) });
});

router.use(createCoreRouter({ ui: false }));

module.exports = router;
