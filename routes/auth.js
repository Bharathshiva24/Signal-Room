const express = require("express");
const bcrypt = require("bcryptjs");
const db = require("../services/db");

const router = express.Router();

// Basic brute-force protection now that the sign-in page is public.
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function isLocked(ip) {
  const a = attempts.get(ip);
  if (!a) return false;
  if (Date.now() - a.first > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return a.count >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() - a.first > WINDOW_MS) attempts.set(ip, { count: 1, first: Date.now() });
  else a.count += 1;
}

router.get("/login", (req, res) => {
  if (req.session && req.session.userId) return res.redirect("/");
  res.render("login", { error: null, version: req.app.locals.version });
});

router.post("/login", async (req, res) => {
  const ip = req.ip;
  const render = (error, status = 200) =>
    res.status(status).render("login", { error, version: req.app.locals.version });

  if (isLocked(ip)) return render("Too many attempts. Wait 15 minutes, then try again.", 429);

  const { username, password } = req.body;
  const user = db.get().users.find((u) => u.username === username);
  const ok = user && (await bcrypt.compare(password || "", user.passwordHash));
  if (!ok) {
    recordFailure(ip);
    return render("Incorrect username or password.", 401);
  }

  attempts.delete(ip);
  req.session.regenerate((err) => {
    if (err) return render("Couldn't sign in. Try again.", 500);
    req.session.userId = user.id;
    req.session.username = user.username;
    res.redirect("/");
  });
});

router.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login"));
});

module.exports = router;
