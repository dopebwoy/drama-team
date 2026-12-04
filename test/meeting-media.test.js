import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('meeting starts with mic and camera off before showing controls, without requesting media', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  const connectAt = html.indexOf('await room.connect(data.serverUrl, data.token)');
  const microphoneOffAt = html.indexOf('await room.localParticipant.setMicrophoneEnabled(false)');
  const cameraOffAt = html.indexOf('await room.localParticipant.setCameraEnabled(false)');
  const showControlsAt = html.indexOf('setRoomControlsVisible(true)', cameraOffAt);

  assert.match(html, /id="micButton"[^>]*data-enabled="false"[^>]*aria-pressed="false"/);
  assert.match(html, /id="cameraButton"[^>]*data-enabled="false"[^>]*aria-pressed="false"/);
  assert.ok(connectAt >= 0 && microphoneOffAt > connectAt && cameraOffAt > microphoneOffAt && showControlsAt > cameraOffAt);
  assert.doesNotMatch(html, /createLocalTracks|getUserMedia\s*\(/);
  assert.doesNotMatch(html, /setMicrophoneEnabled\(true\)|setCameraEnabled\(true\)/);
  assert.match(html, /micButton\.addEventListener\('click', \(\) => toggleLocalMedia\('microphone', micButton\)\)/);
  assert.match(html, /cameraButton\.addEventListener\('click', \(\) => toggleLocalMedia\('camera', cameraButton\)\)/);
});

test('spotlight controls are created only for a joined Umukomite spotlighting a remote participant', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /joinedAsUmukomite = requestedRole === 'umukomite'/);
  assert.match(html, /if \(!joinedAsUmukomite \|\| !getManagerSessionToken\(\) \|\| !isInRoom \|\| !room \|\| !featuredIdentity \|\| featuredIdentity === room\.localParticipant\.identity\) return;/);
  assert.match(html, /const participant = room\.remoteParticipants\.get\(featuredIdentity\)/);
  assert.match(html, /addAction\('Mute Mic', 'mute_mic'\)/);
  assert.match(html, /addAction\('Camera Off', 'mute_camera'\)/);
  assert.match(html, /addAction\('Remove', 'remove', !canSpotlightRemoveParticipant\(participant\)\)/);
  assert.match(html, /window\.confirm\(`Remove \$\{displayName\} from the live meeting\?`\)/);
  assert.match(html, /JSON\.stringify\(\{ action, identity: participant\.identity, sessionToken: managerSessionToken \}\)/);
  assert.doesNotMatch(html, /permanentBan/);

  const managerPage = await readFile(path.join(projectRoot, 'umukomite.html'), 'utf8');
  assert.match(managerPage, /window\.confirm\(`Remove \$\{displayName\} from the live meeting\?`\)/);
  assert.match(managerPage, /moderateMeeting\("remove", participant\.identity\)/);
});

test('meeting control state follows local publication mute state and announces moderator mutes', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /publication\.isMuted !== true/);
  assert.match(html, /RoomEvent\.TrackMuted, \(publication, participant\) => handleLocalTrackMute\(publication, participant, true\)/);
  assert.match(html, /RoomEvent\.TrackUnmuted, \(publication, participant\) => handleLocalTrackMute\(publication, participant, false\)/);
  assert.match(html, /Your microphone was muted by a moderator\./);
  assert.match(html, /Your camera was turned off by a moderator\./);
  assert.match(html, /button\.setAttribute\('aria-pressed', String\(enabled\)\)/);
  assert.match(html, /localMediaMutationInProgress\.has\(kind\)/);
});

test('meeting active speakers update the activity notice and highlight their tiles', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /RoomEvent\.ActiveSpeakersChanged, speakers => setActiveSpeakers\(speakers, activeRoom\)/);
  assert.match(html, /tile\.classList\.toggle\('is-speaking', activeSpeakerIdentities\.has\(identity\)\)/);
  assert.match(html, /names\.length === 1 \? `\$\{names\[0\]\} is speaking\.` : `\$\{names\.join\(', '\)\} are speaking\.`/);
  assert.match(html, /active-speaker-notice\.is-visible/);
  assert.match(html, /activeSpeakerNotice\.classList\.add\('is-hiding'\)/);
  assert.match(html, /querySelectorAll\('\.meeting-message:not\(\.active-speaker-notice\)'\)/);
});

test('raise hand broadcasts over LiveKit data and only hosts can lower another participant', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /id="handButton"[^>]*aria-pressed="false"/);
  assert.match(html, /RoomEvent\.DataReceived, \(payload, participant\) => handleMeetingData\(payload, participant, activeRoom\)/);
  assert.match(html, /localParticipant\.publishData\(data, \{ reliable: true \}\)/);
  assert.match(html, /type: isRaised \? 'hand-raise' : 'hand-lower'/);
  assert.match(html, /payload\.identity !== sender\.identity && !isTrustedMeetingHost\(sender\)/);
  assert.match(html, /raisedHandIdentities\.delete\(participant\.identity\)/);
  assert.match(html, /className = 'raised-hand-badge'/);
  assert.match(html, /showMeetingToast\(message\)/);
});

test('reaction picker broadcasts approved emojis with a cooldown and named floating animations', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  for (const reaction of ['❤️', 'ayeeya', 'powa powa', 'drama team', 'guardian of the heaven we are blessed', '👏', 'bombocratii😂', '👍', '😂', '🙌', '🔥']) {
    assert.ok(html.includes(`'${reaction}'`));
  }
  assert.match(html, /const reactionButtons = \[\.\.\.allowedReactions\]\.map\(reaction => \{/);
  assert.match(html, /button\.dataset\.reaction = reaction/);
  assert.match(html, /button\.textContent = reaction/);
  assert.match(html, /reactionPicker\.append\(button\)/);
  assert.ok(html.indexOf('id="reactionPickerWrap"') > html.indexOf('<div class="room">'));
  assert.match(html, /class="reaction-picker" role="group" aria-label="Choose a meeting reaction" hidden><\/div>/);
  assert.match(html, /if \(participant\.isLocal\) tile\.classList\.add\('is-local-participant'\)/);
  assert.match(html, /if \(participant\.isLocal && reactionPickerWrap\.parentElement !== tile\) tile\.append\(reactionPickerWrap\)/);
  assert.match(html, /if \(localTile && tile !== localTile\) participantsEl\.prepend\(localTile\)/);
  assert.match(html, /position: fixed;[\s\S]*?max-height: min\(45vh, 300px\)/);
  assert.match(html, /reactionPickerButton\.getBoundingClientRect\(\)/);
  assert.match(html, /Math\.min\(trigger\.right - picker\.width, maxLeft\)/);
  assert.match(html, /type: 'reaction', identity: activeRoom\.localParticipant\.identity, emoji/);
  assert.match(html, /Date\.now\(\) < reactionCooldownUntil/);
  assert.match(html, /receivedAt - \(lastReactionReceivedAt\.get\(sender\.identity\) \|\| 0\) < reactionCooldownMs/);
  assert.match(html, /className = 'floating-reaction-name'/);
  assert.match(html, /@keyframes floating-reaction-rise/);
});

test('meeting pause controls are server-authorized inside the local tile and lock member media', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /const tile = localIdentity \? tiles\.get\(localIdentity\) : null/);
  assert.match(html, /if \(!controlStateKnown \|\| !canControlMeeting\) \{\s*button\?\.remove\(\);\s*return;/);
  assert.match(html, /button\.className = 'meeting-pause-button'/);
  assert.match(html, /tile\.append\(button\)/);
  assert.match(html, /action: 'meeting-state'/);
  assert.match(html, /action: 'set-meeting-paused', paused/);
  assert.match(html, /Meeting Paused by Host/);
  assert.match(html, /Your microphone and camera will stay off until the host resumes the meeting/);
  assert.match(html, /if \(meetingPaused && !canControlMeeting\) \{/);
  assert.match(html, /await participant\.setMicrophoneEnabled\(false\)/);
  assert.match(html, /await participant\.setCameraEnabled\(false\)/);
  assert.match(html, /payload\.type === 'meeting-pause'\) return/);
  assert.match(html, /addMeetingMessage\(paused \? `Meeting Paused by \$\{actor\}\.` : `Meeting resumed by \$\{actor\}\.`\)/);
  assert.match(html, /RoomEvent\.RoomMetadataChanged/);
  assert.match(html, /refreshMeetingControlState\(\)/);

  const floatingMeeting = await readFile(path.join(projectRoot, 'meeting-float.js'), 'utf8');
  assert.match(floatingMeeting, /dtm_active_meeting/);
  assert.match(floatingMeeting, /meeting\.html/);
});

test('meeting controls use a compact three-column layout on phones while desktop sizing stays unchanged', async () => {
  const html = await readFile(path.join(projectRoot, 'meeting.html'), 'utf8');
  assert.match(html, /\.join-form,\.controls \{ display:flex; gap:10px/);
  assert.match(html, /@media\(max-width:640px\) \{\s*#roomControls:not\(\[hidden\]\) \{ display:grid; grid-template-columns:repeat\(3,minmax\(0,1fr\)\); gap:6px/);
  assert.match(html, /#roomControls > button \{ width:100%; min-width:0; min-height:42px; padding:6px 8px; border-radius:6px; font-size:12px/);
});

test('both meeting consoles show mic and camera status with remote moderation controls', async () => {
  const [developer, manager] = await Promise.all([
    readFile(path.join(projectRoot, 'dev-secret.html'), 'utf8'),
    readFile(path.join(projectRoot, 'umukomite.html'), 'utf8')
  ]);
  for (const html of [developer, manager]) {
    assert.match(html, /microphoneStatus/);
    assert.match(html, /cameraStatus/);
    assert.match(html, /Mute Mic/);
    assert.match(html, /Camera Off/);
    assert.match(html, /mute_mic/);
    assert.match(html, /mute_camera/);
    assert.match(html, /refreshMeetingParticipants\(\)/);
  }
  assert.match(developer, /This developer console only runs on localhost or 127\.0\.0\.1/);
  assert.match(developer, /X-DTM-Local-Developer/);
  assert.match(manager, /sessionToken: managerSessionToken/);
  assert.match(manager, /dtmManagerSessionRejected/);
  assert.match(developer, /Kick & ban device/);
  assert.match(manager, /setMeetingLeader\(participant/);
});
