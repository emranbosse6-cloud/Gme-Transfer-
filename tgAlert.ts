/**
 * tgAlert.ts — NEW Standalone Telegram Alert Engine (System B)
 *
 * COMPLETELY ISOLATED from telegramNotify.ts (System A).
 * Uses its own credentials: TGALERT_BOT_TOKEN + TGALERT_CHAT_ID
 * Never imports or touches onesignal.ts, telegramNotify.ts, or any other system.
 *
 * Features:
 *  - alertBot()         → send any free-form HTML message
 *  - alertBotEvent()    → structured event alert with emoji, user, amount, details
 *  - 3-attempt retry    → immediate → +6s → +20s
 *  - 4096-char chunking → splits long messages automatically
 *  - Delivery log       → writes to TgAlertLog entity (non-blocking, never throws)
 */

import { waitUntil } from 'base44:runtime';

const TG_BASE = 'https://api.telegram.org/bot';
const CHUNK_LIMIT = 3800;

// ─────────────────────────────────────────────────────────────────────────────
// Credential resolution — uses TGALERT_* secrets exclusively
// ─────────────────────────────────────────────────────────────────────────────
function getCreds(): { token: string; chatId: string } | null {
  const token  = Deno.env.get('TGALERT_BOT_TOKEN');
  const chatId = Deno.env.get('TGALERT_CHAT_ID');
  if (!token || !chatId) {
    console.warn('[TgAlert] TGALERT_BOT_TOKEN or TGALERT_CHAT_ID not configured');
    return null;
  }
  return { token, chatId };
}

// ─────────────────────────────────────────────────────────────────────────────
// HTML entity escaping for Telegram HTML parse mode
// ─────────────────────────────────────────────────────────────────────────────
function esc(s: string | number | null | undefined): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ─────────────────────────────────────────────────────────────────────────────
// Chunk text into Telegram-safe parts
// ─────────────────────────────────────────────────────────────────────────────
function chunk(text: string): string[] {
  if (text.length <= CHUNK_LIMIT) return [text];
  const lines  = text.split('\n');
  const chunks: string[] = [];
  let   buf    = '';
  for (const line of lines) {
    if ((buf + line + '\n').length > CHUNK_LIMIT) {
      if (buf) chunks.push(buf.trim());
      buf = '';
    }
    buf += line + '\n';
  }
  if (buf.trim()) chunks.push(buf.trim());
  return chunks;
}

// ─────────────────────────────────────────────────────────────────────────────
// Low-level HTTP POST with retry
// Returns: { ok, messageId, error, attempts }
// ─────────────────────────────────────────────────────────────────────────────
async function tgPost(
  token: string,
  chatId: string,
  text: string,
  retries: number[] = [0, 6000, 20000]
): Promise<{ ok: boolean; messageId: number | null; error: string | null; attempts: number }> {
  let last = { ok: false, messageId: null as number | null, error: 'not_attempted' as string | null, attempts: 0 };

  for (let i = 0; i < retries.length; i++) {
    if (retries[i] > 0) await new Promise(r => setTimeout(r, retries[i]));
    last.attempts = i + 1;
    try {
      const res  = await fetch(`${TG_BASE}${token}/sendMessage`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
        signal:  AbortSignal.timeout(9000),
      });
      const body = await res.json();
      if (body.ok) {
        console.log(`[TgAlert] ✅ Delivered messageId=${body.result?.message_id} attempt=${i + 1}`);
        return { ok: true, messageId: body.result?.message_id ?? null, error: null, attempts: i + 1 };
      }
      last = { ok: false, messageId: null, error: body.description ?? 'api_error', attempts: i + 1 };
      console.warn(`[TgAlert] Attempt ${i + 1} failed: ${body.description}`);
    } catch (e: any) {
      last = { ok: false, messageId: null, error: e?.message ?? 'fetch_error', attempts: i + 1 };
      console.warn(`[TgAlert] Attempt ${i + 1} error: ${e?.message}`);
    }
  }
  return last;
}

// ─────────────────────────────────────────────────────────────────────────────
// Audit log → TgAlertLog entity (completely separate from TelegramNotificationLog)
// ─────────────────────────────────────────────────────────────────────────────
function writeLog(
  base44: any,
  params: {
    event_type: string;
    message: string;
    status: 'sent' | 'failed';
    error_message?: string | null;
    retry_count?: number;
    message_id?: number | null;
    sent_by?: string;
    request_id?: string;
  }
): void {
  waitUntil(base44.asServiceRole.entities.TgAlertLog.create({
    request_id:    params.request_id || null,
    event_type:    params.event_type,
    message:       params.message.slice(0, 500),
    status:        params.status,
    error_message: params.error_message  ?? null,
    retry_count:   params.retry_count    ?? 0,
    message_id:    params.message_id != null ? String(params.message_id) : null,
    sent_by:       params.sent_by        ?? 'system',
    sent_at:       new Date().toISOString(),
  }).catch((e: any) => console.warn('[TgAlert] Log write failed:', e?.message)));
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: alertBot — send any free-form HTML message
// ─────────────────────────────────────────────────────────────────────────────
export async function alertBot(
  base44: any,
  message: string,
  eventType = 'general',
  sentBy = 'system',
  requestId = ''
): Promise<{ ok: boolean; error?: string; duplicate?: boolean }> {
  if (requestId) {
    const existing = await base44.asServiceRole.entities.TgAlertLog.filter(
      { request_id: requestId, status: 'sent' }, '-created_date', 1
    ).catch(() => []);
    if (existing.length) return { ok: true, duplicate: true };
  }
  const creds = getCreds();
  if (!creds) return { ok: false, error: 'TGALERT credentials not set' };

  const parts = chunk(message);
  let result  = { ok: false, messageId: null as number | null, error: null as string | null, attempts: 0 };

  for (let i = 0; i < parts.length; i++) {
    result = await tgPost(creds.token, creds.chatId, parts[i]);
    if (!result.ok) break;
    if (i < parts.length - 1) await new Promise(r => setTimeout(r, 400));
  }

  writeLog(base44, {
    event_type:    eventType,
    message,
    status:        result.ok ? 'sent' : 'failed',
    error_message: result.error,
    retry_count:   result.attempts - 1,
    message_id:    result.messageId,
    sent_by:       sentBy,
    request_id:    requestId,
  });

  return result.ok ? { ok: true } : { ok: false, error: result.error ?? 'failed' };
}

// ─────────────────────────────────────────────────────────────────────────────
// Event emoji map
// ─────────────────────────────────────────────────────────────────────────────
const EMOJI: Record<string, string> = {
  registration:   '🆕',
  deposit:        '💰',
  withdrawal:     '💸',
  kyc:            '🪪',
  transaction:    '💳',
  mobile_banking: '📱',
  bank_transfer:  '🏦',
  card_order:     '🃏',
  support:        '💬',
  wallet:         '👛',
  approval:       '✅',
  rejection:      '❌',
  announcement:   '📢',
  alert:          '🚨',
  test:           '🔧',
  general:        '📌',
};

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: alertBotEvent — structured event alert
// ─────────────────────────────────────────────────────────────────────────────
export async function alertBotEvent(
  base44: any,
  params: {
    event_type: string;
    title: string;
    user_name?: string;
    user_email?: string;
    amount?: number;
    currency?: string;
    details?: Record<string, string | number | null | undefined>;
    extra_note?: string;
    sent_by?: string;
    request_id?: string;
  }
): Promise<{ ok: boolean; error?: string; duplicate?: boolean }> {
  const emoji = EMOJI[params.event_type] ?? '📌';
  const now   = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka', hour12: false });

  let msg = `${emoji} <b>${esc(params.title)}</b>\n`;
  msg += `▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬\n`;

  if (params.user_name || params.user_email) {
    msg += `👤 <b>User:</b> ${esc(params.user_name ?? '')}`;
    if (params.user_email) msg += ` <code>${esc(params.user_email)}</code>`;
    msg += '\n';
  }
  if (params.amount != null && params.currency) {
    msg += `💲 <b>Amount:</b> ${params.amount.toLocaleString()} ${esc(params.currency)}\n`;
  }
  if (params.details) {
    for (const [k, v] of Object.entries(params.details)) {
      if (v != null && v !== '') {
        msg += `  ▸ <b>${esc(k)}:</b> ${esc(String(v))}\n`;
      }
    }
  }
  if (params.extra_note) {
    msg += `📝 ${esc(params.extra_note)}\n`;
  }
  msg += `▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬\n`;
  msg += `🕐 <i>${now} (Dhaka)</i>`;

  return alertBot(base44, msg, params.event_type, params.sent_by ?? 'system', params.request_id || '');
}