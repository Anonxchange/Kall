import { useMemo, useState } from 'react';
import { Check, Copy, Server, DollarSign } from 'lucide-react';
import type { CallLog, ProviderStatus, SmsMessage } from '../types';

interface StackCostPanelProps {
  providerStatus: ProviderStatus | null;
  callLogs: CallLog[];
  smsMessages: SmsMessage[];
}

export function StackCostPanel({ providerStatus, callLogs, smsMessages }: StackCostPanelProps) {
  const [monthlyMinutes, setMonthlyMinutes] = useState(1500);
  const [monthlySms, setMonthlySms] = useState(2000);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const actualSpendDollars = useMemo(() => {
    const callCents = callLogs.reduce((acc, c) => acc + (c.estimatedCostCents || 0), 0);
    const smsCents = smsMessages.reduce((acc, m) => acc + (m.costCents || 0), 0);
    return (callCents + smsCents) / 100;
  }, [callLogs, smsMessages]);

  const stackComparisons = useMemo(() => {
    // Average ~750 chars spoken per minute of cloned voice call
    const charsPerMin = 750;
    const totalCharsK = (monthlyMinutes * charsPerMin) / 1000;

    return [
      {
        name: 'Telnyx + Self-Hosted XTTS / Kokoro',
        fit: 'Lowest cost at >2,000 mins/mo',
        callRate: '$0.004 / min',
        voiceRate: '$0 / char (fixed $12 VPS)',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + 12 + monthlyMinutes * 0.004 + monthlySms * 0.004,
      },
      {
        name: 'Telnyx + Fish Audio (Recommended)',
        fit: 'Cheapest zero-ops cloud stack',
        callRate: '$0.004 / min',
        voiceRate: '$0.015 / 1K chars',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + monthlyMinutes * 0.004 + totalCharsK * 0.015 + monthlySms * 0.004,
      },
      {
        name: 'Telnyx + Cartesia Sonic',
        fit: 'Lowest live call latency (~90ms)',
        callRate: '$0.004 / min',
        voiceRate: '$0.040 / 1K chars',
        smsRate: '$0.004 / SMS',
        didCost: '$1.00 / mo',
        monthlyTotal: 1 + monthlyMinutes * 0.004 + totalCharsK * 0.04 + monthlySms * 0.004,
      },
      {
        name: 'Twilio + ElevenLabs (Baseline)',
        fit: 'Traditional enterprise pricing',
        callRate: '$0.013 / min',
        voiceRate: '$0.150 / 1K chars',
        smsRate: '$0.0079 / SMS',
        didCost: '$1.15 / mo',
        monthlyTotal: 1.15 + monthlyMinutes * 0.013 + totalCharsK * 0.15 + monthlySms * 0.0079,
      },
    ];
  }, [monthlyMinutes, monthlySms]);

  const handleCopy = (label: string, val: string) => {
    void navigator.clipboard.writeText(val);
    setCopiedKey(label);
    window.setTimeout(() => setCopiedKey(null), 1500);
  };

  return (
    <div className="space-y-6">
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Tracked Workspace Spend</p>
          <p className="text-2xl font-semibold font-mono tabular-nums text-slate-900 mt-1">
            ${actualSpendDollars.toFixed(4)}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {callLogs.length} calls · {smsMessages.length} SMS logged
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Telephony Carrier</p>
          <p className="text-lg font-semibold text-slate-900 mt-1">
            {providerStatus?.telephonyConfigured
              ? `${providerStatus.activeTelephonyProvider} (${providerStatus.fromNumber})`
              : 'Not connected in Secrets'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Recommended: Telnyx ($0.004/min & $0.004/SMS)
          </p>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs font-medium text-slate-500">Cloned Voice Engine</p>
          <p className="text-lg font-semibold text-slate-900 mt-1">
            {providerStatus?.activeVoiceProvider || 'gemini-voice-design'}
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {providerStatus?.voiceCloneConfigured
              ? 'External voice-clone API ready'
              : 'Using Gemini TTS preview until Fish/Cartesia key is added'}
          </p>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
              <DollarSign className="w-4 h-4 text-teal-700" />
              Cheapest Stack Monthly Estimator
            </h2>
            <p className="text-sm text-slate-500">
              Compare monthly costs across providers for your staff’s call minutes and SMS volume.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 p-4 rounded-xl bg-slate-50 border border-slate-200">
          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly Call Minutes</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlyMinutes.toLocaleString()} min
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={10000}
              step={100}
              value={monthlyMinutes}
              onChange={(e) => setMonthlyMinutes(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>

          <div>
            <div className="flex justify-between text-sm mb-2">
              <span className="font-medium text-slate-700">Monthly SMS Sent + Received</span>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {monthlySms.toLocaleString()} SMS
              </span>
            </div>
            <input
              type="range"
              min={100}
              max={20000}
              step={100}
              value={monthlySms}
              onChange={(e) => setMonthlySms(Number(e.target.value))}
              className="w-full accent-teal-700"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 pr-4">Stack Combination</th>
                <th className="py-2.5 px-4">Call Rate</th>
                <th className="py-2.5 px-4">Cloned Voice TTS</th>
                <th className="py-2.5 px-4">SMS Rate</th>
                <th className="py-2.5 pl-4 text-right">Est. Monthly Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {stackComparisons.map((row, idx) => (
                <tr key={row.name} className={idx === 1 ? 'bg-teal-50/50' : ''}>
                  <td className="py-3 pr-4">
                    <div className="font-medium text-slate-900">{row.name}</div>
                    <div className="text-xs text-slate-500">{row.fit}</div>
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.callRate}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.voiceRate}
                  </td>
                  <td className="py-3 px-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                    {row.smsRate}
                  </td>
                  <td className="py-3 pl-4 text-right font-mono tabular-nums font-semibold text-slate-900 whitespace-nowrap">
                    ${row.monthlyTotal.toFixed(2)} / mo
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-slate-700" />
          <h3 className="text-base font-semibold text-slate-900">
            Carrier Webhooks & Server Environment Secrets
          </h3>
        </div>
        <p className="text-sm text-slate-600">
          Add your chosen carrier and voice-cloning keys in AI Studio <strong>Settings &gt; Secrets</strong> (keys stay strictly server-side). Point your carrier’s inbound SMS and Voice webhooks to the URLs below:
        </p>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Inbound Call &amp; SMS Webhooks</span>
            </div>
            <div className="space-y-1.5 pt-0.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-mono text-slate-600 break-all">
                  Twilio Call: {providerStatus?.callWebhookUrlTwilio || '/api/webhooks/twilio/call'}
                </p>
                <button
                  type="button"
                  onClick={() => handleCopy('twilio-call', providerStatus?.callWebhookUrlTwilio || '/api/webhooks/twilio/call')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 shrink-0"
                >
                  {copiedKey === 'twilio-call' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'twilio-call' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-mono text-slate-600 break-all">
                  Twilio SMS: {providerStatus?.webhookUrlTwilio || '/api/webhooks/twilio/sms'}
                </p>
                <button
                  type="button"
                  onClick={() => handleCopy('twilio-sms', providerStatus?.webhookUrlTwilio || '/api/webhooks/twilio/sms')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 shrink-0"
                >
                  {copiedKey === 'twilio-sms' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'twilio-sms' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/70">
                <p className="text-xs font-mono text-slate-600 break-all">
                  Telnyx Call: {providerStatus?.callWebhookUrlTelnyx || '/api/webhooks/telnyx/call'}
                </p>
                <button
                  type="button"
                  onClick={() => handleCopy('telnyx-call', providerStatus?.callWebhookUrlTelnyx || '/api/webhooks/telnyx/call')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 shrink-0"
                >
                  {copiedKey === 'telnyx-call' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'telnyx-call' ? 'Copied' : 'Copy'}
                </button>
              </div>
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-mono text-slate-600 break-all">
                  Telnyx SMS: {providerStatus?.webhookUrlTelnyx || '/api/webhooks/telnyx/sms'}
                </p>
                <button
                  type="button"
                  onClick={() => handleCopy('telnyx', providerStatus?.webhookUrlTelnyx || '/api/webhooks/telnyx/sms')}
                  className="inline-flex items-center gap-1 text-xs font-medium text-teal-700 hover:text-teal-800 shrink-0"
                >
                  {copiedKey === 'telnyx' ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey === 'telnyx' ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          </div>

          <div className="p-4 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Voice Cloning Secrets</span>
            </div>
            <p className="text-xs text-slate-600">
              Cheapest cloud clone: <code className="font-mono">FISH_AUDIO_API_KEY</code>
            </p>
            <p className="text-xs text-slate-600">
              Low-latency clone: <code className="font-mono">CARTESIA_API_KEY</code>
            </p>
            <p className="text-xs text-slate-600">
              Direct Speech-to-Speech: <code className="font-mono">ELEVENLABS_API_KEY</code>
            </p>
            <p className="text-xs text-slate-600">
              Self-hosted XTTS/Kokoro: <code className="font-mono">SELF_HOSTED_TTS_URL</code>
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
