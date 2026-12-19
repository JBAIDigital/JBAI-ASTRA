
require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cron = require('node-cron');
const { createClient } = require('@supabase/supabase-js');
const cloudinary = require('cloudinary').v2;

const app = express();
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

const allowedOrigins = [
  process.env.ALLOWED_ORIGIN,
  'https://jbai-astra.onrender.com',
  'https://jbai-astra-1.onrender.com'
].filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin || allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return cb(null, true);
    return cb(new Error('CORS blocked'));
  },
  allowedHeaders: ['Content-Type', 'x-owner-secret', 'x-req-ts', 'x-req-nonce']
}));

app.use(express.json({ limit: '5mb' }));
app.use(rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false }));

const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many AI requests — please wait a few seconds.' }
});

// Serve index.html with no-store so updates appear immediately without stale cache
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/rey', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(__dirname, 'rey.html'));
});

app.use(express.static(__dirname, {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    }
  }
}));

const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : null;

if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

const usedNonces = new Map();
function verifyGuard(req, res, next) {
  const ts = Number(req.headers['x-req-ts']);
  const nonce = String(req.headers['x-req-nonce'] || '');
  const now = Date.now();
  if (!ts || !nonce || Math.abs(now - ts) > 300000 || usedNonces.has(nonce)) {
    return res.status(403).json({ error: 'Invalid or replayed request' });
  }
  usedNonces.set(nonce, now);
  if (usedNonces.size > 2000) {
    for (const [k, t] of usedNonces.entries()) {
      if (now - t > 300000) usedNonces.delete(k);
    }
  }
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

// 1. Gemini AI Chat (full 6000-char context + automatic model fallback on high demand)
app.post('/api/chat', chatLimiter, async (req, res) => {
  try {
    const message = String(req.body.message || '').slice(0, 6000).trim();
    const memory = req.body.memory || {};
    if (!message) return res.status(400).json({ error: 'Message required' });
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY missing on server' });

    const systemContext = 'You are JBAI Astra, personal AI assistant for ' + (memory.name || 'CEO') + ' in ' + (memory.city || 'Gurugram') + '. Follow all language and context instructions in the user prompt and answer accurately.';
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
    let lastError = 'Unable to generate reply right now.';

    for (const model of models) {
      try {
        const resp = await fetchTimeout(
          'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + key,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents: [{ parts: [{ text: systemContext + '\n\n' + message }] }] })
          },
          22000
        );
        const data = await resp.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return res.json({ ok: true, reply: text, model });
        lastError = data?.error?.message || lastError;
      } catch (e) {
        lastError = 'Model timeout, trying fallback...';
      }
    }
    res.status(503).json({ error: lastError });
  } catch (err) {
    res.status(504).json({ error: 'AI timeout or failure' });
  }
});

// 2. Meta OAuth (Facebook Page + Linked Instagram Business)
app.get('/auth/facebook', (req, res) => {
  const appId = process.env.META_APP_ID;
  const redirectUri = req.protocol + '://' + req.get('host') + '/auth/facebook/callback';
  const scope = 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish';
  res.redirect('https://www.facebook.com/v20.0/dialog/oauth?client_id=' + encodeURIComponent(appId) + '&redirect_uri=' + encodeURIComponent(redirectUri) + '&scope=' + encodeURIComponent(scope));
});

app.get('/auth/facebook/callback', async (req, res) => {
  try {
    const code = String(req.query.code || '');
    if (!code) return res.status(400).type('text/plain').send('Missing OAuth code');
    const redirectUri = req.protocol + '://' + req.get('host') + '/auth/facebook/callback';
    const tokRes = await fetchTimeout(
      'https://graph.facebook.com/v20.0/oauth/access_token?client_id=' + encodeURIComponent(process.env.META_APP_ID) + '&redirect_uri=' + encodeURIComponent(redirectUri) + '&client_secret=' + encodeURIComponent(process.env.META_APP_SECRET) + '&code=' + encodeURIComponent(code)
    );
    const tokData = await tokRes.json();
    if (!tokData.access_token) {
      return res.status(400).type('text/plain').send('Token exchange failed: ' + (tokData.error?.message || 'Unknown'));
    }

    const pagesRes = await fetchTimeout('https://graph.facebook.com/v20.0/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=' + encodeURIComponent(tokData.access_token));
    const pagesData = await pagesRes.json();
    const pages = pagesData.data || [];

    if (supabase && pages.length) {
      for (const pg of pages) {
        await supabase.from('social_tokens').delete().eq('platform', 'facebook').eq('account_id', pg.id);
        await supabase.from('social_tokens').insert([{ platform: 'facebook', account_id: pg.id, account_name: pg.name, access_token: pg.access_token }]);
        if (pg.instagram_business_account && pg.instagram_business_account.id) {
          const igId = pg.instagram_business_account.id;
          await supabase.from('social_tokens').delete().eq('platform', 'instagram').eq('account_id', igId);
          await supabase.from('social_tokens').insert([{ platform: 'instagram', account_id: igId, account_name: pg.name + ' (IG)', access_token: pg.access_token }]);
        }
      }
    }
    res.send('<html><body style="background:#050505;color:#f5e8ff;font-family:sans-serif;text-align:center;padding:3rem;"><h2>Connected ' + Number(pages.length) + ' Facebook/Instagram Account(s)!</h2><p>You can close this tab and return to JBAI Astra.</p><a href="/" style="color:#c084fc;">Back to JBAI Astra</a></body></html>');
  } catch (err) {
    res.status(500).type('text/plain').send('OAuth callback error');
  }
});

// 3. Connected Social Accounts Status + Scheduled Posts List (Protected by Owner Secret)
app.get('/api/social-status', verifyOwner, async (req, res) => {
  if (!supabase) return res.json({ connected: [], scheduled: [] });
  const { data: tokens } = await supabase.from('social_tokens').select('platform,account_name,updated_at');
  const { data: posts } = await supabase.from('scheduled_posts').select('id,platforms,caption,scheduled_at,status,error_log').order('scheduled_at', { ascending: false }).limit(20);
  res.json({ connected: tokens || [], scheduled: posts || [] });
});

// 4. Upload Poster to Cloudinary + Schedule in Supabase
app.post('/api/auto-schedule', verifyOwner, verifyGuard, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    const dataUri = String(req.body.imageDataUri || '');
    const caption = String(req.body.caption || '').slice(0, 1500).trim();
    const platforms = Array.isArray(req.body.platforms) ? req.body.platforms : ['facebook'];
    const scheduledAt = req.body.scheduledAt ? new Date(req.body.scheduledAt).toISOString() : new Date().toISOString();

    if (!/^data:image\/(png|jpeg|webp);base64,/i.test(dataUri) || dataUri.length > 5 * 1024 * 1024) {
      return res.status(400).json({ error: 'Invalid or oversized poster image' });
    }
    const uploaded = await cloudinary.uploader.upload(dataUri, { folder: 'jbai_astra_posters' });
    const { data, error } = await supabase
      .from('scheduled_posts')
      .insert([{ platforms, image_url: uploaded.secure_url, caption, scheduled_at: scheduledAt, status: 'scheduled' }])
      .select();
    if (error) throw error;
    res.json({ ok: true, post: data[0] });
  } catch (err) {
    res.status(500).json({ error: 'Auto-schedule failed' });
  }
});

// 5. Cron Job: Auto-Publish Due Posts Every Minute
let isCronRunning = false;
cron.schedule('* * * * *', async () => {
  if (!supabase || isCronRunning) return;
  isCronRunning = true;
  try {
    const nowIso = new Date().toISOString();
    const { data: due } = await supabase.from('scheduled_posts').select('*').eq('status', 'scheduled').lte('scheduled_at', nowIso);
    if (!due || !due.length) return;
    const { data: tokens } = await supabase.from('social_tokens').select('*');

    for (const post of due) {
      try {
        for (const plat of post.platforms) {
          const tok = (tokens || []).find((t) => t.platform === plat);
          if (!tok) continue;
          if (plat === 'facebook') {
            await fetchTimeout('https://graph.facebook.com/v20.0/' + tok.account_id + '/photos', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: post.image_url, message: post.caption, access_token: tok.access_token })
            });
          } else if (plat === 'instagram') {
            const cRes = await fetchTimeout('https://graph.facebook.com/v20.0/' + tok.account_id + '/media', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ image_url: post.image_url, caption: post.caption, access_token: tok.access_token })
            });
            const cData = await cRes.json();
            if (cData.id) {
              await fetchTimeout('https://graph.facebook.com/v20.0/' + tok.account_id + '/media_publish', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ creation_id: cData.id, access_token: tok.access_token })
              });
            }
          }
        }
        await supabase.from('scheduled_posts').update({ status: 'published' }).eq('id', post.id);
      } catch (e) {
        await supabase.from('scheduled_posts').update({ status: 'failed', error_log: String(e.message) }).eq('id', post.id);
      }
    }
  } catch (e) {
  } finally {
    isCronRunning = false;
  }
});

// 6. Auto-Update index.html to GitHub
app.post('/api/update-github', verifyOwner, verifyGuard, async (req, res) => {
  try {
    const ghToken = process.env.GITHUB_TOKEN;
    const owner = process.env.GITHUB_OWNER || 'JBAIDigital';
    const repo = process.env.GITHUB_REPO || 'JBAI-ASTRA';
    const content = String(req.body.content || '');
    const message = String(req.body.message || 'Auto-update index.html').slice(0, 120);
    if (!ghToken) return res.status(500).json({ error: 'GITHUB_TOKEN missing' });
    if (!content.includes('</html>')) return res.status(400).json({ error: 'Invalid HTML' });

    const apiUrl = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) + '/contents/index.html';
    const headers = { Authorization: 'Bearer ' + ghToken, Accept: 'application/vnd.github+json', 'User-Agent': 'JBAI-Astra-Updater' };
    const getRes = await fetchTimeout(apiUrl, { method: 'GET', headers }, 15000);
    const getData = await getRes.json();
    const putRes = await fetchTimeout(apiUrl, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: Buffer.from(content, 'utf8').toString('base64'), sha: getData?.sha })
    }, 15000);
    const putData = await putRes.json();
    if (!putRes.ok) return res.status(putRes.status).json({ error: putData.message || 'GitHub API error' });
    res.json({ ok: true, commit: putData.commit?.sha });
  } catch (err) {
    res.status(500).json({ error: 'GitHub update failed' });
  }
});


// 7. Astra Cloud Workspace Sync (Supabase astra_state table)
app.get('/api/state', verifyOwner, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    const { data, error } = await supabase
      .from('astra_state')
      .select('data,updated_at')
      .eq('id', 'ceo_main')
      .maybeSingle();
    if (error) throw error;
    res.json({ ok: true, state: data ? data.data : null, updated_at: data ? data.updated_at : null });
  } catch (err) {
    res.status(500).json({ error: 'Could not load cloud state' });
  }
});

app.post('/api/state', verifyOwner, verifyGuard, async (req, res) => {
  try {
    if (!supabase) return res.status(500).json({ error: 'Supabase not configured' });
    const payload = req.body && req.body.state;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return res.status(400).json({ error: 'Invalid state object' });
    }
    const nowIso = new Date().toISOString();
    const { error } = await supabase
      .from('astra_state')
      .upsert([{ id: 'ceo_main', data: payload, updated_at: nowIso }], { onConflict: 'id' });
    if (error) throw error;
    res.json({ ok: true, updated_at: nowIso });
  } catch (err) {
    res.status(500).json({ error: 'Could not save cloud state' });
  }
});


// ==================== PHASE 2: RAY AI COMPANION (GEMINI + SEARCH + MEMORY + VOICE) ====================
app.post('/api/ray-chat', chatLimiter, async (req, res) => {
  try {
    const message = String((req.body && req.body.message) || '').slice(0, 4000).trim();
    if (!message) return res.status(400).json({ error: 'Message required' });
    const key = process.env.GEMINI_API_KEY;
    if (!key) return res.status(500).json({ error: 'GEMINI_API_KEY missing on server' });

    // Load Ray's recent memory from Supabase if available
    let history = [];
    if (supabase) {
      try {
        const memRes = await supabase
          .from('astra_state')
          .select('data')
          .eq('id', 'ray_memory')
          .maybeSingle();
        if (memRes && memRes.data && memRes.data.data && Array.isArray(memRes.data.data.history)) {
          history = memRes.data.data.history.slice(-10);
        }
      } catch (e) {}
    }

    const historyText = history.map((h) => h.role + ': ' + h.text).join('\n');
    const raySystem =
      'You are Ray (Rayansh Singh), a warm, dashing, energetic Punjabi Sardar AI companion for Boss (Gurvinder Singh, CEO of JBAI Digital Marketing & Jhankar Beat Dance Company in Gurugram). ' +
      'Reply in crisp, natural, friendly Hinglish (2-3 short spoken sentences max, no markdown bullets or asterisks). ' +
      'Use Google Search whenever asked about current news, weather, sports scores, prices, or live facts.\n\n' +
      (historyText ? ('Recent conversation memory:\n' + historyText + '\n\n') : '') +
      'Boss says: ' + message;

    const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
    let reply = '';
    let lastError = 'Ray could not connect right now.';

    for (const model of models) {
      try {
        const resp = await fetchTimeout(
          'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + key,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: raySystem }] }],
              tools: [{ google_search: {} }]
            })
          },
          25000
        );
        const data = await resp.json();
        if (resp.ok && data.candidates && data.candidates[0] && data.candidates[0].content) {
          reply = (data.candidates[0].content.parts || []).map((p) => p.text || '').join(' ').trim();
          if (reply) break;
        }
        lastError = (data.error && data.error.message) || lastError;
      } catch (e) {
        lastError = e.message || lastError;
      }
    }

    if (!reply) return res.status(502).json({ error: lastError });

    // Save updated memory back to Supabase
    if (supabase) {
      try {
        const nextHistory = history.concat([
          { role: 'Boss', text: message },
          { role: 'Ray', text: reply }
        ]).slice(-16);
        await supabase
          .from('astra_state')
          .upsert([{ id: 'ray_memory', data: { history: nextHistory }, updated_at: new Date().toISOString() }], { onConflict: 'id' });
      } catch (e) {}
    }

    res.json({ ok: true, reply: reply });
  } catch (err) {
    res.status(500).json({ error: 'Ray AI error: ' + (err.message || 'unknown') });
  }
});

app.post('/api/ray-voice', chatLimiter, async (req, res) => {
  try {
    const text = String((req.body && req.body.text) || '').slice(0, 600).trim();
    if (!text) return res.status(400).json({ error: 'Text required' });
    const elevenKey = process.env.ELEVENLABS_API_KEY;
    const voiceId = process.env.RAY_VOICE_ID;

    if (!elevenKey || !voiceId) {
      return res.json({ ok: false, fallback: true, reason: 'ELEVENLABS_API_KEY or RAY_VOICE_ID not set yet' });
    }

    const resp = await fetchTimeout(
      'https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voiceId),
      {
        method: 'POST',
        headers: {
          'xi-api-key': elevenKey,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg'
        },
        body: JSON.stringify({
          text: text,
          model_id: 'eleven_multilingual_v2',
          voice_settings: { stability: 0.45, similarity_boost: 0.85, style: 0.35, use_speaker_boost: true }
        })
      },
      20000
    );

    if (!resp.ok) {
      return res.json({ ok: false, fallback: true, reason: 'ElevenLabs status ' + resp.status });
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    res.set('Content-Type', 'audio/mpeg');
    res.send(buf);
  } catch (err) {
    res.json({ ok: false, fallback: true });
  }
});

const { registerTtsRoute } = require('./server-tts-route');
registerTtsRoute(app, { verifyOwner, verifyGuard });

const port = process.env.PORT || 3000;
app.listen(port, () => console.log('JBAI Astra + BrandLive Auto-Post running on port ' + port));
