import { RoomServiceClient } from 'livekit-server-sdk';
import { config, db } from '../contributions-api.mjs';
import { readMeetingPauseState } from '../meeting-pause.mjs';
import { upstreamProxyTimeoutMs } from '../local-dev.mjs';

const SCHEDULE_KEY = 'scheduled_meeting';
const EXTENSION_MS = 30 * 60 * 1000;
const MAX_EXTENSIONS = 2;

const json = (body, status = 200, cache = 'no-store') => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache
  }
});

export default async function handler(request) {
  if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);

  const serverUrl = process.env.LIVEKIT_URL?.trim();
  const apiKey = process.env.LIVEKIT_API_KEY?.trim();
  const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
  const roomName = process.env.LIVEKIT_ROOM_NAME?.trim() || 'drama-team-family';
  if (!serverUrl || !apiKey || !apiSecret) {
    return json({ error: 'Live meeting status is not configured.' }, 503);
  }

  try {
    const upstreamTimeoutMs = upstreamProxyTimeoutMs(request);
    const livekit = new RoomServiceClient(serverUrl, apiKey, apiSecret, upstreamTimeoutMs
      ? { requestTimeout: upstreamTimeoutMs / 1000 }
      : undefined);
    const rooms = await livekit.listRooms([roomName]);
    const participants = rooms.length ? await livekit.listParticipants(roomName) : [];
    const participantCount = participants.length;
    const active = participantCount > 0;
    const meetingPause = await readMeetingPauseState(request);
    const cfg = config(request);
    const rows = await db(cfg, 'site_settings', `select=value&key=eq.${SCHEDULE_KEY}&limit=1`);
    const scheduleRow = rows?.[0] || null;
    const attendance = await updateMeetingAttendance(cfg, active);

    if (active) {
      if (scheduleRow) await clearSchedule(cfg);
      return json(
        { active: true, ongoing: true, participantCount, scheduled: null, recentMeeting: null, meetingPaused: meetingPause.paused, pauseChangedBy: meetingPause.changedBy, pauseUpdatedAt: meetingPause.updatedAt },
        200,
        'no-store'
      );
    }

    let scheduled = validateSchedule(scheduleRow?.value);
    if (scheduleRow && !scheduled) {
      await clearSchedule(cfg);
    } else if (scheduled) {
      let effectiveAt = Date.parse(scheduled.effective_at);
      const now = Date.now();
      let changed = false;
      while (now >= effectiveAt && scheduled.extension_count < MAX_EXTENSIONS) {
        effectiveAt += EXTENSION_MS;
        scheduled.extension_count += 1;
        changed = true;
      }

      if (now >= effectiveAt && scheduled.extension_count >= MAX_EXTENSIONS) {
        await clearSchedule(cfg);
        scheduled = null;
      } else if (changed) {
        scheduled = {
          ...scheduled,
          effective_at: new Date(effectiveAt).toISOString(),
          updated_at: new Date(now).toISOString()
        };
        scheduled = await saveSchedule(cfg, scheduled, scheduleRow.value);
      }
    }

    return json(
      { active: false, ongoing: false, participantCount, scheduled: publicSchedule(scheduled), recentMeeting: attendance.recent, meetingPaused: meetingPause.paused, pauseChangedBy: meetingPause.changedBy, pauseUpdatedAt: meetingPause.updatedAt },
      200,
      'no-store'
    );
  } catch (error) {
    console.error('Live meeting status lookup failed:', error.message);
    return json({ error: 'Could not check the live meeting status.' }, 503);
  }
}

async function updateMeetingAttendance(cfg, active) {
  try {
    let sessionId = null;
    if (active) {
      const result = await db(cfg, 'rpc/ensure_active_meeting_session', '', { method: 'POST', body: '{}' });
      sessionId = Array.isArray(result) ? result[0] : result;
      if (sessionId && typeof sessionId === 'object') sessionId = sessionId.ensure_active_meeting_session || sessionId.id || null;
    } else {
      await db(cfg, 'rpc/complete_active_meeting_session', '', { method: 'POST', body: '{}' });
    }
    await db(cfg, 'rpc/archive_expired_meeting_sessions', '', { method: 'POST', body: '{}' });

    if (active) return { sessionId: typeof sessionId === 'string' ? sessionId : null, recent: null };

    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentRows = await db(cfg, 'meeting_sessions', `select=id,started_at,ended_at&status=eq.completed&ended_at=gt.${encodeURIComponent(cutoff)}&order=ended_at.desc&limit=1`);
    const recentSession = recentRows?.[0];
    if (!recentSession) return { sessionId: null, recent: null };
    const history = await db(cfg, 'meeting_attendance', `select=display_name,role,joined_at,left_at&session_id=eq.${recentSession.id}&order=joined_at.asc`);
    return {
      sessionId: null,
      recent: {
        id: recentSession.id,
        started_at: recentSession.started_at,
        ended_at: recentSession.ended_at,
        attendance: publicAttendance(history)
      }
    };
  } catch (error) {
    console.error('Meeting attendance status could not be refreshed:', error.message);
    return { sessionId: null, recent: null };
  }
}

function publicAttendance(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    display_name: String(row.display_name || 'Meeting participant').slice(0, 80),
    role: row.role === 'umukomite' ? 'umukomite' : 'umufamiliye',
    joined_at: row.joined_at,
    left_at: row.left_at || null
  }));
}

function validateSchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.status !== 'scheduled') return null;
  const scheduledAt = Date.parse(value.scheduled_at);
  const effectiveAt = Date.parse(value.effective_at);
  if (!Number.isFinite(scheduledAt) || !Number.isFinite(effectiveAt)
    || !Number.isSafeInteger(value.extension_count) || value.extension_count < 0 || value.extension_count > MAX_EXTENSIONS
    || typeof value.created_by !== 'string' || !value.created_by.trim()
    || typeof value.updated_at !== 'string' || !Number.isFinite(Date.parse(value.updated_at))) return null;
  return {
    status: 'scheduled',
    scheduled_at: new Date(scheduledAt).toISOString(),
    effective_at: new Date(effectiveAt).toISOString(),
    extension_count: value.extension_count,
    created_by: value.created_by.trim().slice(0, 80),
    updated_at: new Date(Date.parse(value.updated_at)).toISOString()
  };
}

function publicSchedule(schedule) {
  if (!schedule) return null;
  return {
    effective_at: schedule.effective_at,
    scheduled_at: schedule.scheduled_at,
    extension_count: schedule.extension_count
  };
}

async function saveSchedule(cfg, schedule, expectedValue) {
  const query = new URLSearchParams({
    key: `eq.${SCHEDULE_KEY}`,
    value: `eq.${JSON.stringify(expectedValue)}`,
    select: 'key,value'
  });
  const rows = await db(cfg, 'site_settings', query.toString(), {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ value: schedule, updated_at: schedule.updated_at })
  });
  if (rows?.some(row => row.key === SCHEDULE_KEY)) return validateSchedule(rows.find(row => row.key === SCHEDULE_KEY).value);
  const current = await db(cfg, 'site_settings', `select=value&key=eq.${SCHEDULE_KEY}&limit=1`);
  return validateSchedule(current?.[0]?.value);
}

async function clearSchedule(cfg) {
  await db(cfg, 'site_settings', `key=eq.${SCHEDULE_KEY}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=minimal' }
  });
}
