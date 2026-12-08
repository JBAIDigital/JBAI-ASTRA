require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json({ limit: '2mb' }));
app.use(rateLimit({ windowMs: 60 * 1000, max: 40 }));
app.use(express.static(__dirname));

const usedNonces = new Set();
function verifyGuard(req, res, next) {
  const ts = Number(req.headers['x-req-ts']);
  const nonce = String(req.headers['x-req-nonce'] || '');
  if (!ts || !nonce || Math.abs(Date.now() - ts) > 300000 || usedNonces.has(nonce)) {
    return res.status(403).json({ error: 'Invalid or replayed request' });
  }
  usedNonces.add(nonce);
  next();
}

function verifyOwner(req, res, next) {
  if (!process.env.APP_OWNER_SECRET || req.headers['x-owner-secret'] !== process.env.APP_OWNER_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid APP_OWNER_SECRET' });
  }
  next();
}

async function fetchTimeout(url, opts, ms = 25000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

// Gemini Brain Endpoint
app.post('/api/chat', async (req, res) => {
  try {
    const message = String(req.body.message || '').slice(0, 1000).trim();
    const memory = req.body.memory || {};
    if (!message) return res.status(400).json({ error: 'Message required' });
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY missing on server' });

    const systemContext = `You are JBAI Astra, personal AI assistant for ${memory.name || 'CEO'} in ${memory.city || 'Gurugram'}. Keep replies crisp and helpful.`;
    const resp = await fetchTimeout(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${key}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: systemContext + '\nUser: ' + message }] }] })
      }
    );
    const data = await resp.json();
    const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || data?.error?.message || 'Unable to generate reply right now.';
    res.json({ ok: true, reply });
  } catch (err) {
    res.status(504).json({ error: 'AI timeout or failure' });
  }
});

// Auto-Update index.html directly to GitHub (Owner + Nonce Protected)
app.post('/api/update-github', verifyOwner, verifyGuard, async (req, res) => {
  try {
    const ghToken = process.env.GITHUB_TOKEN;
    const owner = process.env.GITHUB_OWNER || 'JBAIDigital';
    const repo = process.env.GITHUB_REPO || 'JBAI-ASTRA';
    const content = String(req.body.content || '');
    const message = String(req.body.message || 'Auto-update index.html').slice(0, 120);

    if (!ghToken) return res.status(500).json({ error: 'GITHUB_TOKEN not set in Render Environment' });
    if (!content.includes('</html>')) return res.status(400).json({ error: 'Invalid HTML payload' });

    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/index.html`;
    const headers = {
      Authorization: `Bearer ${ghToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'JBAI-Astra-Updater'
    };

    const getRes = await fetchTimeout(apiUrl, { method: 'GET', headers }, 15000);
    const getData = await getRes.json();
    const sha = getData && getData.sha ? getData.sha : undefined;

    const putRes = await fetchTimeout(apiUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        content: Buffer.from(content, 'utf8').toString('base64'),
        sha
      })
    }, 15000);

    const putData = await putRes.json();
    if (!putRes.ok) return res.status(putRes.status).json({ error: putData.message || 'GitHub API error' });
    res.json({ ok: true, commit: putData.commit?.sha });
  } catch (err) {
    res.status(500).json({ error: 'GitHub update failed' });
  }
});

// ElevenLabs Voice Endpoint (optional premium voice)
app.post('/api/speak', async (req, res) => {
  try {
    const text = String(req.body.text || '').slice(0, 500).trim();
    const key = process.env.ELEVENLABS_API_KEY;
    const voiceId = process.env.ELEVENLABS_VOICE_ID;
    if (!key || !voiceId) return res.status(400).json({ error: 'ElevenLabs not configured' });

    const resp = await fetchTimeout(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, model_id: 'eleven_multilingual_v2' })
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    res.set('Content-Type', 'audio/mpeg').send(buf);
  } catch (err) {
    res.status(504).json({ error: 'Voice synthesis failed' });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`JBAI Astra running on port ${port}`));
