import { config, db } from './contributions-api.mjs';

export const MEETING_PAUSE_KEY = 'meeting_paused';
export const MEETING_LEADER_DEVICES_KEY = 'meeting_leader_devices';

function normalizeLeaderDevices(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(deviceId => typeof deviceId === 'string' && /^[0-9a-f-]{36}$/i.test(deviceId)))];
}

export function normalizeMeetingPauseState(value) {
  if (typeof value === 'boolean') return { paused: value, changedBy: '', updatedAt: '' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { paused: false, changedBy: '', updatedAt: '' };
  return {
    paused: value.paused === true,
    changedBy: typeof value.changedBy === 'string' ? value.changedBy.trim().slice(0, 80) : '',
    updatedAt: typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
      ? new Date(Date.parse(value.updatedAt)).toISOString()
      : ''
  };
}

export async function readMeetingPauseState(request) {
  const cfg = config(request);
  const rows = await db(cfg, 'site_settings', `select=value&key=eq.${MEETING_PAUSE_KEY}&limit=1`);
  return normalizeMeetingPauseState(rows?.[0]?.value);
}

export async function saveMeetingPauseState(paused, changedBy, updatedAt = new Date().toISOString()) {
  const cfg = config();
  const state = normalizeMeetingPauseState({ paused, changedBy, updatedAt });
  const rows = await db(cfg, 'site_settings', 'on_conflict=key&select=key,value', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ key: MEETING_PAUSE_KEY, value: state })
  });
  if (!rows?.some(row => row.key === MEETING_PAUSE_KEY)) throw new Error('Meeting pause state was not saved.');
  return state;
}

export async function readMeetingLeaderDevices() {
  const cfg = config();
  const rows = await db(cfg, 'site_settings', `select=value&key=eq.${MEETING_LEADER_DEVICES_KEY}&limit=1`);
  return normalizeLeaderDevices(rows?.[0]?.value);
}

export async function saveMeetingLeaderDevices(deviceIds) {
  const cfg = config();
  const value = normalizeLeaderDevices(deviceIds);
  const rows = await db(cfg, 'site_settings', 'on_conflict=key&select=key,value', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify({ key: MEETING_LEADER_DEVICES_KEY, value })
  });
  if (!rows?.some(row => row.key === MEETING_LEADER_DEVICES_KEY)) throw new Error('Meeting leader access was not saved.');
  return value;
}
