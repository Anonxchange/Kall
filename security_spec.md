# RelayTone Firestore Security Specification

## 1. Data Invariants

1. **Workspace Member Authorization**: Only the verified owner (`anthonyharris46557@gmail.com`), explicit `/admins/{uid}`, or active `/members/{uid}` records with verified email can read or interact with `/workspaces/primary`, `/contacts`, `/smsMessages`, `/callLogs`, and `/voiceScripts`.
2. **No Self-Assigned Privileges**: A user cannot create a `/members/{uid}` document with `role: 'owner'` or `role: 'admin'`, nor create a `/members/{uid}` record without a matching pending `/staffInvites/{inviteId}` whose email equals their verified `request.auth.token.email`.
3. **PII & Email Verification**: Users can only read `/staffInvites` documents addressed to their own verified email, or if they are an admin/owner. Unverified email tokens are denied everywhere.
4. **Immutable Ownership & Timestamps**: `createdAt`, `createdBy`, `ownerId`, `staffUid`, and `workspaceId` cannot be altered on update, and `createdAt` / `updatedAt` must equal `request.time`.
5. **Terminal State Locking**: Once a `/callLogs/{callId}` status reaches `'completed'` or `'failed'`, or `/smsMessages/{messageId}` reaches `'delivered'` or `'failed'`, non-admin staff cannot mutate it.
6. **Strict Field Allowlisting & Sizes**: Every `create` validates exact required and allowed keys (`hasAll` + `hasOnly`), every `update` validates `affectedKeys().hasOnly(...)`, and every string has explicit `.size()` bounds.

## 2. Adversarial Test Matrix ("Dirty Dozen" Payloads)

1. **Ghost Field Shadow Write on Contact**: Adding `{ isVerified: true }` to a `/contacts` create payload -> **PERMISSION_DENIED** (`hasOnly` rejects extra keys).
2. **Unverified Email Admin Spoof**: Token has `email: "anthonyharris46557@gmail.com"` and `email_verified: false` -> **PERMISSION_DENIED** (`email_verified == true` required).
3. **Self-Assigned Owner Role on Member Join**: Staff user attempts `/members/{uid}` create with `{ role: "owner" }` -> **PERMISSION_DENIED** (non-admin can only create `role == "staff"`).
4. **Uninvited Member Join**: Random user creates `/members/{uid}` without a pending `/staffInvites/{inviteId}` -> **PERMISSION_DENIED** (`exists` + `email` match check fails).
5. **Cross-User Member Impersonation**: User A creates `/members/{userB}` -> **PERMISSION_DENIED** (`userId == request.auth.uid` and `uid == request.auth.uid`).
6. **Workspace Voice Hijack by Staff**: Staff member attempts to update `/workspaces/primary` `voiceId` -> **PERMISSION_DENIED** (`isOwnerAdmin()` required).
7. **Oversized ID Poisoning**: Creating `/contacts/{1500_char_id}` -> **PERMISSION_DENIED** (`isValidId` limits `<= 128` and `^[a-zA-Z0-9_\-]+$`).
8. **Spoofed Call Staff Attribution**: Staff A logs a call in `/callLogs` with `staffUid: "staff_b"` -> **PERMISSION_DENIED** (`staffUid == request.auth.uid`).
9. **Mutating Completed Call Record**: Staff updates `durationSec` on a `completed` call -> **PERMISSION_DENIED** (terminal state lock).
10. **Client-Spoofed Timestamp**: Creating `/smsMessages` with backdated `createdAt` != `request.time` -> **PERMISSION_DENIED**.
11. **Non-Member List Query Scraping**: Signed-in non-member lists `/contacts` or `/smsMessages` -> **PERMISSION_DENIED** (`isWorkspaceMember()` required).
12. **Script Text Buffer Overflow**: Creating `/voiceScripts` with 5,000-char `text` -> **PERMISSION_DENIED** (`size() <= 1000`).
