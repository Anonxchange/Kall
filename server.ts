import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const firebaseConfigPath = path.resolve(__dirname, 'firebase-applet-config.json');
const firebaseConfig = fs.existsSync(firebaseConfigPath)
  ? (JSON.parse(fs.readFileSync(firebaseConfigPath, 'utf8')) as { apiKey?: string; projectId?: string })
  : {};

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

interface VerifiedUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

interface AuthedRequest extends Request {
  user?: VerifiedUser;
}

interface CachedToken {
  user: VerifiedUser;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

interface AudioClip {
  buffer: Buffer;
  mimeType: string;
  createdAt: number;
}

const clipStore = new Map<string, AudioClip>();
const CLIP_TTL_MS = 15 * 60 * 1000;

function pruneClips() {
  const now = Date.now();
  for (const [id, clip] of clipStore.entries()) {
    if (now - clip.createdAt > CLIP_TTL_MS) {
      clipStore.delete(id);
    }
  }
}

function storeClip(buffer: Buffer, mimeType: string): string {
  pruneClips();
  const clipId = crypto.randomBytes(12).toString('hex');
  clipStore.set(clipId, { buffer, mimeType, createdAt: Date.now() });
  return clipId;
}

interface InboundSmsEvent {
  id: string;
  fromPhone: string;
  toPhone: string;
  body: string;
  provider: string;
  providerMessageId: string;
  receivedAt: string;
}

interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  provider: 'telnyx' | 'twilio' | 'local-preview';
  receivedAt: string;
}

interface CallStatusEvent {
  providerCallId: string;
  status: 'ringing' | 'active' | 'completed' | 'failed';
  rawStatus?: string;
  provider?: string;
}

interface LiveCallRecord {
  status: 'ringing' | 'active' | 'completed' | 'failed';
  provider: 'telnyx' | 'twilio' | 'local-preview';
  direction: 'inbound' | 'outbound';
  fromPhone: string;
  toPhone: string;
  pendingClipIds: string[];
  pendingOpeningAudioUrl?: string;
  declined?: boolean;
  updatedAt: number;
}

const liveCallStore = new Map<string, LiveCallRecord>();

function pruneLiveCalls() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, rec] of liveCallStore.entries()) {
    if (rec.updatedAt < cutoff) liveCallStore.delete(id);
  }
}

const sseClients = new Set<Response>();

function broadcastInboundSms(event: InboundSmsEvent) {
  const payload = `event: sms\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function broadcastIncomingCall(event: IncomingCallEvent) {
  const payload = `event: incoming_call\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function broadcastCallStatus(event: CallStatusEvent) {
  const payload = `event: call_status\ndata: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

async function verifyFirebaseToken(idToken: string): Promise<VerifiedUser | null> {
  if (!idToken || !firebaseConfig.apiKey) return null;
  const cacheKey = crypto.createHash('sha256').update(idToken).digest('hex');
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  try {
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(firebaseConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      },
    );
    if (!resp.ok) return null;
    const data = (await resp.json()) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    };
    const u = data.users?.[0];
    if (!u?.localId || !u?.email) return null;
    const verified: VerifiedUser = {
      uid: u.localId,
      email: u.email,
      emailVerified: Boolean(u.emailVerified),
    };
    tokenCache.set(cacheKey, { user: verified, expiresAt: Date.now() + 60_000 });
    return verified;
  } catch {
    return null;
  }
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const user = await verifyFirebaseToken(token);
  if (!user || !user.emailVerified) {
    res.status(401).json({ error: 'Valid verified Firebase session required.' });
    return;
  }
  req.user = user;
  next();
}

function getProviderStatus(baseUrlOverride?: string) {
  const hasTelnyx = Boolean(
    process.env.TELNYX_API_KEY && process.env.TELNYX_FROM_NUMBER && process.env.TELNYX_CONNECTION_ID,
  );
  const hasTwilio = Boolean(
    process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER,
  );
  const preferredTelephony = (process.env.TELEPHONY_PROVIDER || '').toLowerCase();
  const activeTelephonyProvider =
    preferredTelephony === 'twilio' && hasTwilio
      ? 'twilio'
      : hasTelnyx
        ? 'telnyx'
        : hasTwilio
          ? 'twilio'
          : null;

  const hasFish = Boolean(process.env.FISH_AUDIO_API_KEY);
  const hasCartesia = Boolean(process.env.CARTESIA_API_KEY);
  const hasEleven = Boolean(process.env.ELEVENLABS_API_KEY);
  const hasSelfHosted = Boolean(process.env.SELF_HOSTED_TTS_URL);
  const preferredVoice = (process.env.VOICE_CLONE_PROVIDER || '').toLowerCase();

  let activeVoiceProvider: string = 'gemini-voice-design';
  if (preferredVoice === 'fish-audio' && hasFish) activeVoiceProvider = 'fish-audio';
  else if (preferredVoice === 'cartesia' && hasCartesia) activeVoiceProvider = 'cartesia';
  else if (preferredVoice === 'elevenlabs' && hasEleven) activeVoiceProvider = 'elevenlabs';
  else if (preferredVoice === 'self-hosted' && hasSelfHosted) activeVoiceProvider = 'self-hosted';
  else if (hasFish) activeVoiceProvider = 'fish-audio';
  else if (hasCartesia) activeVoiceProvider = 'cartesia';
  else if (hasSelfHosted) activeVoiceProvider = 'self-hosted';
  else if (hasEleven) activeVoiceProvider = 'elevenlabs';

  const publicBase = (
    baseUrlOverride ||
    process.env.PUBLIC_BASE_URL ||
    (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL' ? process.env.APP_URL : '')
  )
    .trim()
    .replace(/\/+$/, '');

  return {
    telephonyConfigured: Boolean(activeTelephonyProvider),
    activeTelephonyProvider,
    fromNumber:
      activeTelephonyProvider === 'telnyx'
        ? process.env.TELNYX_FROM_NUMBER || ''
        : activeTelephonyProvider === 'twilio'
          ? process.env.TWILIO_FROM_NUMBER || ''
          : '',
    voiceCloneConfigured: hasFish || hasCartesia || hasEleven || hasSelfHosted,
    activeVoiceProvider,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    webhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/sms` : '/api/webhooks/telnyx/sms',
    webhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/sms` : '/api/webhooks/twilio/sms',
    callWebhookUrlTelnyx: publicBase ? `${publicBase}/api/webhooks/telnyx/call` : '/api/webhooks/telnyx/call',
    callWebhookUrlTwilio: publicBase ? `${publicBase}/api/webhooks/twilio/call` : '/api/webhooks/twilio/call',
  };
}

let cachedReachability: { url: string; reachable: boolean; message: string; expiresAt: number } | null = null;

async function probePublicWebhookUrl(baseUrl: string): Promise<{ reachable: boolean; message: string }> {
  if (!baseUrl || baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.')) {
    return {
      reachable: false,
      message:
        'Localhost URLs cannot be reached by phone carriers. Set PUBLIC_BASE_URL to a public HTTPS URL or tunnel, or use Browser Preview.',
    };
  }
  if (cachedReachability && cachedReachability.url === baseUrl && cachedReachability.expiresAt > Date.now()) {
    return { reachable: cachedReachability.reachable, message: cachedReachability.message };
  }
  try {
    const resp = await fetch(`${baseUrl}/api/health`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(2500),
    });
    const loc = resp.headers.get('location') || '';
    let result: { reachable: boolean; message: string };
    if (resp.status === 200) {
      result = { reachable: true, message: '' };
    } else if (loc.includes('__cookie_check') || baseUrl.includes('ais-dev-')) {
      result = {
        reachable: false,
        message:
          'This private AI Studio dev URL redirects phone carriers to a login page (__cookie_check.html), so Twilio/Telnyx cannot reach your server or play your cloned voice. Click "Browser Preview" to test here, or Publish/Share the app (or set PUBLIC_BASE_URL) for real phone calls.',
      };
    } else {
      result = {
        reachable: false,
        message: `Phone carriers could not reach ${baseUrl} (HTTP ${resp.status}). Check your published URL or PUBLIC_BASE_URL tunnel.`,
      };
    }
    cachedReachability = { url: baseUrl, ...result, expiresAt: Date.now() + 60_000 };
    return result;
  } catch (err) {
    const result = {
      reachable: false,
      message: `Could not reach public server URL (${baseUrl}): ${err instanceof Error ? err.message : 'network error'}.`,
    };
    cachedReachability = { url: baseUrl, ...result, expiresAt: Date.now() + 20_000 };
    return result;
  }
}

function normalizePhone(raw: string): string {
  return raw.replace(/[^\d+]/g, '');
}

function isValidPhone(phone: string): boolean {
  return /^\+?\d{6,16}$/.test(phone);
}

function getBaseUrl(req: Request): string {
  if (process.env.PUBLIC_BASE_URL && process.env.PUBLIC_BASE_URL.trim()) {
    return process.env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '');
  }
  const rawProto = ((req.headers['x-forwarded-proto'] as string) || req.protocol || 'https')
    .split(',')[0]
    .trim();
  const rawHost = ((req.headers['x-forwarded-host'] as string) || req.headers.host || '')
    .split(',')[0]
    .trim();
  const isPublicCustomHost =
    Boolean(rawHost) &&
    !rawHost.startsWith('localhost') &&
    !rawHost.startsWith('127.') &&
    !rawHost.startsWith('ais-dev-') &&
    !rawHost.startsWith('ais-pre-');
  if (isPublicCustomHost) {
    return `${rawProto || 'https'}://${rawHost}`.replace(/\/+$/, '');
  }
  if (process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL') {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  return `${rawProto || 'https'}://${rawHost || 'localhost:3000'}`.replace(/\/+$/, '');
}

async function synthesizeVoiceClip(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}): Promise<{ buffer: Buffer; mimeType: string; provider: string; estimatedCostCents: number }> {
  const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = params;
  const charCount = text.length;

  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        reference_id: voiceId,
        format: 'mp3',
        latency: 'balanced',
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Fish Audio TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/mpeg',
      provider: 'fish-audio',
      estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)),
    };
  }

  if (voiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY && voiceId) {
    const resp = await fetch('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: {
        'X-API-Key': process.env.CARTESIA_API_KEY,
        'Cartesia-Version': '2024-11-13',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model_id: 'sonic-2',
        transcript: text,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Cartesia TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST',
      headers: {
        'xi-api-key': process.env.ELEVENLABS_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: 'eleven_flash_v2_5',
      }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`ElevenLabs TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/mpeg',
      provider: 'elevenlabs',
      estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL) {
    const targetUrl = new URL('/tts', process.env.SELF_HOSTED_TTS_URL).toString();
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice_id: voiceId || 'owner' }),
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`Self-hosted TTS failed (${resp.status}): ${errText}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return {
      buffer: buf,
      mimeType: 'audio/wav',
      provider: 'self-hosted',
      estimatedCostCents: 0,
    };
  }

  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is missing in Settings > Secrets.');
  }

  const chosenVoice =
    baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(baseVoiceName)
      ? baseVoiceName
      : 'Charon';

  const ttsModels = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;
  let ttsResp: Awaited<ReturnType<typeof ttsAi.models.generateContent>> | null = null;
  let lastTtsErr: unknown = null;

  for (const modelName of ttsModels) {
    try {
      ttsResp = await withGeminiRetry(() =>
        ttsAi.models.generateContent({
          model: modelName,
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text,
                  speechMetadata: {
                    style: stylePrompt || 'Warm, clear, conversational business owner tone',
                  },
                } as { text: string },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: chosenVoice },
              },
            },
          },
        }),
      );
      if (ttsResp.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data) {
        break;
      }
    } catch (err) {
      lastTtsErr = err;
      if (!isTransientGeminiError(err)) {
        throw err;
      }
    }
  }

  const base64Audio = ttsResp?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    if (lastTtsErr) throw lastTtsErr;
    throw new Error('Gemini TTS did not return an audio payload.');
  }
  const rawBuf = Buffer.from(base64Audio, 'base64');
  const wavBuffer = ensurePlayableWavBuffer(rawBuf);
  return {
    buffer: wavBuffer,
    mimeType: 'audio/wav',
    provider: 'gemini-voice-design',
    estimatedCostCents: Number(((charCount / 1000) * 0.5).toFixed(3)),
  };
}

function isTransientGeminiError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|temporarily/i.test(msg);
}

function formatFriendlyError(err: unknown, fallback: string): { status: number; message: string } {
  if (isTransientGeminiError(err)) {
    return {
      status: 503,
      message: 'Voice AI is experiencing a brief traffic spike. Please try again in a few seconds.',
    };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : fallback,
  };
}

async function withGeminiRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientGeminiError(err) || attempt === retries) {
        throw err;
      }
      const delayMs = 450 * (attempt + 1) + Math.floor(Math.random() * 250);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

async function transcribeAudioWithFallback(safeMime: string, audioBase64: string): Promise<string> {
  const prompt =
    'Transcribe the exact spoken words cleanly with natural punctuation. Return only the spoken words, nothing else.';
  let lastErr: unknown;

  for (const modelName of ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const) {
    try {
      const resp = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: modelName,
          contents: {
            parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
          },
        }),
      );
      return (resp.text || '').trim().slice(0, 1500);
    } catch (err) {
      lastErr = err;
      if (!isTransientGeminiError(err)) throw err;
    }
  }

  try {
    const resp = await withGeminiRetry(() =>
      ttsAi.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [{ inlineData: { mimeType: safeMime, data: audioBase64 } }, { text: prompt }],
        },
      }),
    );
    return (resp.text || '').trim().slice(0, 1500);
  } catch (err) {
    throw lastErr || err;
  }
}

function ensurePlayableWavBuffer(buf: Buffer): Buffer {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    return buf;
  }
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

function buildAudioUrl(baseUrl: string, clipId: string, mimeType: string): string {
  const ext = mimeType === 'audio/mpeg' ? '.mp3' : '.wav';
  return `${baseUrl}/api/audio/${clipId}${ext}`;
}

async function pushAudioToLiveCall(params: {
  providerCallId: string;
  clipId: string;
  audioUrl: string;
  baseUrl: string;
}): Promise<void> {
  const { providerCallId, clipId, audioUrl, baseUrl } = params;
  if (!providerCallId || providerCallId === 'local') return;

  const liveRec = liveCallStore.get(providerCallId);
  const hasTwilioCreds = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);
  const isTwilio = liveRec?.provider === 'twilio' || (providerCallId.startsWith('CA') && hasTwilioCreds);

  if (isTwilio && hasTwilioCreds) {
    if (liveRec) {
      liveRec.status = 'active';
      liveRec.updatedAt = Date.now();
    } else {
      pruneLiveCalls();
      liveCallStore.set(providerCallId, {
        status: 'active',
        provider: 'twilio',
        direction: 'outbound',
        fromPhone: process.env.TWILIO_FROM_NUMBER || '',
        toPhone: '',
        pendingClipIds: [],
        updatedAt: Date.now(),
      });
    }
    const sid = process.env.TWILIO_ACCOUNT_SID!;
    const authToken = process.env.TWILIO_AUTH_TOKEN!;
    const twilioResp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          Url: `${baseUrl}/api/twilio/twiml/${clipId}`,
          Method: 'POST',
        }),
      },
    );
    if (!twilioResp.ok) {
      const errText = await twilioResp.text();
      throw new Error(`Twilio live playback failed (${twilioResp.status}): ${errText}`);
    }
    return;
  }

  if ((liveRec?.provider === 'telnyx' || !providerCallId.startsWith('CA')) && process.env.TELNYX_API_KEY) {
    const playResp = await fetch(
      `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ audio_url: audioUrl, stop: 'current' }),
      },
    );
    if (!playResp.ok) {
      const errText = await playResp.text();
      throw new Error(`Telnyx live playback failed: ${errText}`);
    }
  }
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '14mb' }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/config/status', requireAuth, async (req, res) => {
    const baseUrl = getBaseUrl(req);
    const status = getProviderStatus(baseUrl);
    const probe = await probePublicWebhookUrl(baseUrl);
    res.json({
      ...status,
      publicWebhookReachable: probe.reachable,
      publicWebhookMessage: probe.message,
    });
  });

  app.get('/api/audio/:clipId', (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).json({ error: 'Invalid clip identifier.' });
      return;
    }
    const clip = clipStore.get(cleanId);
    if (!clip) {
      res.status(404).json({ error: 'Audio clip expired or not found.' });
      return;
    }
    res.setHeader('Content-Type', clip.mimeType);
    res.setHeader('Content-Length', String(clip.buffer.length));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');
    res.send(clip.buffer);
  });

  app.all('/api/twilio/twiml/:clipId', (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    const callSid = String((req.body as Record<string, string>)?.CallSid || req.query.CallSid || '');
    const baseUrl = getBaseUrl(req);
    if (callSid) {
      const existing = liveCallStore.get(callSid);
      if (existing) {
        if (existing.status === 'ringing') existing.status = 'active';
        existing.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        liveCallStore.set(callSid, {
          status: 'active',
          provider: 'twilio',
          direction: 'outbound',
          fromPhone: process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          updatedAt: Date.now(),
        });
      }
    }
    const loopRedirect = callSid
      ? `<Redirect method="POST">${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}</Redirect>`
      : '<Pause length="30"/>';

    if (cleanId === 'live') {
      res
        .status(200)
        .type('text/xml')
        .send(`<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="2"/>${loopRedirect}</Response>`);
      return;
    }
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).type('text/xml').send('<Response><Say>Invalid audio reference.</Say></Response>');
      return;
    }
    const clip = clipStore.get(cleanId);
    const audioUrl = buildAudioUrl(baseUrl, cleanId, clip?.mimeType || 'audio/wav');
    res
      .status(200)
      .type('text/xml')
      .send(`<?xml version="1.0" encoding="UTF-8"?><Response><Play>${audioUrl}</Play>${loopRedirect}</Response>`);
  });

  app.all('/api/twilio/call-loop/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
      return;
    }
    const nextClip = rec?.pendingClipIds.shift();
    if (nextClip) {
      const clip = clipStore.get(nextClip);
      const audioUrl = buildAudioUrl(baseUrl, nextClip, clip?.mimeType || 'audio/wav');
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Play>${audioUrl}</Play><Redirect method="POST">${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}</Redirect></Response>`,
        );
      return;
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="3"/><Redirect method="POST">${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}</Redirect></Response>`,
      );
  });

  app.all('/api/twilio/inbound-wait/:callSid', (req, res) => {
    const callSid = req.params.callSid;
    const rec = liveCallStore.get(callSid);
    const rawCallStatus = String(
      (req.body as Record<string, string>)?.CallStatus || req.query.CallStatus || '',
    ).toLowerCase();
    const isTerminalCarrierStatus = ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(rawCallStatus);
    const baseUrl = getBaseUrl(req);
    if (rec?.declined || rec?.status === 'completed' || rec?.status === 'failed' || isTerminalCarrierStatus) {
      res
        .status(200)
        .type('text/xml')
        .send('<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/><Hangup/></Response>');
      return;
    }
    if (rec?.status === 'active') {
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}</Redirect></Response>`,
        );
      return;
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="2"/><Redirect method="POST">${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(callSid)}</Redirect></Response>`,
      );
  });

  app.post('/api/voice/clone', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const { audioBase64, mimeType, voiceName } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        voiceName?: string;
      };
      if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 12_000_000) {
        res.status(400).json({ error: 'Please provide a valid audio sample under 9 MB.' });
        return;
      }
      const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
      const safeMime =
        /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
      const safeName = typeof voiceName === 'string' && voiceName.trim() ? voiceName.trim().slice(0, 80) : 'Owner Voice';

      let transcript = '';
      let stylePrompt = 'Warm, natural, grounded business founder voice with measured pacing';
      let baseVoiceName: 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr' = 'Charon';

      if (process.env.GEMINI_API_KEY) {
        try {
          const transcribeResp = await ttsAi.models.generateContent({
            model: 'gemini-3.5-transcribe',
            contents: {
              parts: [
                { inlineData: { mimeType: safeMime, data: audioBase64 } },
                { text: 'Transcribe this voice sample word for word.' },
              ],
            },
          });
          transcript = (transcribeResp.text || '').trim().slice(0, 1800);
        } catch (err) {
          console.warn('v1beta transcribe skipped, falling back to gemini-4-hydrogen:', err instanceof Error ? err.message : err);
        }

        try {
          const analysisResp = await withGeminiRetry(() =>
            ai.models.generateContent({
              model: 'gemini-4-hydrogen',
              contents: {
                parts: [
                  { inlineData: { mimeType: safeMime, data: audioBase64 } },
                  {
                    text: 'Listen to this audio sample. Transcribe what is said word for word, analyze the speaker vocal timbre, cadence, pitch range, and energy, recommend the closest base voice from Puck, Charon, Kore, Fenrir, Zephyr, and write a concise TTS speaking style instruction.',
                  },
                ],
              },
              config: {
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    transcript: { type: Type.STRING },
                    stylePrompt: { type: Type.STRING },
                    baseVoiceName: { type: Type.STRING },
                  },
                  required: ['stylePrompt', 'baseVoiceName'],
                },
              },
            }),
          );
          const parsed = JSON.parse((analysisResp.text || '{}').trim()) as {
            transcript?: string;
            stylePrompt?: string;
            baseVoiceName?: string;
          };
          if (!transcript && parsed.transcript) transcript = parsed.transcript.trim().slice(0, 1800);
          if (parsed.stylePrompt) stylePrompt = parsed.stylePrompt.slice(0, 900);
          if (parsed.baseVoiceName && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Zephyr'].includes(parsed.baseVoiceName)) {
            baseVoiceName = parsed.baseVoiceName as typeof baseVoiceName;
          }
        } catch (err) {
          console.warn('Gemini voice sample analysis fallback:', err);
        }
      }

      const audioBuffer = Buffer.from(audioBase64, 'base64');
      const status = getProviderStatus();
      let voiceProvider = 'gemini-voice-design';
      let voiceId = `gemini-${crypto.randomBytes(4).toString('hex')}`;

      if (status.activeVoiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY) {
        const form = new FormData();
        form.append('title', safeName);
        form.append('type', 'tts');
        form.append('train_mode', 'fast');
        form.append('visibility', 'private');
        form.append('voices', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');
        if (transcript) form.append('texts', transcript);

        const cloneResp = await fetch('https://api.fish.audio/model', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}` },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Fish Audio cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { _id?: string; id?: string };
        voiceId = cloneJson._id || cloneJson.id || voiceId;
        voiceProvider = 'fish-audio';
      } else if (status.activeVoiceProvider === 'cartesia' && process.env.CARTESIA_API_KEY) {
        const form = new FormData();
        form.append('name', safeName);
        form.append('language', 'en');
        form.append('mode', 'similarity');
        form.append('clip', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');

        const cloneResp = await fetch('https://api.cartesia.ai/voices/clone', {
          method: 'POST',
          headers: {
            'X-API-Key': process.env.CARTESIA_API_KEY,
            'Cartesia-Version': '2024-11-13',
          },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Cartesia cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { id?: string };
        voiceId = cloneJson.id || voiceId;
        voiceProvider = 'cartesia';
      } else if (status.activeVoiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY) {
        const form = new FormData();
        form.append('name', safeName);
        form.append('files', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');

        const cloneResp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
          method: 'POST',
          headers: { 'xi-api-key': process.env.ELEVENLABS_API_KEY },
          body: form,
        });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `ElevenLabs cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { voice_id?: string };
        voiceId = cloneJson.voice_id || voiceId;
        voiceProvider = 'elevenlabs';
      } else if (status.activeVoiceProvider === 'self-hosted' && process.env.SELF_HOSTED_TTS_URL) {
        const targetUrl = new URL('/clone', process.env.SELF_HOSTED_TTS_URL).toString();
        const form = new FormData();
        form.append('name', safeName);
        form.append('audio', new Blob([audioBuffer], { type: safeMime }), 'sample.webm');
        const cloneResp = await fetch(targetUrl, { method: 'POST', body: form });
        if (!cloneResp.ok) {
          const errMsg = await cloneResp.text();
          res.status(422).json({ error: `Self-hosted TTS cloning error: ${errMsg}` });
          return;
        }
        const cloneJson = (await cloneResp.json()) as { voice_id?: string };
        voiceId = cloneJson.voice_id || voiceId;
        voiceProvider = 'self-hosted';
      }

      res.json({
        voiceProvider,
        voiceId,
        voiceName: safeName,
        stylePrompt,
        baseVoiceName,
        transcript,
      });
    } catch (err) {
      console.error('Clone route error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'Voice cloning failed.' });
    }
  });

  app.post('/api/voice/synthesize', requireAuth, async (req, res) => {
    try {
      const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
        text?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
        res.status(400).json({ error: 'Text to speak must be 1 to 2000 characters.' });
        return;
      }

      const clip = await synthesizeVoiceClip({
        text: text.trim(),
        voiceProvider: voiceProvider || getProviderStatus().activeVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType);

      res.json({
        clipId,
        audioBase64: clip.buffer.toString('base64'),
        mimeType: clip.mimeType,
        provider: clip.provider,
        estimatedCostCents: clip.estimatedCostCents,
      });
    } catch (err) {
      console.error('Synthesize error:', err);
      const formatted = formatFriendlyError(err, 'Speech synthesis failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/calls/outbound', requireAuth, async (req, res) => {
    try {
      const {
        toPhone,
        scriptText,
        audioBase64,
        mimeType,
        voiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
        previewOnly,
      } = req.body as {
        toPhone?: string;
        scriptText?: string;
        audioBase64?: string;
        mimeType?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
        previewOnly?: boolean;
      };

      const cleanedPhone = normalizePhone(toPhone || '');
      if (!previewOnly && !isValidPhone(cleanedPhone)) {
        res.status(400).json({ error: 'Enter a valid E.164 phone number (e.g., +15551234567).' });
        return;
      }

      let spokenText = typeof scriptText === 'string' ? scriptText.trim().slice(0, 2000) : '';
      if (!spokenText && audioBase64 && typeof audioBase64 === 'string' && audioBase64.length <= 8_000_000) {
        if (!process.env.GEMINI_API_KEY) {
          res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
          return;
        }
        const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
        const safeMime =
          /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';
        spokenText = await transcribeAudioWithFallback(safeMime, audioBase64);
        if (!spokenText) {
          res.status(400).json({ error: 'No clear speech detected in your opening voice clip.' });
          return;
        }
      }

      const status = getProviderStatus();
      const baseUrl = getBaseUrl(req);
      let clip: { buffer: Buffer; mimeType: string; provider: string; estimatedCostCents: number } | null = null;
      let clipId = '';
      let audioUrl = '';

      if (spokenText) {
        clip = await synthesizeVoiceClip({
          text: spokenText,
          voiceProvider: voiceProvider || status.activeVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        clipId = storeClip(clip.buffer, clip.mimeType);
        audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType);
      }

      const voiceCostCents = clip?.estimatedCostCents ?? 0;
      const activeVoiceName = clip?.provider || voiceProvider || status.activeVoiceProvider;

      if (!previewOnly && status.telephonyConfigured) {
        const reachability = await probePublicWebhookUrl(baseUrl);
        if (!reachability.reachable) {
          res.status(422).json({ error: reachability.message });
          return;
        }
      }

      if (!previewOnly && status.activeTelephonyProvider === 'telnyx' && process.env.TELNYX_API_KEY) {
        const telnyxPayload: Record<string, unknown> = {
          connection_id: process.env.TELNYX_CONNECTION_ID,
          to: cleanedPhone,
          from: process.env.TELNYX_FROM_NUMBER,
          webhook_url: `${baseUrl}/api/webhooks/telnyx/call`,
        };
        const callResp = await fetch('https://api.telnyx.com/v2/calls', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(telnyxPayload),
        });
        if (!callResp.ok) {
          const errText = await callResp.text();
          res.status(422).json({ error: `Telnyx outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { data?: { call_control_id?: string } };
        const providerCallId = callData.data?.call_control_id || '';
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'outbound',
            fromPhone: process.env.TELNYX_FROM_NUMBER || '',
            toPhone: cleanedPhone,
            pendingClipIds: [],
            pendingOpeningAudioUrl: audioUrl || undefined,
            updatedAt: Date.now(),
          });
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'telnyx',
          voiceProvider: activeVoiceName,
          providerCallId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: Number((0.4 + voiceCostCents).toFixed(3)),
        });
        return;
      }

      if (!previewOnly && status.activeTelephonyProvider === 'twilio' && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const twimlUrl = `${baseUrl}/api/twilio/twiml/${clipId || 'live'}`;
        const body = new URLSearchParams({
          To: cleanedPhone,
          From: process.env.TWILIO_FROM_NUMBER || '',
          Url: twimlUrl,
          StatusCallback: `${baseUrl}/api/webhooks/twilio/call-status`,
        });
        body.append('StatusCallbackEvent', 'ringing');
        body.append('StatusCallbackEvent', 'answered');
        body.append('StatusCallbackEvent', 'completed');
        const callResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        });
        if (!callResp.ok) {
          const errText = await callResp.text();
          res.status(422).json({ error: `Twilio outbound call error: ${errText}` });
          return;
        }
        const callData = (await callResp.json()) as { sid?: string; status?: string };
        const providerCallId = callData.sid || '';
        if (providerCallId) {
          pruneLiveCalls();
          liveCallStore.set(providerCallId, {
            status: 'ringing',
            provider: 'twilio',
            direction: 'outbound',
            fromPhone: process.env.TWILIO_FROM_NUMBER || '',
            toPhone: cleanedPhone,
            pendingClipIds: [],
            updatedAt: Date.now(),
          });
        }
        res.json({
          mode: 'pstn',
          telephonyProvider: 'twilio',
          voiceProvider: activeVoiceName,
          providerCallId,
          initialStatus: 'ringing',
          clipId,
          transcript: spokenText,
          audioBase64: clip ? clip.buffer.toString('base64') : '',
          mimeType: clip ? clip.mimeType : '',
          estimatedCostCents: Number((1.3 + voiceCostCents).toFixed(3)),
        });
        return;
      }

      res.json({
        mode: 'local-preview',
        telephonyProvider: 'browser-audio',
        voiceProvider: activeVoiceName,
        providerCallId: '',
        clipId,
        transcript: spokenText,
        audioBase64: clip ? clip.buffer.toString('base64') : '',
        mimeType: clip ? clip.mimeType : '',
        estimatedCostCents: voiceCostCents,
      });
    } catch (err) {
      console.error('Outbound call error:', err);
      const formatted = formatFriendlyError(err, 'Outbound call failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/calls/:providerCallId/speak', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
        text?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!text || typeof text !== 'string' || !text.trim() || text.length > 2000) {
        res.status(400).json({ error: 'Phrase text is required (1 to 2000 chars).' });
        return;
      }

      const clip = await synthesizeVoiceClip({
        text: text.trim(),
        voiceProvider: voiceProvider || getProviderStatus().activeVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType);
      const baseUrl = getBaseUrl(req);
      const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType);

      try {
        await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl });
      } catch (playErr) {
        res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
        return;
      }

      res.json({
        clipId,
        audioBase64: clip.buffer.toString('base64'),
        mimeType: clip.mimeType,
        provider: clip.provider,
        estimatedCostCents: clip.estimatedCostCents,
      });
    } catch (err) {
      console.error('Mid-call speak error:', err);
      const formatted = formatFriendlyError(err, 'Live voice speak failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.post('/api/calls/:providerCallId/speak-audio', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      const { audioBase64, mimeType, voiceProvider, voiceId, stylePrompt, baseVoiceName } = req.body as {
        audioBase64?: string;
        mimeType?: string;
        voiceProvider?: string;
        voiceId?: string;
        stylePrompt?: string;
        baseVoiceName?: string;
      };
      if (!audioBase64 || typeof audioBase64 !== 'string' || audioBase64.length > 8_000_000) {
        res.status(400).json({ error: 'Please provide a valid spoken audio clip.' });
        return;
      }
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
        return;
      }

      const baseMime = typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';
      const safeMime =
        /^audio\/(wav|mpeg|mp3|webm|ogg|mp4|x-m4a)$/.test(baseMime) ? baseMime : 'audio/webm';

      const transcript = await transcribeAudioWithFallback(safeMime, audioBase64);
      if (!transcript) {
        res.status(400).json({ error: 'No clear speech detected. Please try speaking closer to the microphone.' });
        return;
      }

      const clip = await synthesizeVoiceClip({
        text: transcript,
        voiceProvider: voiceProvider || getProviderStatus().activeVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType);
      const baseUrl = getBaseUrl(req);
      const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType);

      try {
        await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl });
      } catch (playErr) {
        res.status(422).json({ error: playErr instanceof Error ? playErr.message : 'Live call playback failed.' });
        return;
      }

      res.json({
        transcript,
        clipId,
        audioBase64: clip.buffer.toString('base64'),
        mimeType: clip.mimeType,
        provider: clip.provider,
        estimatedCostCents: clip.estimatedCostCents,
      });
    } catch (err) {
      console.error('Mid-call speak-audio error:', err);
      const formatted = formatFriendlyError(err, 'Mic-to-cloned-voice failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.get('/api/calls/:providerCallId/status', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      if (!providerCallId || providerCallId === 'local') {
        res.json({ status: 'active', provider: 'browser-audio' });
        return;
      }
      const cached = liveCallStore.get(providerCallId);
      if (cached && (cached.status === 'active' || cached.status === 'completed' || cached.status === 'failed')) {
        res.json({ status: cached.status, provider: cached.provider });
        return;
      }

      const status = getProviderStatus();
      if (
        (cached?.provider === 'twilio' || providerCallId.startsWith('CA')) &&
        process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN
      ) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const r = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            },
          },
        );
        if (r.ok) {
          const data = (await r.json()) as { status?: string };
          const raw = (data.status || '').toLowerCase();
          const mapped: LiveCallRecord['status'] =
            raw === 'in-progress'
              ? 'active'
              : raw === 'completed'
                ? 'completed'
                : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
                  ? 'failed'
                  : 'ringing';
          if (cached) {
            cached.status = mapped;
            cached.updatedAt = Date.now();
          }
          res.json({ status: mapped, rawStatus: raw, provider: 'twilio' });
          return;
        }
      }

      if ((cached?.provider === 'telnyx' || status.activeTelephonyProvider === 'telnyx') && process.env.TELNYX_API_KEY) {
        const r = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}`, {
          headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` },
        });
        if (r.ok) {
          const data = (await r.json()) as { data?: { is_alive?: boolean; state?: string } };
          const state = (data.data?.state || '').toLowerCase();
          const isAlive = data.data?.is_alive;
          const mapped: LiveCallRecord['status'] =
            isAlive === false
              ? 'completed'
              : state === 'answered' || state === 'bridged' || state === 'parked' || state === 'active'
                ? 'active'
                : cached?.status || 'ringing';
          if (cached) {
            cached.status = mapped;
            cached.updatedAt = Date.now();
            if (mapped === 'active' && cached.pendingOpeningAudioUrl) {
              const openingUrl = cached.pendingOpeningAudioUrl;
              cached.pendingOpeningAudioUrl = undefined;
              void fetch(
                `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/playback_start`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({ audio_url: openingUrl }),
                },
              ).catch(() => {});
            }
          }
          res.json({ status: mapped, rawStatus: state, provider: 'telnyx' });
          return;
        }
      }

      res.json({ status: cached?.status || 'ringing', provider: cached?.provider || 'unknown' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Status check failed.' });
    }
  });

  app.get('/api/calls/inbound/pending', requireAuth, async (_req, res) => {
    try {
      pruneLiveCalls();
      const pending: IncomingCallEvent[] = [];
      for (const [id, rec] of liveCallStore.entries()) {
        if (rec.direction === 'inbound' && rec.status === 'ringing' && !rec.declined) {
          pending.push({
            id,
            providerCallId: id,
            fromPhone: rec.fromPhone || 'Unknown caller',
            toPhone: rec.toPhone || '',
            provider: rec.provider,
            receivedAt: new Date(rec.updatedAt).toISOString(),
          });
        }
      }
      if (
        pending.length === 0 &&
        process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN
      ) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const r = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json?Status=ringing&PageSize=5`,
          {
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            },
          },
        ).catch(() => null);
        if (r?.ok) {
          const data = (await r.json()) as {
            calls?: Array<{ sid?: string; from?: string; to?: string; direction?: string }>;
          };
          for (const c of data.calls || []) {
            if (c.sid && c.direction?.includes('inbound')) {
              const existing = liveCallStore.get(c.sid);
              if (existing?.declined || existing?.status === 'active') continue;
              if (!existing) {
                liveCallStore.set(c.sid, {
                  status: 'ringing',
                  provider: 'twilio',
                  direction: 'inbound',
                  fromPhone: c.from || 'Unknown caller',
                  toPhone: c.to || '',
                  pendingClipIds: [],
                  updatedAt: Date.now(),
                });
              }
              pending.push({
                id: c.sid,
                providerCallId: c.sid,
                fromPhone: c.from || 'Unknown caller',
                toPhone: c.to || '',
                provider: 'twilio',
                receivedAt: new Date().toISOString(),
              });
            }
          }
        }
      }
      res.json({ pending });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Pending call lookup failed.' });
    }
  });

  app.post('/api/calls/inbound/:providerCallId/answer', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      const baseUrl = getBaseUrl(req);
      let rec = liveCallStore.get(providerCallId);
      if (rec) {
        rec.status = 'active';
        rec.updatedAt = Date.now();
      } else if (providerCallId.startsWith('CA')) {
        pruneLiveCalls();
        rec = {
          status: 'active',
          provider: 'twilio',
          direction: 'inbound',
          fromPhone: '',
          toPhone: process.env.TWILIO_FROM_NUMBER || '',
          pendingClipIds: [],
          updatedAt: Date.now(),
        };
        liveCallStore.set(providerCallId, rec);
      }

      if (
        (rec?.provider === 'twilio' || providerCallId.startsWith('CA')) &&
        process.env.TWILIO_ACCOUNT_SID &&
        process.env.TWILIO_AUTH_TOKEN
      ) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              Url: `${baseUrl}/api/twilio/call-loop/${encodeURIComponent(providerCallId)}`,
              Method: 'POST',
            }),
          },
        ).catch(() => {});
      } else if (rec?.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
        const ansResp = await fetch(
          `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/answer`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          },
        );
        if (!ansResp.ok) {
          const errText = await ansResp.text();
          res.status(422).json({ error: `Telnyx answer error: ${errText}` });
          return;
        }
      }
      broadcastCallStatus({
        providerCallId,
        status: 'active',
        provider: rec?.provider || 'local-preview',
      });
      res.json({ ok: true, status: 'active' });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to answer call.' });
    }
  });

  app.post('/api/calls/inbound/:providerCallId/decline', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      const rec = liveCallStore.get(providerCallId);
      if (rec) {
        rec.declined = true;
        rec.status = 'completed';
        rec.updatedAt = Date.now();
      }
      if ((rec?.provider === 'twilio' || providerCallId.startsWith('CA')) && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({ Status: 'completed' }),
          },
        ).catch(() => {});
      } else if (rec?.provider === 'telnyx' && process.env.TELNYX_API_KEY) {
        await fetch(
          `https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/reject`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ cause: 'USER_BUSY' }),
          },
        ).catch(() => {});
      }
      broadcastCallStatus({
        providerCallId,
        status: 'completed',
        provider: rec?.provider || 'local-preview',
      });
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to decline call.' });
    }
  });

  app.post('/api/calls/test-inbound', requireAuth, (req, res) => {
    const { fromPhone, toPhone } = req.body as { fromPhone?: string; toPhone?: string };
    const id = `sim_${crypto.randomBytes(6).toString('hex')}`;
    const event: IncomingCallEvent = {
      id,
      providerCallId: id,
      fromPhone: fromPhone || '+15552104821',
      toPhone: toPhone || getProviderStatus().fromNumber || 'Workspace Line',
      provider: 'local-preview',
      receivedAt: new Date().toISOString(),
    };
    pruneLiveCalls();
    liveCallStore.set(id, {
      status: 'ringing',
      provider: 'local-preview',
      direction: 'inbound',
      fromPhone: event.fromPhone,
      toPhone: event.toPhone,
      pendingClipIds: [],
      updatedAt: Date.now(),
    });
    broadcastIncomingCall(event);
    res.json({ ok: true, event });
  });

  app.post('/api/calls/:providerCallId/hangup', requireAuth, async (req, res) => {
    try {
      const providerCallId = req.params.providerCallId;
      const rec = liveCallStore.get(providerCallId);
      if (rec) {
        rec.status = 'completed';
        rec.updatedAt = Date.now();
      }
      if (providerCallId && providerCallId !== 'local') {
        if ((rec?.provider === 'twilio' || providerCallId.startsWith('CA')) && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const authToken = process.env.TWILIO_AUTH_TOKEN;
          await fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
            {
              method: 'POST',
              headers: {
                Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: new URLSearchParams({ Status: 'completed' }),
            },
          ).catch(() => {});
        } else if (process.env.TELNYX_API_KEY) {
          await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}/actions/hangup`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
              'Content-Type': 'application/json',
            },
          }).catch(() => {});
        }
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Hangup failed.' });
    }
  });

  app.post('/api/sms/send', requireAuth, async (req, res) => {
    try {
      const { toPhone, body } = req.body as { toPhone?: string; body?: string };
      const cleanedPhone = normalizePhone(toPhone || '');
      if (!isValidPhone(cleanedPhone)) {
        res.status(400).json({ error: 'Enter a valid E.164 recipient phone number.' });
        return;
      }
      if (!body || typeof body !== 'string' || !body.trim() || body.length > 1600) {
        res.status(400).json({ error: 'Message body must be 1 to 1600 characters.' });
        return;
      }

      const status = getProviderStatus();
      if (status.activeTelephonyProvider === 'telnyx' && process.env.TELNYX_API_KEY) {
        const smsResp = await fetch('https://api.telnyx.com/v2/messages', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: process.env.TELNYX_FROM_NUMBER,
            to: cleanedPhone,
            text: body.trim(),
          }),
        });
        if (!smsResp.ok) {
          const errText = await smsResp.text();
          res.status(422).json({ error: `Telnyx SMS error: ${errText}` });
          return;
        }
        const smsJson = (await smsResp.json()) as { data?: { id?: string } };
        res.json({
          mode: 'pstn',
          provider: 'telnyx',
          providerMessageId: smsJson.data?.id || '',
          status: 'sent',
          costCents: 0.4,
        });
        return;
      }

      if (status.activeTelephonyProvider === 'twilio' && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const authToken = process.env.TWILIO_AUTH_TOKEN;
        const form = new URLSearchParams({
          To: cleanedPhone,
          From: process.env.TWILIO_FROM_NUMBER || '',
          Body: body.trim(),
        });
        const smsResp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form,
        });
        if (!smsResp.ok) {
          const errText = await smsResp.text();
          res.status(422).json({ error: `Twilio SMS error: ${errText}` });
          return;
        }
        const smsJson = (await smsResp.json()) as { sid?: string };
        res.json({
          mode: 'pstn',
          provider: 'twilio',
          providerMessageId: smsJson.sid || '',
          status: 'sent',
          costCents: 0.79,
        });
        return;
      }

      res.json({
        mode: 'local-sandbox',
        provider: 'sandbox',
        providerMessageId: '',
        status: 'queued',
        costCents: 0,
      });
    } catch (err) {
      console.error('SMS send error:', err);
      res.status(500).json({ error: err instanceof Error ? err.message : 'SMS send failed.' });
    }
  });

  app.get('/api/webhooks/stream', requireAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write('event: ready\ndata: {"ok":true}\n\n');
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 25_000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  app.post('/api/webhooks/telnyx/sms', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).json({ error: 'Invalid webhook secret.' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          id?: string;
          from?: { phone_number?: string };
          to?: Array<{ phone_number?: string }>;
          text?: string;
        };
      };
    };
    const msg = payload?.data?.payload;
    if (payload?.data?.event_type === 'message.received' && msg?.from?.phone_number && msg?.text) {
      broadcastInboundSms({
        id: crypto.randomBytes(8).toString('hex'),
        fromPhone: msg.from.phone_number,
        toPhone: msg.to?.[0]?.phone_number || '',
        body: msg.text.slice(0, 1600),
        provider: 'telnyx',
        providerMessageId: msg.id || '',
        receivedAt: new Date().toISOString(),
      });
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/sms', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { From, To, Body, MessageSid } = params;
    if (From && Body) {
      broadcastInboundSms({
        id: crypto.randomBytes(8).toString('hex'),
        fromPhone: From,
        toPhone: To || '',
        body: Body.slice(0, 1600),
        provider: 'twilio',
        providerMessageId: MessageSid || '',
        receivedAt: new Date().toISOString(),
      });
    }
    res.setHeader('Content-Type', 'text/xml');
    res.send('<Response></Response>');
  });

  app.post('/api/webhooks/telnyx/call', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).json({ error: 'Invalid webhook secret.' });
      return;
    }
    const payload = req.body as {
      data?: {
        event_type?: string;
        payload?: {
          call_control_id?: string;
          direction?: string;
          from?: string;
          to?: string;
          hangup_cause?: string;
        };
      };
    };
    const eventType = payload?.data?.event_type || '';
    const call = payload?.data?.payload;
    const callId = call?.call_control_id || '';
    if (callId) {
      pruneLiveCalls();
      if ((eventType === 'call.initiated' || eventType === 'call.ringing') && call?.direction === 'incoming') {
        const existing = liveCallStore.get(callId);
        if (!existing) {
          liveCallStore.set(callId, {
            status: 'ringing',
            provider: 'telnyx',
            direction: 'inbound',
            fromPhone: call.from || 'Unknown caller',
            toPhone: call.to || '',
            pendingClipIds: [],
            updatedAt: Date.now(),
          });
          broadcastIncomingCall({
            id: callId,
            providerCallId: callId,
            fromPhone: call.from || 'Unknown caller',
            toPhone: call.to || '',
            provider: 'telnyx',
            receivedAt: new Date().toISOString(),
          });
        }
      } else if (eventType === 'call.ringing') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'ringing';
          rec.updatedAt = Date.now();
        }
        broadcastCallStatus({ providerCallId: callId, status: 'ringing', rawStatus: eventType, provider: 'telnyx' });
      } else if (eventType === 'call.answered') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'active';
          rec.updatedAt = Date.now();
          if (rec.pendingOpeningAudioUrl && process.env.TELNYX_API_KEY) {
            const openingUrl = rec.pendingOpeningAudioUrl;
            rec.pendingOpeningAudioUrl = undefined;
            void fetch(
              `https://api.telnyx.com/v2/calls/${encodeURIComponent(callId)}/actions/playback_start`,
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ audio_url: openingUrl }),
              },
            ).catch(() => {});
          }
        }
        broadcastCallStatus({ providerCallId: callId, status: 'active', rawStatus: eventType, provider: 'telnyx' });
      } else if (eventType === 'call.hangup') {
        const rec = liveCallStore.get(callId);
        if (rec) {
          rec.status = 'completed';
          rec.updatedAt = Date.now();
        }
        broadcastCallStatus({
          providerCallId: callId,
          status: 'completed',
          rawStatus: call?.hangup_cause || eventType,
          provider: 'telnyx',
        });
      }
    }
    res.status(200).json({ received: true });
  });

  app.all('/api/webhooks/twilio/call', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, From, To } = params;
    const baseUrl = getBaseUrl(req);
    if (CallSid) {
      pruneLiveCalls();
      liveCallStore.set(CallSid, {
        status: 'ringing',
        provider: 'twilio',
        direction: 'inbound',
        fromPhone: From || 'Unknown caller',
        toPhone: To || '',
        pendingClipIds: [],
        updatedAt: Date.now(),
      });
      broadcastIncomingCall({
        id: CallSid,
        providerCallId: CallSid,
        fromPhone: From || 'Unknown caller',
        toPhone: To || '',
        provider: 'twilio',
        receivedAt: new Date().toISOString(),
      });
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/><Redirect method="POST">${baseUrl}/api/twilio/inbound-wait/${encodeURIComponent(CallSid)}</Redirect></Response>`,
        );
      return;
    }
    res.status(200).type('text/xml').send('<Response><Hangup/></Response>');
  });

  app.all('/api/webhooks/twilio/call-status', (req, res) => {
    const secret = process.env.WEBHOOK_SECRET;
    if (secret && req.headers['x-webhook-secret'] !== secret) {
      res.status(401).send('Unauthorized');
      return;
    }
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, CallStatus } = params;
    if (CallSid && CallStatus) {
      const raw = CallStatus.toLowerCase();
      const mapped: CallStatusEvent['status'] =
        raw === 'in-progress'
          ? 'active'
          : raw === 'completed'
            ? 'completed'
            : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
              ? 'failed'
              : 'ringing';
      const rec = liveCallStore.get(CallSid);
      if (rec) {
        rec.status = mapped;
        rec.updatedAt = Date.now();
      }
      broadcastCallStatus({ providerCallId: CallSid, status: mapped, rawStatus: raw, provider: 'twilio' });
    }
    res.status(200).send('<Response></Response>');
  });

  app.post('/api/ai/draft', requireAuth, async (req, res) => {
    try {
      const { kind, context, ownerName } = req.body as {
        kind?: 'sms-reply' | 'call-script';
        context?: string;
        ownerName?: string;
      };
      if (!process.env.GEMINI_API_KEY) {
        res.status(500).json({ error: 'GEMINI_API_KEY is not configured.' });
        return;
      }
      if (!context || typeof context !== 'string' || !context.trim()) {
        res.status(400).json({ error: 'Context is required.' });
        return;
      }
      const prompt =
        kind === 'sms-reply'
          ? `Write a short, friendly, natural SMS reply (under 240 characters, no hashtags or emojis) on behalf of ${ownerName || 'the business owner'}. Customer message or topic: ${context.slice(0, 800)}`
          : `Write a natural, spoken phone script (2-3 short sentences, conversational and clear for text-to-speech) for ${ownerName || 'the business owner'}'s cloned voice. Call goal: ${context.slice(0, 800)}`;

      const resp = await withGeminiRetry(() =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
        }),
      );
      res.json({ draft: (resp.text || '').trim() });
    } catch (err) {
      console.error('AI draft error:', err);
      const formatted = formatFriendlyError(err, 'Draft generation failed.');
      res.status(formatted.status).json({ error: formatted.message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number })?.status || 500;
    const message = err instanceof Error ? err.message : 'API request failed.';
    res.status(status).json({ error: message });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`RelayTone server running on http://0.0.0.0:${port}`);
  });
}

startServer();
