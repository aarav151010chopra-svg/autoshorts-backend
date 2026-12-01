const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 10000;

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const channelConfigs = {};

app.get('/', (req, res) => {
  const { action, slot = '1' } = req.query;
  const slotNum = Number(slot) || 1;
  const existing = channelConfigs[slotNum] || {};

  if (action === 'getChannelStats') {
    return res.status(200).json({
      ok: true,
      connected: Boolean(existing.connected),
      slot: slotNum,
      channelName: existing.channelName || `Channel Window ${slotNum}`,
      subscribers: existing.subscribers || 0,
      videosUploaded: existing.videosUploaded || 0,
      status: 'ACTIVE (24/7)',
      config: existing.config || null
    });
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
    service: '24/7 AutoShorts Backend'
  });
});

app.post('/', (req, res) => {
  const action = req.query.action || req.body.action;
  const slotNum = Number(req.query.slot || req.body.slot || 1);

  if (action === 'saveConfig' || action === 'syncChannel') {
    channelConfigs[slotNum] = {
      ...(channelConfigs[slotNum] || {}),
      config: req.body,
      updatedAt: new Date().toISOString()
    };

    return res.status(200).json({
      ok: true,
      message: `Saved configuration for Channel Window ${slotNum}`,
      slot: slotNum
    });
  }

  return res.status(200).json({ ok: true, received: true });
});

app.get('/oauth2callback', async (req, res) => {
  const { code, error, state } = req.query;

  if (error) {
    return res
      .status(400)
      .send(`<h2>OAuth Error</h2><p>${error}</p>`);
  }

  if (!code) {
    return res
      .status(400)
      .send('<h2>Missing authorization code</h2><p>Return to AutoShorts Cloud Studio and try again.</p>');
  }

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
      return res
        .status(400)
        .send(`<h2>Token Exchange Failed</h2><pre>${JSON.stringify(tokenData, null, 2)}</pre>`);
    }

    let channelTitle = `Connected Channel ${slotNum}`;
    let subscribers = 0;
    let videosUploaded = 0;

    const ytRes = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      }
    );
    const ytData = await ytRes.json();

    if (ytData.items && ytData.items.length > 0) {
      const ch = ytData.items[0];
      channelTitle = ch.snippet?.title || channelTitle;
      subscribers = Number(ch.statistics?.subscriberCount || 0);
      videosUploaded = Number(ch.statistics?.videoCount || 0);
    }

    channelConfigs[slotNum] = {
      ...(channelConfigs[slotNum] || {}),
      connected: true,
      channelName: channelTitle,
      subscribers,
      videosUploaded,
      tokens: tokenData,
      connectedAt: new Date().toISOString()
    };

    return res.status(200).send(`
      <html>
        <body style="font-family: sans-serif; padding: 32px; background: #111; color: #fff;">
          <h2>YouTube Channel Connected</h2>
          <p><strong>Channel:</strong> ${channelTitle}</p>
          <p><strong>Slot:</strong> Channel Window ${slotNum}</p>
          <p>You can close this tab and refresh AutoShorts Cloud Studio.</p>
        </body>
      </html>
    `);
  } catch (err) {
    return res
      .status(500)
      .send(`<h2>Callback Error</h2><pre>${err.message}</pre>`);
  }
});

app.listen(PORT, () => {
  console.log(`24/7 AutoShorts backend running on port ${PORT}`);
});
