const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const DATA_FILE = path.join(__dirname, 'autoshorts_db.json');
const TMP_DIR = path.join(__dirname, 'tmp_videos');
if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true });

let db = { slots: {} };
if (fs.existsSync(DATA_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (_) {}
}

function saveDB() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    console.error('DB Save Error:', e.message);
  }
}

function getISTTimeInfo() {
  const now = new Date();
  const istString = now.toLocaleString('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  // format: DD/MM/YYYY, HH:MM
  const [datePart, timePart] = istString.split(', ');
  return { dateKey: datePart, hhmm: timePart };
}

async function refreshAccessTokenIfNeeded(slotNum) {
  const slot = db.slots[slotNum];
  if (!slot || !slot.tokens) throw new Error('Channel not connected');

  if (!slot.tokens.refresh_token) return slot.tokens.access_token;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.YT_CLIENT_ID || '',
      client_secret: process.env.YT_CLIENT_SECRET || '',
      refresh_token: slot.tokens.refresh_token,
      grant_type: 'refresh_token'
    })
  });

  const data = await res.json();
  if (res.ok && data.access_token) {
    slot.tokens.access_token = data.access_token;
    saveDB();
    return data.access_token;
  }
  return slot.tokens.access_token;
}

function extractHashtags(text = '') {
  const matches = text.match(/#[\w\u0900-\u097F]+/g) || [];
  return [...new Set(matches.map((t) => t.replace(/^#/, '')))];
}

async function resolveNextVideoFromSources(slotData) {
  const rawLines = (slotData.config?.sourceLinks || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (rawLines.length === 0) {
    throw new Error('No source links configured');
  }

  slotData.uploadedUrls = slotData.uploadedUrls || [];
  slotData.sourcePointer = slotData.sourcePointer || 0;

  for (let attempt = 0; attempt < rawLines.length; attempt++) {
    const idx = (slotData.sourcePointer + attempt) % rawLines.length;
    const sourceUrl = rawLines[idx];

    try {
      // Fetch flat playlist / single video info via yt-dlp
      const { stdout } = await execFileAsync('yt-dlp', [
        '--flat-playlist',
        '--dump-single-json',
        '--playlist-end',
        '15',
        sourceUrl
      ], { timeout: 45000 });

      const info = JSON.parse(stdout);
      const entries = info.entries && Array.isArray(info.entries) ? info.entries : [info];

      for (const entry of entries) {
        const videoUrl = entry.webpage_url || entry.url || sourceUrl;
        if (!videoUrl) continue;
        if (slotData.uploadedUrls.includes(videoUrl)) continue;

        slotData.sourcePointer = (idx + 1) % rawLines.length;
        saveDB();
        return videoUrl;
      }
    } catch (err) {
      console.error(`Source scan failed for ${sourceUrl}:`, err.message);
    }
  }

  throw new Error('All videos from provided links have already been uploaded');
}

async function downloadVideoAndMeta(videoUrl, slotNum) {
  const stamp = `${slotNum}_${Date.now()}`;
  const outTemplate = path.join(TMP_DIR, `${stamp}.%(ext)s`);

  const { stdout } = await execFileAsync('yt-dlp', [
    '-f', 'mp4/best[ext=mp4]/best',
    '--no-playlist',
    '--print-json',
    '-o', outTemplate,
    videoUrl
  ], { timeout: 120000 });

  const meta = JSON.parse(stdout.trim().split('\n').pop());
  const downloadedFile = meta._filename || fs.readdirSync(TMP_DIR)
    .map((f) => path.join(TMP_DIR, f))
    .find((f) => f.includes(stamp));

  if (!downloadedFile || !fs.existsSync(downloadedFile)) {
    throw new Error('Video file download failed');
  }

  const rawTitle = (meta.title || meta.description || 'Trending Short').split('\n')[0].trim();
  const titleWithShorts = rawTitle.toLowerCase().includes('#shorts')
    ? rawTitle.slice(0, 98)
    : `${rawTitle.slice(0, 88)} #Shorts`;

  const description = meta.description || rawTitle;
  const extractedTags = Array.isArray(meta.tags) && meta.tags.length > 0
    ? meta.tags
    : extractHashtags(`${rawTitle} ${description}`);

  return {
    filePath: downloadedFile,
    title: titleWithShorts,
    description,
    tags: [...new Set(['Shorts', ...extractedTags])].slice(0, 25)
  };
}

async function uploadToYouTube(slotNum, videoData) {
  const accessToken = await refreshAccessTokenIfNeeded(slotNum);
  const fileBuffer = fs.readFileSync(videoData.filePath);

  const metadata = {
    snippet: {
      title: videoData.title,
      description: videoData.description,
      tags: videoData.tags,
      categoryId: '22'
    },
    status: {
      privacyStatus: 'public',
      selfDeclaredMadeForKids: false
    }
  };

  // Step 1: Initiate Resumable Upload
  const initRes = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(fileBuffer.length),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    }
  );

  if (!initRes.ok) {
    const errText = await initRes.text();
    throw new Error(`YouTube Init Failed: ${errText}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) throw new Error('Missing YouTube resumable upload URL');

  // Step 2: Upload Video Binary
  const uploadRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileBuffer.length)
    },
    body: fileBuffer
  });

  const uploadResult = await uploadRes.json();
  if (!uploadRes.ok || !uploadResult.id) {
    throw new Error(`YouTube Upload Failed: ${JSON.stringify(uploadResult)}`);
  }

  return uploadResult.id;
}

async function processSingleShortForSlot(slotNum) {
  const slotData = db.slots[slotNum];
  if (!slotData || !slotData.connected) return { ok: false, reason: 'Not connected' };

  let downloaded = null;
  try {
    console.log(`[Slot ${slotNum}] Finding next video from source links...`);
    const nextVideoUrl = await resolveNextVideoFromSources(slotData);

    console.log(`[Slot ${slotNum}] Downloading: ${nextVideoUrl}`);
    downloaded = await downloadVideoAndMeta(nextVideoUrl, slotNum);

    console.log(`[Slot ${slotNum}] Uploading to YouTube: ${downloaded.title}`);
    const uploadedVideoId = await uploadToYouTube(slotNum, downloaded);

    slotData.uploadedUrls = slotData.uploadedUrls || [];
    slotData.uploadedUrls.push(nextVideoUrl);
    slotData.videosUploaded = (slotData.videosUploaded || 0) + 1;
    slotData.lastUploadAt = new Date().toISOString();
    slotData.lastUploadedVideoId = uploadedVideoId;
    saveDB();

    console.log(`[Slot ${slotNum}] Success! Video ID: ${uploadedVideoId}`);
    return { ok: true, videoId: uploadedVideoId, title: downloaded.title };
  } catch (err) {
    console.error(`[Slot ${slotNum}] Pipeline Error:`, err.message);
    return { ok: false, error: err.message };
  } finally {
    if (downloaded?.filePath && fs.existsSync(downloaded.filePath)) {
      try { fs.unlinkSync(downloaded.filePath); } catch (_) {}
    }
  }
}

// 24/7 Background Scheduler Loop (Runs every 30 seconds, triggers once per matching IST minute)
const runningSlots = new Set();

setInterval(async () => {
  const { dateKey, hhmm } = getISTTimeInfo();

  for (const [slotKey, slotData] of Object.entries(db.slots)) {
    const slotNum = Number(slotKey);
    const cfg = slotData.config;
    if (!slotData.connected || !cfg || cfg.cloudScheduleState !== 'enabled') continue;

    // Reset daily counter on new IST date
    if (slotData.todayDate !== dateKey) {
      slotData.todayDate = dateKey;
      slotData.todayCount = 0;
      slotData.triggeredMinutes = [];
      saveDB();
    }

    const maxPerDay = Number(cfg.shortsPerDay) || 1;
    if ((slotData.todayCount || 0) >= maxPerDay) continue;

    const scheduledTimes = (cfg.postTimes || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    if (!scheduledTimes.includes(hhmm)) continue;
    if ((slotData.triggeredMinutes || []).includes(hhmm)) continue;
    if (runningSlots.has(slotNum)) continue;

    slotData.triggeredMinutes = [...(slotData.triggeredMinutes || []), hhmm];
    saveDB();

    runningSlots.add(slotNum);
    processSingleShortForSlot(slotNum)
      .then((res) => {
        if (res.ok) {
          slotData.todayCount = (slotData.todayCount || 0) + 1;
          saveDB();
        }
      })
      .finally(() => runningSlots.delete(slotNum));
  }
}, 30000);

// API Routes
app.get('/', async (req, res) => {
  const { action, slot = '1' } = req.query;
  const slotNum = Number(slot) || 1;
  const existing = db.slots[slotNum] || {};

  if (action === 'getChannelStats') {
    return res.status(200).json({
      ok: true,
      connected: Boolean(existing.connected),
      slot: slotNum,
      channelName: existing.channelName || `Channel Window ${slotNum}`,
      subscribers: existing.subscribers || 0,
      videosUploaded: existing.videosUploaded || 0,
      todayCount: existing.todayCount || 0,
      lastUploadedVideoId: existing.lastUploadedVideoId || null,
      status: 'ACTIVE (24/7)',
      config: existing.config || null
    });
  }

  if (action === 'triggerNow') {
    const result = await processSingleShortForSlot(slotNum);
    return res.status(result.ok ? 200 : 400).json(result);
  }

  if (action === 'getAuthUrl') {
    const clientId = process.env.YT_CLIENT_ID || '';
    const redirectUri =
      process.env.YT_REDIRECT_URI ||
      `https://${req.get('host')}/oauth2callback`;

    if (!clientId) {
      return res.status(400).json({
        ok: false,
        error: 'YT_CLIENT_ID is missing in Render environment variables.'
      });
    }

    const scope = encodeURIComponent(
      'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload'
    );
    const state = encodeURIComponent(JSON.stringify({ slot: slotNum }));
    const authUrl =
      `https://accounts.google.com/o/oauth2/v2/auth` +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code` +
      `&scope=${scope}` +
      `&access_type=offline` +
      `&prompt=consent` +
      `&state=${state}`;

    return res.status(200).json({ ok: true, authUrl, url: authUrl });
  }

  return res.status(200).json({
    ok: true,
    status: 'running',
    istTime: getISTTimeInfo(),
    service: '24/7 AutoShorts Automation Engine'
  });
});

app.post('/', (req, res) => {
  const action = req.query.action || req.body.action;
  const slotNum = Number(req.query.slot || req.body.slot || 1);

  if (action === 'saveConfig' || action === 'syncChannel') {
    db.slots[slotNum] = {
      ...(db.slots[slotNum] || {}),
      config: req.body,
      updatedAt: new Date().toISOString()
    };
    saveDB();

    return res.status(200).json({
      ok: true,
      message: `Saved & scheduled Channel Window ${slotNum} (IST 24/7)`,
      slot: slotNum
    });
  }

  return res.status(200).json({ ok: true, received: true });
});

app.get('/oauth2callback', async (req, res) => {
  const { code, error, state } = req.query;
  if (error) return res.status(400).send(`<h2>OAuth Error</h2><p>${error}</p>`);
  if (!code) return res.status(400).send('<h2>Missing authorization code</h2>');

  try {
    let slotNum = 1;
    if (state) {
      try {
        const parsed = JSON.parse(decodeURIComponent(state));
        if (parsed.slot) slotNum = Number(parsed.slot) || 1;
      } catch (_) {}
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code),
        client_id: process.env.YT_CLIENT_ID || '',
        client_secret: process.env.YT_CLIENT_SECRET || '',
        redirect_uri:
          process.env.YT_REDIRECT_URI ||
          `https://${req.get('host')}/oauth2callback`,
        grant_type: 'authorization_code'
      })
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.status(400).send(`<h2>Token Exchange Failed</h2><pre>${JSON.stringify(tokenData, null, 2)}</pre>`);
    }

    let channelTitle = `Connected Channel ${slotNum}`;
    let subscribers = 0;
    let videosUploaded = 0;

    const ytRes = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
    );
    const ytData = await ytRes.json();

    if (ytData.items && ytData.items.length > 0) {
      const ch = ytData.items[0];
      channelTitle = ch.snippet?.title || channelTitle;
      subscribers = Number(ch.statistics?.subscriberCount || 0);
      videosUploaded = Number(ch.statistics?.videoCount || 0);
    }

    db.slots[slotNum] = {
      ...(db.slots[slotNum] || {}),
      connected: true,
      channelName: channelTitle,
      subscribers,
      videosUploaded,
      tokens: tokenData,
      connectedAt: new Date().toISOString()
    };
    saveDB();

    return res.status(200).send(`
      <html>
        <body style="font-family: sans-serif; padding: 32px; background: #111; color: #fff;">
          <h2>YouTube Channel Connected</h2>
          <p><strong>Channel:</strong> ${channelTitle}</p>
          <p><strong>Slot:</strong> Channel Window ${slotNum}</p>
          <p>Close this tab and click Refresh Stats in AutoShorts Cloud Studio.</p>
        </body>
      </html>
    `);
  } catch (err) {
    return res.status(500).send(`<h2>Callback Error</h2><pre>${err.message}</pre>`);
  }
});

app.listen(PORT, () => {
  console.log(`24/7 AutoShorts backend running on port ${PORT}`);
});
