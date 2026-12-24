const cleanText = (value, limit, fallback = '') => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, limit) || fallback
  : fallback;

export function cleanActivityPagePath(value) {
  const path = cleanText(value, 255, '/').split(/[?#]/, 1)[0];
  return path.startsWith('/') && !path.startsWith('//') ? path : '/';
}

export async function logSiteActivity(cfg, entry) {
  const url = cfg?.url || cfg?.supabaseUrl;
  const key = cfg?.key || cfg?.serviceKey;
  if (!url || !key) return false;

  const deviceId = typeof entry?.deviceId === 'string' && /^[0-9a-f-]{36}$/i.test(entry.deviceId)
    ? entry.deviceId
    : null;
  const row = {
    device_id: deviceId,
    actor_name: cleanText(entry?.actorName, 80, 'Visitor'),
    action_type: cleanText(entry?.actionType, 100, 'Site Activity'),
    target_detail: cleanText(entry?.targetDetail, 1000),
    page_path: cleanActivityPagePath(entry?.pagePath),
    created_at: new Date().toISOString()
  };
  try {
    const authHeaders = key.startsWith('sb_secret_') ? {} : { Authorization: `Bearer ${key}` };
    const response = await fetch(`${url}/rest/v1/site_activity_logs`, {
      method: 'POST',
      signal: AbortSignal.timeout(cfg.upstreamTimeoutMs || 2_500),
      headers: { apikey: key, ...authHeaders, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(row)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return true;
  } catch (error) {
    console.warn('Could not write site activity log:', error.message);
    return false;
  }
}
