/**
 * JBAI Astra — Dual Human Voice TTS Route (/api/tts) for server.js
 * Supports BOTH:
 *   1) Gemini Neural Human Voices (uses existing GEMINI_API_KEY — NO extra key!)
 *   2) Free Neural Hindi Edge TTS fallback (optional: npm install msedge-tts)
 *
 * Security: Uses JBAI verifyOwner + verifyGuard pattern, 22s AbortController timeout,
 *           1000-char input cap, and zero API keys exposed to frontend.
 *
 * USAGE in server.js:
 *   const { registerTtsRoute } = require('./server-tts-route');
 *   registerTtsRoute(app, { verifyOwner, verifyGuard });
 */

const VOICE_MAP = {
  // Gemini prebuilt voices (distinct Male & Female human tones)
  ashu:   { gender: 'male',   gemini: 'Charon', edge: 'hi-IN-MadhurNeural', pitch: '+0Hz' },
  arjun:  { gender: 'male',   gemini: 'Puck',   edge: 'hi-IN-MadhurNeural', pitch: '+4Hz' },
  vikram: { gender: 'male',   gemini: 'Orus',   edge: 'hi-IN-MadhurNeural', pitch: '-6Hz' },
  kabir:  { gender: 'male',   gemini: 'Fenrir', edge: 'hi-IN-MadhurNeural', pitch: '-2Hz' },
  neha:   { gender: 'female', gemini: 'Kore',   edge: 'hi-IN-SwaraNeural',  pitch: '+2Hz' },
  priya:  { gender: 'female', gemini: 'Aoede',  edge: 'hi-IN-SwaraNeural',  pitch: '+8Hz' },
  meera:  { gender: 'female', gemini: 'Leda',   edge: 'hi-IN-SwaraNeural',  pitch: '-2Hz' }
};

function pcmToWavBuffer(pcmBuf, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([header, pcmBuf]);
}

async function synthesizeGeminiTts(text, voiceName) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { errorReason: 'missing_gemini_key' };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 22000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: String(text || '').trim() }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName }
            }
          }
        }
      })
    });
    if (!res.ok) return { errorReason: `gemini_http_${res.status}` };
    const data = await res.json();
    const part = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!part?.data) return { errorReason: 'gemini_empty_audio' };
    const raw = Buffer.from(part.data, 'base64');
    // Gemini returns raw 24kHz 16-bit PCM unless mimeType already says wav/mp3
    if (String(part.mimeType || '').includes('wav') || String(part.mimeType || '').includes('mpeg')) {
      return { buffer: raw, mime: part.mimeType, provider: 'gemini-tts' };
    }
    return { buffer: pcmToWavBuffer(raw, 24000, 1, 16), mime: 'audio/wav', provider: 'gemini-tts' };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function synthesizeEdgeTts(text, edgeVoice) {
  // Optional zero-cost neural Hindi fallback: npm install msedge-tts
  let MsEdgeTTS, OUTPUT_FORMAT;
  try {
    ({ MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts'));
  } catch {
    return null;
  }
  try {
    const tts = new MsEdgeTTS();
    await tts.setMetadata(edgeVoice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);
    const chunks = [];
    for await (const chunk of audioStream) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    return buf.length ? { buffer: buf, mime: 'audio/mpeg', provider: 'edge-neural' } : null;
  } catch {
    return null;
  }
}

function registerTtsRoute(app, { verifyOwner, verifyGuard } = {}) {
  const guards = [];
  if (typeof verifyOwner === 'function') guards.push(verifyOwner);
  if (typeof verifyGuard === 'function') guards.push(verifyGuard);

  app.post('/api/tts', ...guards, async (req, res) => {
    try {
      const rawText = String(req.body?.text || '').trim();
      const memberId = String(req.body?.memberId || 'ashu').toLowerCase();
      const preferred = String(req.body?.provider || 'auto').toLowerCase(); // 'auto' | 'gemini' | 'edge'

      if (!rawText) return res.status(400).json({ error: 'text is required' });
      const text = rawText.slice(0, 900); // Hard cap for safety & fast playback
      const profile = VOICE_MAP[memberId] || VOICE_MAP.ashu;

      let result = null;
      let reason = null;
      if (preferred === 'gemini') {
        const g = await synthesizeGeminiTts(text, profile.gemini);
        if (g && g.buffer) result = g;
        else reason = (g && g.errorReason) || 'gemini_failed';
      } else if (preferred === 'edge') {
        result = await synthesizeEdgeTts(text, profile.edge);
        if (!result) reason = 'edge_unavailable';
      } else {
        // AUTO: Try Gemini Human TTS first -> Free Edge Neural Hindi fallback
        const g = await synthesizeGeminiTts(text, profile.gemini);
        if (g && g.buffer) {
          result = g;
        } else {
          reason = (g && g.errorReason) || 'gemini_failed';
          result = await synthesizeEdgeTts(text, profile.edge);
        }
      }

      res.set('Cache-Control', 'no-store');
      if (!result) {
        return res.json({ fallback: true, provider: 'browser', reason: reason || 'no_tts_provider', memberId, gender: profile.gender });
      }

      return res.json({
        fallback: false,
        provider: result.provider,
        memberId,
        gender: profile.gender,
        mime: result.mime,
        audioBase64: result.buffer.toString('base64')
      });
    } catch (err) {
      return res.status(500).json({ error: 'TTS generation failed', fallback: true });
    }
  });
}

module.exports = { registerTtsRoute, VOICE_MAP };
