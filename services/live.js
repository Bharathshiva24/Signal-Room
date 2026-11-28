// Live feeds: a stream that relays another live broadcast instead of looping
// a file. Only use feeds you have the owner's permission to rebroadcast.
//
// Accepted: YouTube live links (read with yt-dlp), HLS (.m3u8) and RTMP/RTMPS.

const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

const YT_RE = /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?|live\/|shorts\/)|youtu\.be\/)/i;

const isYouTube = (url) => YT_RE.test(String(url || ""));
const isLiveSource = (url) => {
  const u = String(url || "").trim();
  return isYouTube(u) || /^rtmps?:\/\//i.test(u) || /^https?:\/\/\S+\.m3u8(\?\S*)?$/i.test(u);
};

function youtubeId(url) {
  const m = /(?:v=|youtu\.be\/|live\/|shorts\/)([\w-]{11})/.exec(String(url));
  return m ? m[1] : null;
}

function ytDlp() {
  const local = path.join(__dirname, "..", "bin", "yt-dlp");
  return fs.existsSync(local) ? local : "yt-dlp";
}

function friendly(text) {
  if (/ENOENT/.test(text)) return "yt-dlp isn't installed on the server. Run the update command to install it.";
  if (/not a bot|Sign in to confirm/i.test(text)) {
    return "YouTube is blocking this server (“confirm you're not a bot”). Ask the channel for a direct feed link (.m3u8 or rtmp://) instead.";
  }
  if (/not currently live|is offline|will begin|Premieres in|has ended/i.test(text)) return "That YouTube stream isn't live right now.";
  if (/Private video|members-only|unavailable/i.test(text)) return "That YouTube video isn't available to this server.";
  const last = text.trim().split("\n").filter(Boolean).pop() || "unknown error";
  return `Couldn't read the YouTube stream: ${last.replace(/^ERROR:\s*/, "").slice(0, 200)}`;
}

// Turn a YouTube live link into its current HLS address (these expire after
// a few hours, so it's looked up again on every (re)connect).
function resolveYouTube(url) {
  return new Promise((resolve, reject) => {
    execFile(
      ytDlp(),
      ["--js-runtimes", "node", "--no-warnings", "--no-playlist", "-g",
        "-f", "best[height<=1080][protocol*=m3u8]/best[protocol*=m3u8]/best", url],
      { timeout: 90000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const first = String(stdout || "").trim().split("\n")[0];
        if (err || !first) return reject(new Error(friendly(String(stderr || (err && err.message) || ""))));
        resolve(first);
      }
    );
  });
}

module.exports = { isYouTube, isLiveSource, youtubeId, resolveYouTube };
