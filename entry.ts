import { createClientFromRequest } from 'npm:@base44/sdk@0.8.40';
import { secrets } from 'base44:runtime';
import { syncExchangeRatesFromLive, syncIntlTransferRatesFromLive } from '../../shared/openExchangeSync.ts';

// Fetches all live rates from Open Exchange Rates, applies each currency's
// markup_percent (default 5%) to compute final_rate, and upserts one
// LiveExchangeRate record per currency. Runs every 3 hours via automation,
// and can also be triggered manually by an admin from the dashboard.
export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);

    // Accept both scheduled calls (no auth) and manual admin triggers
    try {
      const u = await base44.auth.me();
      if (u && u.role !== 'admin') {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }
    } catch { /* scheduled invocation — no user session, proceed */ }

    const appId = secrets.get('OPENEXCHANGE_APP_ID');
    const res = await fetch(`https://openexchangerates.org/api/latest.json?app_id=${appId}`);
    const json = await res.json();
    if (!res.ok || !json.rates) {
      return Response.json({ error: json.description || 'Failed to fetch rates from Open Exchange Rates' }, { status: 502 });
    }

    const baseCurrency = json.base || 'USD';
    const existing = await base44.asServiceRole.entities.LiveExchangeRate.list(null, 500);
    const existingByCode = {};
    (existing || []).forEach(r => { existingByCode[r.currency_code] = r; });

    const now = new Date().toISOString();
    const toCreate = [];
    const toUpdate = [];

    for (const [code, liveRate] of Object.entries(json.rates)) {
      const rate = Number(liveRate);
      if (!rate) continue;
      const prev = existingByCode[code];
      const markupPercent = prev?.markup_percent != null ? Number(prev.markup_percent) : 5;
      const finalRate = rate * (1 + markupPercent / 100);

      if (prev) {
        toUpdate.push({ id: prev.id, currency_code: code, base_currency: baseCurrency, live_rate: rate, markup_percent: markupPercent, final_rate: finalRate, updated_at: now });
      } else {
        toCreate.push({ currency_code: code, base_currency: baseCurrency, live_rate: rate, markup_percent: markupPercent, final_rate: finalRate, updated_at: now });
      }
    }

    if (toCreate.length) await base44.asServiceRole.entities.LiveExchangeRate.bulkCreate(toCreate);
    if (toUpdate.length) await base44.asServiceRole.entities.LiveExchangeRate.bulkUpdate(toUpdate);

    // Push the same live data (with markup applied) into the ExchangeRate entity —
    // the single source Currency Center and every customer-facing page reads from.
    const allCodes = [...toCreate, ...toUpdate.map(u => ({ currency_code: u.currency_code, live_rate: u.live_rate, markup_percent: u.markup_percent }))];
    const bdtLiveRate = Number(json.rates['BDT']);
    const syncResult = await syncExchangeRatesFromLive(base44, allCodes, bdtLiveRate);

    // Also keep International Transfer Rates in sync with the same live data.
    const liveMap: Record<string, { live_rate: number; markup_percent: number }> = {};
    allCodes.forEach(c => { liveMap[(c.currency_code || '').toUpperCase()] = { live_rate: Number(c.live_rate), markup_percent: Number(c.markup_percent) || 5 }; });
    const intlSyncResult = await syncIntlTransferRatesFromLive(base44, liveMap);

    return Response.json({ success: true, created: toCreate.length, updated: toUpdate.length, exchange_rate_sync: syncResult, intl_transfer_sync: intlSyncResult, timestamp: now });
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}