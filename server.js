const express = require("express");
const cors = require("cors");
const cron = require("node-cron");
const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const { google } = require("googleapis");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, "state.json");
const TEMP_DIR = path.join(__dirname, "temp_videos");
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR);

const CLIENT_ID = process.env.YT_CLIENT_ID || "";
const CLIENT_SECRET = process.env.YT_CLIENT_SECRET || "";
const REDIRECT_URI = process.env.YT_REDIRECT_URI || `http://localhost:${PORT}/oauth2callback`;

function loadState() {
  if (!fs.existsSync(DATA_FILE)) {
    return { channels: {}, postedIds: [] };
  }
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

function saveState(state) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(state, null, 2));
}

function getOAuthClient() {
  return new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);
}

// 1. Save channel tab config (source links, posts/day, times, 24/7 toggle)
app.post("/api/config", (req, res) => {
  const { config } = req.body;
  if (!config || !config.slot) {
    return res.status(400).json({ error: "Missing channel slot config" });
  }
  const state = loadState();
  state.channels[config.slot] = {
    ...(state.channels[config.slot] || {}),
    ...config
  };
  saveState(state);
  res.json({ ok: true, slot: config.slot });
});

// 2. Start Google OAuth for a specific channel slot (1..10)
app.get("/auth/youtube", (req, res) => {
  const slot = req.query.slot || "1";
  const oauth2Client = getOAuthClient();
  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [
      "https://www.googleapis.com/auth/youtube.readonly",
      "https://www.googleapis.com/auth/youtube.upload"
    ],
    state: String(slot)
  });
  res.redirect(url);
});

// 3. OAuth callback: save tokens & initial channel stats
app.get("/oauth2callback", async (req, res) => {
  const { code, state: slot } = req.query;
  const oauth2Client = getOAuthClient();
  const { tokens } = await oauth2Client.getToken(code);
  oauth2Client.setCredentials(tokens);

  const youtube = google.youtube({ version: "v3", auth: oauth2Client });
  const chRes = await youtube.channels.list({
    part: ["snippet", "statistics"],
    mine: true
  });

  const ch = chRes.data.items && chRes.data.items[0];
  const db = loadState();
  db.channels[slot] = {
    ...(db.channels[slot] || { slot: Number(slot) }),
    connected: true,
    tokens,
    channelId: ch ? ch.id : "",
    channelName: ch ? ch.snippet.title : `Channel Window ${slot}`,
    subscribers: ch ? Number(ch.statistics.subscriberCount || 0) : 0,
    totalVideos: ch ? Number(ch.statistics.videoCount || 0) : 0
  };
  saveState(db);
  res.send("YouTube channel connected! You can close this tab and return to your dashboard.");
});

// 4. Fetch live analytics for dashboard tab
app.get("/api/stats", async (req, res) => {
  const slot = String(req.query.slot || "1");
  const db = loadState();
  const ch = db.channels[slot];
  if (!ch || !ch.tokens) {
    return res.json({ connected: false, slot: Number(slot) });
  }

  try {
    const oauth2Client = getOAuthClient();
    oauth2Client.setCredentials(ch.tokens);
    const youtube = google.youtube({ version: "v3", auth: oauth2Client });
    const chRes = await youtube.channels.list({
      part: ["snippet", "statistics"],
      mine: true
    });
    const item = chRes.data.items && chRes.data.items[0];
    if (item) {
      ch.channelName = item.snippet.title;
      ch.channelId = item.id;
      ch.subscribers = Number(item.statistics.subscriberCount || 0);
      ch.totalVideos = Number(item.statistics.videoCount || 0);
      saveState(db);
    }
    res.json({
      connected: true,
      channelName: ch.channelName,
      channelId: ch.channelId,
      subscribers: ch.subscribers,
      totalVideos: ch.totalVideos
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper: run yt-dlp to get video metadata & download file
function fetchVideoFromSource(sourceUrl, postedIds) {
  return new Promise((resolve, reject) => {
    const args = ["--dump-json", "--no-playlist", "--playlist-end", "10"];
    if (fs.existsSync(path.join(__dirname, "cookies.txt"))) {
      args.push("--cookies", path.join(__dirname, "cookies.txt"));
    }
    args.push(sourceUrl);

    execFile("yt-dlp", args, { maxBuffer: 1024 * 1024 * 15 }, (err, stdout) => {
      if (err) return reject(err);
      const lines = stdout.trim().split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const meta = JSON.parse(line);
          const uniqueId = `${meta.extractor || "src"}_${meta.id}`;
          if (uniqueId && !postedIds.includes(uniqueId) && meta.webpage_url) {
            return resolve({ uniqueId, meta });
          }
        } catch (_) {}
      }
      reject(new Error("No new unposted video found in source"));
    });
  });
}

function downloadVideoFile(videoUrl, outPath) {
  return new Promise((resolve, reject) => {
    const args = ["-f", "mp4/best", "-o", outPath, videoUrl];
    if (fs.existsSync(path.join(__dirname, "cookies.txt"))) {
      args.unshift("--cookies", path.join(__dirname, "cookies.txt"));
    }
    execFile("yt-dlp", args, (err) => {
      if (err) return reject(err);
      resolve(outPath);
    });
  });
}

async function uploadToYouTubeShort(channelConfig, filePath, title, description) {
  const oauth2Client = getOAuthClient();
  oauth2Client.setCredentials(channelConfig.tokens);
  const youtube = google.youtube({ version: "v3", auth: oauth2Client });

  const cleanTitle = String(title || "New Short #Shorts").slice(0, 100);
  const cleanDesc = `${description || ""}\n\n#Shorts`.trim().slice(0, 4900);

  const response = await youtube.videos.insert({
    part: ["snippet", "status"],
    requestBody: {
      snippet: {
        title: cleanTitle,
        description: cleanDesc,
        categoryId: "22"
      },
      status: {
        privacyStatus: "public",
        selfDeclaredMadeForKids: false
      }
    },
    media: {
      body: fs.createReadStream(filePath)
    }
  });
  return response.data.id;
}

// 24/7 Scheduler: checks every minute for matching HH:MM post times
cron.schedule("* * * * *", async () => {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const currentTime = `${hh}:${mm}`;

  const db = loadState();
  for (const slotKey of Object.keys(db.channels)) {
    const ch = db.channels[slotKey];
    if (!ch || !ch.active24x7 || !ch.connected || !ch.tokens) continue;

    const scheduledTimes = String(ch.postTimes || "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    if (!scheduledTimes.includes(currentTime)) continue;

    const sources = String(ch.sourceLinks || "")
      .split("\n")
      .map((u) => u.trim())
      .filter(Boolean);

    for (const srcUrl of sources) {
      try {
        const { uniqueId, meta } = await fetchVideoFromSource(srcUrl, db.postedIds);
        const filePath = path.join(TEMP_DIR, `${uniqueId}.mp4`);
        await downloadVideoFile(meta.webpage_url, filePath);

        const originalTitle = meta.title || (meta.description || "").split("\n")[0] || "Short Video";
        const originalDesc = meta.description || meta.title || "";

        await uploadToYouTubeShort(ch, filePath, originalTitle, originalDesc);
        db.postedIds.push(uniqueId);
        saveState(db);
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        break;
      } catch (err) {
        console.error(`Slot ${slotKey} error for ${srcUrl}:`, err.message);
      }
    }
  }
});

app.listen(PORT, () => {
  console.log(`24/7 AutoShorts backend running on port ${PORT}`);
});