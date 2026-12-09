import type { Timestamp } from 'firebase/firestore';

export type TelephonyProvider = 'telnyx' | 'twilio' | 'plivo';
export type LiveSpeechEngine = 'streaming-stt-tts' | 'speech-to-speech';
export type VoiceProvider =
  | 'fish-audio'
  | 'cartesia'
  | 'elevenlabs'
  | 'self-hosted'
  | 'gemini-voice-design';
export type BaseVoiceName = 'Puck' | 'Charon' | 'Kore' | 'Fenrir' | 'Zephyr';

export interface WorkspaceConfig {
  name: string;
  ownerId: string;
  ownerName: string;
  phoneNumber: string;
  telephonyProvider: TelephonyProvider;
  voiceProvider: VoiceProvider;
  voiceId: string;
  voiceName: string;
  voiceStylePrompt: string;
  voiceTranscript: string;
  baseVoiceName: BaseVoiceName;
  monthlyBudgetCents: number;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface WorkspaceMember {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: 'owner' | 'staff' | 'admin';
  inviteId?: string;
  active: boolean;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface StaffInvite {
  id: string;
  email: string;
  name: string;
  role: 'staff' | 'admin';
  status: 'pending' | 'accepted' | 'revoked';
  createdBy: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface Contact {
  id: string;
  workspaceId: string;
  name: string;
  phone: string;
  company: string;
  notes: string;
  createdBy: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface SmsMessage {
  id: string;
  workspaceId: string;
  contactPhone: string;
  contactName: string;
  direction: 'inbound' | 'outbound';
  body: string;
  status: 'received' | 'queued' | 'sent' | 'delivered' | 'failed';
  provider: string;
  providerMessageId: string;
  costCents: number;
  handledByUid: string;
  handledByName: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface CallLog {
  id: string;
  workspaceId: string;
  contactPhone: string;
  contactName: string;
  direction: 'outbound' | 'inbound';
  status: 'ringing' | 'active' | 'completed' | 'failed' | 'local-preview';
  voiceMode: 'cloned-live' | 'scripted-tts';
  scriptText: string;
  durationSec: number;
  telephonyProvider: string;
  voiceProvider: string;
  providerCallId: string;
  estimatedCostCents: number;
  staffUid: string;
  staffName: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface VoiceScript {
  id: string;
  workspaceId: string;
  title: string;
  category: 'greeting' | 'appointment' | 'follow-up' | 'billing' | 'support';
  text: string;
  createdBy: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ProviderStatus {
  telephonyConfigured: boolean;
  activeTelephonyProvider: 'telnyx' | 'twilio' | null;
  fromNumber: string;
  voiceCloneConfigured: boolean;
  activeVoiceProvider: VoiceProvider;
  geminiConfigured: boolean;
  speechToSpeechAvailable?: boolean;
  websocketEnabled?: boolean;
  webhookUrlTelnyx: string;
  webhookUrlTwilio: string;
  callWebhookUrlTelnyx?: string;
  callWebhookUrlTwilio?: string;
  publicWebhookReachable?: boolean;
  publicWebhookMessage?: string;
}

export interface IncomingCallEvent {
  id: string;
  providerCallId: string;
  fromPhone: string;
  toPhone: string;
  contactName?: string;
  provider: 'telnyx' | 'twilio' | 'local-preview';
  receivedAt: string;
}

export interface CallStatusEvent {
  providerCallId: string;
  status: 'ringing' | 'active' | 'completed' | 'failed';
  rawStatus?: string;
  provider?: string;
}

export type ActiveTab =
  | 'dialer'
  | 'sms'
  | 'voice'
  | 'contacts'
  | 'staff'
  | 'stack';
