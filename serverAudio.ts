import type { WebSocket } from 'ws';

// Build ITU-T G.711 mu-law lookup tables for fast, exact conversion
const MULAW_TO_PCM16 = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const mu = ~i & 0xff;
  const sign = mu & 0x80;
  const exponent = (mu >> 4) & 0x07;
  const mantissa = mu & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  MULAW_TO_PCM16[i] = sign ? -sample : sample;
}

const MULAW_BIAS = 0x84;
const MULAW_MAX = 0x7fff;

export function linearToMulawSample(sample: number): number {
  let sign = (sample >> 8) & 0x80;
  let s = sample < 0 ? -sample : sample;
  if (s > MULAW_MAX) s = MULAW_MAX;
  s += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (s & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {
    // find highest set bit
  }
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function pcm16ToMulaw(samples: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = linearToMulawSample(samples[i]);
  }
  return out;
}

export function mulawToPcm16Buffer(mulaw: Buffer): Buffer {
  const out = Buffer.allocUnsafe(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) {
    out.writeInt16LE(MULAW_TO_PCM16[mulaw[i]], i * 2);
  }
  return out;
}

export function pcm16BufferToWav(pcmBuffer: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const bitsPerSample = 16;
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

export function mulawBufferToWav(mulawBuf: Buffer): Buffer {
  return pcm16BufferToWav(mulawToPcm16Buffer(mulawBuf), 8000, 1);
}

export function parseWavInfo(wav: Buffer): {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataOffset: number;
  dataLength: number;
} | null {
  if (wav.length < 44 || wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return null;
  }
  let offset = 12;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  while (offset + 8 <= wav.length) {
    const chunkId = wav.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= wav.length) {
      channels = wav.readUInt16LE(bodyStart + 2) || 1;
      sampleRate = wav.readUInt32LE(bodyStart + 4) || 24000;
      bitsPerSample = wav.readUInt16LE(bodyStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLength = Math.min(chunkSize, Math.max(0, wav.length - bodyStart));
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) return null;
  return { sampleRate, channels, bitsPerSample, dataOffset, dataLength };
}

export function resamplePcm16Mono(samples: Int16Array, fromRate: number, toRate: number): Int16Array {
  if (fromRate === toRate || samples.length === 0) return samples;
  if (fromRate === 24000 && toRate === 8000) {
    // Clean 3:1 box-averaged downsample for crisp 24kHz -> 8kHz telephony audio
    const outLen = Math.floor(samples.length / 3);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = i * 3;
      out[i] = Math.round((samples[idx] + samples[idx + 1] + samples[idx + 2]) / 3);
    }
    return out;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(samples.length - 1, idx + 1)] ?? s0;
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

export function wavOrPcmToMulaw8k(buf: Buffer, defaultSampleRate = 24000): Buffer {
  const wavInfo = parseWavInfo(buf);
  let rawPcm: Buffer;
  let sampleRate = defaultSampleRate;
  let channels = 1;

  if (wavInfo) {
    rawPcm = buf.subarray(wavInfo.dataOffset, wavInfo.dataOffset + wavInfo.dataLength);
    sampleRate = wavInfo.sampleRate;
    channels = wavInfo.channels;
  } else {
    rawPcm = buf;
  }

  const usableBytes = rawPcm.length - (rawPcm.length % (2 * channels));
  const frameCount = Math.floor(usableBytes / (2 * channels));
  const mono = new Int16Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    if (channels === 1) {
      mono[i] = rawPcm.readInt16LE(i * 2);
    } else {
      let sum = 0;
      for (let c = 0; c < channels; c++) {
        sum += rawPcm.readInt16LE((i * channels + c) * 2);
      }
      mono[i] = Math.round(sum / channels);
    }
  }

  const resampled = resamplePcm16Mono(mono, sampleRate, 8000);
  return pcm16ToMulaw(resampled);
}

export function sendMulawToTwilioStream(ws: WebSocket, streamSid: string, mulawBuf: Buffer): void {
  if (!streamSid || ws.readyState !== ws.OPEN || mulawBuf.length === 0) return;
  // 320 bytes = 40ms of 8kHz 8-bit mu-law audio per WebSocket message
  const chunkSize = 320;
  for (let offset = 0; offset < mulawBuf.length; offset += chunkSize) {
    const chunk = mulawBuf.subarray(offset, offset + chunkSize);
    ws.send(
      JSON.stringify({
        event: 'media',
        streamSid,
        media: { payload: chunk.toString('base64') },
      }),
    );
  }
}

export function clearTwilioStreamAudio(ws: WebSocket, streamSid: string): void {
  if (!streamSid || ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ event: 'clear', streamSid }));
}
