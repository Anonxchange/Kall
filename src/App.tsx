import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
} from 'firebase/firestore';
import {
  Phone,
  PhoneIncoming,
  PhoneOff,
  MessageSquare,
  Mic,
  Users,
  Shield,
  SlidersHorizontal,
  LogOut,
  Menu,
  X,
  Sparkles,
} from 'lucide-react';
import {
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  inviteIdFromEmail,
  OperationType,
  OWNER_EMAIL,
  WORKSPACE_ID,
} from './firebase';
import type {
  ActiveTab,
  CallLog,
  CallStatusEvent,
  Contact,
  IncomingCallEvent,
  ProviderStatus,
  SmsMessage,
  StaffInvite,
  VoiceScript,
  WorkspaceConfig,
  WorkspaceMember,
} from './types';
import { DialerPanel } from './components/DialerPanel';
import { SmsInboxPanel } from './components/SmsInboxPanel';
import { VoiceStudioPanel } from './components/VoiceStudioPanel';
import { ContactsPanel } from './components/ContactsPanel';
import { StaffPanel } from './components/StaffPanel';
import { StackCostPanel } from './components/StackCostPanel';
import { readJsonResponse } from './utils/http';
import { playHangupTone, startInboundRingtone, unlockAudio } from './utils/ringtone';

function sortByCreatedDesc<T extends { createdAt?: Timestamp }>(items: T[]): T[] {
  return items.slice().sort((a, b) => {
    const ta = a.createdAt?.toMillis?.() ?? 0;
    const tb = b.createdAt?.toMillis?.() ?? 0;
    return tb - ta;
  });
}

function makeDocId(prefix: string): string {
  const rand = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `${prefix}_${rand}`;
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [accessState, setAccessState] = useState<'checking' | 'granted' | 'denied'>('checking');
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');

  const [activeTab, setActiveTab] = useState<ActiveTab>('dialer');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [workspace, setWorkspace] = useState<WorkspaceConfig | null>(null);
  const [providerStatus, setProviderStatus] = useState<ProviderStatus | null>(null);
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [invites, setInvites] = useState<StaffInvite[]>([]);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [smsMessages, setSmsMessages] = useState<SmsMessage[]>([]);
  const [callLogs, setCallLogs] = useState<CallLog[]>([]);
  const [scripts, setScripts] = useState<VoiceScript[]>([]);

  const [prefillCall, setPrefillCall] = useState({ phone: '', name: '' });
  const [prefillSms, setPrefillSms] = useState({ phone: '', name: '' });
  const [seedingSamples, setSeedingSamples] = useState(false);

  const [incomingCall, setIncomingCall] = useState<IncomingCallEvent | null>(null);
  const [answeringIncoming, setAnsweringIncoming] = useState(false);
  const [lastCallStatus, setLastCallStatus] = useState<(CallStatusEvent & { seq: number }) | null>(null);
  const [acceptedIncomingCall, setAcceptedIncomingCall] = useState<{
    logId: string;
    providerCallId: string;
    mode: 'pstn' | 'local-preview';
    phone: string;
    name: string;
    startedAt: number;
    seq: number;
  } | null>(null);

  const processedWebhookIds = useRef<Set<string>>(new Set());
  const contactsRef = useRef<Contact[]>([]);
  const incomingCallRef = useRef<IncomingCallEvent | null>(null);
  const inboundRingStopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    contactsRef.current = contacts;
  }, [contacts]);

  useEffect(() => {
    incomingCallRef.current = incomingCall;
  }, [incomingCall]);

  const stopInboundRing = useCallback(() => {
    if (inboundRingStopRef.current) {
      inboundRingStopRef.current();
      inboundRingStopRef.current = null;
    }
  }, []);

  useEffect(() => {
    const handleUnlock = () => unlockAudio();
    window.addEventListener('pointerdown', handleUnlock, { once: true });
    window.addEventListener('keydown', handleUnlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', handleUnlock);
      window.removeEventListener('keydown', handleUnlock);
      stopInboundRing();
    };
  }, [stopInboundRing]);

  const isOwner = useMemo(() => {
    return Boolean(user?.email && user.email.toLowerCase() === OWNER_EMAIL);
  }, [user]);

  const getToken = useCallback(async () => {
    if (!auth.currentUser) throw new Error('Not signed in.');
    return auth.currentUser.getIdToken();
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (!user) {
      setAccessState('denied');
      setWorkspace(null);
      return;
    }

    let cancelled = false;

    const bootstrapAccess = async () => {
      setAccessState('checking');
      try {
        const emailLower = (user.email || '').toLowerCase();
        const ownerMatch = emailLower === OWNER_EMAIL;
        const memberRef = doc(db, 'members', user.uid);
        const memberSnap = await getDoc(memberRef).catch((err) =>
          handleFirestoreError(err, OperationType.GET, `members/${user.uid}`),
        );

        if (ownerMatch) {
          if (!memberSnap.exists()) {
            await setDoc(memberRef, {
              uid: user.uid,
              email: emailLower,
              displayName: user.displayName || 'Workspace Owner',
              role: 'owner',
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            }).catch((err) =>
              handleFirestoreError(err, OperationType.CREATE, `members/${user.uid}`),
            );
          }

          const wsRef = doc(db, 'workspaces', WORKSPACE_ID);
          const wsSnap = await getDoc(wsRef).catch((err) =>
            handleFirestoreError(err, OperationType.GET, `workspaces/${WORKSPACE_ID}`),
          );
          if (!wsSnap.exists()) {
            await setDoc(wsRef, {
              name: 'Primary Operations',
              ownerId: user.uid,
              ownerName: user.displayName || 'Owner',
              phoneNumber: '',
              telephonyProvider: 'telnyx',
              voiceProvider: 'gemini-voice-design',
              voiceId: '',
              voiceName: `${user.displayName?.split(' ')[0] || 'Owner'} Voice`,
              voiceStylePrompt: 'Warm, grounded, conversational business owner tone',
              voiceTranscript: '',
              baseVoiceName: 'Charon',
              monthlyBudgetCents: 5000,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            }).catch((err) =>
              handleFirestoreError(err, OperationType.CREATE, `workspaces/${WORKSPACE_ID}`),
            );
          }

          if (!cancelled) setAccessState('granted');
          return;
        }

        if (memberSnap.exists()) {
          if (memberSnap.data()?.active === false) {
            if (!cancelled) setAccessState('denied');
            return;
          }
          if (!cancelled) setAccessState('granted');
          return;
        }

        // Open trial mode: any verified Google user can sign in and immediately try the workspace
        const inviteId = emailLower ? await inviteIdFromEmail(emailLower) : '';
        const inviteSnap = inviteId
          ? await getDoc(doc(db, 'staffInvites', inviteId)).catch(() => null)
          : null;

        const batch = writeBatch(db);
        batch.set(memberRef, {
          uid: user.uid,
          email: emailLower,
          displayName: user.displayName || inviteSnap?.data()?.name || emailLower.split('@')[0] || 'Trial User',
          role: 'staff',
          ...(inviteSnap?.exists() && inviteSnap.data()?.status === 'pending' ? { inviteId } : {}),
          active: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        if (inviteSnap?.exists() && inviteSnap.data()?.status === 'pending') {
          batch.update(doc(db, 'staffInvites', inviteId), {
            status: 'accepted',
            updatedAt: serverTimestamp(),
          });
        }

        const wsRef = doc(db, 'workspaces', WORKSPACE_ID);
        const wsSnap = await getDoc(wsRef).catch(() => null);
        if (wsSnap && !wsSnap.exists()) {
          batch.set(wsRef, {
            name: 'Primary Operations',
            ownerId: user.uid,
            ownerName: user.displayName || 'Owner',
            phoneNumber: '',
            telephonyProvider: 'telnyx',
            voiceProvider: 'gemini-voice-design',
            voiceId: '',
            voiceName: `${user.displayName?.split(' ')[0] || 'Owner'} Voice`,
            voiceStylePrompt: 'Warm, grounded, conversational business owner tone',
            voiceTranscript: '',
            baseVoiceName: 'Charon',
            monthlyBudgetCents: 5000,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        await batch.commit().catch((err) =>
          handleFirestoreError(err, OperationType.WRITE, `members/${user.uid}`),
        );
        if (!cancelled) setAccessState('granted');
      } catch (err) {
        console.error('Access check error:', err);
        if (!cancelled) setAccessState('denied');
      }
    };

    void bootstrapAccess();
    return () => {
      cancelled = true;
    };
  }, [authReady, user]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted') return;

    let cancelled = false;
    const loadStatus = async () => {
      try {
        const token = await user.getIdToken();
        const resp = await fetch('/api/config/status', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (resp.ok && !cancelled) {
          setProviderStatus(await readJsonResponse<ProviderStatus>(resp));
        }
      } catch {
        // Ignore transient status fetch failure
      }
    };
    void loadStatus();

    const unsubWs = onSnapshot(
      doc(db, 'workspaces', WORKSPACE_ID),
      (snap) => {
        if (snap.exists()) setWorkspace(snap.data() as WorkspaceConfig);
      },
      (err) => handleFirestoreError(err, OperationType.GET, `workspaces/${WORKSPACE_ID}`),
    );

    const membersQuery = isOwner
      ? query(collection(db, 'members'), limit(50))
      : query(collection(db, 'members'), where('active', '==', true), limit(50));

    const unsubMembers = onSnapshot(
      membersQuery,
      (snap) => {
        setMembers(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<WorkspaceMember, 'id'>) })));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'members'),
    );

    const unsubContacts = onSnapshot(
      query(collection(db, 'contacts'), where('workspaceId', '==', WORKSPACE_ID), limit(100)),
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Contact, 'id'>) }));
        setContacts(sortByCreatedDesc(rows));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'contacts'),
    );

    const unsubSms = onSnapshot(
      query(collection(db, 'smsMessages'), where('workspaceId', '==', WORKSPACE_ID), limit(100)),
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<SmsMessage, 'id'>) }));
        setSmsMessages(sortByCreatedDesc(rows));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'smsMessages'),
    );

    const unsubCalls = onSnapshot(
      query(collection(db, 'callLogs'), where('workspaceId', '==', WORKSPACE_ID), limit(100)),
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<CallLog, 'id'>) }));
        setCallLogs(sortByCreatedDesc(rows));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'callLogs'),
    );

    const unsubScripts = onSnapshot(
      query(collection(db, 'voiceScripts'), where('workspaceId', '==', WORKSPACE_ID), limit(50)),
      (snap) => {
        const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<VoiceScript, 'id'>) }));
        setScripts(sortByCreatedDesc(rows));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'voiceScripts'),
    );

    let unsubInvites = () => {};
    if (isOwner) {
      unsubInvites = onSnapshot(
        query(collection(db, 'staffInvites'), limit(50)),
        (snap) => {
          const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StaffInvite, 'id'>) }));
          setInvites(sortByCreatedDesc(rows));
        },
        (err) => handleFirestoreError(err, OperationType.LIST, 'staffInvites'),
      );
    }

    return () => {
      cancelled = true;
      unsubWs();
      unsubMembers();
      unsubContacts();
      unsubSms();
      unsubCalls();
      unsubScripts();
      unsubInvites();
    };
  }, [authReady, user, accessState, isOwner]);

  useEffect(() => {
    if (!authReady || !user || accessState !== 'granted') return;
    const controller = new AbortController();
    const handledIncomingIds = new Set<string>();

    const triggerIncomingCallPopup = (payload: IncomingCallEvent) => {
      if (!payload.providerCallId) return;
      if (incomingCallRef.current?.providerCallId === payload.providerCallId) return;
      if (handledIncomingIds.has(payload.providerCallId)) return;
      handledIncomingIds.add(payload.providerCallId);

      const normalizedFrom = payload.fromPhone.replace(/\D/g, '');
      const matchedContact = contactsRef.current.find(
        (c) => c.phone.replace(/\D/g, '') === normalizedFrom,
      );
      stopInboundRing();
      inboundRingStopRef.current = startInboundRingtone();
      setIncomingCall({
        ...payload,
        contactName: matchedContact?.name || payload.contactName || '',
      });
    };

    const listenWebhooks = async () => {
      let backoffMs = 1500;
      while (!controller.signal.aborted) {
        try {
          const token = await user.getIdToken();
          const resp = await fetch('/api/webhooks/stream', {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          if (!resp.ok || !resp.body) {
            throw new Error(`Stream status ${resp.status}`);
          }
          backoffMs = 1500;
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop() || '';
            for (const frame of frames) {
              const eventLine = frame.split('\n').find((l) => l.startsWith('event: '));
              const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
              if (!eventLine || !dataLine) continue;
              const eventType = eventLine.slice(7).trim();

              if (eventType === 'incoming_call') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as IncomingCallEvent;
                  triggerIncomingCallPopup(payload);
                } catch {
                  // Ignore malformed incoming_call event
                }
                continue;
              }

              if (eventType === 'call_status') {
                try {
                  const payload = JSON.parse(dataLine.slice(6)) as CallStatusEvent;
                  if (!payload.providerCallId) continue;
                  setLastCallStatus({ ...payload, seq: Date.now() });
                  if (
                    incomingCallRef.current &&
                    incomingCallRef.current.providerCallId === payload.providerCallId &&
                    (payload.status === 'active' || payload.status === 'completed' || payload.status === 'failed')
                  ) {
                    stopInboundRing();
                    if (payload.status !== 'active') {
                      playHangupTone();
                    }
                    setIncomingCall(null);
                  }
                } catch {
                  // Ignore malformed call_status event
                }
                continue;
              }

              if (eventType !== 'sms') continue;
              try {
                const payload = JSON.parse(dataLine.slice(6)) as {
                  id: string;
                  fromPhone: string;
                  body: string;
                  provider: string;
                  providerMessageId: string;
                };
                if (!payload.id || processedWebhookIds.current.has(payload.id)) continue;
                processedWebhookIds.current.add(payload.id);

                const msgRef = doc(db, 'smsMessages', `sms_${payload.id}`);
                const existing = await getDoc(msgRef).catch(() => null);
                if (existing?.exists()) continue;

                await setDoc(msgRef, {
                  workspaceId: WORKSPACE_ID,
                  contactPhone: payload.fromPhone,
                  contactName: '',
                  direction: 'inbound',
                  body: payload.body,
                  status: 'received',
                  provider: payload.provider || 'telnyx',
                  providerMessageId: payload.providerMessageId || '',
                  costCents: 0.4,
                  handledByUid: user.uid,
                  handledByName: user.displayName || user.email || 'Staff',
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) =>
                  handleFirestoreError(err, OperationType.CREATE, `smsMessages/sms_${payload.id}`),
                );
              } catch {
                // Ignore malformed SSE event
              }
            }
          }
        } catch {
          // Stream aborted or disconnected; retry below if still mounted
        }
        if (controller.signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(8000, backoffMs + 1500);
      }
    };

    const pollPendingIncoming = async () => {
      try {
        const token = await user.getIdToken();
        const resp = await fetch('/api/calls/inbound/pending', {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!resp.ok) return;
        const data = await readJsonResponse<{ pending?: IncomingCallEvent[] }>(resp);
        const list = data.pending || [];
        if (list.length > 0 && !incomingCallRef.current) {
          triggerIncomingCallPopup(list[0]);
        }
      } catch {
        // Ignore transient poll error
      }
    };

    void listenWebhooks();
    void pollPendingIncoming();
    const pendingInterval = setInterval(() => {
      void pollPendingIncoming();
    }, 2500);

    return () => {
      controller.abort();
      clearInterval(pendingInterval);
    };
  }, [authReady, user, accessState, stopInboundRing]);

  const handleSignIn = async () => {
    setAuthError('');
    setSigningIn(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    stopInboundRing();
    await signOut(auth);
  };

  const handleAnswerIncoming = async () => {
    if (!incomingCall || !user) return;
    unlockAudio();
    stopInboundRing();
    setAnsweringIncoming(true);
    try {
      const token = await getToken();
      const resp = await fetch(`/api/calls/inbound/${encodeURIComponent(incomingCall.providerCallId)}/answer`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok) {
        playHangupTone();
        setIncomingCall(null);
        return;
      }

      const logId = makeDocId('call');
      const mode = incomingCall.provider === 'local-preview' ? 'local-preview' : 'pstn';
      await setDoc(doc(db, 'callLogs', logId), {
        workspaceId: WORKSPACE_ID,
        contactPhone: incomingCall.fromPhone,
        contactName: incomingCall.contactName || '',
        direction: 'inbound',
        status: mode === 'pstn' ? 'active' : 'local-preview',
        voiceMode: 'cloned-live',
        scriptText: 'Answered incoming call (live cloned voice)',
        durationSec: 0,
        telephonyProvider: mode === 'pstn' ? incomingCall.provider : 'browser-audio',
        voiceProvider: workspace?.voiceProvider || 'gemini-voice-design',
        providerCallId: incomingCall.providerCallId,
        estimatedCostCents: mode === 'pstn' ? 0.4 : 0,
        staffUid: user.uid,
        staffName: user.displayName || user.email || 'Staff',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `callLogs/${logId}`));

      setAcceptedIncomingCall({
        logId,
        providerCallId: incomingCall.providerCallId,
        mode,
        phone: incomingCall.fromPhone,
        name: incomingCall.contactName || '',
        startedAt: Date.now(),
        seq: Date.now(),
      });
      setIncomingCall(null);
      setActiveTab('dialer');
    } finally {
      setAnsweringIncoming(false);
    }
  };

  const handleDeclineIncoming = async () => {
    if (!incomingCall) return;
    const callToDecline = incomingCall;
    stopInboundRing();
    playHangupTone();
    setIncomingCall(null);
    try {
      const token = await getToken();
      await fetch(`/api/calls/inbound/${encodeURIComponent(callToDecline.providerCallId)}/decline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch {
      // Ignore decline cleanup error
    }
  };

  const handleTestIncomingRing = async () => {
    unlockAudio();
    const token = await getToken();
    const sampleContact = contacts[0];
    await fetch('/api/calls/test-inbound', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        fromPhone: sampleContact?.phone || '+15552104821',
        toPhone: providerStatus?.fromNumber || 'Workspace Line',
      }),
    });
  };

  const handleLoadSamples = async () => {
    if (!user) return;
    setSeedingSamples(true);
    try {
      const batch = writeBatch(db);
      const sampleContacts = [
        { name: 'Maya Alvarez', phone: '+15552104821', company: 'Northside Dental', notes: 'Prefers afternoon callbacks' },
        { name: 'Devon Brooks', phone: '+15558391042', company: 'Brooks Logistics', notes: 'Monthly retainer account' },
        { name: 'Priya Nair', phone: '+15556402918', company: 'Harbor Studio', notes: 'Requested pricing follow-up' },
      ];
      for (const c of sampleContacts) {
        const id = makeDocId('cnt');
        batch.set(doc(db, 'contacts', id), {
          workspaceId: WORKSPACE_ID,
          ...c,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      const sampleScripts: Array<{ title: string; category: VoiceScript['category']; text: string }> = [
        {
          title: 'Warm Callback Opener',
          category: 'greeting',
          text: 'Hi, this is a quick call back from our office. Thanks for reaching out earlier—do you have two minutes right now?',
        },
        {
          title: 'Appointment Confirmation',
          category: 'appointment',
          text: 'Just calling to confirm your appointment for tomorrow afternoon. Reply by text if you need to adjust the time.',
        },
        {
          title: 'Quote Follow-up',
          category: 'follow-up',
          text: 'Wanted to follow up on the estimate we sent over and see if you had any questions about pricing or timeline.',
        },
        {
          title: 'Invoice Reminder',
          category: 'billing',
          text: 'Quick courtesy reminder that your open invoice is ready in your inbox. Let us know if you need the payment link re-sent.',
        },
      ];
      for (const s of sampleScripts) {
        const id = makeDocId('scr');
        batch.set(doc(db, 'voiceScripts', id), {
          workspaceId: WORKSPACE_ID,
          ...s,
          createdBy: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit().catch((err) => handleFirestoreError(err, OperationType.WRITE, 'batch_samples'));
    } finally {
      setSeedingSamples(false);
    }
  };

  if (!authReady || (user && accessState === 'checking')) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-sm text-slate-600">Loading workspace...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-6">
          <div className="space-y-2">
            <span className="text-lg font-bold tracking-tight text-slate-900">RelayTone</span>
            <h1 className="text-2xl font-semibold text-slate-900">
              Staff Calling in Your Cloned Voice & Shared SMS
            </h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              Open trial access is enabled: sign in with any Google account to immediately test voice cloning, outbound calls, and the shared SMS inbox.
            </p>
          </div>

          {authError && (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">{authError}</p>
          )}

          <button
            type="button"
            onClick={handleSignIn}
            disabled={signingIn}
            className="w-full h-11 px-4 text-sm font-semibold text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-60 rounded-lg transition-colors"
          >
            {signingIn ? 'Signing in...' : 'Continue with Google'}
          </button>

          <p className="text-xs text-slate-500">
            Anyone with a Google account can join and test right now.
          </p>
        </div>
      </div>
    );
  }

  if (accessState === 'denied') {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-xl p-8 space-y-5">
          <div className="space-y-1.5">
            <h1 className="text-xl font-semibold text-slate-900">Staff Invite Required</h1>
            <p className="text-sm text-slate-600">
              You are signed in as <span className="font-mono text-slate-900">{user.email}</span>, which is not yet authorized in this workspace.
            </p>
            <p className="text-sm text-slate-600">
              Ask the owner (<span className="font-mono">{OWNER_EMAIL}</span>) to add your email under <strong>Staff & Access</strong>, then refresh.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-10 px-4 text-sm font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg"
            >
              Check Access Again
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 px-4 text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof Phone }> = [
    { id: 'dialer', label: 'Dialer & Calls', icon: Phone },
    { id: 'sms', label: 'SMS Inbox', icon: MessageSquare },
    { id: 'voice', label: 'Voice Clone Studio', icon: Mic },
    { id: 'contacts', label: 'Contacts', icon: Users },
    { id: 'staff', label: 'Staff & Access', icon: Shield },
    { id: 'stack', label: 'Stack & Cost Guide', icon: SlidersHorizontal },
  ];

  const activeLabel = navItems.find((n) => n.id === activeTab)?.label || 'Dialer & Calls';

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <aside
        className={`fixed inset-y-0 left-0 z-30 w-64 bg-white border-r border-slate-200 flex flex-col transition-transform lg:static lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-5 border-b border-slate-200 flex items-center justify-between">
          <span className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap">
            RelayTone
          </span>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1.5 text-slate-500 hover:text-slate-900"
            aria-label="Close navigation"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                className={`w-full h-10 px-3 flex items-center gap-3 text-sm font-medium rounded-lg transition-colors whitespace-nowrap ${
                  active
                    ? 'bg-teal-50 text-teal-800'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-2 text-xs text-slate-500">
          <div className="font-medium text-slate-700 truncate">
            {workspace?.voiceName || 'Owner Voice'}
          </div>
          <div className="truncate">
            {providerStatus?.telephonyConfigured
              ? `${providerStatus.activeTelephonyProvider} · ${providerStatus.fromNumber}`
              : 'Preview mode (no carrier key)'}
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 bg-white border-b border-slate-200 px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-slate-500 truncate">
              <span>{workspace?.name || 'Workspace'}</span>
              <span className="mx-2 text-slate-300">/</span>
              <span className="font-semibold text-slate-900">{activeLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {contacts.length === 0 && scripts.length === 0 && (
              <button
                type="button"
                onClick={handleLoadSamples}
                disabled={seedingSamples}
                className="hidden sm:inline-flex h-9 px-3 items-center gap-1.5 text-xs font-medium text-teal-800 bg-teal-50 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {seedingSamples ? 'Loading...' : 'Load Sample Contacts & Scripts'}
              </button>
            )}

            <button
              type="button"
              onClick={() => setActiveTab('dialer')}
              className="h-9 px-3.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Phone className="w-3.5 h-3.5" />
              New Call
            </button>

            <div className="hidden md:flex items-center gap-2 text-xs text-slate-600 pl-2 border-l border-slate-200">
              <span className="max-w-[160px] truncate">{user.email}</span>
              <span className="text-slate-400">({isOwner ? 'Owner' : 'Staff'})</span>
            </div>

            <button
              type="button"
              onClick={handleSignOut}
              className="h-9 px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Sign Out</span>
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 max-w-7xl w-full mx-auto">
          {activeTab === 'dialer' && (
            <DialerPanel
              workspace={workspace}
              providerStatus={providerStatus}
              contacts={contacts}
              callLogs={callLogs}
              scripts={scripts}
              prefillPhone={prefillCall.phone}
              prefillName={prefillCall.name}
              onClearPrefill={() => setPrefillCall({ phone: '', name: '' })}
              lastCallStatus={lastCallStatus}
              acceptedIncomingCall={acceptedIncomingCall}
              onClearAcceptedIncoming={() => setAcceptedIncomingCall(null)}
              onTestIncomingRing={handleTestIncomingRing}
              getToken={getToken}
              onCreateCallLog={async (entry) => {
                const id = makeDocId('call');
                await setDoc(doc(db, 'callLogs', id), {
                  workspaceId: WORKSPACE_ID,
                  contactPhone: entry.contactPhone,
                  contactName: entry.contactName,
                  direction: 'outbound',
                  status: entry.status,
                  voiceMode: entry.voiceMode,
                  scriptText: entry.scriptText,
                  durationSec: entry.durationSec,
                  telephonyProvider: entry.telephonyProvider,
                  voiceProvider: entry.voiceProvider,
                  providerCallId: entry.providerCallId,
                  estimatedCostCents: entry.estimatedCostCents,
                  staffUid: user.uid,
                  staffName: user.displayName || user.email || 'Staff',
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `callLogs/${id}`));
                return id;
              }}
              onUpdateCallLog={async (callId, patch) => {
                const existingCall = callLogs.find((c) => c.id === callId);
                if (
                  existingCall &&
                  !isOwner &&
                  (existingCall.status === 'completed' || existingCall.status === 'failed')
                ) {
                  return;
                }
                const sanitizedPatch: Partial<
                  Pick<CallLog, 'status' | 'durationSec' | 'scriptText' | 'estimatedCostCents'>
                > = {};
                if (patch.status) sanitizedPatch.status = patch.status;
                if (typeof patch.durationSec === 'number') {
                  sanitizedPatch.durationSec = Math.max(0, Math.min(86400, Math.floor(patch.durationSec)));
                }
                if (typeof patch.scriptText === 'string') {
                  sanitizedPatch.scriptText =
                    patch.scriptText.trim().slice(0, 2000) || 'Live cloned-voice call';
                }
                if (typeof patch.estimatedCostCents === 'number') {
                  sanitizedPatch.estimatedCostCents = Math.max(
                    0,
                    Math.min(100000, Number(patch.estimatedCostCents) || 0),
                  );
                }
                await updateDoc(doc(db, 'callLogs', callId), {
                  ...sanitizedPatch,
                  updatedAt: serverTimestamp(),
                }).catch((err) => handleFirestoreError(err, OperationType.UPDATE, `callLogs/${callId}`));
              }}
            />
          )}

          {activeTab === 'sms' && (
            <SmsInboxPanel
              workspace={workspace}
              providerStatus={providerStatus}
              contacts={contacts}
              messages={smsMessages}
              prefillPhone={prefillSms.phone}
              prefillName={prefillSms.name}
              onClearPrefill={() => setPrefillSms({ phone: '', name: '' })}
              getToken={getToken}
              onSaveSms={async (msg) => {
                const id = makeDocId('sms');
                await setDoc(doc(db, 'smsMessages', id), {
                  workspaceId: WORKSPACE_ID,
                  contactPhone: msg.contactPhone,
                  contactName: msg.contactName,
                  direction: msg.direction,
                  body: msg.body,
                  status: msg.status,
                  provider: msg.provider,
                  providerMessageId: msg.providerMessageId,
                  costCents: msg.costCents,
                  handledByUid: user.uid,
                  handledByName: user.displayName || user.email || 'Staff',
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `smsMessages/${id}`));
              }}
              onJumpToCall={(phone, name) => {
                setPrefillCall({ phone, name });
                setActiveTab('dialer');
              }}
            />
          )}

          {activeTab === 'voice' && (
            <VoiceStudioPanel
              isOwner={isOwner}
              workspace={workspace}
              providerStatus={providerStatus}
              scripts={scripts}
              getToken={getToken}
              onSaveVoiceProfile={async (patch) => {
                await updateDoc(doc(db, 'workspaces', WORKSPACE_ID), {
                  ...patch,
                  updatedAt: serverTimestamp(),
                }).catch((err) =>
                  handleFirestoreError(err, OperationType.UPDATE, `workspaces/${WORKSPACE_ID}`),
                );
              }}
              onCreateScript={async (sc) => {
                const id = makeDocId('scr');
                await setDoc(doc(db, 'voiceScripts', id), {
                  workspaceId: WORKSPACE_ID,
                  ...sc,
                  createdBy: user.uid,
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `voiceScripts/${id}`));
              }}
              onDeleteScript={async (scriptId) => {
                await deleteDoc(doc(db, 'voiceScripts', scriptId)).catch((err) =>
                  handleFirestoreError(err, OperationType.DELETE, `voiceScripts/${scriptId}`),
                );
              }}
            />
          )}

          {activeTab === 'contacts' && (
            <ContactsPanel
              contacts={contacts}
              onCreateContact={async (data) => {
                const id = makeDocId('cnt');
                await setDoc(doc(db, 'contacts', id), {
                  workspaceId: WORKSPACE_ID,
                  ...data,
                  createdBy: user.uid,
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) => handleFirestoreError(err, OperationType.CREATE, `contacts/${id}`));
              }}
              onDeleteContact={async (id) => {
                await deleteDoc(doc(db, 'contacts', id)).catch((err) =>
                  handleFirestoreError(err, OperationType.DELETE, `contacts/${id}`),
                );
              }}
              onCallContact={(phone, name) => {
                setPrefillCall({ phone, name });
                setActiveTab('dialer');
              }}
              onSmsContact={(phone, name) => {
                setPrefillSms({ phone, name });
                setActiveTab('sms');
              }}
            />
          )}

          {activeTab === 'staff' && (
            <StaffPanel
              isOwner={isOwner}
              currentUid={user.uid}
              members={members}
              invites={invites}
              onInviteStaff={async (email, name) => {
                const inviteId = await inviteIdFromEmail(email);
                await setDoc(doc(db, 'staffInvites', inviteId), {
                  email,
                  name,
                  role: 'staff',
                  status: 'pending',
                  createdBy: user.uid,
                  createdAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                }).catch((err) =>
                  handleFirestoreError(err, OperationType.CREATE, `staffInvites/${inviteId}`),
                );
              }}
              onRevokeInvite={async (inviteId) => {
                await updateDoc(doc(db, 'staffInvites', inviteId), {
                  status: 'revoked',
                  updatedAt: serverTimestamp(),
                }).catch((err) =>
                  handleFirestoreError(err, OperationType.UPDATE, `staffInvites/${inviteId}`),
                );
              }}
              onToggleMemberActive={async (memberId, active) => {
                await updateDoc(doc(db, 'members', memberId), {
                  active,
                  updatedAt: serverTimestamp(),
                }).catch((err) =>
                  handleFirestoreError(err, OperationType.UPDATE, `members/${memberId}`),
                );
              }}
            />
          )}

          {activeTab === 'stack' && (
            <StackCostPanel
              providerStatus={providerStatus}
              callLogs={callLogs}
              smsMessages={smsMessages}
            />
          )}
        </main>
      </div>

      {incomingCall && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-2xl p-6 space-y-5">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-3.5">
                <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center animate-pulse shrink-0">
                  <PhoneIncoming className="w-6 h-6" />
                </div>
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-emerald-700">
                    Incoming Call · Ringing
                  </span>
                  <h3 className="text-lg font-bold text-slate-900 mt-0.5">
                    {incomingCall.contactName || incomingCall.fromPhone}
                  </h3>
                  <p className="text-sm font-mono tabular-nums text-slate-600">
                    {incomingCall.fromPhone}
                  </p>
                </div>
              </div>
              <span className="text-xs font-medium text-slate-500 bg-slate-100 px-2.5 py-1 rounded-md">
                {incomingCall.provider === 'local-preview' ? 'Preview' : incomingCall.provider}
              </span>
            </div>

            <div className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-3.5 py-2.5">
              Calling line: <span className="font-mono text-slate-800">{incomingCall.toPhone || 'Workspace Number'}</span> · Answer to talk in <strong>{workspace?.voiceName || 'Owner Voice'}</strong>.
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-red-600 hover:bg-red-700 rounded-xl transition-colors"
              >
                <PhoneOff className="w-4 h-4" />
                Decline
              </button>
              <button
                type="button"
                disabled={answeringIncoming}
                onClick={handleAnswerIncoming}
                className="h-11 px-4 inline-flex items-center justify-center gap-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 rounded-xl transition-colors"
              >
                <Phone className="w-4 h-4" />
                {answeringIncoming ? 'Answering...' : 'Answer'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
