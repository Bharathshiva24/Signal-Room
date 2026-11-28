const db = require("../services/db");

const loggedIn = (req) => !!(req.session && req.session.userId);
const validKey = (req) => {
  const key = req.header("x-api-key");
  return !!key && key === db.get().apiKey;
};

// Pages: send people to the sign-in screen.
function requirePage(req, res, next) {
  if (loggedIn(req)) return next();
  res.redirect("/login");
}

// Dashboard JSON calls.
function requireSession(req, res, next) {
  if (loggedIn(req)) return next();
  res.status(401).json({ error: "Your session ended. Sign in again." });
}

// External scripts.
function requireApiKey(req, res, next) {
  if (validKey(req)) return next();
  res.status(401).json({ error: "Missing or invalid API key. Send it in the X-API-Key header." });
}

// Thumbnails and video files: dashboard or API.
function requireSessionOrKey(req, res, next) {
  if (loggedIn(req) || validKey(req)) return next();
  res.status(401).end();
}

module.exports = { requirePage, requireSession, requireApiKey, requireSessionOrKey };
