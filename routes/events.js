// Live updates for the dashboard (Server-Sent Events).
const express = require("express");
const bus = require("../services/bus");

const router = express.Router();

router.get("/", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  const send = (event) => (data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const handlers = {
    stream: send("stream"),
    log: send("log"),
    changed: send("changed"),
    system: send("system"),
    "video-progress": send("video-progress"),
  };
  for (const [event, fn] of Object.entries(handlers)) bus.on(event, fn);
  res.write("retry: 3000\n\n");

  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25000);
  req.on("close", () => {
    clearInterval(heartbeat);
    for (const [event, fn] of Object.entries(handlers)) bus.off(event, fn);
  });
});

module.exports = router;
