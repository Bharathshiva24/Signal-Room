// Thumbnails and the original video files, used for previews in the dashboard.
const express = require("express");
const fs = require("fs");
const db = require("../services/db");
const media = require("../services/media");

const router = express.Router();
const ID_RE = /^[\w-]+$/;

router.get("/:id/thumb", (req, res) => {
  const { id } = req.params;
  if (!ID_RE.test(id)) return res.status(404).end();
  const file = media.thumbPath(id);
  if (!fs.existsSync(file)) return res.status(404).end();
  res.set("Cache-Control", "private, max-age=86400");
  res.sendFile(file);
});

router.get("/:id/file", (req, res) => {
  const video = db.get().videos.find((v) => v.id === req.params.id);
  if (!video) return res.status(404).end();
  if (video.type === "url") return res.redirect(video.location);
  res.sendFile(video.location, { acceptRanges: true, headers: { "Cache-Control": "private, max-age=3600" } }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

module.exports = router;
