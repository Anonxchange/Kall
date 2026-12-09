import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Phone,
  PhoneOff,
  PhoneIncoming,
  Play,
  Sparkles,
  Volume2,
  Search,
  Send,
  Clock,
  CheckCircle2,
  AlertCircle,
  Mic,
  Square,
  Radio,
  Zap,
  Info,
} from 'lucide-react';
import type {
  CallLog,
  CallStatusEvent,
  Contact,
  LiveSpeechEngine,
  ProviderStatus,
  VoiceScript,
  WorkspaceConfig,
} from '../types';
import { blobToBase64, decodeBase64ToBytes, readJsonResponse } from '../utils/http';
import {
  decodeMulawBytesToFloat32,
  downsampleFloat32ToPcm16Bytes,
  encodePcm16BytesAsWav,
  uint8ToBase64,
} from '../utils/audioCodec';
import { playHangupTone, startOutboundRingback, unlockAudio } from '../utils/ringtone';

interface DialerPanelProps {
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  contacts: Contact[];
  callLogs: CallLog[];
  scripts: VoiceScript[];
  prefillPhone: string;
  prefillName: string;
  onClearPrefill: () => void;
  lastCallStatus?: (CallStatusEvent & { seq: number }) | null;
  acceptedIncomingCall?: {
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phone: string;
    name: string;
    startedAt: number;
    seq: number;
  } | null;
  onClearAcceptedIncoming?: () => void;
  onTestIncomingRing?: () => Promise<void>;
  getToken: () => Promise<string>;
  onCreateCallLog: (entry: {
    contactPhone: string;
    contactName: string;
    status: CallLog['status'];
    voiceMode: CallLog['voiceMode'];
    scriptText: string;
    durationSec: number;
    telephonyProvider: string;
    voiceProvider: string;
    providerCallId: string;
    estimatedCostCents: number;
  }) => Promise<string>;
  onUpdateCallLog: (
    callId: string,
    patch: Partial<Pick<CallLog, 'status' | 'durationSec' | 'scriptText' | 'estimatedCostCents'>>,
  ) => Promise<void>;
}

const LIVE_ENGINE_STORAGE_KEY = 'relaytone_live_engine';

export function DialerPanel({
  workspace,
  providerStatus,
  contacts,
  callLogs,
  scripts,
  prefillPhone,
  prefillName,
  onClearPrefill,
  lastCallStatus,
  acceptedIncomingCall,
  onClearAcceptedIncoming,
  onTestIncomingRing,
  getToken,
  onCreateCallLog,
  onUpdateCallLog,
}: DialerPanelProps) {
  const [toPhone, setToPhone] = useState(prefillPhone || '');
  const [contactName, setContactName] = useState(prefillName || '');
  const [scriptText, setScriptText] = useState('');
  const [showOptionalText, setShowOptionalText] = useState(false);
  const [livePhrase, setLivePhrase] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pstn' | 'local-preview'>('all');
  const [calling, setCalling] = useState(false);
  const [testingRing, setTestingRing] = useState(false);
  const [previewOnly, setPreviewOnly] = useState(false);
  const [liveEngine, setLiveEngine] = useState<LiveSpeechEngine>(() => {
    try {
      const saved = window.localStorage.getItem(LIVE_ENGINE_STORAGE_KEY);
      if (saved === 'speech-to-speech' || saved === 'streaming-stt-tts') return saved;
    } catch {
      // ignore
    }
    return 'streaming-stt-tts';
  });
  const [speaking, setSpeaking] = useState(false);
  const [micRecording, setMicRecording] = useState(false);
  const [micSpeechDetected, setMicSpeechDetected] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [callerSpeaking, setCallerSpeaking] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [twilioStreamConnected, setTwilioStreamConnected] = useState<boolean | null>(null);
  const [liveCaption, setLiveCaption] = useState('');
  const [engineNotice, setEngineNotice] = useState('');
  const [preCallRecording, setPreCallRecording] = useState(false);
  const [openingAudio, setOpeningAudio] = useState<{
    base64: string;
    mimeType: string;
    durationSec: number;
  } | null>(null);
  const [lastSpokenText, setLastSpokenText] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [activeCall, setActiveCall] = useState<{
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phase: 'ringing' | 'connected';
    startedAt: number;
    phone: string;
    name: string;
    accumulatedCostCents: number;
  } | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [lastAudioUrl, setLastAudioUrl] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeCallRef = useRef(activeCall);
  activeCallRef.current = activeCall;
  const micRecordingRef = useRef(micRecording);
  micRecordingRef.current = micRecording;
  const liveEngineRef = useRef<LiveSpeechEngine>(liveEngine);
  liveEngineRef.current = liveEngine;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;

  const liveWsRef = useRef<WebSocket | null>(null);
  const sttFallbackRef = useRef(false);
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const nextPlaybackTimeRef = useRef<number>(0);
  const previewDuckUntilRef = useRef<number>(0);
  const callerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const micStreamSessionRef = useRef<{
    active: boolean;
    stream: MediaStream;
    captureCtx: AudioContext | null;
    processor: ScriptProcessorNode | null;
    silentGain: GainNode | null;
    preRoll: Uint8Array[];
    pendingWsChunks: Uint8Array[];
    utteranceChunks: Uint8Array[];
    speechDetected: boolean;
    lastVoiceAt: number;
    silenceSince: number;
    segmentStartedAt: number;
    noiseFloor: number;
  } | null>(null);

  const preCallRecorderRef = useRef<MediaRecorder | null>(null);
  const preCallChunksRef = useRef<Blob[]>([]);
  const preCallStartedAtRef = useRef<number>(0);
  const outboundRingStopRef = useRef<(() => void) | null>(null);
  const pendingOpeningClipRef = useRef<{ base64: string; mimeType: string } | null>(null);
  const finalizedLogIdsRef = useRef<Set<string>>(new Set());
  const autoMicStartedForCallRef = useRef<string>('');
  const preWarmedStreamRef = useRef<MediaStream | null>(null);
  const handledStatusSeqRef = useRef<number>(0);

  const elevenS2sConfigured = Boolean(
    providerStatus?.speechToSpeechAvailable &&
      workspace?.voiceProvider === 'elevenlabs' &&
      workspace?.voiceId &&
      !workspace.voiceId.startsWith('gemini-'),
  );

  const handleSelectEngine = (nextEngine: LiveSpeechEngine) => {
    setLiveEngine(nextEngine);
    liveEngineRef.current = nextEngine;
    setEngineNotice('');
    setLiveCaption('');
    try {
      window.localStorage.setItem(LIVE_ENGINE_STORAGE_KEY, nextEngine);
    } catch {
      // ignore
    }
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(
        JSON.stringify({
          type: 'switch_engine',
          engine: nextEngine,
        }),
      );
    }
  };

  const stopOutboundRing = () => {
    if (outboundRingStopRef.current) {
      outboundRingStopRef.current();
      outboundRingStopRef.current = null;
    }
  };

  const safeUpdateCallLog = async (
    logId: string,
    patch: Partial<Pick<CallLog, 'status' | 'durationSec' | 'scriptText' | 'estimatedCostCents'>>,
  ) => {
    if (!logId || finalizedLogIdsRef.current.has(logId)) return;
    if (patch.status === 'completed' || patch.status === 'failed') {
      finalizedLogIdsRef.current.add(logId);
    }
    const cleanPatch = { ...patch };
    if (typeof cleanPatch.scriptText === 'string') {
      cleanPatch.scriptText = cleanPatch.scriptText.trim().slice(0, 2000) || 'Live cloned-voice call';
    }
    if (typeof cleanPatch.durationSec === 'number') {
      cleanPatch.durationSec = Math.max(0, Math.min(86400, Math.floor(cleanPatch.durationSec)));
    }
    if (typeof cleanPatch.estimatedCostCents === 'number') {
      cleanPatch.estimatedCostCents = Math.max(0, Math.min(100000, Number(cleanPatch.estimatedCostCents) || 0));
    }
    await onUpdateCallLog(logId, cleanPatch);
  };

  const scheduleMulawPlayback = (mulawBase64: string, isSelfPreview: boolean) => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      if (!playbackCtxRef.current || playbackCtxRef.current.state === 'closed') {
        playbackCtxRef.current = new AudioCtx();
        nextPlaybackTimeRef.current = 0;
      }
      const ctx = playbackCtxRef.current;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const mulawBytes = decodeBase64ToBytes(mulawBase64);
      if (mulawBytes.length === 0) return;
      const float32 = decodeMulawBytesToFloat32(mulawBytes);
      const buffer = ctx.createBuffer(1, float32.length, 8000);
      buffer.getChannelData(0).set(float32);

      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      const startAt = Math.max(now + 0.01, nextPlaybackTimeRef.current);
      source.start(startAt);
      nextPlaybackTimeRef.current = startAt + buffer.duration;

      if (isSelfPreview) {
        const remainingMs = Math.max(0, (nextPlaybackTimeRef.current - now) * 1000);
        previewDuckUntilRef.current = Math.max(previewDuckUntilRef.current, Date.now() + remainingMs + 220);
      } else {
        setCallerSpeaking(true);
        if (callerTimerRef.current) clearTimeout(callerTimerRef.current);
        callerTimerRef.current = setTimeout(() => setCallerSpeaking(false), 450);
      }
    } catch {
      // ignore playback error
    }
  };

  const closeLiveWs = () => {
    if (liveWsRef.current) {
      try {
        liveWsRef.current.close();
      } catch {
        // ignore
      }
      liveWsRef.current = null;
    }
    if (playbackCtxRef.current && playbackCtxRef.current.state !== 'closed') {
      void playbackCtxRef.current.close().catch(() => {});
    }
    playbackCtxRef.current = null;
    nextPlaybackTimeRef.current = 0;
    previewDuckUntilRef.current = 0;
    if (callerTimerRef.current) {
      clearTimeout(callerTimerRef.current);
      callerTimerRef.current = null;
    }
    setCallerSpeaking(false);
    setWsConnected(false);
    setTwilioStreamConnected(null);
    setLiveCaption('');
    sttFallbackRef.current = false;
  };

  useEffect(() => {
    if (prefillPhone) {
      setToPhone(prefillPhone);
      setContactName(prefillName || '');
      onClearPrefill();
    }
  }, [prefillPhone, prefillName, onClearPrefill]);

  useEffect(() => {
    if (acceptedIncomingCall) {
      stopOutboundRing();
      setErrorMsg('');
      setEngineNotice('');
      setActiveCall({
        logId: acceptedIncomingCall.logId,
        providerCallId: acceptedIncomingCall.providerCallId || 'local',
        mode: acceptedIncomingCall.mode,
        phase: 'connected',
        startedAt: acceptedIncomingCall.startedAt,
        phone: acceptedIncomingCall.phone,
        name: acceptedIncomingCall.name,
        accumulatedCostCents: 0,
      });
      setLastSpokenText('');
      onClearAcceptedIncoming?.();
    }
  }, [acceptedIncomingCall, onClearAcceptedIncoming]);

  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      setElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - activeCall.startedAt) / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [activeCall]);

  useEffect(() => {
    return () => {
      stopOutboundRing();
      stopLiveMicSession();
      closeLiveWs();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (lastAudioUrl) URL.revokeObjectURL(lastAudioUrl);
    };
  }, [lastAudioUrl]);

  const playBase64Audio = (base64: string, mimeType: string) => {
    const bytes = decodeBase64ToBytes(base64);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType || 'audio/wav' });
    const url = URL.createObjectURL(blob);
    setLastAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return url;
    });
    if (audioRef.current) {
      audioRef.current.src = url;
      void audioRef.current.play().catch(() => {});
    }
  };

  const handleSelectContact = (contactId: string) => {
    const found = contacts.find((c) => c.id === contactId);
    if (found) {
      setToPhone(found.phone);
      setContactName(found.name);
    }
  };

  const handleAiDraft = async () => {
    setErrorMsg('');
    setDrafting(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/ai/draft', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          kind: 'call-script',
          context: scriptText || `Calling ${contactName || toPhone || 'a customer'} for follow-up`,
          ownerName: workspace?.ownerName || 'the business owner',
        }),
      });
      const data = await readJsonResponse<{ draft?: string; error?: string }>(resp);
      if (!resp.ok || !data.draft) {
        throw new Error(data.error || 'Could not draft script.');
      }
      setScriptText(data.draft);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Script drafting failed.');
    } finally {
      setDrafting(false);
    }
  };

  const handleTogglePreCallVoice = async () => {
    setErrorMsg('');
    if (preCallRecording) {
      preCallRecorderRef.current?.stop();
      setPreCallRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      preCallChunksRef.current = [];
      preCallStartedAtRef.current = Date.now();
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) preCallChunksRef.current.push(e.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(preCallChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size === 0) return;
        const base64 = await blobToBase64(blob);
        const durationSec = Math.max(1, Math.round((Date.now() - preCallStartedAtRef.current) / 1000));
        setOpeningAudio({
          base64,
          mimeType: blob.type || 'audio/webm',
          durationSec,
        });
      };
      preCallRecorderRef.current = recorder;
      recorder.start(250);
      setPreCallRecording(true);
    } catch {
      setErrorMsg('Microphone permission is required to record an opening voice greeting.');
    }
  };

  // Handle SSE call_status transitions for active outbound calls
  useEffect(() => {
    if (!lastCallStatus || !activeCall) return;
    if (handledStatusSeqRef.current === lastCallStatus.seq) return;
    if (!activeCall.providerCallId || activeCall.providerCallId !== lastCallStatus.providerCallId) return;

    if (lastCallStatus.status === 'active' && activeCall.phase === 'ringing') {
      handledStatusSeqRef.current = lastCallStatus.seq;
      stopOutboundRing();
      setActiveCall((prev) =>
        prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
      );
      void safeUpdateCallLog(activeCall.logId, { status: 'active' });
      if (pendingOpeningClipRef.current) {
        const clip = pendingOpeningClipRef.current;
        pendingOpeningClipRef.current = null;
        if (activeCall.mode === 'local-preview') {
          playBase64Audio(clip.base64, clip.mimeType);
        }
      }
    } else if (lastCallStatus.status === 'completed' || lastCallStatus.status === 'failed') {
      handledStatusSeqRef.current = lastCallStatus.seq;
      stopOutboundRing();
      stopLiveMicSession();
      closeLiveWs();
      playHangupTone();
      const dur = activeCall.phase === 'connected' ? Math.max(1, Math.floor((Date.now() - activeCall.startedAt) / 1000)) : 0;
      void safeUpdateCallLog(activeCall.logId, {
        status: lastCallStatus.status === 'failed' ? 'failed' : 'completed',
        durationSec: dur,
      });
      if (activeCall.phase === 'ringing') {
        setErrorMsg(
          lastCallStatus.rawStatus
            ? `Call ended before answer (${lastCallStatus.rawStatus}).`
            : 'Call was not answered.',
        );
      }
      pendingOpeningClipRef.current = null;
      activeCallRef.current = null;
      setActiveCall(null);
      setLastSpokenText('');
    }
  }, [lastCallStatus, activeCall]);

  // Poll carrier call status during ringing (1.5s) and connected PSTN calls (2.5s) so hangups never go stale
  useEffect(() => {
    if (!activeCall) return;

    if (activeCall.mode === 'local-preview') {
      if (activeCall.phase !== 'ringing') return;
      const previewTimer = setTimeout(() => {
        stopOutboundRing();
        setActiveCall((prev) =>
          prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
        );
        if (pendingOpeningClipRef.current) {
          const clip = pendingOpeningClipRef.current;
          pendingOpeningClipRef.current = null;
          playBase64Audio(clip.base64, clip.mimeType);
        }
      }, 2200);
      return () => clearTimeout(previewTimer);
    }

    if (!activeCall.providerCallId || activeCall.providerCallId === 'local') return;

    let cancelled = false;
    const pollStatus = async () => {
      const call = activeCallRef.current;
      if (!call || cancelled) return;
      try {
        const token = await getToken();
        const resp = await fetch(`/api/calls/${encodeURIComponent(call.providerCallId)}/status?live=1`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!resp.ok || cancelled) return;
        const data = await readJsonResponse<{ status?: string; rawStatus?: string; duration?: number }>(resp);
        if (cancelled) return;

        if (data.status === 'active' && call.phase === 'ringing') {
          stopOutboundRing();
          setActiveCall((prev) =>
            prev ? { ...prev, phase: 'connected', startedAt: Date.now() } : null,
          );
          await safeUpdateCallLog(call.logId, { status: 'active' });
          pendingOpeningClipRef.current = null;
        } else if (data.status === 'completed' || data.status === 'failed') {
          stopOutboundRing();
          stopLiveMicSession();
          closeLiveWs();
          playHangupTone();
          const computedDur =
            typeof data.duration === 'number' && data.duration > 0
              ? data.duration
              : call.phase === 'connected'
                ? Math.max(1, Math.floor((Date.now() - call.startedAt) / 1000))
                : 0;
          await safeUpdateCallLog(call.logId, {
            status: data.status === 'failed' ? 'failed' : 'completed',
            durationSec: computedDur,
          });
          setErrorMsg(
            call.phase === 'ringing'
              ? data.rawStatus
                ? `Call ${data.rawStatus}.`
                : 'Recipient did not answer.'
              : data.rawStatus && data.rawStatus !== 'completed'
                ? `Call ended (${data.rawStatus}).`
                : 'Call ended on carrier.',
          );
          pendingOpeningClipRef.current = null;
          activeCallRef.current = null;
          setActiveCall(null);
          setLastSpokenText('');
        }
      } catch {
        // Retry next tick
      }
    };

    const intervalMs = activeCall.phase === 'ringing' ? 1500 : 2500;
    const interval = setInterval(() => {
      void pollStatus();
    }, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [activeCall?.logId, activeCall?.phase, activeCall?.mode, activeCall?.providerCallId, getToken]);

  // Open two-way live WebSocket as soon as call connects (with automatic reconnect if dropped)
  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      closeLiveWs();
      return;
    }

    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const callSid = activeCall.providerCallId || 'local';
    const callMode = activeCall.mode;

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer) return;
      const current = activeCallRef.current;
      if (!current || current.phase !== 'connected') return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!cancelled && activeCallRef.current?.phase === 'connected') {
          void openWs();
        }
      }, 1200);
    };

    const openWs = async () => {
      try {
        const token = await getToken();
        if (cancelled) return;
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const params = new URLSearchParams({
          token,
          callSid,
          engine: liveEngineRef.current,
          voiceProvider: workspaceRef.current?.voiceProvider || '',
          voiceId: workspaceRef.current?.voiceId || '',
          baseVoiceName: workspaceRef.current?.baseVoiceName || 'Charon',
          mode: callMode,
        });
        const ws = new WebSocket(`${proto}//${window.location.host}/api/calls/live-ws?${params.toString()}`);
        liveWsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) {
            ws.close();
            return;
          }
          setWsConnected(true);
          ws.send(
            JSON.stringify({
              type: 'config',
              engine: liveEngineRef.current,
              voiceProvider: workspaceRef.current?.voiceProvider || '',
              voiceId: workspaceRef.current?.voiceId || '',
              stylePrompt: workspaceRef.current?.voiceStylePrompt || '',
              baseVoiceName: workspaceRef.current?.baseVoiceName || 'Charon',
              monitorSelf: callMode === 'local-preview',
            }),
          );
          const pendingMic = micStreamSessionRef.current?.pendingWsChunks;
          if (pendingMic && pendingMic.length > 0 && liveEngineRef.current === 'streaming-stt-tts') {
            while (pendingMic.length > 0) {
              const chunk = pendingMic.shift();
              if (chunk && chunk.byteLength > 0) {
                ws.send(JSON.stringify({ type: 'mic_pcm16', pcm16Base64: uint8ToBase64(chunk) }));
              }
            }
          }
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data as string) as {
              type?: string;
              status?: string;
              text?: string;
              message?: string;
              mulawBase64?: string;
              estimatedCostCents?: number;
              twilioStreamConnected?: boolean;
              connected?: boolean;
            };
            if (msg.type === 'ready') {
              if (typeof msg.twilioStreamConnected === 'boolean') {
                setTwilioStreamConnected(msg.twilioStreamConnected);
              }
            } else if (msg.type === 'twilio_stream_status' && typeof msg.connected === 'boolean') {
              setTwilioStreamConnected(msg.connected);
            } else if (msg.type === 'caller_audio' && msg.mulawBase64) {
              scheduleMulawPlayback(msg.mulawBase64, false);
            } else if (msg.type === 'preview_audio' && msg.mulawBase64) {
              scheduleMulawPlayback(msg.mulawBase64, true);
            } else if (msg.type === 'interim_transcript' && msg.text) {
              setLiveCaption(msg.text);
            } else if (msg.type === 'synthesizing') {
              setSpeaking(true);
            } else if (msg.type === 'spoken') {
              setSpeaking(false);
              setLiveCaption('');
              if (msg.text) setLastSpokenText(msg.text);
              const call = activeCallRef.current;
              if (call) {
                const nextCost = Number(
                  (call.accumulatedCostCents + (msg.estimatedCostCents || 0)).toFixed(3),
                );
                setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
                void safeUpdateCallLog(call.logId, {
                  scriptText: msg.text || call.name || 'Live voice call',
                  estimatedCostCents: nextCost,
                });
              }
            } else if (msg.type === 'call_ended') {
              cancelled = true;
              setSpeaking(false);
              stopOutboundRing();
              stopLiveMicSession();
              const call = activeCallRef.current;
              activeCallRef.current = null;
              closeLiveWs();
              playHangupTone();
              if (call) {
                const dur = Math.max(1, Math.floor((Date.now() - call.startedAt) / 1000));
                void safeUpdateCallLog(call.logId, {
                  status: msg.status === 'failed' ? 'failed' : 'completed',
                  durationSec: dur,
                });
              }
              if (msg.message) setErrorMsg(msg.message);
              pendingOpeningClipRef.current = null;
              setActiveCall(null);
              setLastSpokenText('');
            } else if (msg.type === 'stt_fallback') {
              sttFallbackRef.current = true;
              if (msg.message) setEngineNotice(msg.message);
            } else if (msg.type === 'engine_notice' && msg.message) {
              setEngineNotice(msg.message);
            } else if (msg.type === 'error' && msg.message) {
              setSpeaking(false);
              setErrorMsg(msg.message);
            }
          } catch {
            // ignore malformed WS frame
          }
        };

        ws.onclose = () => {
          setWsConnected(false);
          if (liveWsRef.current === ws) liveWsRef.current = null;
          scheduleReconnect();
        };
      } catch {
        setWsConnected(false);
        scheduleReconnect();
      }
    };

    void openWs();
    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      closeLiveWs();
    };
  }, [activeCall?.logId, activeCall?.phase, getToken]);

  const handleStartCall = async () => {
    setErrorMsg('');
    setEngineNotice('');
    const targetPhone = toPhone.trim();
    if (!targetPhone && !previewOnly) {
      setErrorMsg('Enter a recipient phone number to call.');
      return;
    }
    const dialPhone = targetPhone || 'Local Preview';
    unlockAudio();
    stopOutboundRing();
    outboundRingStopRef.current = startOutboundRingback();
    setCalling(true);

    if (!preWarmedStreamRef.current && navigator.mediaDevices?.getUserMedia) {
      void navigator.mediaDevices
        .getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        .then((stream) => {
          preWarmedStreamRef.current = stream;
        })
        .catch(() => {});
    }

    try {
      const token = await getToken();
      const resp = await fetch('/api/calls/outbound', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          toPhone: dialPhone,
          scriptText: scriptText.trim(),
          audioBase64: openingAudio?.base64,
          mimeType: openingAudio?.mimeType,
          voiceProvider: workspace?.voiceProvider,
          voiceId: workspace?.voiceId,
          stylePrompt: workspace?.voiceStylePrompt,
          baseVoiceName: workspace?.baseVoiceName,
          previewOnly,
        }),
      });
      const data = await readJsonResponse<{
        mode?: 'pstn' | 'local-preview';
        telephonyProvider?: string;
        voiceProvider?: string;
        providerCallId?: string;
        transcript?: string;
        audioBase64?: string;
        mimeType?: string;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not initiate call.');
      }

      if (data.audioBase64 && data.mimeType) {
        pendingOpeningClipRef.current = { base64: data.audioBase64, mimeType: data.mimeType };
      } else {
        pendingOpeningClipRef.current = null;
      }
      if (data.transcript) {
        setLastSpokenText(data.transcript);
      }
      setOpeningAudio(null);

      const mode = data.mode || 'local-preview';
      const logId = await onCreateCallLog({
        contactPhone: dialPhone,
        contactName: contactName.trim(),
        status: mode === 'pstn' ? 'ringing' : 'local-preview',
        voiceMode: 'cloned-live',
        scriptText: data.transcript || scriptText.trim() || 'Live mic voice call',
        durationSec: 0,
        telephonyProvider: data.telephonyProvider || 'browser-audio',
        voiceProvider: data.voiceProvider || workspace?.voiceProvider || 'gemini-voice-design',
        providerCallId: data.providerCallId || '',
        estimatedCostCents: data.estimatedCostCents ?? 0,
      });

      setActiveCall({
        logId,
        providerCallId: data.providerCallId || 'local',
        mode,
        phase: 'ringing',
        startedAt: Date.now(),
        phone: dialPhone,
        name: contactName.trim(),
        accumulatedCostCents: data.estimatedCostCents ?? 0,
      });
    } catch (err) {
      stopOutboundRing();
      if (preWarmedStreamRef.current) {
        preWarmedStreamRef.current.getTracks().forEach((t) => t.stop());
        preWarmedStreamRef.current = null;
      }
      pendingOpeningClipRef.current = null;
      setErrorMsg(err instanceof Error ? err.message : 'Outbound call failed.');
    } finally {
      setCalling(false);
    }
  };

  const handleMidCallSpeak = async (textToSpeak: string) => {
    if (!activeCall || !textToSpeak.trim()) return;
    setErrorMsg('');
    const phrase = textToSpeak.trim();

    // Fast path over live WebSocket when active
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      setSpeaking(true);
      liveWsRef.current.send(JSON.stringify({ type: 'speak_text', text: phrase }));
      setLivePhrase('');
      return;
    }

    setSpeaking(true);
    try {
      const token = await getToken();
      const resp = await fetch(`/api/calls/${encodeURIComponent(activeCall.providerCallId)}/speak`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text: phrase,
          voiceProvider: workspace?.voiceProvider,
          voiceId: workspace?.voiceId,
          stylePrompt: workspace?.voiceStylePrompt,
          baseVoiceName: workspace?.baseVoiceName,
        }),
      });
      const data = await readJsonResponse<{
        audioBase64?: string;
        mimeType?: string;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Could not synthesize live phrase.');
      }
      if (data.audioBase64 && data.mimeType && activeCall.mode === 'local-preview') {
        playBase64Audio(data.audioBase64, data.mimeType);
      }
      const nextCost = Number((activeCall.accumulatedCostCents + (data.estimatedCostCents || 0)).toFixed(3));
      setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
      await safeUpdateCallLog(activeCall.logId, {
        scriptText: phrase,
        estimatedCostCents: nextCost,
      });
      setLivePhrase('');
      setLastSpokenText(phrase);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Speak failed.');
    } finally {
      setSpeaking(false);
    }
  };

  const sendWavUtteranceFallbackHttp = async (wavBytes: Uint8Array, isManual: boolean) => {
    const call = activeCallRef.current;
    if (!call || wavBytes.byteLength < 600) return;
    setSpeaking(true);
    try {
      const token = await getToken();
      const resp = await fetch(
        `/api/calls/${encodeURIComponent(call.providerCallId)}/speak-audio`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            audioBase64: uint8ToBase64(wavBytes),
            mimeType: 'audio/wav',
            voiceProvider: workspaceRef.current?.voiceProvider,
            voiceId: workspaceRef.current?.voiceId,
            stylePrompt: workspaceRef.current?.voiceStylePrompt,
            baseVoiceName: workspaceRef.current?.baseVoiceName,
          }),
        },
      );
      const data = await readJsonResponse<{
        transcript?: string;
        audioBase64?: string;
        mimeType?: string;
        estimatedCostCents?: number;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        if (!isManual && resp.status === 400 && data.error?.includes('No clear speech')) {
          return;
        }
        throw new Error(data.error || 'Could not convert speech.');
      }
      if (data.audioBase64 && data.mimeType && call.mode === 'local-preview') {
        playBase64Audio(data.audioBase64, data.mimeType);
      }
      if (data.transcript) setLastSpokenText(data.transcript);
      const nextCost = Number(
        (call.accumulatedCostCents + (data.estimatedCostCents || 0)).toFixed(3),
      );
      setActiveCall((prev) => (prev ? { ...prev, accumulatedCostCents: nextCost } : null));
      await safeUpdateCallLog(call.logId, {
        scriptText: data.transcript || call.name || 'Live mic voice',
        estimatedCostCents: nextCost,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Mic conversion failed.');
    } finally {
      setSpeaking(false);
    }
  };

  const flushUtteranceChunks = (isManual: boolean) => {
    const session = micStreamSessionRef.current;
    if (!session) return;

    if (
      liveEngineRef.current === 'streaming-stt-tts' &&
      !sttFallbackRef.current &&
      liveWsRef.current &&
      liveWsRef.current.readyState === WebSocket.OPEN
    ) {
      liveWsRef.current.send(JSON.stringify({ type: 'flush_phrase' }));
      return;
    }

    if (session.utteranceChunks.length === 0) return;
    const chunksToSend = session.utteranceChunks;
    session.utteranceChunks = [];
    session.speechDetected = false;
    session.silenceSince = 0;
    session.segmentStartedAt = Date.now();
    setMicSpeechDetected(false);

    const wavBytes = encodePcm16BytesAsWav(chunksToSend, 16000);
    if (wavBytes.byteLength < 1000) return;

    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      setSpeaking(true);
      liveWsRef.current.send(
        JSON.stringify({
          type: 's2s_utterance',
          wavBase64: uint8ToBase64(wavBytes),
        }),
      );
    } else {
      void sendWavUtteranceFallbackHttp(wavBytes, isManual);
    }
  };

  function stopLiveMicSession() {
    if (preWarmedStreamRef.current) {
      preWarmedStreamRef.current.getTracks().forEach((t) => t.stop());
      preWarmedStreamRef.current = null;
    }
    const session = micStreamSessionRef.current;
    if (!session) return;
    session.active = false;
    try {
      session.processor?.disconnect();
      session.silentGain?.disconnect();
    } catch {
      // ignore
    }
    session.stream.getTracks().forEach((t) => t.stop());
    if (session.captureCtx && session.captureCtx.state !== 'closed') {
      void session.captureCtx.close().catch(() => {});
    }
    micStreamSessionRef.current = null;
    setMicRecording(false);
    setMicSpeechDetected(false);
    setMicLevel(0);
  }

  const startLiveMicSession = async () => {
    if (!activeCallRef.current || micStreamSessionRef.current?.active) return;
    setErrorMsg('');
    try {
      const preWarmed = preWarmedStreamRef.current;
      preWarmedStreamRef.current = null;
      const stream =
        preWarmed && preWarmed.getAudioTracks().some((t) => t.readyState === 'live')
          ? preWarmed
          : await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
            });
      if (!activeCallRef.current || activeCallRef.current.phase !== 'connected') {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const captureCtx = new AudioCtx();
      await captureCtx.resume().catch(() => {});
      const source = captureCtx.createMediaStreamSource(stream);
      const processor = captureCtx.createScriptProcessor(2048, 1, 1);
      const silentGain = captureCtx.createGain();
      silentGain.gain.value = 0;

      const session = {
        active: true,
        stream,
        captureCtx,
        processor,
        silentGain,
        preRoll: [] as Uint8Array[],
        pendingWsChunks: [] as Uint8Array[],
        utteranceChunks: [] as Uint8Array[],
        speechDetected: false,
        lastVoiceAt: 0,
        silenceSince: 0,
        segmentStartedAt: Date.now(),
        noiseFloor: 0.0025,
      };
      micStreamSessionRef.current = session;
      setMicRecording(true);
      setMicSpeechDetected(false);

      processor.onaudioprocess = (e) => {
        if (!session.active) return;
        const call = activeCallRef.current;
        if (!call || call.phase !== 'connected') return;

        // Avoid feeding local-preview speaker output back into laptop mic
        if (call.mode === 'local-preview' && Date.now() < previewDuckUntilRef.current) {
          setMicLevel(0);
          return;
        }
        if (
          call.mode === 'local-preview' &&
          audioRef.current &&
          !audioRef.current.paused
        ) {
          setMicLevel(0);
          return;
        }

        const input = e.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) {
          sumSq += input[i] * input[i];
        }
        const rms = Math.sqrt(sumSq / Math.max(1, input.length));
        setMicLevel(Math.min(100, Math.round(rms * 850)));

        const threshold = Math.max(0.0035, session.noiseFloor * 1.75);
        const now = Date.now();
        const isVoice = rms > threshold;
        const justStartedSpeech = isVoice && !session.speechDetected;
        if (isVoice) {
          session.lastVoiceAt = now;
          if (!session.speechDetected) {
            session.speechDetected = true;
            session.segmentStartedAt = now;
            setMicSpeechDetected(true);
          }
          session.silenceSince = 0;
        } else {
          session.noiseFloor = Math.min(0.008, session.noiseFloor * 0.94 + rms * 0.06);
        }

        const pcm16Bytes = downsampleFloat32ToPcm16Bytes(input, captureCtx.sampleRate, 16000);
        const wsOpen = Boolean(liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN);

        // Path A: Continuous PCM16 stream to Gemini Live STT (1.05s trailing silence + flush on pause)
        if (liveEngineRef.current === 'streaming-stt-tts' && !sttFallbackRef.current) {
          if (justStartedSpeech && session.preRoll.length > 0) {
            for (const preChunk of session.preRoll) {
              if (wsOpen) {
                liveWsRef.current!.send(
                  JSON.stringify({ type: 'mic_pcm16', pcm16Base64: uint8ToBase64(preChunk) }),
                );
              } else {
                session.pendingWsChunks.push(preChunk);
                if (session.pendingWsChunks.length > 40) session.pendingWsChunks.shift();
              }
            }
            session.preRoll = [];
          }

          if (isVoice || (session.speechDetected && now - session.lastVoiceAt < 1050)) {
            if (wsOpen) {
              while (session.pendingWsChunks.length > 0) {
                const queued = session.pendingWsChunks.shift();
                if (queued) {
                  liveWsRef.current!.send(
                    JSON.stringify({ type: 'mic_pcm16', pcm16Base64: uint8ToBase64(queued) }),
                  );
                }
              }
              liveWsRef.current!.send(
                JSON.stringify({
                  type: 'mic_pcm16',
                  pcm16Base64: uint8ToBase64(pcm16Bytes),
                }),
              );
            } else {
              session.pendingWsChunks.push(pcm16Bytes);
              if (session.pendingWsChunks.length > 40) session.pendingWsChunks.shift();
            }
          } else if (session.speechDetected) {
            session.speechDetected = false;
            setMicSpeechDetected(false);
            if (wsOpen) {
              liveWsRef.current!.send(JSON.stringify({ type: 'flush_phrase' }));
            }
          } else {
            session.preRoll.push(pcm16Bytes);
            if (session.preRoll.length > 5) session.preRoll.shift();
          }
          return;
        }

        // Path B: Utterance WAV stream for ElevenLabs Direct Speech-to-Speech or fallback
        if (justStartedSpeech && session.preRoll.length > 0) {
          session.utteranceChunks.push(...session.preRoll);
          session.preRoll = [];
        }
        if (session.speechDetected) {
          session.utteranceChunks.push(pcm16Bytes);
          if (!isVoice) {
            if (!session.silenceSince) session.silenceSince = now;
            if (now - session.silenceSince >= 520) {
              flushUtteranceChunks(false);
              return;
            }
          }
          if (now - session.segmentStartedAt >= 9000) {
            flushUtteranceChunks(false);
          }
        } else {
          session.preRoll.push(pcm16Bytes);
          if (session.preRoll.length > 5) session.preRoll.shift();
        }
      };

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(captureCtx.destination);
    } catch {
      stopLiveMicSession();
      setErrorMsg('Tap "Start Live Mic" above and allow microphone access to talk live.');
    }
  };

  useEffect(() => {
    if (!activeCall || activeCall.phase !== 'connected') {
      autoMicStartedForCallRef.current = '';
      if (!activeCall) stopLiveMicSession();
      return;
    }
    if (autoMicStartedForCallRef.current === activeCall.logId) return;
    autoMicStartedForCallRef.current = activeCall.logId;
    void startLiveMicSession();
  }, [activeCall]);

  const handleToggleMicSpeak = async () => {
    if (!activeCall) return;
    setErrorMsg('');
    if (micRecording) {
      stopLiveMicSession();
      return;
    }
    await startLiveMicSession();
  };

  const handleManualSendMicNow = () => {
    flushUtteranceChunks(true);
  };

  const handleBargeIn = () => {
    if (liveWsRef.current && liveWsRef.current.readyState === WebSocket.OPEN) {
      liveWsRef.current.send(JSON.stringify({ type: 'barge_in' }));
    }
    setSpeaking(false);
  };

  const handleEndCall = async () => {
    const callToEnd = activeCall;
    if (!callToEnd) return;
    stopOutboundRing();
    stopLiveMicSession();
    activeCallRef.current = null;
    closeLiveWs();
    playHangupTone();
    pendingOpeningClipRef.current = null;
    const durationSec =
      callToEnd.phase === 'connected'
        ? Math.max(1, Math.floor((Date.now() - callToEnd.startedAt) / 1000))
        : 0;
    try {
      const token = await getToken();
      await fetch(`/api/calls/${encodeURIComponent(activeCall.providerCallId)}/hangup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      await safeUpdateCallLog(activeCall.logId, {
        status: activeCall.mode === 'pstn' ? 'completed' : 'local-preview',
        durationSec,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Error ending call.');
    } finally {
      setActiveCall(null);
      setLastSpokenText('');
    }
  };

  const filteredCalls = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return callLogs.filter((call) => {
      if (statusFilter === 'pstn' && call.telephonyProvider === 'browser-audio') return false;
      if (statusFilter === 'local-preview' && call.telephonyProvider !== 'browser-audio') return false;
      if (!q) return true;
      return (
        call.contactPhone.toLowerCase().includes(q) ||
        call.contactName.toLowerCase().includes(q) ||
        call.scriptText.toLowerCase().includes(q) ||
        call.staffName.toLowerCase().includes(q)
      );
    });
  }, [callLogs, searchQuery, statusFilter]);

  const formatDuration = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  return (
    <div className="space-y-6">
      <audio ref={audioRef} className="hidden" />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">Cloned-Voice Dialer</h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Voice: {workspace?.voiceName || 'Owner Voice'} ·{' '}
                {providerStatus?.telephonyConfigured
                  ? `Carrier: ${providerStatus.activeTelephonyProvider}`
                  : 'Local audio preview mode'}
              </p>
            </div>
            {onTestIncomingRing && !activeCall && (
              <button
                type="button"
                disabled={testingRing}
                onClick={async () => {
                  unlockAudio();
                  setTestingRing(true);
                  try {
                    await onTestIncomingRing();
                  } finally {
                    setTestingRing(false);
                  }
                }}
                className="h-8 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                title="Preview the incoming call popup & ringtone"
              >
                <PhoneIncoming className="w-3.5 h-3.5" />
                Test Incoming Ring
              </button>
            )}
          </div>

          {errorMsg && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {providerStatus?.telephonyConfigured && providerStatus.publicWebhookReachable === false && !previewOnly && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" />
              <span>
                {providerStatus.publicWebhookMessage ||
                  'External phone carriers cannot reach this private dev URL. Switch Call routing to Browser Preview below, or Publish/Share the app (or set PUBLIC_BASE_URL) for real phone calls.'}
              </span>
            </div>
          )}

          {(!providerStatus?.voiceCloneConfigured || workspace?.voiceProvider === 'gemini-voice-design') && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-slate-500" />
              <span>
                Currently speaking with Gemini’s stock voice (<strong>{workspace?.baseVoiceName || 'Charon'}</strong>). To make calls sound like your own voice, add <code className="font-mono">FISH_AUDIO_API_KEY</code>, <code className="font-mono">CARTESIA_API_KEY</code>, or <code className="font-mono">ELEVENLABS_API_KEY</code> in Secrets and clone a sample in <strong>Voice Clone Studio</strong>.
              </span>
            </div>
          )}

          <div className="space-y-4">
            {/* Selectable Live Speech Engine Option 1A vs Option 1B */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-600">Live Voice Engine</label>
                {activeCall?.phase === 'connected' && wsConnected && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
                    <Radio className="w-3 h-3 animate-pulse" />
                    {activeCall.mode === 'pstn'
                      ? twilioStreamConnected
                        ? 'Two-way voice linked'
                        : 'Live voice ready'
                      : 'Live stream linked'}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => handleSelectEngine('streaming-stt-tts')}
                  className={`p-2.5 text-left rounded-lg border transition-colors ${
                    liveEngine === 'streaming-stt-tts'
                      ? 'bg-teal-50/70 border-teal-700 text-slate-900'
                      : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                    <Radio className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                    <span>Streaming STT → Voice</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Live captions · Cheapest · Best voice clarity
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => handleSelectEngine('speech-to-speech')}
                  className={`p-2.5 text-left rounded-lg border transition-colors ${
                    liveEngine === 'speech-to-speech'
                      ? 'bg-teal-50/70 border-teal-700 text-slate-900'
                      : 'bg-white border-slate-200 text-slate-600 hover:border-slate-300'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                    <Zap className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                    <span>Direct Speech-to-Speech</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                    Raw emotion · ElevenLabs S2S
                  </p>
                </button>
              </div>
              {liveEngine === 'speech-to-speech' && !elevenS2sConfigured && (
                <div className="flex items-start gap-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] text-slate-600 leading-snug">
                  <Info className="w-3.5 h-3.5 mt-0.5 shrink-0 text-slate-500" />
                  <span>
                    True Direct Speech-to-Speech requires <code className="font-mono">ELEVENLABS_API_KEY</code> in Secrets and an ElevenLabs clone in Voice Studio. Until set, it runs via your active voice automatically.
                  </span>
                </div>
              )}
              {engineNotice && (
                <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
                  {engineNotice}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1.5">
                Quick-pick contact
              </label>
              <select
                value=""
                onChange={(e) => handleSelectContact(e.target.value)}
                disabled={Boolean(activeCall)}
                className="w-full h-10 px-3 text-sm bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
              >
                <option value="">Select saved contact...</option>
                {contacts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.phone})
                  </option>
                ))}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Phone number
                </label>
                <input
                  type="tel"
                  value={toPhone}
                  onChange={(e) => setToPhone(e.target.value)}
                  disabled={Boolean(activeCall)}
                  placeholder="+15552345678"
                  className="w-full h-10 px-3 text-sm font-mono tabular-nums bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Recipient name
                </label>
                <input
                  type="text"
                  value={contactName}
                  onChange={(e) => setContactName(e.target.value)}
                  disabled={Boolean(activeCall)}
                  placeholder="Optional name"
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-slate-600">
                  {activeCall ? 'Talk live in cloned voice' : 'Voice (optional opening greeting)'}
                </label>
                {!activeCall && (
                  <button
                    type="button"
                    onClick={() => setShowOptionalText((prev) => !prev)}
                    className="text-xs font-medium text-teal-700 hover:text-teal-800 whitespace-nowrap shrink-0"
                  >
                    {showOptionalText ? 'Hide optional text' : '+ Optional text'}
                  </button>
                )}
              </div>

              {activeCall ? (
                <div className="space-y-2">
                  {activeCall.phase === 'ringing' ? (
                    <div className="h-11 px-4 flex items-center justify-center gap-2.5 text-sm font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg">
                      <Phone className="w-4 h-4 animate-bounce" />
                      <span>Ringing {activeCall.name || activeCall.phone}...</span>
                    </div>
                  ) : micRecording ? (
                    <div className="space-y-2">
                      <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-2 text-xs font-semibold text-emerald-900">
                            <Mic className="w-3.5 h-3.5 text-emerald-700 animate-pulse" />
                            {speaking
                              ? 'Streaming cloned voice...'
                              : micSpeechDetected
                                ? liveEngine === 'streaming-stt-tts'
                                  ? 'Streaming live speech...'
                                  : 'Voice detected — pause sends audio...'
                                : 'Live Mic Listening — speak naturally'}
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-emerald-700">
                            {micLevel}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-emerald-100 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-emerald-600 transition-all duration-100"
                            style={{ width: `${Math.max(4, micLevel)}%` }}
                          />
                        </div>
                        {callerSpeaking && (
                          <div className="flex items-center gap-1.5 text-[11px] font-medium text-teal-800">
                            <Volume2 className="w-3.5 h-3.5 animate-pulse" />
                            <span>Caller speaking through your speakers...</span>
                          </div>
                        )}
                        {liveCaption && (
                          <p className="text-xs text-emerald-950 bg-white/70 rounded px-2 py-1 border border-emerald-200/70">
                            {liveCaption}
                          </p>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={speaking}
                          onClick={handleManualSendMicNow}
                          className="flex-1 h-10 px-3 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                        >
                          <Send className="w-3.5 h-3.5" />
                          {speaking ? 'Sending...' : 'Send Now'}
                        </button>
                        {speaking && activeCall.mode === 'pstn' && (
                          <button
                            type="button"
                            onClick={handleBargeIn}
                            className="h-10 px-3 text-xs font-medium text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                          >
                            Interrupt
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleToggleMicSpeak}
                          className="h-10 px-3 inline-flex items-center justify-center gap-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                        >
                          <Square className="w-3.5 h-3.5" />
                          Mute Mic
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={speaking}
                      onClick={handleToggleMicSpeak}
                      className="w-full h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Mic className="w-4 h-4" />
                      {speaking ? 'Sending Cloned Voice...' : 'Start Live Mic'}
                    </button>
                  )}
                  {lastSpokenText && (
                    <p className="text-xs text-slate-600">
                      Spoken on call: &ldquo;{lastSpokenText}&rdquo;
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleTogglePreCallVoice}
                      className={`flex-1 h-10 px-3 inline-flex items-center justify-center gap-2 text-sm font-medium rounded-lg border transition-colors whitespace-nowrap ${
                        preCallRecording
                          ? 'bg-red-600 hover:bg-red-700 text-white border-red-600'
                          : openingAudio
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-slate-50 text-slate-800 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {preCallRecording ? <Square className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                      {preCallRecording
                        ? 'Stop Recording'
                        : openingAudio
                          ? `Voice greeting ready (${openingAudio.durationSec}s)`
                          : 'Record Voice Greeting (Optional)'}
                    </button>
                    {openingAudio && !preCallRecording && (
                      <button
                        type="button"
                        onClick={() => setOpeningAudio(null)}
                        className="h-10 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg bg-white whitespace-nowrap shrink-0"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-slate-500">
                    Leave blank to connect right away and talk live via WebSocket mic stream once answered.
                  </p>
                </div>
              )}

              {showOptionalText && !activeCall && (
                <div className="pt-1 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs text-slate-500">Optional text greeting</span>
                    <button
                      type="button"
                      onClick={handleAiDraft}
                      disabled={drafting}
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 hover:text-teal-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      {drafting ? 'Drafting...' : 'Draft script'}
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={scriptText}
                    onChange={(e) => setScriptText(e.target.value)}
                    placeholder="Optional: type an opening line instead of talking..."
                    className="w-full p-2.5 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
                  />
                </div>
              )}
            </div>

            {!activeCall && providerStatus?.telephonyConfigured && (
              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-xs font-medium text-slate-600">Call routing</span>
                <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  <button
                    type="button"
                    onClick={() => setPreviewOnly(false)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      !previewOnly ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Carrier ({providerStatus.activeTelephonyProvider})
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewOnly(true)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      previewOnly ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Browser Preview
                  </button>
                </div>
              </div>
            )}

            {!activeCall ? (
              <button
                type="button"
                onClick={handleStartCall}
                disabled={calling || preCallRecording}
                className="w-full h-11 inline-flex items-center justify-center gap-2 px-4 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors whitespace-nowrap"
              >
                <Phone className="w-4 h-4" />
                {calling
                  ? 'Synthesizing & Dialing...'
                  : providerStatus?.telephonyConfigured && !previewOnly
                    ? 'Place Call with Cloned Voice'
                    : 'Start Voice Call Preview'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleEndCall}
                className="w-full h-11 inline-flex items-center justify-center gap-2 px-4 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors whitespace-nowrap"
              >
                <PhoneOff className="w-4 h-4" />
                {activeCall.phase === 'ringing'
                  ? 'Cancel Call (Ringing...)'
                  : `End Call (${formatDuration(elapsedSec)})`}
              </button>
            )}
          </div>
        </section>

        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                {activeCall ? `Live Call · ${activeCall.name || activeCall.phone}` : 'Mid-Call Voice Console'}
              </h2>
              <p className="text-sm text-slate-500 mt-0.5">
                {activeCall
                  ? activeCall.phase === 'ringing'
                    ? `Ringing via ${activeCall.mode === 'pstn' ? 'carrier' : 'preview'}... waiting for answer`
                    : `${activeCall.mode === 'pstn' ? 'Connected over two-way live stream' : 'Local voice preview'} · Est. cost $${(activeCall.accumulatedCostCents / 100).toFixed(4)}`
                  : 'Use saved Quick-Speak phrases or optional typed responses during an active call.'}
              </p>
            </div>
            {activeCall && (
              <div
                className={`flex items-center gap-2 text-sm font-mono tabular-nums font-medium ${
                  activeCall.phase === 'ringing' ? 'text-amber-700' : 'text-emerald-700'
                }`}
              >
                <Clock className="w-4 h-4" />
                <span>
                  {activeCall.phase === 'ringing' ? 'Ringing' : formatDuration(elapsedSec)}
                </span>
              </div>
            )}
          </div>

          <div className="space-y-2.5">
            <label className="block text-xs font-medium text-slate-600">
              Optional text response (speak typed words)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={livePhrase}
                onChange={(e) => setLivePhrase(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && activeCall?.phase === 'connected' && livePhrase.trim()) {
                    void handleMidCallSpeak(livePhrase);
                  }
                }}
                disabled={!activeCall || activeCall.phase !== 'connected' || speaking}
                placeholder={
                  activeCall?.phase === 'ringing'
                    ? 'Waiting for recipient to answer...'
                    : activeCall
                      ? 'Optional: type a phrase and press Enter...'
                      : 'Start a call on the left to use live mic or optional text'
                }
                className="flex-1 min-w-[180px] h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 disabled:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
              <button
                type="button"
                disabled={
                  !activeCall || activeCall.phase !== 'connected' || speaking || !livePhrase.trim()
                }
                onClick={() => handleMidCallSpeak(livePhrase)}
                className="h-10 px-4 inline-flex items-center gap-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                {speaking ? 'Speaking...' : 'Speak'}
              </button>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-600">
                One-click Quick-Speak scripts ({scripts.length})
              </span>
              {lastAudioUrl && (
                <button
                  type="button"
                  onClick={() => audioRef.current?.play().catch(() => {})}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 hover:text-teal-800 whitespace-nowrap"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  Replay last clip
                </button>
              )}
            </div>

            {scripts.length === 0 ? (
              <p className="text-sm text-slate-500 py-4 border border-dashed border-slate-200 rounded-lg text-center">
                No saved voice scripts yet. Add reusable phrases in Voice Clone Studio.
              </p>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {scripts.slice(0, 6).map((sc) => (
                  <button
                    key={sc.id}
                    type="button"
                    disabled={speaking || activeCall?.phase === 'ringing'}
                    onClick={() => {
                      if (activeCall?.phase === 'connected') {
                        void handleMidCallSpeak(sc.text);
                      } else if (!activeCall) {
                        setScriptText(sc.text);
                        setShowOptionalText(true);
                      }
                    }}
                    className="text-left p-3 border border-slate-200 hover:border-teal-600 disabled:opacity-50 rounded-lg transition-colors group"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-900 truncate">{sc.title}</span>
                      <Play className="w-3.5 h-3.5 text-slate-400 group-hover:text-teal-700 shrink-0" />
                    </div>
                    <p className="text-xs text-slate-500 mt-1 line-clamp-2">{sc.text}</p>
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 sm:px-6 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Recent Cloned-Voice Calls</h3>
            <p className="text-xs text-slate-500">Logged across all workspace staff with per-call cost tracking</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter phone or staff..."
                className="h-9 pl-8 pr-3 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
              {(['all', 'pstn', 'local-preview'] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => setStatusFilter(tab)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === tab
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab === 'all' ? 'All' : tab === 'pstn' ? 'Carrier' : 'Preview'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {filteredCalls.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-medium text-slate-700">No calls recorded yet</p>
            <p className="text-xs text-slate-500">
              Place your first cloned-voice call above to see real duration, voice provider, and cost telemetry.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-medium text-slate-500 bg-slate-50/70">
                  <th className="py-2.5 px-4 sm:px-6">Recipient</th>
                  <th className="py-2.5 px-4">Staff</th>
                  <th className="py-2.5 px-4">Stack</th>
                  <th className="py-2.5 px-4">Status</th>
                  <th className="py-2.5 px-4 text-right">Duration</th>
                  <th className="py-2.5 px-4 sm:px-6 text-right">Est. Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filteredCalls.map((call) => (
                  <tr key={call.id} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2.5 px-4 sm:px-6">
                      <div className="font-medium text-slate-900">
                        {call.contactName || call.contactPhone}
                      </div>
                      <div className="text-xs text-slate-500 font-mono tabular-nums">
                        {call.direction === 'inbound' ? 'Inbound · ' : 'Outbound · '}
                        {call.contactPhone}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">{call.staffName}</td>
                    <td className="py-2.5 px-4 text-xs text-slate-500 whitespace-nowrap">
                      {call.telephonyProvider} · {call.voiceProvider}
                    </td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <span
                        className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                          call.status === 'completed' || call.status === 'active'
                            ? 'text-emerald-700'
                            : call.status === 'failed'
                              ? 'text-red-700'
                              : 'text-amber-700'
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {call.status}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                      {formatDuration(call.durationSec)}
                    </td>
                    <td className="py-2.5 px-4 sm:px-6 text-right font-mono tabular-nums text-slate-900">
                      ${(call.estimatedCostCents / 100).toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
