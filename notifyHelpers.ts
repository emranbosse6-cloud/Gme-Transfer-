/**
 * notifyHelpers.ts — Lightweight helpers for saving in-app AppNotification
 * AND firing customer push simultaneously on approval/rejection events.
 *
 * Used by: approveDeposit, approveTransaction, approveWalletRequest
 * — these functions call sendCustomerPushByEmail directly (fast path),
 *   so they bypass notifyBoth() which also saves AppNotification.
 *
 * This module bridges the gap: saves AppNotification + fires customer push
 * in parallel, with zero sequential DB operations.
 */
import { waitUntil } from 'base44:runtime';
import { sendCustomerPushByEmail } from './onesignal.ts';
import { persistUniqueUserNotification } from './notificationStore.ts';

/**
 * Fire customer push + save in-app AppNotification simultaneously.
 * Non-sequential: both ops fire in parallel, neither waits for the other.
 *
 * @param base44      - The initialized base44 client (asServiceRole access)
 * @param email       - Customer email address (push target + notification target_email)
 * @param userId      - Customer user ID (for AppNotification.user_id field)
 * @param title       - Push notification title (e.g. "✅ Deposit Completed")
 * @param message     - Push notification body
 * @param eventType   - Event category for AppNotification (e.g. "deposit")
 * @param entityId    - Related entity ID for deep linking (optional)
 * @param eventKey    - OneSignal event key for PushNotificationLog (e.g. "DEPOSIT_APPROVED")
 */
export async function notifyCustomerApproval(
  base44: any,
  email: string,
  userId: string,
  title: string,
  message: string,
  eventType = 'other',
  entityId = '',
  eventKey = 'TRANSACTION_UPDATE',
  deepLink = ''
): Promise<void> {
  const requestId = `system:${eventKey}:${entityId || userId}`;
  let subId: string | null = null;
  const users = await base44.asServiceRole.entities.User.filter({ email }, null, 1);
  subId = users?.[0]?.onesignal_subscription_id || null;

  const persistInApp = () => persistUniqueUserNotification(base44, {
    user_id: userId || users?.[0]?.id || '',
    user_email: email,
    notification_id: entityId || '',
    request_id: requestId,
    title,
    message,
    event_type: eventType,
    deep_link: deepLink || (entityId ? `/history?id=${encodeURIComponent(entityId)}` : '/history'),
    source: 'system',
    is_read: false,
  });

  // NOTE: No Telegram here. notifyCustomerApproval is used ONLY by admin
  // approve/reject actions (approveDeposit, approveTransaction, approveWalletRequest).
  // The admin performed the action, so re-alerting the admin Telegram channel
  // is redundant — only the customer needs to be notified (push + in-app).
  waitUntil(Promise.all([
    sendCustomerPushByEmail(base44, email, title, message, eventKey, subId, `${requestId}:customer`, deepLink || (entityId ? `/history?id=${encodeURIComponent(entityId)}` : '/history')),
    persistInApp(),
  ]).catch((error: any) => console.warn('[notifyCustomerApproval] dispatch failed:', error?.message)));
}