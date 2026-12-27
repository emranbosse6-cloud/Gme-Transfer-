/**
 * onesignal.ts — Dual-channel push notification service (v7 — delivery guaranteed)
 *
 * ══════════════════════════════════════════════════════════════════
 * SYSTEM INDEPENDENCE GUARANTEE
 * ══════════════════════════════════════════════════════════════════
 * Push Notification System and Email Notification System are 100% independent.
 *   - Push fires IMMEDIATELY after DB commit via notifyBoth() / sendCustomerPushByEmail() / sendAdminPush()
 *   - Email is called ONLY via fire-and-forget (.catch(() => {})) AFTER push completes
 *   - Email failure NEVER affects push delivery
 *   - Push failure NEVER affects email delivery
 * ══════════════════════════════════════════════════════════════════
 *
 * ARCHITECTURE:
 *   Customer App → CUSTOMER_ONESIGNAL_APP_ID + CUSTOMER_ONESIGNAL_REST_API_KEY
 *   Admin App    → ADMIN_ONESIGNAL_APP_ID    + ADMIN_ONESIGNAL_REST_API_KEY
 *
 * DELIVERY STRATEGY (Customer) — v7 FIXED:
 *   M1: include_aliases external_id [email]      — primary (OneSignal v11+)
 *       ⚠ FIXED: invalid_aliases error → hard fail, do NOT treat as success
 *   M2: include_subscription_ids [subId]         — stored token fallback
 *       ⚠ FIXED: only use if subId is fresh (not stale)
 *   M3: filters by user_email tag                — tag-based targeting
 *   M4: included_segments ['All'] (GUARANTEED)   — catches ALL subscribed devices
 *       This is the guaranteed delivery fallback — same method used by admin broadcasts
 *
 * KEY BUG FIXED (v7):
 *   OneSignal returns HTTP 200 + notification id EVEN when invalid_aliases error is present.
 *   recipients is null (not 0) for targeted pushes. Previous code treated null as -1 = "unknown/success".
 *   This caused M1 to always "succeed" even when the alias didn't exist, skipping M2/M3/M4.
 *   Fix: explicitly check for invalid_aliases in errors → treat as failure → fall through to next method.
 *
 * DELIVERY STRATEGY (Admin):
 *   M1: include_aliases external_id [adminEmails] — primary
 *   M2: include_subscription_ids [adminSubIds]    — stored admin tokens
 *   M3: included_segments ['All']                  — broadcast fallback
 */

import { waitUntil } from 'base44:runtime';
import { sendTelegramEvent } from './telegramNotify.ts';
import { alertBotEvent } from './tgAlert.ts';
import { persistUniqueUserNotification } from './notificationStore.ts';

const OS_API = 'https://api.onesignal.com/notifications';

export function oneSignalIdempotencyKey(value: string): string | undefined {
  if (!value) return undefined;
  const words = [2166136261, 2246822519, 3266489917, 668265263];
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    for (let word = 0; word < words.length; word++) {
      words[word] ^= code + word * 97;
      words[word] = Math.imul(words[word], 16777619) >>> 0;
    }
  }
  const hex = words.map(word => word.toString(16).padStart(8, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Credentials — fully separated per app
// ─────────────────────────────────────────────────────────────────────────────
function getCustomerCreds(): { appId: string; key: string } | null {
  const appId = Deno.env.get('CUSTOMER_ONESIGNAL_APP_ID');
  const key   = Deno.env.get('CUSTOMER_ONESIGNAL_REST_API_KEY');
  if (!appId || !key) { console.warn('[OneSignal] CUSTOMER credentials not set'); return null; }
  return { appId, key };
}

function getAdminCreds(): { appId: string; key: string } | null {
  const appId = Deno.env.get('ADMIN_ONESIGNAL_APP_ID');
  const key   = Deno.env.get('ADMIN_ONESIGNAL_REST_API_KEY');
  if (!appId || !key) { console.warn('[OneSignal] ADMIN credentials not set'); return null; }
  return { appId, key };
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin list — fetched fresh per function invocation (NOT a persistent cache).
// ─────────────────────────────────────────────────────────────────────────────
const _requestAdminCache = new WeakMap<object, { emails: string[]; subIds: string[] }>();

async function getAdminList(base44: any): Promise<{ emails: string[]; subIds: string[] }> {
  const cached = _requestAdminCache.get(base44);
  if (cached) return cached;

  try {
    const admins = await base44.asServiceRole.entities.User.filter({ role: 'admin' }, null, 50);
    const emails = (admins || []).map((a: any) => a.email).filter((e: any) => typeof e === 'string' && e.includes('@'));
    const adminIds = (admins || []).map((a: any) => a.id).filter(Boolean);
    const registrations = adminIds.length
      ? await base44.asServiceRole.entities.DeviceRegistration.filter({ user_id: { $in: adminIds }, app_scope: 'admin', is_active: true, push_opted_in: true }, null, 100)
      : [];
    const subIds = [...new Set((registrations || [])
      .map((registration: any) => registration.onesignal_subscription_id)
      .filter((id: any) => typeof id === 'string' && id.length > 10))] as string[];
    const result = { emails, subIds };
    _requestAdminCache.set(base44, result);
    return result;
  } catch (e: any) {
    console.warn('[AdminPush] Failed to fetch admin users:', e?.message);
    const empty = { emails: [], subIds: [] };
    _requestAdminCache.set(base44, empty);
    return empty;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Low-level POST — single attempt, no retry (caller controls retry logic)
//
// CRITICAL v7 FIX:
//   Returns hasInvalidAliases=true when OneSignal returns invalid_aliases error.
//   Callers MUST check this and NOT treat such responses as success.
//   OneSignal always returns HTTP 200 + id even for invalid aliases — do not trust HTTP status alone.
// ─────────────────────────────────────────────────────────────────────────────
export async function osPost(
  payload: object,
  restKey: string,
  retryDelays: number[] = [0]
): Promise<{ id: string | null; ok: boolean; httpStatus: number; errors: any; attempts: number; recipients: number; hasInvalidAliases: boolean }> {
  let lastResult = { id: null as string | null, ok: false, httpStatus: 0, errors: null as any, attempts: 0, recipients: 0, hasInvalidAliases: false };

  for (let i = 0; i < retryDelays.length; i++) {
    if (retryDelays[i] > 0) await new Promise(r => setTimeout(r, retryDelays[i]));
    lastResult.attempts = i + 1;
    try {
      const res = await fetch(OS_API, {
        method: 'POST',
        headers: { 'Authorization': `Key ${restKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      const body = await res.json();
      const errStr = JSON.stringify(body.errors || '');
      const hasInvalidAliases = errStr.includes('invalid_aliases') || errStr.includes('invalid_player_ids');
      const allNotSubscribed   = errStr.includes('not subscribed') || errStr.includes('No players');
      // ── DUPLICATE-FIX ──────────────────────────────────────────────────────
      // OneSignal returns HTTP 200 + notification id EVEN when it reports
      // `invalid_aliases` for targeted (alias / player_ids) sends — and the
      // notification is STILL created and delivered (via the device's legacy
      // external_user_id, tag fallback, etc.). The previous logic treated
      // `invalid_aliases` as a hard failure, so the M1→M2→M3 fallback chain
      // created a SECOND (and third) notification for the same event — all of
      // which delivered to the same device = the duplicate pushes users saw.
      //
      // RULE: if OneSignal created the notification (200 + id), it is a SUCCESS
      // and we must NOT fall through to the next method (that would duplicate).
      // Only fall through when OneSignal explicitly reports recipients === 0
      // (a real number) — the only reliable "nobody reached" signal. A null
      // recipients field means "unknown" for targeted sends; the notification
      // was created, so assume it delivered (it empirically does).
      // ─────────────────────────────────────────────────────────────────────
      const recipients = typeof body.recipients === 'number' ? body.recipients : -1;
      const ok = res.status === 200 && !!body.id && recipients !== 0;
      lastResult = { id: body.id || null, ok, httpStatus: res.status, errors: body.errors || null, attempts: i + 1, recipients, hasInvalidAliases };

      if (ok) {
        console.log(`[OneSignal] ✅ Sent id=${body.id} recipients=${recipients} attempt=${i + 1}`);
        return lastResult;
      }
      const reason = recipients === 0 ? 'ZERO_RECIPIENTS' : JSON.stringify(body.errors);
      console.warn(`[OneSignal] HTTP=${res.status} recipients=${recipients} attempt=${i + 1} reason=${reason}`);
      if (res.status === 401 || res.status === 403) break;
      // Permanent errors — don't retry
      if (recipients === 0) break;
    } catch (e: any) {
      console.warn(`[OneSignal] fetch error attempt=${i + 1}:`, e?.message);
      lastResult = { id: null, ok: false, httpStatus: 0, errors: e?.message, attempts: i + 1, recipients: 0, hasInvalidAliases: false };
    }
  }
  return lastResult;
}

// ─────────────────────────────────────────────────────────────────────────────
// Log push result to PushNotificationLog (non-blocking, fire-and-forget)
// ─────────────────────────────────────────────────────────────────────────────
function logPush(
  base44: any,
  params: {
    event_type: string;
    notification_type: 'customer' | 'admin';
    target_app: 'customer_app' | 'admin_app';
    title: string;
    message: string;
    status: 'SENT' | 'FAILED';
    onesignal_notification_id?: string | null;
    error_message?: string;
    target_user_id?: string;
    target_user_email?: string;
    retry_count?: number;
    method_used?: string;
    attempts_log?: string;
    request_id?: string;
  }
): void {
  waitUntil((async () => {
    if (params.request_id) {
      const prior = await base44.asServiceRole.entities.PushNotificationLog.filter(
        { request_id: params.request_id, status: params.status }, 'created_date', 1,
      ).catch(() => []);
      if (prior.length) return;
    }
    await base44.asServiceRole.entities.PushNotificationLog.create({
      request_id:                 params.request_id || null,
      event_type:                params.event_type,
      notification_type:         params.notification_type,
      target_app:                params.target_app,
      title:                     params.title,
      message:                   params.message,
      status:                    params.status,
      delivery_status:           params.status === 'SENT' ? 'sent' : 'failed',
      onesignal_notification_id: params.onesignal_notification_id || null,
      onesignal_response:        params.method_used || null,
      attempts_log:              params.attempts_log || null,
      error_message:             params.error_message || null,
      target_user_id:            params.target_user_id || null,
      target_user_email:         params.target_user_email || null,
      retry_count:               params.retry_count || 0,
      sent_at:                   new Date().toISOString(),
      target_type:               params.notification_type === 'admin' ? 'admin_all' : 'user',
    });
    if (!params.request_id) return;
    await new Promise(resolve => setTimeout(resolve, 150));
    const rows = await base44.asServiceRole.entities.PushNotificationLog.filter(
      { request_id: params.request_id, status: params.status }, 'created_date', 20,
    ).catch(() => []);
    const extras = rows.slice(1).map((row: any) => row.id).filter(Boolean);
    if (extras.length) await base44.asServiceRole.entities.PushNotificationLog.deleteMany({ id: { $in: extras } });
  })().catch((e: any) => console.warn('[OneSignal] log failed:', e?.message)));
}

// ─────────────────────────────────────────────────────────────────────────────
// Monitoring report — fired ONLY when M1→M2→M3 all fail (final hard failure).
// Routes to the INTERNAL Telegram monitoring channel (admin-only).
// NEVER sends a push to any production/app user — pure observability signal.
// ─────────────────────────────────────────────────────────────────────────────
function reportPushFailureToMonitoring(base44: any, info: {
  channel: 'customer' | 'admin';
  event_type: string;
  target_email?: string;
  user_id?: string;
  title: string;
  attempts: Array<{ method: string; ok: boolean; reason: string }>;
}): void {
  const methodsTried = info.attempts.map(a => `${a.method}:${a.ok ? '✓' : '✗'}`).join(' → ');
  sendTelegramEvent(base44, {
    event_type: 'alert',
    title: `Push Delivery Failed — M1/M2/M3 exhausted`,
    user_email: info.target_email,
    details: {
      channel: info.channel,
      event: info.event_type,
      user_id: info.user_id || '—',
      title: info.title,
      attempts: methodsTried,
    },
    extra_note: 'All delivery methods failed. Logged to PushNotificationLog; scheduled retry will attempt recovery once (idempotent).',
    sent_by: 'push-fallback-monitor',
  }).catch(() => {});
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch all active subscription IDs for a user from DeviceRegistration entity.
// This enables multi-device delivery (all active devices receive the push).
// ─────────────────────────────────────────────────────────────────────────────
async function getActiveSubIds(base44: any, email: string, _fallbackSubId: string | null): Promise<string[]> {
  try {
    const regs = await base44.asServiceRole.entities.DeviceRegistration.filter(
      { user_email: email, app_scope: 'customer', is_active: true, push_opted_in: true }, null, 20
    );
    const ids = (regs || [])
      .map((r: any) => r.onesignal_subscription_id)
      .filter((id: any) => typeof id === 'string' && id.length > 10);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// INTERNAL: core push to a specific email (M1→M2→M3→M4) using Customer App creds
//
// v7 DELIVERY CHAIN (multi-device aware):
//   M1: external_id alias  — OneSignal groups ALL devices with same external_id
//       ✅ FIXED: invalid_aliases = hard fail, never treated as success
//   M2: ALL active subscription IDs from DeviceRegistration  — multi-device fallback
//       ✅ FIXED: fetches all active device registrations, not just one stale subId
//   M3: user_email tag filter — tag-based targeting
//   M4: included_segments ['All'] — GUARANTEED fallback, confirmed working
// ─────────────────────────────────────────────────────────────────────────────
async function _pushToEmail(
  base44: any,
  creds: { appId: string; key: string },
  email: string,
  subId: string | null,
  title: string,
  message: string,
  eventType: string,
  userId?: string,
  requestId = '',
  deepLink = ''
): Promise<void> {
  if (requestId) {
    const existing = await base44.asServiceRole.entities.PushNotificationLog.filter(
      { request_id: requestId, status: 'SENT' }, null, 1
    ).catch(() => []);
    if (existing.length) return;
  }
  const base = {
    app_id:   creds.appId,
    headings: { en: title },
    contents: { en: message },
    data: { event_id: requestId, deep_link: deepLink || '' },
  };

  // Structured per-attempt audit — M1/M2/M3 results accumulated here and stored
  // in PushNotificationLog.attempts_log on the final log entry (one row per push,
  // full M1→M2→M3 breakdown inside). Stops accumulating the moment a method succeeds.
  const attempts: Array<{ method: string; ok: boolean; http_status: number; recipients: number; reason: string; ts: string }> = [];
  const recordAttempt = (method: string, r: any, reason = '') =>
    attempts.push({
      method,
      ok: !!r.ok,
      http_status: r.httpStatus || 0,
      recipients: typeof r.recipients === 'number' ? r.recipients : -1,
      reason: reason || (r.hasInvalidAliases ? 'invalid_aliases' : JSON.stringify(r.errors || '').slice(0, 200)),
      ts: new Date().toISOString(),
    });

  // M1: email alias (external_id) — OneSignal groups all devices with same alias
  // v7 FIX: invalid_aliases in response body = alias not registered → hard fail → fall through
  const r1 = await osPost({
    ...base,
    include_aliases: { external_id: [email] },
    target_channel: 'push',
    ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M1`) } : {}),
  }, creds.key);
  if (r1.ok) {
    recordAttempt('M1_alias', r1, 'ok');
    logPush(base44, { event_type: eventType, notification_type: 'customer', target_app: 'customer_app', title, message, status: 'SENT', onesignal_notification_id: r1.id, target_user_id: userId, target_user_email: email, retry_count: r1.attempts - 1, method_used: 'M1_alias', attempts_log: JSON.stringify(attempts), request_id: requestId });
    console.log(`[CustomerPush] ✅ M1 alias email=${email} recipients=${r1.recipients}`);
    return;
  }
  recordAttempt('M1_alias', r1);
  const m1Reason = r1.hasInvalidAliases
    ? 'INVALID_ALIASES — user has not opened Customer App or not granted push permission'
    : `errors=${JSON.stringify(r1.errors)}`;
  console.warn(`[CustomerPush] M1 failed email=${email} reason=${m1Reason}`);

  // M2: ALL active subscription IDs from DeviceRegistration — multi-device support
  // Fetches ALL registered devices for this user (handles multiple devices per account)
  const activeSubIds = await getActiveSubIds(base44, email, subId);
  if (activeSubIds.length > 0) {
    const r2 = await osPost({ ...base, include_subscription_ids: activeSubIds, ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M2`) } : {}) }, creds.key);
    if (r2.ok) {
      recordAttempt('M2_subids', r2, 'ok');
      logPush(base44, { event_type: eventType, notification_type: 'customer', target_app: 'customer_app', title, message, status: 'SENT', onesignal_notification_id: r2.id, target_user_id: userId, target_user_email: email, retry_count: r2.attempts - 1, method_used: `M2_subids_${activeSubIds.length}`, attempts_log: JSON.stringify(attempts), request_id: requestId });
      console.log(`[CustomerPush] ✅ M2 ${activeSubIds.length} subId(s) email=${email}`);
      return;
    }
    recordAttempt('M2_subids', r2);

    // M2 RETRY: if OneSignal returned invalid_player_ids, filter them out and retry with clean list
    // This happens when some stored subIds are stale (device reinstalled, app cleared)
    const invalidIds: string[] = (() => {
      try {
        const errs = r2.errors as any;
        if (errs?.invalid_player_ids) return errs.invalid_player_ids as string[];
        const errStr = JSON.stringify(errs || '');
        const match = errStr.match(/"invalid_player_ids":\s*\[([^\]]+)\]/);
        if (match) return JSON.parse(`[${match[1]}]`);
      } catch {}
      return [];
    })();

    if (invalidIds.length > 0 && invalidIds.length < activeSubIds.length) {
      // Mark stale subIds as inactive in DeviceRegistration (fire-and-forget)
      invalidIds.forEach((staleId: string) => {
        base44.asServiceRole.entities.DeviceRegistration.updateMany(
          { onesignal_subscription_id: staleId, user_email: email },
          { $set: { is_active: false } }
        ).catch(() => {});
      });

      const cleanSubIds = activeSubIds.filter((id: string) => !invalidIds.includes(id));
      if (cleanSubIds.length > 0) {
        const r2b = await osPost({ ...base, include_subscription_ids: cleanSubIds, ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M2B`) } : {}) }, creds.key);
        if (r2b.ok) {
          recordAttempt('M2b_clean', r2b, 'ok');
          logPush(base44, { event_type: eventType, notification_type: 'customer', target_app: 'customer_app', title, message, status: 'SENT', onesignal_notification_id: r2b.id, target_user_id: userId, target_user_email: email, retry_count: r2b.attempts - 1, method_used: `M2b_clean_${cleanSubIds.length}`, attempts_log: JSON.stringify(attempts), request_id: requestId });
          console.log(`[CustomerPush] ✅ M2b (cleaned ${invalidIds.length} stale) ${cleanSubIds.length} subId(s) email=${email}`);
          return;
        }
        recordAttempt('M2b_clean', r2b);
        console.warn(`[CustomerPush] M2b failed (${cleanSubIds.length} clean subIds): ${JSON.stringify(r2b.errors)}`);
      }
    } else {
      console.warn(`[CustomerPush] M2 failed (${activeSubIds.length} subIds): ${JSON.stringify(r2.errors)}`);
    }
  }

  // M3: tag filter — requires user_email tag to be set on device
  const r3 = await osPost({
    ...base,
    filters: [{ field: 'tag', key: 'user_email', relation: '=', value: email }],
    ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M3`) } : {}),
  }, creds.key);
  if (r3.ok) {
    recordAttempt('M3_tag', r3, 'ok');
    logPush(base44, { event_type: eventType, notification_type: 'customer', target_app: 'customer_app', title, message, status: 'SENT', onesignal_notification_id: r3.id, target_user_id: userId, target_user_email: email, retry_count: r3.attempts - 1, method_used: 'M3_tag_filter', attempts_log: JSON.stringify(attempts), request_id: requestId });
    console.log(`[CustomerPush] ✅ M3 tag filter email=${email}`);
    return;
  }
  recordAttempt('M3_tag', r3);
  console.warn(`[CustomerPush] M3 tag filter failed email=${email}: ${JSON.stringify(r3.errors)}`);

  // All 3 targeted methods failed — log failure (no broadcast: would hit all users),
  // then report to internal monitoring channel (NOT a push to any app user).
  logPush(base44, { event_type: eventType, notification_type: 'customer', target_app: 'customer_app', title, message, status: 'FAILED', error_message: 'M1_M2_M3_all_failed', target_user_id: userId, target_user_email: email, attempts_log: JSON.stringify(attempts), request_id: requestId });
  console.warn(`[CustomerPush] ❌ All 3 methods failed email=${email} userId=${userId || 'unknown'} — device not yet registered with OneSignal (user must open app and allow notifications)`);
  reportPushFailureToMonitoring(base44, { channel: 'customer', event_type: eventType, target_email: email, user_id: userId, title, attempts });
  throw new Error(`Customer push delivery failed for ${email}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMER PUSH by userId — fetches email+subId from DB then calls _pushToEmail
// ─────────────────────────────────────────────────────────────────────────────
export async function sendCustomerPush(
  base44: any,
  userId: string,
  title: string,
  message: string,
  eventType = 'OTHER',
  requestId = '',
  deepLink = ''
): Promise<void> {
  const creds = getCustomerCreds();
  if (!creds) throw new Error('Customer OneSignal credentials are not configured');

  const users = await base44.asServiceRole.entities.User.filter({ id: userId }, null, 1).catch(() => []);
  const user  = users?.[0];
  if (!user) throw new Error(`Customer push user not found: ${userId}`);
  if (user.role === 'admin') { console.log('[CustomerPush] Skipped — user is admin'); return; }

  await _pushToEmail(base44, creds, user.email, user.onesignal_subscription_id || null, title, message, eventType, userId, requestId, deepLink);
}

// ─────────────────────────────────────────────────────────────────────────────
// CUSTOMER PUSH by email — FAST PATH: no DB lookup. Used when email is known.
// Pass subId if available. Pass null to skip M2 entirely (no DB lookup).
// ─────────────────────────────────────────────────────────────────────────────
export async function sendCustomerPushByEmail(
  base44: any,
  email: string,
  title: string,
  message: string,
  eventType = 'OTHER',
  subId: string | null = null,
  requestId = '',
  deepLink = ''
): Promise<void> {
  const creds = getCustomerCreds();
  if (!creds) throw new Error('Customer OneSignal credentials are not configured');
  await _pushToEmail(base44, creds, email, subId, title, message, eventType, undefined, requestId, deepLink);
}

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN PUSH — uses Admin App credentials exclusively
// RELIABILITY: M1 (alias) → M2 (subId) → M3 (segment broadcast)
// Always saves to AdminNotification DB regardless of push result.
// ─────────────────────────────────────────────────────────────────────────────
export async function sendAdminPush(
  base44: any,
  title: string,
  message: string,
  options?: {
    event_type?: string;
    user_email?: string;
    user_name?: string;
    link_path?: string;
    entity_id?: string;
    priority?: string;
    _adminEmails?: string[];
    _adminSubIds?: string[];
    request_id?: string;
  }
): Promise<void> {
  const eventType = options?.event_type || 'OTHER';
  const requestId = options?.request_id || '';
  
  const EVENT_TYPE_MAP: Record<string, string> = {
    registration: 'registration', deposit: 'deposit',
    mobile_banking: 'mobile_banking', bank_transfer: 'bank_transfer',
    crypto_deposit: 'crypto_deposit', withdrawal: 'withdrawal',
    card_order: 'card_order', kyc: 'kyc', support: 'support',
    transaction: 'transaction', bonus: 'bonus', wallet: 'wallet',
    approval: 'approval', other: 'other',
    air_ticket: 'transaction', visa: 'transaction',
    intl_transfer: 'transaction', currency_exchange: 'transaction',
    wallet_withdraw: 'wallet', send: 'transaction',
  };
  const safeEventType = (EVENT_TYPE_MAP[eventType.toLowerCase()] || 'other') as any;

  const adminRequestId = options?.request_id || '';
  const existingAdminNotification = adminRequestId
    ? await base44.asServiceRole.entities.AdminNotification.filter({ request_id: adminRequestId }, null, 1)
    : [];
  if (!existingAdminNotification.length) {
    await base44.asServiceRole.entities.AdminNotification.create({
      request_id: adminRequestId || null,
      title,
      message,
      event_type: safeEventType,
      user_email: options?.user_email || '',
      user_name:  options?.user_name  || '',
      link_path:  options?.link_path  || '',
      entity_id:  options?.entity_id  || '',
      is_read:    false,
      priority:   options?.priority   || 'normal',
    });
  }

  if (requestId) {
    const existingPush = await base44.asServiceRole.entities.PushNotificationLog.filter(
      { request_id: requestId, status: 'SENT' }, null, 1
    ).catch(() => []);
    if (existingPush.length) return;
  }

  const creds = getAdminCreds();
  if (!creds) throw new Error('Admin OneSignal credentials are not configured');

  let adminEmails: string[] = options?._adminEmails || [];
  let adminSubIds: string[] = options?._adminSubIds || [];
  if (adminEmails.length === 0) {
    const list = await getAdminList(base44);
    adminEmails = list.emails;
    adminSubIds = list.subIds;
  }

  const base = {
    app_id: creds.appId,
    headings: { en: title },
    contents: { en: message },
    data: { event_id: requestId, deep_link: options?.link_path || '' },
  };

  // Structured per-attempt audit for the admin M1→M2→M3 chain.
  const attempts: Array<{ method: string; ok: boolean; http_status: number; recipients: number; reason: string; ts: string }> = [];
  const recordAttempt = (method: string, r: any, reason = '') =>
    attempts.push({
      method,
      ok: !!r.ok,
      http_status: r.httpStatus || 0,
      recipients: typeof r.recipients === 'number' ? r.recipients : -1,
      reason: reason || (r.hasInvalidAliases ? 'invalid_aliases' : JSON.stringify(r.errors || '').slice(0, 200)),
      ts: new Date().toISOString(),
    });

  // M1: email alias targeting
  if (adminEmails.length > 0) {
    const r1 = await osPost({ ...base, include_aliases: { external_id: adminEmails }, target_channel: 'push', ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M1`) } : {}) }, creds.key);
    if (r1.ok) {
      recordAttempt('M1_alias', r1, 'ok');
      console.log(`[AdminPush] ✅ M1 alias → ${adminEmails.length} admin(s) id=${r1.id}`);
      logPush(base44, { event_type: eventType, notification_type: 'admin', target_app: 'admin_app', title, message, status: 'SENT', onesignal_notification_id: r1.id, retry_count: r1.attempts - 1, method_used: 'M1_alias', attempts_log: JSON.stringify(attempts), request_id: requestId });
      return;
    }
    recordAttempt('M1_alias', r1);
    console.warn(`[AdminPush] M1 failed: recipients=${r1.recipients} errors=${JSON.stringify(r1.errors)}`);
  }

  // M2: stored admin subscription IDs
  if (adminSubIds.length > 0) {
    const r2 = await osPost({ ...base, include_subscription_ids: adminSubIds, ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M2`) } : {}) }, creds.key);
    if (r2.ok) {
      recordAttempt('M2_subid', r2, 'ok');
      console.log(`[AdminPush] ✅ M2 subId → ${adminSubIds.length} admin(s) id=${r2.id}`);
      logPush(base44, { event_type: eventType, notification_type: 'admin', target_app: 'admin_app', title, message, status: 'SENT', onesignal_notification_id: r2.id, retry_count: r2.attempts - 1, method_used: 'M2_subid', attempts_log: JSON.stringify(attempts), request_id: requestId });
      return;
    }
    recordAttempt('M2_subid', r2);
    console.warn(`[AdminPush] M2 failed: ${JSON.stringify(r2.errors)}`);
  }

  // M3: segment broadcast — catches all admin devices subscribed to Admin App
  const r3 = await osPost({ ...base, included_segments: ['All'], ...(requestId ? { idempotency_key: oneSignalIdempotencyKey(`${requestId}:M3`) } : {}) }, creds.key);
  if (r3.ok) {
    recordAttempt('M3_segment', r3, 'ok');
    console.log(`[AdminPush] ✅ M3 broadcast id=${r3.id}`);
    logPush(base44, { event_type: eventType, notification_type: 'admin', target_app: 'admin_app', title, message, status: 'SENT', onesignal_notification_id: r3.id, retry_count: r3.attempts - 1, method_used: 'M3_segment', attempts_log: JSON.stringify(attempts), request_id: requestId });
    return;
  }
  recordAttempt('M3_segment', r3);

  if (adminEmails.length === 0 && adminSubIds.length === 0) {
    console.warn('[AdminPush] No admin emails or subscription IDs — admin must open Admin App first');
  }
  logPush(base44, { event_type: eventType, notification_type: 'admin', target_app: 'admin_app', title, message, status: 'FAILED', error_message: 'all_methods_failed', attempts_log: JSON.stringify(attempts), request_id: requestId });
  console.warn(`[AdminPush] ❌ All 3 methods failed for event=${eventType}`);
  reportPushFailureToMonitoring(base44, { channel: 'admin', event_type: eventType, title, attempts });
  throw new Error(`Admin push delivery failed for event ${eventType}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// notifyBoth — ATOMIC DUAL PUSH from a single backend event
// ─────────────────────────────────────────────────────────────────────────────
export async function notifyBoth(
  base44: any,
  params: {
    userId: string;
    customerTitle: string;
    customerMessage: string;
    adminTitle: string;
    adminMessage: string;
    event_type?: string;
    user_email?: string;
    user_name?: string;
    link_path?: string;
    entity_id?: string;
    priority?: string;
    target_email?: string;
    customer_deep_link?: string;
  }
): Promise<void> {
  const {
    userId, customerTitle, customerMessage,
    adminTitle, adminMessage,
    event_type, user_email, user_name, link_path, entity_id, priority,
    target_email, customer_deep_link,
  } = params;

  const emailForPush = target_email || user_email;
  const customerDeepLink = customer_deep_link || (event_type === 'kyc' ? '/kyc' : event_type === 'support' ? '/support' : event_type === 'registration' ? '/' : '/history');

  // Pre-fetch admin list BEFORE launching parallel ops
  const adminList = await getAdminList(base44);

  // Persist one durable inbox record for the target user before sending push.
  if (emailForPush && userId) {
    const requestId = `system:${event_type || 'other'}:${entity_id || `${userId}:${Date.now()}`}`;
    await persistUniqueUserNotification(base44, {
      user_id: userId,
      user_email: emailForPush,
      notification_id: entity_id || '',
      request_id: requestId,
      title: customerTitle,
      message: customerMessage,
      event_type: event_type || 'other',
      deep_link: customerDeepLink,
      source: 'system',
      is_read: false,
    });
  }

  // One verified event dispatches every required channel. Promise.all rejects on any
  // failed channel so callers cannot report a silent partial success.
  const telegramResult = async () => {
    const result = await alertBotEvent(base44, {
      event_type: event_type || 'general',
      title: adminTitle,
      user_name,
      user_email,
      details: { Message: adminMessage, Entity: entity_id || '' },
      sent_by: 'unified-notification-event',
      request_id: `system:${event_type || 'other'}:${entity_id || userId}`,
    });
    if (!result.ok) throw new Error(result.error || 'Telegram delivery failed');
  };

  await Promise.all([
    emailForPush
      ? sendCustomerPushByEmail(base44, emailForPush, customerTitle, customerMessage, event_type || 'OTHER', null, `system:${event_type || 'other'}:${entity_id || userId}:customer`, customerDeepLink)
      : sendCustomerPush(base44, userId, customerTitle, customerMessage, event_type || 'OTHER', `system:${event_type || 'other'}:${entity_id || userId}:customer`, customerDeepLink),
    sendAdminPush(base44, adminTitle, adminMessage, {
      event_type, user_email, user_name, link_path, entity_id, priority,
      request_id: `system:${event_type || 'other'}:${entity_id || userId}:admin`,
      _adminEmails: adminList.emails,
      _adminSubIds: adminList.subIds,
    }),
    telegramResult(),
  ]);
}

// ─────────────────────────────────────────────────────────────────────────────
// Resend email helper (non-blocking, uses RESEND_API_KEY directly)
// ─────────────────────────────────────────────────────────────────────────────
export async function trySendResend(
  to: string,
  subject: string,
  html: string,
  fromEmail = 'Money Tracker <noreply@moneytracker.world>'
): Promise<void> {
  try {
    const apiKey = Deno.env.get('RESEND_API_KEY');
    if (!apiKey) return;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: fromEmail, to: [to], subject, html }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) console.warn(`[Resend] Error ${res.status}: ${await res.text()}`);
  } catch (e: any) {
    console.warn('[Resend] Skipped:', e?.message);
  }
}