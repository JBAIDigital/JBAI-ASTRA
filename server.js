require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json({ limit: '1mb' }));
app.use(rateLimit({ windowMs: 60 * 1000, max: 40 }));
app.use(express.static(__dirname));

async function fetchTimeout(url, opts, ms = 10000) {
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
