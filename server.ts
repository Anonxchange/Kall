import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Modality, Type, type LiveServerMessage } from '@google/genai';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  clearTwilioStreamAudio,
  mulawBufferToWav,
  mulawToPcm16Buffer,
  pcm16BufferToWav,
  pcm16ToMulaw,
  sendMulawToTwilioStream,
  wavOrPcmToMulaw8k,
} from './serverAudio.ts';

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

const liveAi = new GoogleGenAI({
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
  mulawBuffer?: Buffer;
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

function storeClip(buffer: Buffer, mimeType: string, mulawBuffer?: Buffer): string {
  pruneClips();
  const clipId = crypto.randomBytes(12).toString('hex');
  clipStore.set(clipId, { buffer, mimeType, mulawBuffer, createdAt: Date.now() });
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

interface PendingClipRef {
  clipId: string;
  metaToken?: string;
}

interface LiveCallRecord {
  status: 'ringing' | 'active' | 'completed' | 'failed';
  provider: 'telnyx' | 'twilio' | 'local-preview';
  direction: 'inbound' | 'outbound';
  fromPhone: string;
  toPhone: string;
  pendingClipIds: string[];
  pendingClipTokens?: Record<string, string>;
  pendingOpeningAudioUrl?: string;
  declined?: boolean;
  updatedAt: number;
}

function queuePendingClip(rec: LiveCallRecord, clipId: string, metaToken?: string) {
  if (!clipId) return;
  if (!rec.pendingClipIds.includes(clipId)) {
    rec.pendingClipIds.push(clipId);
  }
  if (metaToken) {
    rec.pendingClipTokens = rec.pendingClipTokens || {};
    rec.pendingClipTokens[clipId] = metaToken;
  }
}

function shiftPendingClip(rec: LiveCallRecord): PendingClipRef | null {
  const clipId = rec.pendingClipIds.shift();
  if (!clipId) return null;
  const metaToken = rec.pendingClipTokens?.[clipId];
  if (rec.pendingClipTokens) {
    delete rec.pendingClipTokens[clipId];
  }
  return { clipId, metaToken };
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
    speechToSpeechAvailable: hasEleven,
    websocketEnabled: true,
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

function getBaseUrl(req: { headers: http.IncomingHttpHeaders; protocol?: string }): string {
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
    const scheme = rawProto === 'http' ? 'https' : rawProto || 'https';
    return `${scheme}://${rawHost}`.replace(/\/+$/, '');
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
}): Promise<{ buffer: Buffer; mimeType: string; mulawBuffer?: Buffer; provider: string; estimatedCostCents: number }> {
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
        format: 'wav',
        sample_rate: 24000,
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
      mimeType: 'audio/wav',
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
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
      mulawBuffer: wavOrPcmToMulaw8k(buf, 24000),
      provider: 'cartesia',
      estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)),
    };
  }

  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: 'eleven_flash_v2_5',
        }),
      },
    );
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`ElevenLabs TTS failed (${resp.status}): ${errText}`);
    }
    const mulawBuf = Buffer.from(await resp.arrayBuffer());
    const wavBuf = pcm16BufferToWav(mulawToPcm16Buffer(mulawBuf), 8000);
    return {
      buffer: wavBuf,
      mimeType: 'audio/wav',
      mulawBuffer: mulawBuf,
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
    mulawBuffer: wavOrPcmToMulaw8k(wavBuffer, 24000),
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

interface SpeechClipMeta {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
}

function getClipSigningKey(): string {
  return (
    process.env.TWILIO_AUTH_TOKEN ||
    process.env.GEMINI_API_KEY ||
    firebaseConfig.apiKey ||
    'relaytone-stateless-clip-key'
  );
}

function signClipMeta(meta: SpeechClipMeta): string {
  try {
    const cleanMeta: SpeechClipMeta = {
      text: meta.text.slice(0, 600),
      voiceProvider: meta.voiceProvider || 'gemini-voice-design',
      ...(meta.voiceId ? { voiceId: meta.voiceId } : {}),
      ...(meta.stylePrompt ? { stylePrompt: meta.stylePrompt.slice(0, 260) } : {}),
      ...(meta.baseVoiceName ? { baseVoiceName: meta.baseVoiceName } : {}),
    };
    const payloadB64 = Buffer.from(JSON.stringify(cleanMeta), 'utf8').toString('base64url');
    if (payloadB64.length > 1100) return '';
    const sig = crypto
      .createHmac('sha256', getClipSigningKey())
      .update(payloadB64)
      .digest('base64url')
      .slice(0, 16);
    return `${payloadB64}.${sig}`;
  } catch {
    return '';
  }
}

function verifySignedClipMeta(token: string): SpeechClipMeta | null {
  try {
    const dot = token.indexOf('.');
    if (dot <= 0) return null;
    const payloadB64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto
      .createHmac('sha256', getClipSigningKey())
      .update(payloadB64)
      .digest('base64url')
      .slice(0, 16);
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as SpeechClipMeta;
    if (!parsed?.text || typeof parsed.text !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildAudioUrl(
  baseUrl: string,
  clipId: string,
  mimeType: string,
  metaToken?: string,
): string {
  const ext = mimeType === 'audio/mpeg' ? '.mp3' : '.wav';
  const query = metaToken ? `?t=${encodeURIComponent(metaToken)}` : '';
  return `${baseUrl}/api/audio/${clipId}${ext}${query}`;
}

interface TwilioLiveStream {
  callSid: string;
  streamSid: string;
  ws: WebSocket;
  openingClipId?: string;
  bidirectional: boolean;
}

interface BrowserLiveSession {
  callSid: string;
  baseUrl: string;
  ws: WebSocket;
  engine: 'streaming-stt-tts' | 'speech-to-speech';
  voiceProvider: string;
  voiceId: string;
  stylePrompt: string;
  baseVoiceName: string;
  mode: 'pstn' | 'local-preview';
  monitorSelf: boolean;
  geminiSession: Awaited<ReturnType<typeof liveAi.live.connect>> | null;
  geminiConnecting: boolean;
  pendingPcmQueue: string[];
  pendingRawPcmChunks: Buffer[];
  pendingRawPcmBytes: number;
  pendingTextBuffer: string;
  latestInterimText: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  sentNotice: boolean;
  closed: boolean;
}

const twilioLiveStreams = new Map<string, TwilioLiveStream>();
const browserLiveSessions = new Map<string, BrowserLiveSession>();

function emitMulawChunkToTargets(params: {
  callSid: string;
  mulawChunk: Buffer;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
}): boolean {
  const { callSid, mulawChunk, browserWs, sendPreviewToBrowser } = params;
  if (mulawChunk.length === 0) return false;

  let sentToTwilio = false;
  const twilioStream = callSid ? twilioLiveStreams.get(callSid) : undefined;
  if (
    twilioStream &&
    twilioStream.bidirectional &&
    twilioStream.streamSid &&
    twilioStream.ws.readyState === twilioStream.ws.OPEN
  ) {
    sendMulawToTwilioStream(twilioStream.ws, twilioStream.streamSid, mulawChunk);
    sentToTwilio = true;
  }

  const targetBrowserWs =
    browserWs || (callSid ? browserLiveSessions.get(callSid)?.ws : undefined);
  if (
    sendPreviewToBrowser &&
    targetBrowserWs &&
    targetBrowserWs.readyState === targetBrowserWs.OPEN
  ) {
    targetBrowserWs.send(
      JSON.stringify({
        type: 'preview_audio',
        mulawBase64: mulawChunk.toString('base64'),
      }),
    );
  }
  return sentToTwilio;
}

async function deliverMulawFallbackIfNeeded(params: {
  callSid: string;
  sentToTwilio: boolean;
  mulawChunks: Buffer[];
  baseUrl?: string;
  metaToken?: string;
}) {
  const { callSid, sentToTwilio, mulawChunks, baseUrl, metaToken } = params;
  if (sentToTwilio || !callSid.startsWith('CA') || !baseUrl || mulawChunks.length === 0) return;
  const fullMulaw = Buffer.concat(mulawChunks);
  if (fullMulaw.length === 0) return;
  const wavBuf = mulawBufferToWav(fullMulaw);
  const clipId = storeClip(wavBuf, 'audio/wav', fullMulaw);
  const audioUrl = buildAudioUrl(baseUrl, clipId, 'audio/wav', metaToken);
  await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
}

async function streamTextToCallAndBrowser(params: {
  text: string;
  voiceProvider: string;
  voiceId?: string;
  stylePrompt?: string;
  baseVoiceName?: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
}): Promise<{ provider: string; estimatedCostCents: number }> {
  const { text, voiceProvider, voiceId, stylePrompt, baseVoiceName, callSid, baseUrl, browserWs, sendPreviewToBrowser } = params;
  const cleanText = text.trim();
  if (!cleanText) return { provider: voiceProvider, estimatedCostCents: 0 };
  const charCount = cleanText.length;
  const metaToken = signClipMeta({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });

  // 1. Cartesia Sonic raw 8kHz mu-law streaming (~90ms first chunk)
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
        transcript: cleanText,
        voice: { mode: 'id', id: voiceId },
        output_format: { container: 'raw', encoding: 'pcm_mulaw', sample_rate: 8000 },
      }),
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Cartesia stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) sentToTwilio = true;
        else if (callSid.startsWith('CA')) collectedMulaw.push(chunk);
      }
    }
    await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl, metaToken });
    return { provider: 'cartesia', estimatedCostCents: Number(((charCount / 1000) * 4.0).toFixed(3)) };
  }

  // 2. ElevenLabs streaming 8kHz mu-law
  if (voiceProvider === 'elevenlabs' && process.env.ELEVENLABS_API_KEY && voiceId) {
    const resp = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': process.env.ELEVENLABS_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: cleanText,
          model_id: 'eleven_flash_v2_5',
        }),
      },
    );
    if (!resp.ok || !resp.body) {
      throw new Error(`ElevenLabs stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const chunk = Buffer.from(value);
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk: chunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) sentToTwilio = true;
        else if (callSid.startsWith('CA')) collectedMulaw.push(chunk);
      }
    }
    await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl, metaToken });
    return { provider: 'elevenlabs', estimatedCostCents: Number(((charCount / 1000) * 15.0).toFixed(3)) };
  }

  // 3. Fish Audio streaming 8kHz PCM16 -> mu-law
  if (voiceProvider === 'fish-audio' && process.env.FISH_AUDIO_API_KEY && voiceId) {
    const resp = await fetch('https://api.fish.audio/v1/tts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.FISH_AUDIO_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: cleanText,
        reference_id: voiceId,
        format: 'pcm',
        sample_rate: 8000,
        latency: 'balanced',
      }),
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Fish Audio stream failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    let leftover = Buffer.alloc(0);
    const collectedMulaw: Buffer[] = [];
    let sentToTwilio = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, Buffer.from(value)]) : Buffer.from(value);
      const evenLen = combined.length - (combined.length % 2);
      leftover = combined.subarray(evenLen);
      if (evenLen > 0) {
        const sampleCount = evenLen / 2;
        const int16 = new Int16Array(sampleCount);
        for (let i = 0; i < sampleCount; i++) {
          int16[i] = combined.readInt16LE(i * 2);
        }
        const mulawChunk = pcm16ToMulaw(int16);
        const streamed = emitMulawChunkToTargets({
          callSid,
          mulawChunk,
          browserWs,
          sendPreviewToBrowser,
        });
        if (streamed) sentToTwilio = true;
        else if (callSid.startsWith('CA')) collectedMulaw.push(mulawChunk);
      }
    }
    await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl, metaToken });
    return { provider: 'fish-audio', estimatedCostCents: Number(((charCount / 1000) * 1.5).toFixed(3)) };
  }

  // 4. Gemini TTS (or self-hosted) unary -> 8kHz mu-law (+ TwiML fallback if WS inactive)
  const clip = await synthesizeVoiceClip({
    text: cleanText,
    voiceProvider,
    voiceId,
    stylePrompt,
    baseVoiceName,
  });
  const mulawBuf = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
  const streamed = emitMulawChunkToTargets({
    callSid,
    mulawChunk: mulawBuf,
    browserWs,
    sendPreviewToBrowser,
  });
  if (!streamed && callSid.startsWith('CA') && baseUrl) {
    const clipId = storeClip(clip.buffer, clip.mimeType, mulawBuf);
    const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);
    await pushAudioToLiveCall({ providerCallId: callSid, clipId, audioUrl, baseUrl, metaToken });
  }
  return { provider: clip.provider, estimatedCostCents: clip.estimatedCostCents };
}

async function streamElevenLabsSpeechToSpeech(params: {
  wavBuffer: Buffer;
  voiceId: string;
  callSid: string;
  baseUrl?: string;
  browserWs?: WebSocket | null;
  sendPreviewToBrowser: boolean;
}): Promise<{ estimatedCostCents: number }> {
  const { wavBuffer, voiceId, callSid, baseUrl, browserWs, sendPreviewToBrowser } = params;
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(wavBuffer)], { type: 'audio/wav' }), 'utterance.wav');
  form.append('model_id', 'eleven_multilingual_sts_v2');
  form.append('voice_settings', JSON.stringify({ stability: 0.5, similarity_boost: 0.78 }));

  const resp = await fetch(
    `https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voiceId)}/stream?output_format=ulaw_8000`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': process.env.ELEVENLABS_API_KEY || '',
      },
      body: form,
    },
  );
  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`ElevenLabs Speech-to-Speech failed (${resp.status}): ${errText}`);
  }
  const reader = resp.body.getReader();
  const collectedMulaw: Buffer[] = [];
  let sentToTwilio = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      const chunk = Buffer.from(value);
      const streamed = emitMulawChunkToTargets({
        callSid,
        mulawChunk: chunk,
        browserWs,
        sendPreviewToBrowser,
      });
      if (streamed) sentToTwilio = true;
      else if (callSid.startsWith('CA')) collectedMulaw.push(chunk);
    }
  }
  await deliverMulawFallbackIfNeeded({ callSid, sentToTwilio, mulawChunks: collectedMulaw, baseUrl });
  const approxSec = Math.max(1, wavBuffer.length / 32000);
  return { estimatedCostCents: Number((approxSec * 0.35).toFixed(3)) };
}

async function fetchTwilioCallNotifications(
  sid: string,
  authToken: string,
  callSid: string,
): Promise<string> {
  try {
    const r = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(callSid)}/Notifications.json?PageSize=3`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
        },
      },
    );
    if (!r.ok) return '';
    const data = (await r.json()) as {
      notifications?: Array<{ error_code?: string; message_text?: string; log?: string }>;
    };
    const errs = (data.notifications || []).filter((n) => n.error_code);
    if (errs.length === 0) return '';
    const first = errs[0];
    let cleanText = first.message_text || '';
    if (cleanText.includes('Msg=')) {
      try {
        const parsed = new URLSearchParams(cleanText);
        cleanText = parsed.get('Msg') || cleanText;
      } catch {
        // keep raw
      }
    }
    return `Twilio ${first.error_code}${cleanText ? `: ${cleanText.slice(0, 140)}` : ''}`;
  } catch {
    return '';
  }
}

async function fetchTwilioCallState(
  sid: string,
  authToken: string,
  callSid: string,
  includeNotifications = false,
): Promise<{
  found: boolean;
  mappedStatus: LiveCallRecord['status'];
  rawStatus: string;
  durationSec: number;
  notificationSummary?: string;
}> {
  const r = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(callSid)}.json`,
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
      },
    },
  );
  if (r.status === 404) {
    const notificationSummary = includeNotifications
      ? await fetchTwilioCallNotifications(sid, authToken, callSid)
      : '';
    return {
      found: false,
      mappedStatus: 'completed',
      rawStatus: 'not-found',
      durationSec: 0,
      notificationSummary,
    };
  }
  if (!r.ok) {
    return {
      found: r.status >= 500,
      mappedStatus: r.status >= 500 ? 'active' : 'completed',
      rawStatus: `http-${r.status}`,
      durationSec: 0,
    };
  }
  const data = (await r.json()) as { status?: string; duration?: string };
  const raw = (data.status || '').toLowerCase();
  const mapped: LiveCallRecord['status'] =
    raw === 'in-progress'
      ? 'active'
      : raw === 'completed'
        ? 'completed'
        : raw === 'busy' || raw === 'no-answer' || raw === 'failed' || raw === 'canceled'
          ? 'failed'
          : 'ringing';
  const notificationSummary =
    includeNotifications && (mapped === 'completed' || mapped === 'failed')
      ? await fetchTwilioCallNotifications(sid, authToken, callSid)
      : '';
  return {
    found: true,
    mappedStatus: mapped,
    rawStatus: raw,
    durationSec: Number(data.duration || 0) || 0,
    notificationSummary,
  };
}

function notifyBrowserCallEnded(
  callSid: string,
  status: 'completed' | 'failed',
  rawStatus: string,
  message: string,
  provider: 'twilio' | 'telnyx' | 'local-preview' = 'twilio',
) {
  const rec = liveCallStore.get(callSid);
  if (rec) {
    rec.status = status;
    rec.updatedAt = Date.now();
  }
  broadcastCallStatus({ providerCallId: callSid, status, rawStatus, provider });
  const browserSession = browserLiveSessions.get(callSid);
  if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
    browserSession.ws.send(
      JSON.stringify({
        type: 'call_ended',
        status,
        rawStatus,
        message,
      }),
    );
  }
}

async function pushAudioToLiveCall(params: {
  providerCallId: string;
  clipId: string;
  audioUrl: string;
  baseUrl: string;
  metaToken?: string;
}): Promise<void> {
  const { providerCallId, clipId, audioUrl, baseUrl, metaToken } = params;
  if (!providerCallId || providerCallId === 'local') return;

  // Prefer active bidirectional Twilio Media Stream when connected (no <Play> interruption!)
  const activeStream = twilioLiveStreams.get(providerCallId);
  if (
    activeStream &&
    activeStream.bidirectional &&
    activeStream.streamSid &&
    activeStream.ws.readyState === activeStream.ws.OPEN
  ) {
    const clip = clipStore.get(clipId);
    if (clip) {
      const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
      sendMulawToTwilioStream(activeStream.ws, activeStream.streamSid, mulaw);
      return;
    }
  }

  const liveRec = liveCallStore.get(providerCallId);
  const hasTwilioCreds = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);
  const isTwilio = liveRec?.provider === 'twilio' || (providerCallId.startsWith('CA') && hasTwilioCreds);

  if (isTwilio && hasTwilioCreds) {
    if (liveRec) {
      if (liveRec.status === 'completed' || liveRec.status === 'failed') {
        throw new Error(`Call already ended (${liveRec.status}).`);
      }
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
    const twimlTargetUrl = metaToken
      ? `${baseUrl}/api/twilio/twiml/${clipId}?t=${encodeURIComponent(metaToken)}`
      : `${baseUrl}/api/twilio/twiml/${clipId}`;

    const sendTwilioUpdate = () =>
      fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            Url: twimlTargetUrl,
            Method: 'POST',
          }),
        },
      );

    let twilioResp = await sendTwilioUpdate();
    if (!twilioResp.ok) {
      const errText = await twilioResp.text();
      if (twilioResp.status === 404 || twilioResp.status === 400) {
        let state = await fetchTwilioCallState(sid, authToken, providerCallId, true).catch(() => ({
          found: false,
          mappedStatus: 'completed' as const,
          rawStatus: 'not-found',
          durationSec: 0,
          notificationSummary: '',
        }));
        if (state.found && state.mappedStatus === 'ringing') {
          const rec = liveCallStore.get(providerCallId);
          if (rec) queuePendingClip(rec, clipId, metaToken);
          return;
        }
        for (const delayMs of [600, 1200]) {
          if (!state.found || state.mappedStatus !== 'active') break;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          twilioResp = await sendTwilioUpdate();
          if (twilioResp.ok) return;
          state = await fetchTwilioCallState(sid, authToken, providerCallId, true).catch(() => state);
        }
        if (state.found && state.mappedStatus === 'active') {
          const rec = liveCallStore.get(providerCallId);
          if (rec) queuePendingClip(rec, clipId, metaToken);
          const browserSession = browserLiveSessions.get(providerCallId);
          if (
            browserSession &&
            !browserSession.closed &&
            browserSession.ws.readyState === browserSession.ws.OPEN
          ) {
            browserSession.ws.send(
              JSON.stringify({
                type: 'engine_notice',
                message:
                  'Phone audio channel is connecting — if using a Twilio Trial account, press any key on the phone to connect audio.',
              }),
            );
          }
          return;
        }
        const terminalStatus = state.mappedStatus === 'failed' ? 'failed' : 'completed';
        const baseMsg =
          !state.found || state.rawStatus === 'not-found'
            ? 'The phone call has already ended on Twilio.'
            : `Call ended on Twilio (${state.rawStatus}${state.durationSec ? ` after ${state.durationSec}s` : ''}).`;
        const friendlyMsg = state.notificationSummary
          ? `${baseMsg} (${state.notificationSummary})`
          : baseMsg;
        notifyBrowserCallEnded(providerCallId, terminalStatus, state.rawStatus, friendlyMsg, 'twilio');
        throw new Error(friendlyMsg);
      }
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
      if (playResp.status === 404 || playResp.status === 422) {
        notifyBrowserCallEnded(
          providerCallId,
          'completed',
          'carrier-ended',
          'The phone call has already ended on Telnyx.',
          'telnyx',
        );
      }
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

  app.get('/api/audio/:clipId', async (req, res) => {
    const cleanId = req.params.clipId.replace(/\.(wav|mp3)$/i, '');
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).json({ error: 'Invalid clip identifier.' });
      return;
    }
    let clip = clipStore.get(cleanId);
    if (!clip && typeof req.query.t === 'string' && req.query.t) {
      const meta = verifySignedClipMeta(req.query.t);
      if (meta) {
        try {
          const regenerated = await synthesizeVoiceClip({
            text: meta.text,
            voiceProvider: meta.voiceProvider,
            voiceId: meta.voiceId,
            stylePrompt: meta.stylePrompt,
            baseVoiceName: meta.baseVoiceName,
          });
          const hydrated = {
            buffer: regenerated.buffer,
            mimeType: regenerated.mimeType,
            mulawBuffer: regenerated.mulawBuffer,
            createdAt: Date.now(),
          };
          clipStore.set(cleanId, hydrated);
          clip = hydrated;
        } catch (err) {
          console.warn('Cross-instance clip hydration failed:', err instanceof Error ? err.message : err);
        }
      }
    }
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

  app.all('/api/twilio/stream-twiml/:clipOrCall', (req, res) => {
    const rawParam = String(req.params.clipOrCall || 'live').replace(/\.(wav|mp3)$/i, '');
    const callSid = String(
      (req.body as Record<string, string>)?.CallSid ||
        req.query.CallSid ||
        (rawParam.startsWith('CA') ? rawParam : ''),
    );
    const openingClipId = /^[a-f0-9]{16,40}$/.test(rawParam) ? rawParam : '';
    const openingMetaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const baseUrl = getBaseUrl(req);
    const wsBase = baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');

    let rec = callSid ? liveCallStore.get(callSid) : undefined;
    if (callSid) {
      if (rec) {
        if (rec.status === 'ringing') rec.status = 'active';
        rec.updatedAt = Date.now();
      } else {
        pruneLiveCalls();
        rec = {
          status: 'active',
          provider: 'twilio',
          direction: 'outbound',
          fromPhone: process.env.TWILIO_FROM_NUMBER || '',
          toPhone: '',
          pendingClipIds: [],
          updatedAt: Date.now(),
        };
        liveCallStore.set(callSid, rec);
      }
      broadcastCallStatus({
        providerCallId: callSid,
        status: 'active',
        rawStatus: 'stream-connected',
        provider: 'twilio',
      });
    }

    const playTags: string[] = [];
    if (openingClipId) {
      const clip = clipStore.get(openingClipId);
      const openingUrl = buildAudioUrl(
        baseUrl,
        openingClipId,
        clip?.mimeType || 'audio/wav',
        openingMetaToken || undefined,
      );
      playTags.push(`<Play>${escapeXml(openingUrl)}</Play>`);
    }
    if (rec?.pendingClipIds?.length) {
      while (rec.pendingClipIds.length > 0) {
        const next = shiftPendingClip(rec);
        if (!next || next.clipId === openingClipId) continue;
        const clip = clipStore.get(next.clipId);
        const audioUrl = buildAudioUrl(
          baseUrl,
          next.clipId,
          clip?.mimeType || 'audio/wav',
          next.metaToken,
        );
        playTags.push(`<Play>${escapeXml(audioUrl)}</Play>`);
      }
    }

    const paramsXml = [
      callSid ? `<Parameter name="callSid" value="${escapeXml(callSid)}" />` : '',
      openingClipId ? `<Parameter name="openingClipId" value="${escapeXml(openingClipId)}" />` : '',
      '<Parameter name="streamMode" value="unidirectional" />',
    ]
      .filter(Boolean)
      .join('');

    const loopRedirect = callSid
      ? `<Pause length="30"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}`)}</Redirect>`
      : '<Pause length="30"/>';

    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Start><Stream url="${escapeXml(`${wsBase}/api/twilio/media-stream`)}" statusCallback="${escapeXml(`${baseUrl}/api/twilio/stream-status`)}" statusCallbackMethod="POST">${paramsXml}</Stream></Start>${playTags.join('')}${loopRedirect}</Response>`,
      );
  });

  app.all('/api/twilio/stream-status', (req, res) => {
    const params = {
      ...(req.query as Record<string, string>),
      ...(req.body as Record<string, string>),
    };
    const { CallSid, StreamEvent, StreamErrorCode, StreamError } = params;
    if (StreamEvent === 'stream-error' || StreamErrorCode || StreamError) {
      console.warn(
        `[Twilio Stream] event=${StreamEvent || 'unknown'} call=${CallSid || ''} code=${StreamErrorCode || ''} error=${StreamError || ''}`,
      );
      if (CallSid) {
        twilioLiveStreams.delete(CallSid);
        const browserSession = browserLiveSessions.get(CallSid);
        if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
          browserSession.ws.send(
            JSON.stringify({
              type: 'engine_notice',
              message: `Media stream switched to call-loop fallback (${StreamErrorCode || 'WS reset'}) — your speech still delivers.`,
            }),
          );
        }
      }
    }
    res.status(200).type('text/xml').send('<Response></Response>');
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
      ? `<Pause length="30"/><Redirect method="POST">${escapeXml(`${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}`)}</Redirect>`
      : '<Pause length="30"/>';

    if (cleanId === 'live') {
      res
        .status(200)
        .type('text/xml')
        .send(`<?xml version="1.0" encoding="UTF-8"?><Response>${loopRedirect}</Response>`);
      return;
    }
    if (!/^[a-f0-9]{16,40}$/.test(cleanId)) {
      res.status(400).type('text/xml').send('<Response><Say>Invalid audio reference.</Say></Response>');
      return;
    }
    const metaToken = typeof req.query.t === 'string' ? req.query.t : '';
    const clip = clipStore.get(cleanId);
    const audioUrl = escapeXml(
      buildAudioUrl(baseUrl, cleanId, clip?.mimeType || 'audio/wav', metaToken || undefined),
    );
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
    const loopUrl = escapeXml(`${baseUrl}/api/twilio/call-loop/${encodeURIComponent(callSid)}`);
    const nextClip = rec ? shiftPendingClip(rec) : null;
    if (nextClip) {
      const clip = clipStore.get(nextClip.clipId);
      const audioUrl = escapeXml(
        buildAudioUrl(baseUrl, nextClip.clipId, clip?.mimeType || 'audio/wav', nextClip.metaToken),
      );
      res
        .status(200)
        .type('text/xml')
        .send(
          `<?xml version="1.0" encoding="UTF-8"?><Response><Play>${audioUrl}</Play><Redirect method="POST">${loopUrl}</Redirect></Response>`,
        );
      return;
    }
    res
      .status(200)
      .type('text/xml')
      .send(
        `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="30"/><Redirect method="POST">${loopUrl}</Redirect></Response>`,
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
          `<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(callSid)}</Redirect></Response>`,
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
      let clip: Awaited<ReturnType<typeof synthesizeVoiceClip>> | null = null;
      let clipId = '';
      let openingMetaToken = '';
      let audioUrl = '';

      if (spokenText) {
        const chosenVoiceProvider = voiceProvider || status.activeVoiceProvider;
        clip = await synthesizeVoiceClip({
          text: spokenText,
          voiceProvider: chosenVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
        openingMetaToken = signClipMeta({
          text: spokenText,
          voiceProvider: chosenVoiceProvider,
          voiceId,
          stylePrompt,
          baseVoiceName,
        });
        audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, openingMetaToken || undefined);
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
        const twimlUrl =
          clipId && openingMetaToken
            ? `${baseUrl}/api/twilio/stream-twiml/${clipId}?t=${encodeURIComponent(openingMetaToken)}`
            : `${baseUrl}/api/twilio/stream-twiml/${clipId || 'live'}`;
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

      const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;
      const clip = await synthesizeVoiceClip({
        text: text.trim(),
        voiceProvider: selectedVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
      const baseUrl = getBaseUrl(req);
      const metaToken = signClipMeta({
        text: text.trim(),
        voiceProvider: selectedVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

      try {
        await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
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

      const selectedVoiceProvider = voiceProvider || getProviderStatus().activeVoiceProvider;
      const clip = await synthesizeVoiceClip({
        text: transcript,
        voiceProvider: selectedVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const clipId = storeClip(clip.buffer, clip.mimeType, clip.mulawBuffer);
      const baseUrl = getBaseUrl(req);
      const metaToken = signClipMeta({
        text: transcript,
        voiceProvider: selectedVoiceProvider,
        voiceId,
        stylePrompt,
        baseVoiceName,
      });
      const audioUrl = buildAudioUrl(baseUrl, clipId, clip.mimeType, metaToken);

      try {
        await pushAudioToLiveCall({ providerCallId, clipId, audioUrl, baseUrl, metaToken });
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
      const forceLive = req.query.live === '1';
      if (cached && (cached.status === 'completed' || cached.status === 'failed')) {
        res.json({ status: cached.status, provider: cached.provider });
        return;
      }
      if (cached && cached.status === 'active' && !forceLive && Date.now() - cached.updatedAt < 2500) {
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
        const state = await fetchTwilioCallState(sid, authToken, providerCallId);
        if (cached) {
          cached.status = state.mappedStatus;
          cached.updatedAt = Date.now();
        }
        res.json({
          status: state.mappedStatus,
          rawStatus: state.rawStatus,
          duration: state.durationSec,
          provider: 'twilio',
        });
        return;
      }

      if ((cached?.provider === 'telnyx' || status.activeTelephonyProvider === 'telnyx') && process.env.TELNYX_API_KEY) {
        const r = await fetch(`https://api.telnyx.com/v2/calls/${encodeURIComponent(providerCallId)}`, {
          headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` },
        });
        if (r.status === 404) {
          if (cached) {
            cached.status = 'completed';
            cached.updatedAt = Date.now();
          }
          res.json({ status: 'completed', rawStatus: 'not-found', provider: 'telnyx' });
          return;
        }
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
        const authHeader = `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`;
        const [ringRes, activeRes] = await Promise.all([
          fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json?Status=ringing&PageSize=5`,
            { headers: { Authorization: authHeader } },
          ).catch(() => null),
          fetch(
            `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls.json?Status=in-progress&PageSize=5`,
            { headers: { Authorization: authHeader } },
          ).catch(() => null),
        ]);
        const nowMs = Date.now();
        const combinedCalls: Array<{
          sid?: string;
          from?: string;
          to?: string;
          direction?: string;
          status?: string;
          start_time?: string;
          date_created?: string;
        }> = [];
        if (ringRes?.ok) {
          const d = (await ringRes.json()) as { calls?: typeof combinedCalls };
          if (d.calls) combinedCalls.push(...d.calls);
        }
        if (activeRes?.ok) {
          const d = (await activeRes.json()) as { calls?: typeof combinedCalls };
          if (d.calls) {
            for (const c of d.calls) {
              // Inbound calls holding in /api/twilio/inbound-wait (<Pause>) show status=in-progress on Twilio
              const createdMs = c.date_created ? Date.parse(c.date_created) : 0;
              if (createdMs && nowMs - createdMs <= 35_000) {
                combinedCalls.push(c);
              }
            }
          }
        }
        const seen = new Set<string>();
        for (const c of combinedCalls) {
          if (!c.sid || seen.has(c.sid)) continue;
          seen.add(c.sid);
          if (c.direction?.includes('inbound')) {
            const existing = liveCallStore.get(c.sid);
            if (existing?.declined || existing?.status === 'active' || existing?.status === 'completed') {
              continue;
            }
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
        const ansResp = await fetch(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(providerCallId)}.json`,
          {
            method: 'POST',
            headers: {
              Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
              Url: `${baseUrl}/api/twilio/stream-twiml/${encodeURIComponent(providerCallId)}`,
              Method: 'POST',
            }),
          },
        );
        if (!ansResp.ok) {
          if (rec) {
            rec.status = 'completed';
            rec.updatedAt = Date.now();
          }
          broadcastCallStatus({ providerCallId, status: 'completed', rawStatus: 'caller-hung-up', provider: 'twilio' });
          res.status(410).json({ error: 'Caller hung up before the call could be answered.' });
          return;
        }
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
      const activeStream = twilioLiveStreams.get(providerCallId);
      if (activeStream) {
        twilioLiveStreams.delete(providerCallId);
        try {
          activeStream.ws.close();
        } catch {
          // ignore
        }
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
  const server = http.createServer(app);
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/api/twilio/media-stream' || reqUrl.pathname === '/api/calls/live-ws') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws, request) => {
    const reqUrl = new URL(request.url || '/', 'http://localhost');

    // 1. Twilio Media Streams Bidirectional WebSocket
    if (reqUrl.pathname === '/api/twilio/media-stream') {
      let currentCallSid = '';
      let currentStreamSid = '';
      const twilioPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      ws.on('message', (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            event?: string;
            start?: {
              streamSid?: string;
              callSid?: string;
              customParameters?: Record<string, string>;
            };
            media?: { payload?: string };
          };

          if (msg.event === 'start' && msg.start) {
            currentStreamSid = msg.start.streamSid || '';
            currentCallSid = msg.start.customParameters?.callSid || msg.start.callSid || '';
            const openingClipId = msg.start.customParameters?.openingClipId || '';
            const bidirectional = msg.start.customParameters?.streamMode === 'bidirectional';

            if (currentCallSid) {
              twilioLiveStreams.set(currentCallSid, {
                callSid: currentCallSid,
                streamSid: currentStreamSid,
                ws,
                openingClipId,
                bidirectional,
              });
              const rec = liveCallStore.get(currentCallSid);
              if (rec) {
                rec.status = 'active';
                rec.updatedAt = Date.now();
              }
              broadcastCallStatus({
                providerCallId: currentCallSid,
                status: 'active',
                rawStatus: 'media-stream-started',
                provider: 'twilio',
              });

              const browserSession = browserLiveSessions.get(currentCallSid);
              if (browserSession && !browserSession.closed && browserSession.ws.readyState === browserSession.ws.OPEN) {
                browserSession.ws.send(
                  JSON.stringify({ type: 'twilio_stream_status', connected: true }),
                );
              }

              if (bidirectional) {
                const clipsToPlay: string[] = [];
                if (openingClipId) clipsToPlay.push(openingClipId);
                if (rec?.pendingClipIds?.length) {
                  while (rec.pendingClipIds.length > 0) {
                    const next = shiftPendingClip(rec);
                    if (next && !clipsToPlay.includes(next.clipId)) clipsToPlay.push(next.clipId);
                  }
                }
                for (const cid of clipsToPlay) {
                  const clip = clipStore.get(cid);
                  if (clip) {
                    const mulaw = clip.mulawBuffer || wavOrPcmToMulaw8k(clip.buffer, 24000);
                    sendMulawToTwilioStream(ws, currentStreamSid, mulaw);
                  }
                }
              }
            }
          } else if (msg.event === 'media' && msg.media?.payload && currentCallSid) {
            const browserSession = browserLiveSessions.get(currentCallSid);
            if (browserSession && browserSession.ws.readyState === browserSession.ws.OPEN) {
              browserSession.ws.send(
                JSON.stringify({
                  type: 'caller_audio',
                  mulawBase64: msg.media.payload,
                }),
              );
            }
          } else if (msg.event === 'stop') {
            if (currentCallSid && twilioLiveStreams.get(currentCallSid)?.ws === ws) {
              twilioLiveStreams.delete(currentCallSid);
            }
          }
        } catch {
          // ignore malformed frames
        }
      });

      ws.on('close', () => {
        clearInterval(twilioPingTimer);
        if (currentCallSid && twilioLiveStreams.get(currentCallSid)?.ws === ws) {
          twilioLiveStreams.delete(currentCallSid);
        }
      });
      return;
    }

    // 2. Browser Live Voice WebSocket (Option 1A: Streaming STT->TTS, Option 1B: Direct S2S)
    if (reqUrl.pathname === '/api/calls/live-ws') {
      const token = reqUrl.searchParams.get('token') || '';
      const user = await verifyFirebaseToken(token);
      if (!user || !user.emailVerified) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'error', message: 'Valid verified Firebase session required.' }));
          ws.close(1008, 'Unauthorized');
        }
        return;
      }

      const callSid = reqUrl.searchParams.get('callSid') || 'local';
      const baseUrl = getBaseUrl(request);
      const initialEngine =
        reqUrl.searchParams.get('engine') === 'speech-to-speech'
          ? 'speech-to-speech'
          : 'streaming-stt-tts';
      const status = getProviderStatus();

      const sessionObj: BrowserLiveSession = {
        callSid,
        baseUrl,
        ws,
        engine: initialEngine,
        voiceProvider: reqUrl.searchParams.get('voiceProvider') || status.activeVoiceProvider,
        voiceId: reqUrl.searchParams.get('voiceId') || '',
        stylePrompt: '',
        baseVoiceName: reqUrl.searchParams.get('baseVoiceName') || 'Charon',
        mode: reqUrl.searchParams.get('mode') === 'pstn' ? 'pstn' : 'local-preview',
        monitorSelf: reqUrl.searchParams.get('mode') !== 'pstn',
        geminiSession: null,
        geminiConnecting: false,
        pendingPcmQueue: [],
        pendingRawPcmChunks: [],
        pendingRawPcmBytes: 0,
        pendingTextBuffer: '',
        latestInterimText: '',
        flushTimer: null,
        sentNotice: false,
        closed: false,
      };
      const browserPingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }
      }, 15_000);

      const prevSession = browserLiveSessions.get(callSid);
      if (prevSession && prevSession.ws !== ws) {
        prevSession.closed = true;
        if (prevSession.flushTimer) clearTimeout(prevSession.flushTimer);
        try {
          prevSession.geminiSession?.close();
        } catch {
          // ignore
        }
        try {
          prevSession.ws.close();
        } catch {
          // ignore
        }
      }
      browserLiveSessions.set(callSid, sessionObj);

      const safeSend = (payload: Record<string, unknown>) => {
        if (!sessionObj.closed && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(payload));
        }
      };

      const clearRawPcmBuffer = () => {
        sessionObj.pendingRawPcmChunks = [];
        sessionObj.pendingRawPcmBytes = 0;
      };

      const flushTranscriptToVoice = async (forcedText?: string) => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        let phrase = (forcedText ?? (sessionObj.pendingTextBuffer || sessionObj.latestInterimText)).trim();
        sessionObj.pendingTextBuffer = '';
        sessionObj.latestInterimText = '';

        // Rolling audio safety net: if Live STT returned nothing yet when flush triggered, transcribe buffered PCM16
        if (!phrase && !forcedText && sessionObj.pendingRawPcmBytes >= 9600 && process.env.GEMINI_API_KEY) {
          const wavBuf = pcm16BufferToWav(Buffer.concat(sessionObj.pendingRawPcmChunks), 16000, 1);
          clearRawPcmBuffer();
          try {
            phrase = (await transcribeAudioWithFallback('audio/wav', wavBuf.toString('base64'))).trim();
          } catch {
            // ignore fallback failure
          }
        } else {
          clearRawPcmBuffer();
        }

        if (!phrase) return;

        safeSend({ type: 'synthesizing', text: phrase });
        try {
          const result = await streamTextToCallAndBrowser({
            text: phrase,
            voiceProvider: sessionObj.voiceProvider,
            voiceId: sessionObj.voiceId,
            stylePrompt: sessionObj.stylePrompt,
            baseVoiceName: sessionObj.baseVoiceName,
            callSid: sessionObj.callSid,
            baseUrl: sessionObj.baseUrl,
            browserWs: ws,
            sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
          });
          safeSend({
            type: 'spoken',
            text: phrase,
            provider: result.provider,
            estimatedCostCents: result.estimatedCostCents,
          });
        } catch (err) {
          const formatted = formatFriendlyError(err, 'Live cloned voice synthesis failed.');
          safeSend({ type: 'error', message: formatted.message });
        }
      };

      const ensureGeminiLiveStt = async () => {
        if (
          sessionObj.closed ||
          sessionObj.engine !== 'streaming-stt-tts' ||
          sessionObj.geminiSession ||
          sessionObj.geminiConnecting ||
          !process.env.GEMINI_API_KEY
        ) {
          return;
        }
        sessionObj.geminiConnecting = true;
        try {
          const gSession = await liveAi.live.connect({
            model: 'gemini-3.5-transcribe-live',
            config: {
              responseModalities: [Modality.TEXT],
              inputAudioTranscription: {
                languageCodes: [],
              },
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') return;
                const content = message.serverContent;
                if (content?.interimInputTranscription?.text) {
                  sessionObj.latestInterimText = content.interimInputTranscription.text.trim();
                  safeSend({
                    type: 'interim_transcript',
                    text: sessionObj.latestInterimText,
                  });
                }
                if (content?.inputTranscription?.text) {
                  const chunk = content.inputTranscription.text.trim();
                  if (chunk) {
                    sessionObj.latestInterimText = '';
                    sessionObj.pendingTextBuffer = sessionObj.pendingTextBuffer
                      ? `${sessionObj.pendingTextBuffer} ${chunk}`.trim()
                      : chunk;
                    safeSend({ type: 'interim_transcript', text: sessionObj.pendingTextBuffer });
                    if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                    const endsWithSentence = /[.!?]$/.test(sessionObj.pendingTextBuffer);
                    sessionObj.flushTimer = setTimeout(
                      () => {
                        void flushTranscriptToVoice();
                      },
                      endsWithSentence ? 120 : 300,
                    );
                  }
                }
                const vaType = (message.voiceActivity as { type?: string; voiceActivityType?: string } | undefined)?.type ||
                  (message.voiceActivity as { voiceActivityType?: string } | undefined)?.voiceActivityType;
                if (
                  (vaType === 'ACTIVITY_END' ||
                    content?.generationComplete ||
                    content?.turnComplete) &&
                  (sessionObj.pendingTextBuffer.trim() || sessionObj.latestInterimText.trim())
                ) {
                  if (sessionObj.flushTimer) clearTimeout(sessionObj.flushTimer);
                  sessionObj.flushTimer = setTimeout(() => {
                    void flushTranscriptToVoice();
                  }, 60);
                }
              },
              onerror: (err) => {
                console.warn('Gemini Live STT error:', err);
                sessionObj.geminiSession = null;
              },
              onclose: () => {
                sessionObj.geminiSession = null;
              },
            },
          });
          if (sessionObj.closed || sessionObj.engine !== 'streaming-stt-tts') {
            try {
              gSession.close();
            } catch {
              // ignore
            }
          } else {
            sessionObj.geminiSession = gSession;
            // Flush any audio buffered while Live STT handshake was connecting
            while (sessionObj.pendingPcmQueue.length > 0) {
              const queued = sessionObj.pendingPcmQueue.shift();
              if (queued) {
                gSession.sendRealtimeInput({
                  audio: { data: queued, mimeType: 'audio/pcm;rate=16000' },
                });
              }
            }
            safeSend({ type: 'stt_ready', engine: sessionObj.engine });
          }
        } catch (err) {
          console.warn('Could not open gemini-3.5-transcribe-live session:', err);
          safeSend({
            type: 'stt_fallback',
            message: 'Using low-latency phrase streaming fallback.',
          });
        } finally {
          sessionObj.geminiConnecting = false;
        }
      };

      const closeGeminiLiveStt = () => {
        if (sessionObj.flushTimer) {
          clearTimeout(sessionObj.flushTimer);
          sessionObj.flushTimer = null;
        }
        sessionObj.pendingPcmQueue = [];
        clearRawPcmBuffer();
        if (sessionObj.geminiSession) {
          try {
            sessionObj.geminiSession.close();
          } catch {
            // ignore
          }
          sessionObj.geminiSession = null;
        }
      };

      safeSend({
        type: 'ready',
        engine: sessionObj.engine,
        speechToSpeechAvailable: Boolean(process.env.ELEVENLABS_API_KEY),
        twilioStreamConnected: Boolean(twilioLiveStreams.get(callSid)),
      });

      if (sessionObj.engine === 'streaming-stt-tts') {
        void ensureGeminiLiveStt();
      }

      ws.on('message', async (rawData) => {
        try {
          const msg = JSON.parse(rawData.toString()) as {
            type?: string;
            engine?: 'streaming-stt-tts' | 'speech-to-speech';
            voiceProvider?: string;
            voiceId?: string;
            stylePrompt?: string;
            baseVoiceName?: string;
            monitorSelf?: boolean;
            pcm16Base64?: string;
            wavBase64?: string;
            text?: string;
          };

          if (msg.type === 'config') {
            if (msg.voiceProvider) sessionObj.voiceProvider = msg.voiceProvider;
            if (typeof msg.voiceId === 'string') sessionObj.voiceId = msg.voiceId;
            if (typeof msg.stylePrompt === 'string') sessionObj.stylePrompt = msg.stylePrompt;
            if (msg.baseVoiceName) sessionObj.baseVoiceName = msg.baseVoiceName;
            if (typeof msg.monitorSelf === 'boolean') sessionObj.monitorSelf = msg.monitorSelf;
            if (msg.engine && msg.engine !== sessionObj.engine) {
              sessionObj.engine = msg.engine;
              sessionObj.sentNotice = false;
              if (msg.engine === 'streaming-stt-tts') {
                void ensureGeminiLiveStt();
              } else {
                closeGeminiLiveStt();
              }
            }
            return;
          }

          if (msg.type === 'switch_engine' && msg.engine) {
            sessionObj.engine = msg.engine;
            sessionObj.sentNotice = false;
            if (msg.engine === 'streaming-stt-tts') {
              void ensureGeminiLiveStt();
            } else {
              closeGeminiLiveStt();
            }
            safeSend({ type: 'engine_switched', engine: sessionObj.engine });
            return;
          }

          if (msg.type === 'barge_in') {
            const twilioStream = twilioLiveStreams.get(sessionObj.callSid);
            if (twilioStream?.bidirectional) {
              clearTwilioStreamAudio(twilioStream.ws, twilioStream.streamSid);
            } else if (
              sessionObj.callSid.startsWith('CA') &&
              process.env.TWILIO_ACCOUNT_SID &&
              process.env.TWILIO_AUTH_TOKEN &&
              sessionObj.baseUrl
            ) {
              const sid = process.env.TWILIO_ACCOUNT_SID;
              const authToken = process.env.TWILIO_AUTH_TOKEN;
              void fetch(
                `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Calls/${encodeURIComponent(sessionObj.callSid)}.json`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Basic ${Buffer.from(`${sid}:${authToken}`).toString('base64')}`,
                    'Content-Type': 'application/x-www-form-urlencoded',
                  },
                  body: new URLSearchParams({
                    Url: `${sessionObj.baseUrl}/api/twilio/twiml/live`,
                    Method: 'POST',
                  }),
                },
              ).catch(() => {});
            }
            return;
          }

          if (msg.type === 'flush_phrase') {
            await flushTranscriptToVoice(msg.text || undefined);
            return;
          }

          if (msg.type === 'speak_text' && msg.text) {
            await flushTranscriptToVoice(msg.text);
            return;
          }

          if (msg.type === 'mic_pcm16' && msg.pcm16Base64 && sessionObj.engine === 'streaming-stt-tts') {
            const pcmBuf = Buffer.from(msg.pcm16Base64, 'base64');
            if (pcmBuf.length > 0) {
              sessionObj.pendingRawPcmChunks.push(pcmBuf);
              sessionObj.pendingRawPcmBytes += pcmBuf.length;
              while (sessionObj.pendingRawPcmBytes > 384_000 && sessionObj.pendingRawPcmChunks.length > 1) {
                const dropped = sessionObj.pendingRawPcmChunks.shift();
                if (dropped) sessionObj.pendingRawPcmBytes -= dropped.length;
              }
            }
            if (!sessionObj.geminiSession && !sessionObj.geminiConnecting) {
              void ensureGeminiLiveStt();
            }
            if (sessionObj.geminiSession) {
              sessionObj.geminiSession.sendRealtimeInput({
                audio: { data: msg.pcm16Base64, mimeType: 'audio/pcm;rate=16000' },
              });
            } else {
              sessionObj.pendingPcmQueue.push(msg.pcm16Base64);
              if (sessionObj.pendingPcmQueue.length > 40) {
                sessionObj.pendingPcmQueue.shift();
              }
            }
            return;
          }

          if (msg.type === 's2s_utterance' && msg.wavBase64) {
            const wavBuf = Buffer.from(msg.wavBase64, 'base64');
            if (wavBuf.length < 400) return;

            const canUseElevenS2S =
              Boolean(process.env.ELEVENLABS_API_KEY) &&
              sessionObj.voiceProvider === 'elevenlabs' &&
              Boolean(sessionObj.voiceId && !sessionObj.voiceId.startsWith('gemini-'));

            if (canUseElevenS2S) {
              safeSend({ type: 'synthesizing', text: 'Direct speech-to-speech...' });
              const resS2S = await streamElevenLabsSpeechToSpeech({
                wavBuffer: wavBuf,
                voiceId: sessionObj.voiceId,
                callSid: sessionObj.callSid,
                baseUrl: sessionObj.baseUrl,
                browserWs: ws,
                sendPreviewToBrowser: sessionObj.mode === 'local-preview' || sessionObj.monitorSelf,
              });
              safeSend({
                type: 'spoken',
                text: '(Direct Speech-to-Speech)',
                provider: 'elevenlabs-s2s',
                estimatedCostCents: resS2S.estimatedCostCents,
              });
            } else {
              if (!sessionObj.sentNotice) {
                sessionObj.sentNotice = true;
                safeSend({
                  type: 'engine_notice',
                  message:
                    'Direct Speech-to-Speech uses ElevenLabs Voice Cloning (ELEVENLABS_API_KEY + clone in Voice Studio). Using your active cloned voice fallback automatically so you can still speak live.',
                });
              }
              const transcript = await transcribeAudioWithFallback('audio/wav', msg.wavBase64);
              if (transcript) {
                await flushTranscriptToVoice(transcript);
              }
            }
          }
        } catch (err) {
          console.warn('Browser live WS message error:', err);
          const formatted = formatFriendlyError(err, 'Live audio streaming error.');
          safeSend({ type: 'error', message: formatted.message });
        }
      });

      ws.on('close', () => {
        clearInterval(browserPingTimer);
        sessionObj.closed = true;
        closeGeminiLiveStt();
        if (browserLiveSessions.get(callSid)?.ws === ws) {
          browserLiveSessions.delete(callSid);
        }
      });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`RelayTone server running on http://0.0.0.0:${port}`);
  });
}

startServer();
