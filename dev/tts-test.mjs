// Checks which Gemini text-to-speech models your free-tier key can use, and how fast they are.
// Key: GEMINI_API_KEY or %USERPROFILE%\.gemini-key (never printed).   node dev/tts-test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const key = process.env.GEMINI_API_KEY?.trim() ||
  fs.readFileSync(path.join(os.homedir(), '.gemini-key'), 'utf8').replace(/^﻿/, '').trim();
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

const list = await (await fetch(`${BASE}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } })).json();
const tts = (list.models || []).filter((m) => /tts|speech|audio/i.test(m.name));
console.log('Speech-related models:', tts.map((m) => `${m.name.replace('models/', '')} [${m.supportedGenerationMethods.join(',')}]`).join('\n  ') || 'none');

const text = 'Poincaré argued that long mechanical calculations are unsatisfying, because they give no new power to solve related problems. What matters is an economy of thought.';
for (const m of tts.filter((m) => m.supportedGenerationMethods.includes('generateContent'))) {
  const id = m.name.replace('models/', '');
  const t = Date.now();
  const res = await fetch(`${BASE}/models/${id}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ parts: [{ text: `Read this clearly: ${text}` }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
      },
    }),
  });
  const body = await res.json();
  const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  if (part) {
    const bytes = Buffer.from(part.inlineData.data, 'base64').length;
    console.log(`✓ ${id}: ${((Date.now() - t) / 1000).toFixed(1)}s, ${part.inlineData.mimeType}, ${bytes} bytes` +
      ` (≈${(bytes / 48000).toFixed(1)}s of audio), usage ${JSON.stringify(body.usageMetadata || {})}`);
  } else {
    console.log(`✗ ${id}: HTTP ${res.status} ${(body.error?.message || JSON.stringify(body)).slice(0, 300)}`);
  }
}
