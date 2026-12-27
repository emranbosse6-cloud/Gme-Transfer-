// Shared helper: computes BDT-based cross rates from Open Exchange Rates'
// USD-based live rates (with markup applied) and upserts them into the
// existing ExchangeRate entity — the single source Currency Center and every
// customer-facing page already reads from.

export function computeCrossRate(bdtLiveRate: number, codeLiveRate: number, markupPercent: number) {
  const crossRate = bdtLiveRate / codeLiveRate;
  return crossRate * (1 + markupPercent / 100);
}

// Raw cross rate with NO markup applied — used for Deposit conversions only,
// so deposits credit users at the true market rate (no remittance markup).
export function computeRawCrossRate(bdtLiveRate: number, codeLiveRate: number) {
  return bdtLiveRate / codeLiveRate;
}

// codes: array of { currency_code, live_rate, markup_percent }
// bdtLiveRate: OpenExchangeRates' USD->BDT rate
export async function syncExchangeRatesFromLive(base44: any, codes: any[], bdtLiveRate: number) {
  if (!bdtLiveRate) return { created: 0, updated: 0 };

  const existing = await base44.asServiceRole.entities.ExchangeRate.list(null, 500);
  const existingByCode: Record<string, any> = {};
  (existing || []).forEach((r: any) => {
    const to = (r.to_currency || 'BDT').toUpperCase();
    if (to === 'BDT') existingByCode[(r.from_currency || '').toUpperCase()] = r;
  });

  const now = new Date().toISOString();
  const toCreate: any[] = [];
  const toUpdate: any[] = [];

  for (const c of codes) {
    const code = (c.currency_code || '').toUpperCase();
    if (!code || code === 'BDT' || !c.live_rate) continue;
    const finalRate = computeCrossRate(bdtLiveRate, Number(c.live_rate), Number(c.markup_percent) || 5);
    const rawRate = computeRawCrossRate(bdtLiveRate, Number(c.live_rate));
    const prev = existingByCode[code];

    if (prev) {
      toUpdate.push({ id: prev.id, rate: finalRate, raw_rate: rawRate, base_rate: finalRate, last_auto_updated: now });
    } else {
      toCreate.push({
        from_currency: code,
        to_currency: 'BDT',
        rate: finalRate,
        raw_rate: rawRate,
        base_rate: finalRate,
        auto_fluctuation_enabled: false,
        is_active: true,
        notes: 'Synced from Open Exchange Rates',
        last_auto_updated: now,
      });
    }
  }

  if (toCreate.length) await base44.asServiceRole.entities.ExchangeRate.bulkCreate(toCreate);
  if (toUpdate.length) await base44.asServiceRole.entities.ExchangeRate.bulkUpdate(toUpdate);

  return { created: toCreate.length, updated: toUpdate.length };
}

// Builds a { CODE: { live_rate, markup_percent } } map from all stored LiveExchangeRate records.
export async function buildLiveDataMap(base44: any) {
  const recs = await base44.asServiceRole.entities.LiveExchangeRate.list(null, 500);
  const map: Record<string, { live_rate: number; markup_percent: number }> = {};
  (recs || []).forEach((r: any) => {
    const code = (r.currency_code || '').toUpperCase();
    if (!code) return;
    map[code] = { live_rate: Number(r.live_rate), markup_percent: Number(r.markup_percent) || 5 };
  });
  return map;
}

// Recomputes every IntlTransferRate.rate (1 sender_currency = X currency_code) directly
// from live OER rates: cross = receiver_live / sender_live, then applies the receiver
// currency's markup_percent — keeping International Transfer rates in sync with the
// same Open Exchange Rates source used for the main ExchangeRate entity.
export async function syncIntlTransferRatesFromLive(base44: any, liveMap: Record<string, { live_rate: number; markup_percent: number }>) {
  const records = await base44.asServiceRole.entities.IntlTransferRate.list(null, 500);
  const toUpdate: any[] = [];

  for (const r of records || []) {
    const sender = (r.sender_currency || 'BDT').toUpperCase();
    const receiver = (r.currency_code || '').toUpperCase();
    const senderInfo = liveMap[sender];
    const receiverInfo = liveMap[receiver];
    if (!senderInfo?.live_rate || !receiverInfo?.live_rate) continue;

    const rawCross = receiverInfo.live_rate / senderInfo.live_rate;
    const finalRate = rawCross * (1 + (receiverInfo.markup_percent || 0) / 100);
    toUpdate.push({ id: r.id, rate: finalRate });
  }

  if (toUpdate.length) await base44.asServiceRole.entities.IntlTransferRate.bulkUpdate(toUpdate);
  return { updated: toUpdate.length };
}