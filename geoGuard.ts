/**
 * geoGuard.ts — Shared geo/VPN backend enforcement middleware
 *
 * Call enforceGeoPolicy(base44, req) at the top of any backend function.
 * Returns null if access is allowed, or a 403 Response to return immediately.
 *
 * Rules:
 *  - Admins always bypass
 *  - Whitelisted emails bypass
 *  - VPN/Proxy/Hosting blocked BEFORE country checks
 *  - Blocked countries → 403
 *  - Allowed-list configured → only those countries pass
 *    EXCEPTION: Registered Bangladeshi users (overseas expats/workers) always bypass the allowlist
 *  - Profile country match check (ISO code only, opt-in)
 *  - All internal details hidden from 403 response
 *  - Fail OPEN on infra errors (never lock users out on network issues)
 *  - Rich diagnostic data written to GeoAccessLog on every block
 */

const GEO_BLOCKED = Response.json({ error: 'Service unavailable in your region.' }, { status: 403 });

function getClientIP(req: Request): string | null {
  const h = req.headers;
  const xff = h.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return h.get('cf-connecting-ip') || h.get('x-real-ip') || h.get('true-client-ip') || null;
}

function isPrivateIP(ip: string): boolean {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  if (ip.startsWith('169.254.') || ip.startsWith('fc') || ip.startsWith('fe80')) return true;
  // RFC 1918: 172.16.0.0 – 172.31.255.255 only — NOT all 172.x.x.x
  if (ip.startsWith('172.')) {
    const second = parseInt(ip.split('.')[1], 10);
    return second >= 16 && second <= 31;
  }
  return false;
}

function parseList(raw: string): string[] {
  return (raw || '').split(',').map(c => c.trim().toUpperCase()).filter(Boolean);
}

/** Parse user-agent string into structured device/OS/browser fields */
function parseUserAgent(ua: string): {
  device_type: string; os_name: string; os_version: string;
  browser_name: string; browser_version: string;
} {
  if (!ua) return { device_type: 'unknown', os_name: '', os_version: '', browser_name: '', browser_version: '' };

  // Device type
  let device_type = 'desktop';
  if (/tablet|ipad|playbook|silk/i.test(ua)) device_type = 'tablet';
  else if (/mobile|android|iphone|ipod|blackberry|iemobile|opera mini/i.test(ua)) device_type = 'mobile';

  // OS
  let os_name = 'Unknown';
  let os_version = '';
  if (/android/i.test(ua)) {
    os_name = 'Android';
    const m = ua.match(/Android\s([0-9.]+)/i);
    if (m) os_version = m[1];
  } else if (/iphone|ipad|ipod/i.test(ua)) {
    os_name = 'iOS';
    const m = ua.match(/OS\s([0-9_]+)/i);
    if (m) os_version = m[1].replace(/_/g, '.');
  } else if (/windows nt/i.test(ua)) {
    os_name = 'Windows';
    const m = ua.match(/Windows NT\s([0-9.]+)/i);
    if (m) {
      const map: Record<string, string> = { '10.0': '10/11', '6.3': '8.1', '6.2': '8', '6.1': '7', '6.0': 'Vista' };
      os_version = map[m[1]] || m[1];
    }
  } else if (/macintosh|mac os x/i.test(ua)) {
    os_name = 'macOS';
    const m = ua.match(/Mac OS X\s([0-9_]+)/i);
    if (m) os_version = m[1].replace(/_/g, '.');
  } else if (/linux/i.test(ua)) {
    os_name = 'Linux';
  }

  // Browser / WebView
  let browser_name = 'Unknown';
  let browser_version = '';
  if (/wv\)|; wv\)/i.test(ua) || /Version\/[0-9].*Chrome/i.test(ua)) {
    browser_name = 'WebView';
    const m = ua.match(/Chrome\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/edg\//i.test(ua)) {
    browser_name = 'Edge';
    const m = ua.match(/Edg\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/opr\//i.test(ua)) {
    browser_name = 'Opera';
    const m = ua.match(/OPR\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/samsungbrowser/i.test(ua)) {
    browser_name = 'Samsung Browser';
    const m = ua.match(/SamsungBrowser\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/firefox/i.test(ua)) {
    browser_name = 'Firefox';
    const m = ua.match(/Firefox\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/chrome/i.test(ua)) {
    browser_name = 'Chrome';
    const m = ua.match(/Chrome\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  } else if (/safari/i.test(ua)) {
    browser_name = 'Safari';
    const m = ua.match(/Version\/([0-9.]+)/i);
    if (m) browser_version = m[1];
  }

  return { device_type, os_name, os_version, browser_name, browser_version };
}

interface IPIntel {
  countryCode: string;
  countryName: string;
  region: string;
  city: string;
  postalCode: string;
  lat: number | null;
  lon: number | null;
  timezone: string;
  isp: string;
  org: string;
  asn: string;
  connectionType: string;
  isVpn: boolean;
  isProxy: boolean;
  isHosting: boolean;
}

async function getIPIntel(ip: string): Promise<IPIntel> {
  const def: IPIntel = {
    countryCode: 'UNKNOWN', countryName: '', region: '', city: '',
    postalCode: '', lat: null, lon: null, timezone: '', isp: '', org: '',
    asn: '', connectionType: '', isVpn: false, isProxy: false, isHosting: false,
  };

  try {
    // ip-api.com: free tier, no key needed, ~45 fields available
    const res = await fetch(
      `http://ip-api.com/json/${ip}?fields=status,country,countryCode,regionName,city,zip,lat,lon,timezone,isp,org,as,proxy,hosting,mobile`,
      { signal: AbortSignal.timeout(4500) }
    );
    const d = await res.json();
    if (d.status === 'success') {
      const isProxy   = !!d.proxy;
      const isHosting = !!d.hosting;
      const isMobile  = !!d.mobile;
      // Infer ASN from the "as" field e.g. "AS24445 Bangladesh Telecommunications Company Limited"
      const asnMatch = (d.as || '').match(/^(AS\d+)/i);
      return {
        countryCode:    d.countryCode || 'UNKNOWN',
        countryName:    d.country || '',
        region:         d.regionName || '',
        city:           d.city || '',
        postalCode:     d.zip || '',
        lat:            typeof d.lat === 'number' ? d.lat : null,
        lon:            typeof d.lon === 'number' ? d.lon : null,
        timezone:       d.timezone || '',
        isp:            d.isp || '',
        org:            d.org || '',
        asn:            asnMatch ? asnMatch[1] : (d.as || ''),
        connectionType: isMobile ? 'mobile' : (isHosting ? 'datacenter' : 'broadband'),
        isProxy,
        isHosting,
        isVpn: isProxy || isHosting,
      };
    }
  } catch { /* try fallback */ }

  // Fallback: ipapi.co
  try {
    const res2 = await fetch(`https://ipapi.co/${ip}/json/`, { signal: AbortSignal.timeout(4500) });
    const d2 = await res2.json();
    if (d2?.country_code) {
      return {
        ...def,
        countryCode:  d2.country_code || 'UNKNOWN',
        countryName:  d2.country_name || '',
        region:       d2.region || '',
        city:         d2.city || '',
        postalCode:   d2.postal || '',
        lat:          d2.latitude || null,
        lon:          d2.longitude || null,
        timezone:     d2.timezone || '',
        isp:          d2.org || '',
        org:          d2.org || '',
        asn:          d2.asn || '',
      };
    }
  } catch { /* both failed */ }

  return def;
}

function generateRequestId(): string {
  return `geo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Determine profile/IP country match status */
function resolveProfileMatch(userCountry: string, detectedCode: string): 'match' | 'mismatch' | 'unknown' {
  if (!userCountry || !detectedCode || detectedCode === 'UNKNOWN') return 'unknown';
  const u = userCountry.trim().toUpperCase();
  const d = detectedCode.trim().toUpperCase();
  // Direct ISO match
  if (u === d) return 'match';
  // Full name match for common countries
  const nameToCode: Record<string, string> = {
    'BANGLADESH': 'BD', 'MALAYSIA': 'MY', 'SAUDI ARABIA': 'SA',
    'UNITED ARAB EMIRATES': 'AE', 'UAE': 'AE', 'QATAR': 'QA',
    'OMAN': 'OM', 'KUWAIT': 'KW', 'SINGAPORE': 'SG', 'BAHRAIN': 'BH',
    'UNITED KINGDOM': 'GB', 'UK': 'GB', 'UNITED STATES': 'US', 'USA': 'US',
    'ITALY': 'IT', 'GERMANY': 'DE', 'FRANCE': 'FR', 'CANADA': 'CA',
    'AUSTRALIA': 'AU', 'JAPAN': 'JP', 'SOUTH KOREA': 'KR',
  };
  const resolvedCode = nameToCode[u];
  if (resolvedCode) return resolvedCode === d ? 'match' : 'mismatch';
  // Partial: if profile contains the detected code as a substring (e.g. "BD" in stored value)
  if (u.includes(d)) return 'match';
  return 'mismatch';
}

/** Human-readable block reason explanation */
function buildBlockDetail(reason: string, intel: IPIntel, user: any, settings: {
  blockedList: string[]; allowedList: string[]; vpnBlock: boolean; profileMatch: boolean;
}): string {
  switch (reason) {
    case 'vpn_proxy_detected':
      return `Access blocked because the IP ${intel.isProxy ? 'is flagged as a Proxy/Tor exit node' : 'belongs to a hosting/datacenter provider'}. ISP: ${intel.isp}. VPN/Proxy blocking is enabled in geo settings.`;
    case 'country_blocked':
      return `Access blocked because the detected country "${intel.countryName}" (${intel.countryCode}) is in the explicit blocked countries list: [${settings.blockedList.join(', ')}].`;
    case 'country_not_allowed':
      return `Access blocked because the detected country "${intel.countryName}" (${intel.countryCode}) is not in the allowed countries list: [${settings.allowedList.join(', ')}]. User's registered country: ${user?.country || 'unknown'}.`;
    case 'country_profile_mismatch':
      return `Access blocked because the detected IP country "${intel.countryName}" (${intel.countryCode}) does not match the user's registered profile country "${user?.country || 'unknown'}". Profile Match enforcement is enabled.`;
    default:
      return reason;
  }
}

async function logBlocked(base44: any, data: object): Promise<void> {
  try { await base44.asServiceRole.entities.GeoAccessLog.create(data); } catch {}
}

export async function enforceGeoPolicy(base44: any, req: Request): Promise<Response | null> {
  try {
    // Load settings — fail open if DB unreachable
    let masterEnabled = false;
    let vpnBlock = true;
    let profileMatch = false;
    let allowedList: string[] = [];
    let blockedList: string[] = [];
    let whitelist: string[] = [];
    let rawSettings: any[] = [];

    try {
      const settings = await base44.asServiceRole.entities.AppSettings.list();
      rawSettings = settings || [];
      const get = (k: string) => (rawSettings).find((x: any) => x.key === k)?.value || '';
      masterEnabled = get('geo_restriction') === 'enabled';
      vpnBlock      = get('geo_vpn_block') !== 'disabled';
      profileMatch  = get('geo_profile_match') === 'enabled';
      allowedList   = parseList(get('geo_allowed_countries'));
      blockedList   = parseList(get('geo_blocked_countries'));
      whitelist     = get('geo_whitelist').split(',').map((e: string) => e.trim().toLowerCase()).filter(Boolean);
    } catch { return null; }

    if (!masterEnabled) return null;

    // Resolve caller — admins always bypass
    let user: any = null;
    try { user = await base44.auth.me(); } catch {}
    if (user?.role === 'admin') return null;

    // Whitelist bypass
    const email = (user?.email || '').toLowerCase();
    if (email && whitelist.includes(email)) return null;

    // IP checks
    const ip = getClientIP(req);
    if (!ip || isPrivateIP(ip)) return null; // unknown/local — fail open

    const intel    = await getIPIntel(ip);
    const ua       = req.headers.get('user-agent') || '';
    const lang     = req.headers.get('accept-language') || '';
    const parsed   = parseUserAgent(ua);
    const reqId    = generateRequestId();
    const nowUtc   = new Date().toISOString();

    // Profile country match status (informational — computed for all logs)
    const profileMatchStatus = resolveProfileMatch(user?.country || '', intel.countryCode);

    // Active settings snapshot for log
    const activeGeoRules = JSON.stringify({
      geo_restriction: 'enabled',
      geo_vpn_block: vpnBlock ? 'enabled' : 'disabled',
      geo_profile_match: profileMatch ? 'enabled' : 'disabled',
      geo_blocked_countries: blockedList,
      geo_allowed_countries: allowedList,
    });

    const logBase = {
      // Identity
      user_id:                  user?.id   || null,
      user_email:               user?.email || null,
      user_registered_country:  user?.country || null,
      profile_country_match:    profileMatchStatus,
      // IP
      ip_address:               ip,
      detected_country_code:    intel.countryCode,
      detected_country_name:    intel.countryName,
      region:                   intel.region,
      city:                     intel.city,
      postal_code:              intel.postalCode,
      latitude:                 intel.lat,
      longitude:                intel.lon,
      timezone:                 intel.timezone,
      // Network
      isp:                      intel.isp,
      org:                      intel.org,
      asn:                      intel.asn,
      connection_type:          intel.connectionType,
      is_vpn:                   intel.isVpn,
      is_proxy:                 intel.isProxy,
      is_hosting:               intel.isHosting,
      // Device
      user_agent:               ua,
      device_type:              parsed.device_type,
      os_name:                  parsed.os_name,
      os_version:               parsed.os_version,
      browser_name:             parsed.browser_name,
      browser_version:          parsed.browser_version,
      device_language:          lang.split(',')[0] || '',
      // Meta
      request_id:               reqId,
      blocked_at_utc:           nowUtc,
      active_geo_rules:         activeGeoRules,
    };

    // ── VPN / Proxy / Tor / Hosting → block (highest priority) ──
    if (vpnBlock && intel.isVpn) {
      const reason = 'vpn_proxy_detected';
      logBlocked(base44, {
        ...logBase, block_reason: reason,
        block_reason_detail: buildBlockDetail(reason, intel, user, { blockedList, allowedList, vpnBlock, profileMatch }),
      });
      return GEO_BLOCKED;
    }

    // ── Blocked country list ──
    if (intel.countryCode !== 'UNKNOWN' && intel.countryCode !== 'LOCAL' &&
        blockedList.length > 0 && blockedList.includes(intel.countryCode)) {
      const reason = 'country_blocked';
      logBlocked(base44, {
        ...logBase, block_reason: reason,
        block_reason_detail: buildBlockDetail(reason, intel, user, { blockedList, allowedList, vpnBlock, profileMatch }),
      });
      return GEO_BLOCKED;
    }

    // ── Allowed country list (allowlist — if set, only these pass) ──
    // EXCEPTION: Registered Bangladeshi users (overseas expats/workers) always bypass the allowlist.
    // They can still be blocked by the explicit blockedList or VPN detection above.
    if (allowedList.length > 0 && intel.countryCode !== 'UNKNOWN' && intel.countryCode !== 'LOCAL' &&
        !allowedList.includes(intel.countryCode)) {
      const registeredCountry = (user?.country || '').trim().toUpperCase();
      const isBangladeshi =
        registeredCountry === 'BANGLADESH' ||
        registeredCountry === 'BD' ||
        registeredCountry.includes('BANGLA');
      if (isBangladeshi) {
        // Overseas Bangladeshi — bypass allowlist, grant access
        return null;
      }
      const reason = 'country_not_allowed';
      logBlocked(base44, {
        ...logBase, block_reason: reason,
        block_reason_detail: buildBlockDetail(reason, intel, user, { blockedList, allowedList, vpnBlock, profileMatch }),
      });
      return GEO_BLOCKED;
    }

    // ── Profile country match — detected country must match user's registered country ──
    if (profileMatch && user?.country && intel.countryCode !== 'UNKNOWN' && intel.countryCode !== 'LOCAL') {
      const userCountry = (user.country || '').trim();
      if (userCountry) {
        const detectedCode = intel.countryCode.toUpperCase();
        const profileUpper = userCountry.toUpperCase();
        // Only enforce when profile stores a 2-char ISO code directly
        if (profileUpper.length === 2 && profileUpper !== detectedCode) {
          const reason = 'country_profile_mismatch';
          logBlocked(base44, {
            ...logBase, block_reason: reason,
            block_reason_detail: buildBlockDetail(reason, intel, user, { blockedList, allowedList, vpnBlock, profileMatch }),
          });
          return GEO_BLOCKED;
        }
      }
    }

    return null; // allowed
  } catch {
    return null; // unexpected error — fail open
  }
}