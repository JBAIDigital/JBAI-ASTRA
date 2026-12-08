require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cron = require('node-cron');
const { createClient } = require('@supabase/supabase-js');
const cloudinary = require('cloudinary').v2;

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.ALLOWED_ORIGIN || '*' }));
app.use(express.json({ limit: '5mb' }));
app.use(rateLimit({ windowMs: 60 * 1000, max: 60 }));
app.use(express.static(__dirname));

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

// 1. Gemini AI Chat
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

// 2. Meta OAuth (Facebook Page + Linked Instagram Business)
app.get('/auth/facebook', (req, res) => {
  const appId = process.env.META_APP_ID;
  const redirectUri = `${req.protocol}://${req.get('host')}/auth/facebook/callback`;
  const scope = 'pages_show_list,pages_read_engagement,pages_manage_posts,instagram_basic,instagram_content_publish';
  res.redirect(`https://www.facebook.com/v20.0/dialog/oauth?client_id=${encodeURIComponent(appId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}`);
});

app.get('/auth/facebook/callback', async (req, res) => {
  try {
    const code = String(req.query.code || '');
    if (!code) return res.status(400).send('Missing OAuth code');
    const redirectUri = `${req.protocol}://${req.get('host')}/auth/facebook/callback`;
    const tokRes = await fetchTimeout(
      `https://graph.facebook.com/v20.0/oauth/access_token?client_id=${encodeURIComponent(process.env.META_APP_ID)}&redirect_uri=${encodeURIComponent(redirectUri)}&client_secret=${encodeURIComponent(process.env.META_APP_SECRET)}&code=${encodeURIComponent(code)}`
    );
    const tokData = await tokRes.json();
    if (!tokData.access_token) return res.status(400).send('Token exchange failed: ' + (tokData.error?.message || 'Unknown'));

    const pagesRes = await fetchTimeout(`https://graph.facebook.com/v20.0/me/accounts?fields=id,name,access_token,instagram_business_account&access_token=${encodeURIComponent(tokData.access_token)}`);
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
    res.send(`<html><body style="background:#050505;color:#fff3c4;font-family:sans-serif;text-align:center;padding:3rem;"><h2>Connected ${pages.length} Facebook/Instagram Account(s)!</h2><p>You can close this tab and return to JBAI Astra.</p><a href="/" style="color:#d4af37;">Back to JBAI Astra</a></body></html>`);
  } catch (err) {
    res.status(500).send('OAuth callback error');
  }
});

// 3. Connected Social Accounts Status + Scheduled Posts List
app.get('/api/social-status', async (req, res) => {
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
    res.status(500).json({ error: err.message || 'Auto-schedule failed' });
  }
});

// 5. Cron Job: Auto-Publish Due Posts Every Minute
cron.schedule('* * * * *', async () => {
  if (!supabase) return;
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
            await fetchTimeout(`https://graph.facebook.com/v20.0/${tok.account_id}/photos`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: post.image_url, message: post.caption, access_token: tok.access_token })
            });
          } else if (plat === 'instagram') {
            const cRes = await fetchTimeout(`https://graph.facebook.com/v20.0/${tok.account_id}/media`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ image_url: post.image_url, caption: post.caption, access_token: tok.access_token })
            });
            const cData = await cRes.json();
            if (cData.id) {
              await fetchTimeout(`https://graph.facebook.com/v20.0/${tok.account_id}/media_publish`, {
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
  } catch (e) {}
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

    const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/index.html`;
    const headers = { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'JBAI-Astra-Updater' };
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

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`JBAI Astra + BrandLive Auto-Post running on port ${port}`));