/**
 * telegramNotify.ts — Standalone Telegram Notification Engine
 *
 * COMPLETELY ISOLATED from any existing notification system.
 * Uses its own credentials: TG_NOTIFY_BOT_TOKEN + TG_NOTIFY_CHAT_ID
 * Does NOT touch OneSignal, pushHelper, sendEmail, or any other workflow.
 *
 * Features:
 *  - sendTelegramNotification() — send any message with retry
 *  - sendTelegramEvent() — structured event notifications with emoji + formatting
 *  - Auto-chunking for Telegram's 4096 char limit
 *  - 3-attempt retry: immediate → +5s → +15s
 *  - Full audit log to TelegramNotificationLog entity
 */

const TG_API = 'https://api.telegram.org/bot';
const MAX_CHUNK = 3900; // safe under Telegram's 4096 limit

// ─────────────────────────────────────────────────────────────────────────────
// Credential resolution — ISOLATED from all other secrets
// ─────────────────────────────────────────────────────────────────────────────
function getCreds(): { token: string; chatId: string } | null {
  // Support both secret name variants — whichever is configured
  const token  = Deno.env.get('TG_NOTIFY_BOT_TOKEN') || Deno.env.get('TELEGRAM_BOT_TOKEN');
  const chatId = Deno.env.get('TG_NOTIFY_CHAT_ID')   || Deno.env.get('TELEGRAM_CHAT_ID');
  if (!token || !chatId) {
    console.warn('[TgNotify] No Telegram credentials found. Set TG_NOTIFY_BOT_TOKEN + TG_NOTIFY_CHAT_ID (or TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID)');
    return null;
  }
  return { token, chatId };
}

// ─────────────────────────────────────────────────────────────────────────────
// Low-level send — one message part, with retry
// ─────────────────────────────────────────────────────────────────────────────
async function tgSendOnce(
  token: string,
  chatId: string,
  text: string,
  parseMode: 'MarkdownV2' | 'HTML' | 'Markdown' = 'HTML',
  retryDelays: number[] = [0, 5000, 15000]
): Promise<{ ok: boolean; messageId: number | null; error: string | null; attempts: number }> {
  let last = { ok: false, messageId: null as number | null, error: null as string | null, attempts: 0 };

  for (let i = 0; i < retryDelays.length; i++) {
    if (retryDelays[i] > 0) await new Promise(r => setTimeout(r, retryDelays[i]));
    last.attempts = i + 1;
    try {
      const res  = await fetch(`${TG_API}${token}/sendMessage`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ chat_id: chatId, text, parse_mode: parseMode }),
        signal:  AbortSignal.timeout(8000),
      });
      const body = await res.json();
      if (body.ok) {
        console.log(`[TgNotify] ✅ Sent messageId=${body.result?.message_id} attempt=${i + 1}`);
        return { ok: true, messageId: body.result?.message_id || null, error: null, attempts: i + 1 };
      }
      last = { ok: false, messageId: null, error: body.description || 'unknown', attempts: i + 1 };
      console.warn(`[TgNotify] Attempt ${i + 1} failed: ${body.description}`);
    } catch (e: any) {
      last = { ok: false, messageId: null, error: e?.message || 'fetch_error', attempts: i + 1 };
      console.warn(`[TgNotify] Attempt ${i + 1} error: ${e?.message}`);
    }
  }
  return last;
}

// ─────────────────────────────────────────────────────────────────────────────
// Chunk long text into Telegram-safe parts
// ─────────────────────────────────────────────────────────────────────────────
function chunkText(text: string): string[] {
  if (text.length <= MAX_CHUNK) return [text];
  const lines  = text.split('\n');
  const chunks: string[] = [];
  let   cur    = '';
  for (const line of lines) {
    if ((cur + line + '\n').length > MAX_CHUNK) {
      if (cur) chunks.push(cur.trim());
      cur = '';
    }
    cur += line + '\n';
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

// ─────────────────────────────────────────────────────────────────────────────
// Audit log — non-blocking, never throws
// ─────────────────────────────────────────────────────────────────────────────
function auditLog(
  base44: any,
  params: {
    event_type: string;
    message: string;
    status: 'sent' | 'failed';
    error_message?: string;
    retry_count?: number;
    message_id?: number | null;
    sent_by?: string;
  }
): void {
  base44.asServiceRole.entities.TelegramNotificationLog.create({
    event_type:    params.event_type,
    message:       params.message.slice(0, 500), // cap for DB
    status:        params.status,
    error_message: params.error_message  || null,
    retry_count:   params.retry_count    || 0,
    message_id:    params.message_id     ? String(params.message_id) : null,
    sent_by:       params.sent_by        || 'system',
    sent_at:       new Date().toISOString(),
  }).catch((e: any) => console.warn('[TgNotify] auditLog failed:', e?.message));
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: sendTelegramNotification
// Send any free-form HTML message. Handles chunking + retry + audit.
// ─────────────────────────────────────────────────────────────────────────────
export async function sendTelegramNotification(
  base44: any,
  message: string,
  eventType = 'general',
  sentBy = 'system'
): Promise<{ ok: boolean; error?: string }> {
  const creds = getCreds();
  if (!creds) {
    return { ok: false, error: 'TG_NOTIFY credentials not configured' };
  }

  const chunks = chunkText(message);
  let lastResult = { ok: false, messageId: null as number | null, error: null as string | null, attempts: 0 };

  for (let i = 0; i < chunks.length; i++) {
    lastResult = await tgSendOnce(creds.token, creds.chatId, chunks[i], 'HTML');
    if (!lastResult.ok) break;
    if (i < chunks.length - 1) await new Promise(r => setTimeout(r, 500));
  }

  auditLog(base44, {
    event_type:    eventType,
    message,
    status:        lastResult.ok ? 'sent' : 'failed',
    error_message: lastResult.error || undefined,
    retry_count:   lastResult.attempts - 1,
    message_id:    lastResult.messageId,
    sent_by:       sentBy,
  });

  return lastResult.ok ? { ok: true } : { ok: false, error: lastResult.error || 'failed' };
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC: sendTelegramEvent
// Structured event notifications — auto-formats by event type.
// ─────────────────────────────────────────────────────────────────────────────
const EVENT_EMOJI: Record<string, string> = {
  registration:    '🆕',
  deposit:         '💰',
  withdrawal:      '💸',
  kyc:             '🪪',
  transaction:     '💳',
  mobile_banking:  '📱',
  bank_transfer:   '🏦',
  card_order:      '💳',
  support:         '💬',
  wallet:          '👛',
  approval:        '✅',
  rejection:       '❌',
  announcement:    '📢',
  alert:           '🚨',
  general:         '📌',
};

export async function sendTelegramEvent(
  base44: any,
  params: {
    event_type: string;
    title: string;
    details?: Record<string, string | number | null | undefined>;
    user_email?: string;
    user_name?: string;
    amount?: number;
    currency?: string;
    extra_note?: string;
    sent_by?: string;
  }
): Promise<{ ok: boolean; error?: string }> {
  const emoji = EVENT_EMOJI[params.event_type] || '📌';
  const now   = new Date().toLocaleString('en-US', { timeZone: 'Asia/Dhaka', hour12: false });

  let msg = `${emoji} <b>${escapeHtml(params.title)}</b>\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;

  if (params.user_name || params.user_email) {
    msg += `👤 <b>User:</b> ${escapeHtml(params.user_name || '')} ${params.user_email ? `(${escapeHtml(params.user_email)})` : ''}\n`;
  }
  if (params.amount != null && params.currency) {
    msg += `💲 <b>Amount:</b> ${params.amount.toLocaleString()} ${params.currency}\n`;
  }
  if (params.details) {
    for (const [k, v] of Object.entries(params.details)) {
      if (v != null && v !== '') {
        msg += `  • <b>${escapeHtml(k)}:</b> ${escapeHtml(String(v))}\n`;
      }
    }
  }
  if (params.extra_note) {
    msg += `📝 ${escapeHtml(params.extra_note)}\n`;
  }
  msg += `━━━━━━━━━━━━━━━━━━━━\n`;
  msg += `🕐 ${now} (Dhaka)`;

  return sendTelegramNotification(base44, msg, params.event_type, params.sent_by || 'system');
}

function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}