const http = require("http");
require("dotenv").config();

const express = require("express");
const session = require("express-session");
const path = require("path");
const bcrypt = require("bcryptjs");

const db = require("./services/db");
db.init();

const media = require("./services/media");
const streams = require("./services/streams");
const system = require("./services/system");
const { requirePage, requireSession, requireApiKey, requireSessionOrKey } = require("./middleware/auth");
const { createCoreRouter } = require("./routes/core");

const PORT = process.env.PORT || 3000;
const VERSION = require("./package.json").version;

function ensureAdminUser() {
  if (db.get().users.length > 0) return;
  const username = process.env.ADMIN_USERNAME || "admin";
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.warn("No admin user yet. Set ADMIN_USERNAME and ADMIN_PASSWORD in .env, then restart.");
    return;
  }
  db.update((d) => d.users.push({ id: db.newId(), username, passwordHash: bcrypt.hashSync(password, 10) }));
  console.log(`Created admin user "${username}".`);
}

ensureAdminUser();

const app = express();
app.locals.version = VERSION;
app.disable("x-powered-by");
app.set("trust proxy", "loopback"); // Caddy runs on the same server
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "same-origin",
  });
  next();
});
app.use(express.urlencoded({ extended: false }));
app.use(express.static(path.join(__dirname, "public")));
app.use(
  session({
    name: "signalroom.sid",
    secret: process.env.SESSION_SECRET || "dev-secret-change-me",
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: "auto", maxAge: 1000 * 60 * 60 * 24 * 30 },
  })
);

app.use("/", require("./routes/auth"));
app.get("/", requirePage, (req, res) => res.render("app", { username: req.session.username, version: VERSION }));
app.use("/ui", requireSession, createCoreRouter({ ui: true }));
app.use("/events", requireSession, require("./routes/events"));
app.use("/media", requireSessionOrKey, require("./routes/media"));
app.use("/api", requireApiKey, require("./routes/api"));

app.use((req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Something went wrong on the server." });
});

// Node closes requests after 5 minutes by default (error 408). A big video on
// a home connection can take much longer to upload, so that limit is off.
const server = http.createServer({ requestTimeout: 0 }, app);
server.listen(PORT, process.env.HOST || undefined, () => {
  console.log(`Signal Room ${VERSION} running on http://localhost:${PORT}`);
  media.setPathInUse(streams.pathInUse);
  media.setSlowestSpeed(streams.slowestRecentSpeed);
  media.init();
  system.start();
  streams.resumeOnBoot();
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received — stopping streams (they'll resume on next start).`);
  await streams.shutdown();
  await db.save();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
