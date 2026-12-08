import { useEffect, useRef, useState } from 'react';
import { Mic, Square, Upload, Play, Plus, Trash2, CheckCircle2, AlertCircle, Volume2 } from 'lucide-react';
import type { BaseVoiceName, ProviderStatus, VoiceScript, WorkspaceConfig } from '../types';
import { blobToBase64, decodeBase64ToBytes, readJsonResponse } from '../utils/http';

interface VoiceStudioPanelProps {
  isOwner: boolean;
  workspace: WorkspaceConfig | null;
  providerStatus: ProviderStatus | null;
  scripts: VoiceScript[];
  getToken: () => Promise<string>;
  onSaveVoiceProfile: (patch: Partial<WorkspaceConfig>) => Promise<void>;
  onCreateScript: (script: { title: string; category: VoiceScript['category']; text: string }) => Promise<void>;
  onDeleteScript: (scriptId: string) => Promise<void>;
}

export function VoiceStudioPanel({
  isOwner,
  workspace,
  providerStatus,
  scripts,
  getToken,
  onSaveVoiceProfile,
  onCreateScript,
  onDeleteScript,
}: VoiceStudioPanelProps) {
  const [voiceName, setVoiceName] = useState(workspace?.voiceName || 'Owner Cloned Voice');
  const [stylePrompt, setStylePrompt] = useState(
    workspace?.voiceStylePrompt || 'Warm, confident, conversational business founder tone',
  );
  const [baseVoiceName, setBaseVoiceName] = useState<BaseVoiceName>(workspace?.baseVoiceName || 'Charon');
  const [testPhrase, setTestPhrase] = useState(
    'Hello! Thanks for reaching out today. My team and I are reviewing your details right now.',
  );

  const [recording, setRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const [cloning, setCloning] = useState(false);
  const [synthesizing, setSynthesizing] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [imgError, setImgError] = useState(false);

  const [scriptTitle, setScriptTitle] = useState('');
  const [scriptCategory, setScriptCategory] = useState<VoiceScript['category']>('greeting');
  const [scriptBody, setScriptBody] = useState('');
  const [savingScript, setSavingScript] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    if (!workspace) return;
    if (workspace.voiceName) setVoiceName(workspace.voiceName);
    if (workspace.voiceStylePrompt) setStylePrompt(workspace.voiceStylePrompt);
    if (workspace.baseVoiceName) setBaseVoiceName(workspace.baseVoiceName);
  }, [workspace]);

  const processAudioBlob = async (blob: Blob) => {
    setErrorMsg('');
    setStatusMsg('');
    setCloning(true);
    try {
      const base64 = await blobToBase64(blob);
      const token = await getToken();
      const resp = await fetch('/api/voice/clone', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          audioBase64: base64,
          mimeType: blob.type || 'audio/webm',
          voiceName: voiceName.trim() || 'Owner Voice',
        }),
      });
      const data = await readJsonResponse<{
        voiceProvider?: WorkspaceConfig['voiceProvider'];
        voiceId?: string;
        voiceName?: string;
        stylePrompt?: string;
        baseVoiceName?: BaseVoiceName;
        transcript?: string;
        error?: string;
      }>(resp);
      if (!resp.ok) {
        throw new Error(data.error || 'Voice cloning failed.');
      }

      if (data.stylePrompt) setStylePrompt(data.stylePrompt);
      if (data.baseVoiceName) setBaseVoiceName(data.baseVoiceName);

      await onSaveVoiceProfile({
        voiceProvider: data.voiceProvider || 'gemini-voice-design',
        voiceId: data.voiceId || '',
        voiceName: data.voiceName || voiceName,
        voiceStylePrompt: data.stylePrompt || stylePrompt,
        voiceTranscript: data.transcript || '',
        baseVoiceName: data.baseVoiceName || baseVoiceName,
      });

      setStatusMsg(
        data.voiceProvider && data.voiceProvider !== 'gemini-voice-design'
          ? `Real voice cloned via ${data.voiceProvider} (ID: ${data.voiceId}). All staff calls now use this cloned voice.`
          : `Sample analyzed with Gemini stock voice (${data.baseVoiceName || baseVoiceName}). To clone your actual vocal cords, add FISH_AUDIO_API_KEY or CARTESIA_API_KEY in Secrets and re-record.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not clone voice sample.');
    } finally {
      setCloning(false);
    }
  };

  const handleToggleRecording = async () => {
    setErrorMsg('');
    if (recording) {
      mediaRecorderRef.current?.stop();
      if (timerRef.current) window.clearInterval(timerRef.current);
      setRecording(false);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size > 0) {
          void processAudioBlob(blob);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordSec(0);
      setRecording(true);
      timerRef.current = window.setInterval(() => {
        setRecordSec((s) => s + 1);
      }, 1000);
    } catch {
      setErrorMsg('Microphone permission was denied or unavailable. You can upload an audio file instead.');
    }
  };

  const handleFileUpload = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 9 * 1024 * 1024) {
      setErrorMsg('Please upload an audio clip smaller than 9 MB (15–30 seconds works best).');
      return;
    }
    void processAudioBlob(file);
  };

  const handlePreviewSynthesis = async () => {
    setErrorMsg('');
    setSynthesizing(true);
    try {
      const token = await getToken();
      const resp = await fetch('/api/voice/synthesize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          text: testPhrase.trim(),
          voiceProvider: workspace?.voiceProvider || providerStatus?.activeVoiceProvider,
          voiceId: workspace?.voiceId,
          stylePrompt,
          baseVoiceName,
        }),
      });
      const data = await readJsonResponse<{
        audioBase64?: string;
        mimeType?: string;
        provider?: string;
        error?: string;
      }>(resp);
      if (!resp.ok || !data.audioBase64) {
        throw new Error(data.error || 'Voice preview synthesis failed.');
      }
      const bytes = decodeBase64ToBytes(data.audioBase64);
      const blob = new Blob([bytes.buffer as ArrayBuffer], { type: data.mimeType || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      if (audioRef.current) {
        audioRef.current.src = url;
        void audioRef.current.play().catch(() => {});
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Preview synthesis failed.');
    } finally {
      setSynthesizing(false);
    }
  };

  const handleSaveManualSettings = async () => {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await onSaveVoiceProfile({
        voiceName: voiceName.trim() || 'Owner Voice',
        voiceStylePrompt: stylePrompt.trim(),
        baseVoiceName,
      });
      setStatusMsg('Saved voice settings to workspace.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save voice settings.');
    }
  };

  const handleAddScript = async () => {
    if (!scriptTitle.trim() || !scriptBody.trim()) return;
    setSavingScript(true);
    try {
      await onCreateScript({
        title: scriptTitle.trim(),
        category: scriptCategory,
        text: scriptBody.trim(),
      });
      setScriptTitle('');
      setScriptBody('');
    } finally {
      setSavingScript(false);
    }
  };

  return (
    <div className="space-y-6">
      <audio ref={audioRef} className="hidden" />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div className="flex items-center gap-4 border-b border-slate-100 pb-5">
            {!imgError ? (
              <img
                src="/src/assets/images/avatar_owner_voice_1796733443798.jpg"
                alt="Owner voice profile portrait"
                referrerPolicy="no-referrer"
                onError={() => setImgError(true)}
                className="w-16 h-16 rounded-xl object-cover border border-slate-200 shrink-0"
              />
            ) : (
              <div className="w-16 h-16 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 shrink-0">
                <Volume2 className="w-6 h-6" />
              </div>
            )}
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-slate-900">
                {workspace?.voiceName || 'Owner Cloned Voice'}
              </h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Engine: {workspace?.voiceProvider || providerStatus?.activeVoiceProvider || 'gemini-voice-design'} ·{' '}
                ID: <span className="font-mono text-xs">{workspace?.voiceId || 'Not cloned yet'}</span>
              </p>
            </div>
          </div>

          {!providerStatus?.voiceCloneConfigured && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" />
              <span>
                <strong>Stock AI Voice Preview Active:</strong> No external voice-cloning key is set in AI Studio Secrets yet, so calls currently use Gemini’s built-in voice (<strong>{baseVoiceName}</strong>) instead of your real voice. Add <code className="font-mono">FISH_AUDIO_API_KEY</code> (cheapest) or <code className="font-mono">CARTESIA_API_KEY</code> in Secrets, then record your 15–30s sample below.
              </span>
            </div>
          )}

          {providerStatus?.voiceCloneConfigured &&
            (!workspace?.voiceId || workspace?.voiceProvider === 'gemini-voice-design') && (
              <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900 leading-relaxed">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-700" />
                <span>
                  <strong>Re-record to Activate {providerStatus.activeVoiceProvider}:</strong> Your voice-cloning key is connected, but the saved profile is still using the stock Gemini preview voice. Record or upload your sample below once to switch calls to your real voice.
                </span>
              </div>
            )}

          {statusMsg && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-sm text-emerald-800">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{statusMsg}</span>
            </div>
          )}

          {errorMsg && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Voice label
                </label>
                <input
                  type="text"
                  value={voiceName}
                  onChange={(e) => setVoiceName(e.target.value)}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1.5">
                  Fallback base cadence
                </label>
                <select
                  value={baseVoiceName}
                  onChange={(e) => setBaseVoiceName(e.target.value as BaseVoiceName)}
                  className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
                >
                  <option value="Charon">Charon (Deep & steady)</option>
                  <option value="Puck">Puck (Crisp & upbeat)</option>
                  <option value="Fenrir">Fenrir (Direct & warm)</option>
                  <option value="Kore">Kore (Clear & composed)</option>
                  <option value="Zephyr">Zephyr (Light & friendly)</option>
                </select>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600 mb-1.5">
                Vocal style & delivery notes
              </label>
              <textarea
                rows={2}
                value={stylePrompt}
                onChange={(e) => setStylePrompt(e.target.value)}
                className="w-full p-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
              />
            </div>

            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Record or Upload 15–30s {isOwner ? 'Owner ' : ''}Voice Sample
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Read naturally at normal phone volume. When Fish Audio, Cartesia, or Self-Hosted XTTS is connected in Secrets, this builds your live voice clone immediately.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={handleToggleRecording}
                  disabled={cloning}
                  className={`h-10 px-4 inline-flex items-center gap-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                    recording
                      ? 'bg-red-600 hover:bg-red-700 text-white'
                      : 'bg-teal-700 hover:bg-teal-800 text-white'
                  }`}
                >
                  {recording ? <Square className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                  {recording ? `Stop & Clone (${recordSec}s)` : cloning ? 'Cloning Voice...' : 'Record Voice Sample'}
                </button>

                <label className="h-10 px-4 inline-flex items-center gap-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer transition-colors whitespace-nowrap shrink-0">
                  <Upload className="w-4 h-4" />
                  Upload WAV / MP3
                  <input
                    type="file"
                    accept="audio/*"
                    className="hidden"
                    onChange={(e) => handleFileUpload(e.target.files?.[0])}
                  />
                </label>

                <button
                  type="button"
                  onClick={handleSaveManualSettings}
                  className="h-10 px-4 text-sm font-medium text-slate-700 hover:text-slate-900 border border-slate-200 bg-white rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Save Profile Notes
                </button>
              </div>

              {workspace?.voiceTranscript && (
                <p className="text-xs text-slate-600 pt-1">
                  Sample transcript: &ldquo;{workspace.voiceTranscript}&rdquo;
                </p>
              )}
            </div>
          </div>

          <div className="border-t border-slate-100 pt-4 space-y-3">
            <label className="block text-xs font-medium text-slate-600">
              Test & hear cloned voice synthesis
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                type="text"
                value={testPhrase}
                onChange={(e) => setTestPhrase(e.target.value)}
                className="flex-1 h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
              <button
                type="button"
                onClick={handlePreviewSynthesis}
                disabled={synthesizing || !testPhrase.trim()}
                className="h-10 px-4 inline-flex items-center justify-center gap-2 text-sm font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="w-3.5 h-3.5" />
                {synthesizing ? 'Synthesizing...' : 'Play Preview'}
              </button>
            </div>
          </div>
        </section>

        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Quick-Speak Scripts</h2>
            <p className="text-sm text-slate-500 mt-0.5">
              Saved phrases staff can trigger in one click during active calls.
            </p>
          </div>

          <div className="space-y-3 p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <input
                type="text"
                value={scriptTitle}
                onChange={(e) => setScriptTitle(e.target.value)}
                placeholder="Script title (e.g. Confirm 2 PM)"
                className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
              <select
                value={scriptCategory}
                onChange={(e) => setScriptCategory(e.target.value as VoiceScript['category'])}
                className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700"
              >
                <option value="greeting">Greeting</option>
                <option value="appointment">Appointment</option>
                <option value="follow-up">Follow-up</option>
                <option value="billing">Billing</option>
                <option value="support">Support</option>
              </select>
            </div>
            <textarea
              rows={2}
              value={scriptBody}
              onChange={(e) => setScriptBody(e.target.value)}
              placeholder="Exact words the cloned voice will speak..."
              className="w-full p-2.5 text-sm bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-teal-700 resize-none"
            />
            <button
              type="button"
              onClick={handleAddScript}
              disabled={savingScript || !scriptTitle.trim() || !scriptBody.trim()}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              {savingScript ? 'Saving...' : 'Add Script'}
            </button>
          </div>

          <div className="divide-y divide-slate-100 max-h-[360px] overflow-y-auto">
            {scripts.length === 0 ? (
              <p className="text-sm text-slate-500 py-6 text-center">No scripts added yet.</p>
            ) : (
              scripts.map((sc) => (
                <div key={sc.id} className="py-3 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                      <span className="truncate">{sc.title}</span>
                      <span className="text-xs font-normal text-slate-400">· {sc.category}</span>
                    </div>
                    <p className="text-xs text-slate-600 mt-0.5">{sc.text}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onDeleteScript(sc.id)}
                    className="p-1.5 text-slate-400 hover:text-red-600 rounded-md transition-colors shrink-0"
                    title="Delete script"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
