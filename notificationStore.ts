import { waitUntil } from 'base44:runtime';

export async function persistUniqueUserNotification(base44: any, record: any): Promise<void> {
  const query = { request_id: record.request_id, user_email: record.user_email };
  const existing = await base44.asServiceRole.entities.UserNotification.filter(query, 'created_date', 1).catch(() => []);
  if (existing.length) return;

  await base44.asServiceRole.entities.UserNotification.create(record);
  waitUntil((async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
    const rows = await base44.asServiceRole.entities.UserNotification.filter(query, 'created_date', 20).catch(() => []);
    if (rows.length <= 1) return;
    const extras = rows.slice(1).map((row: any) => row.id).filter(Boolean);
    if (extras.length) await base44.asServiceRole.entities.UserNotification.deleteMany({ id: { $in: extras } });
  })().catch((error: any) => console.warn('[NotificationStore] reconciliation failed:', error?.message)));
}