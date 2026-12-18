// WebRTC mesh audio+video client using the "perfect negotiation" pattern.

// Fallback; join() replaces this with the server's list (which may include TURN).
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

// By default signaling uses the same origin. To use a signaling server
// (server.js) hosted elsewhere (Render/Railway/Fly...), set it with ?signal=https://your-server.example.com once (saved in
// localStorage), or edit SIGNAL_URL below. Empty = same origin (local dev).
const SIGNAL_URL = (() => {
  const q = new URLSearchParams(location.search).get('signal');
  if (q !== null) localStorage.setItem('signalUrl', q);
  return (localStorage.getItem('signalUrl') || '').replace(/\/$/, '');
})();
const socket = io(SIGNAL_URL || undefined, {
  path: '/api/socket/socket.io',
  transports: ['websocket'], // long-polling doesn't work on Vercel
});
// Stays the same across socket reconnects, so the server can recognise us
// (socket.id changes on every reconnect).
// Kept in sessionStorage so a reload / iframe reload is recognised by the server as the
// same person: the old "ghost" socket is dropped and a host who reloads stays host.
const CLIENT_ID = (() => {
  let id = null;
  try { id = sessionStorage.getItem('clientId'); } catch {}
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    try { sessionStorage.setItem('clientId', id); } catch {}
  }
  return id;
})();

const state = {
  name: '',
  localStream: null,
  muted: false,
  camOff: false,
  room: null,
  isHost: false,
  peers: new Map(), // id -> { pc, name, polite, makingOffer, ignoreOffer }
  // Pre-join preferences (set from the preview panel).
  wantMic: true,
  wantCam: false,
  // Device availability (detected in startPreview).
  hasMic: false,
  hasCam: false,
  // Selected audio output device (empty = system default).
  outputDeviceId: '',
};

// Pre-join device check: owns its own stream until join() takes over.
const preview = {
  stream: null,
  audioCtx: null,
  rafId: null,
};

const $ = (s) => document.querySelector(s);
const lobby = $('#lobby');
const call = $('#call');
const grid = $('#grid');
const lobbyTitle = $('#lobbyTitle');
const lobbySubtitle = $('#lobbySubtitle');
const joinBtn = $('#joinBtn');

// Room id comes from the URL hash. Empty hash = creating a new room.
function currentRoomFromHash() {
  const h = location.hash.replace(/^#/, '').trim();
  return h || null;
}

function renderLobby() {
  const room = currentRoomFromHash();
  if (room) {
    lobbyTitle.textContent = 'Tham gia cuộc họp';
    lobbySubtitle.textContent = `Bạn được mời vào phòng ${room}.`;
    joinBtn.textContent = 'Tham gia';
  } else {
    lobbyTitle.textContent = 'Bắt đầu cuộc họp';
    lobbySubtitle.textContent = 'Một đường dẫn chia sẻ sẽ được tạo cho bạn.';
    joinBtn.textContent = 'Tạo & tham gia';
  }
}
renderLobby();
window.addEventListener('hashchange', renderLobby);

// Display name can be passed in the URL: https://host/?name=Nguyen%20Van%20A#room
// When present it is used as-is and the field is locked.
(() => {
  const n = (new URLSearchParams(location.search).get('name') || '').trim().slice(0, 60);
  if (!n) return;
  const input = $('#name');
  input.value = n;
  input.readOnly = true;
})();

joinBtn.addEventListener('click', join);
$('#leaveBtn').addEventListener('click', leave);
$('#muteBtn').addEventListener('click', toggleMute);
$('#camBtn').addEventListener('click', toggleCam);
$('#copyBtn').addEventListener('click', copyLink);
$('#recBtn').addEventListener('click', toggleRecord);
$('#previewMicBtn').addEventListener('click', () => setPreviewMic(!state.wantMic));
$('#previewCamBtn').addEventListener('click', () => setPreviewCam(!state.wantCam));
$('#speakerTestBtn').addEventListener('click', testSpeakers);
$('#outputSelect').addEventListener('change', (e) => setOutputDevice(e.target.value));

// Inline SVG icons. Each key has an "on" (enabled) and "off" (disabled) variant.
const ICONS = {
  mic: {
    on:  '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>',
    off: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M9 9v2a3 3 0 0 0 5.12 2.12"/><path d="M15 11V6a3 3 0 0 0-5.9-.7"/><path d="M5 11a7 7 0 0 0 11.3 5.5"/><path d="M19 11a7 7 0 0 1-.6 2.8"/><path d="M12 18v3"/></svg>',
  },
  cam: {
    on:  '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/></svg>',
    off: '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M16 10l5-3v10l-5-3"/><path d="M16 16V8a2 2 0 0 0-2-2H8"/><path d="M3 8v10a2 2 0 0 0 2 2h9"/></svg>',
  },
  rec: {
    on:  '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5" fill="currentColor"/></svg>',
    off: '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor"/></svg>',
  },
  copy: {
    on:  '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    off: '',
  },
  speaker: {
    on:  '<svg viewBox="0 0 24 24"><path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8.5 8.5 0 0 1 0 12"/></svg>',
    off: '',
  },
  gear: {
    on:  '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    off: '',
  },
  leave: {
    on: '<svg viewBox="0 0 24 24"><path d="M2 12c3-4 7-6 10-6s7 2 10 6c-1 2-3 4-5 5l-2-3c1-1 2-2 2-3-2-1-4-1-5-1s-3 0-5 1c0 1 1 2 2 3l-2 3c-2-1-4-3-5-5z"/></svg>',
    off: '',
  },
};

function setButtonIcon(btn, key, on) {
  const iconEl = btn.querySelector('.icon');
  if (iconEl) iconEl.innerHTML = ICONS[key][on ? 'on' : 'off'];
}

// Initial render of all icons.
setButtonIcon($('#muteBtn'), 'mic', true);
setButtonIcon($('#camBtn'), 'cam', true);
setButtonIcon($('#leaveBtn'), 'leave', true);
setButtonIcon($('#recBtn'), 'rec', true);
setButtonIcon($('#devBtn'), 'gear', true);
setButtonIcon($('#copyBtn'), 'copy', true);
setButtonIcon($('#speakerTestBtn'), 'speaker', true);

// Tooltips are drawn by CSS from each button's .label, so move the native title to
// aria-label (also when JS sets btn.title later) to avoid showing two tooltips.
function moveTitleToAria(btn) {
  const t = btn.getAttribute('title');
  if (t) { btn.setAttribute('aria-label', t); btn.removeAttribute('title'); }
}
const titleObserver = new MutationObserver((list) => list.forEach((m) => moveTitleToAria(m.target)));
for (const b of document.querySelectorAll('button.icon-btn')) {
  moveTitleToAria(b);
  titleObserver.observe(b, { attributes: true, attributeFilter: ['title'] });
}
setButtonIcon($('#previewMicBtn'), 'mic', true);
setButtonIcon($('#previewCamBtn'), 'cam', false);

startPreview();

function newRoomId() {
  // Short, URL-safe room id.
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

async function loadIceServers() {
  try {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 5000);
    const res = await fetch(`${SIGNAL_URL}/api/ice`, { signal: abort.signal });
    if (res.ok) iceServers = (await res.json()).iceServers;
  } catch (err) { console.warn('using default ICE servers', err); }
}

// ---------- postMessage bridge with the embedding page ----------
// Only talks to a parent on the same host (any port). Events go OUT as
//   { source: 'meeting-app', type, room, ...data }
// and the parent can send IN:
//   { type: 'meeting:rejoin', room? }  join again / rebuild the connection
//   { type: 'meeting:leave' }          leave the meeting
const parentOrigin = (() => {
  if (window.parent === window) return null;
  const candidates = [location.ancestorOrigins?.[0], document.referrer];
  for (const c of candidates) {
    try {
      const o = new URL(c).origin;
      if (new URL(o).hostname === location.hostname) return o;
    } catch {}
  }
  return null;
})();

function notifyParent(type, data = {}) {
  if (!parentOrigin) return;
  window.parent.postMessage({ source: 'meeting-app', type, room: state.room, ...data }, parentOrigin);
}

let autoJoin = false;
function tryAutoJoin() {
  if (autoJoin && !joinStarted && !joinBtn.disabled) {
    autoJoin = false;
    join();
  }
}
// Join becomes clickable once the camera/mic probe finishes (or times out).
new MutationObserver(tryAutoJoin).observe(joinBtn, { attributes: true, attributeFilter: ['disabled'] });
notifyParent('ready');

function rejoin(room) {
  if (state.localStream && state.room) {
    // Already in the meeting: drop the transport so socket.io reconnects and the
    // 'connect' handler re-joins and rebuilds every peer. (socket.disconnect()
    // would tell the server we left on purpose and could close the room.)
    if (socket.connected) socket.io.engine?.close();
    else socket.connect();
    return;
  }
  // Still in the lobby: join automatically with the camera/mic that are available.
  if (room && /^[\w-]+$/.test(room) && room !== currentRoomFromHash()) {
    history.replaceState(null, '', cleanPath() + location.search + '#' + room);
    renderLobby();
  }
  autoJoin = true;
  tryAutoJoin();
}

window.addEventListener('message', (e) => {
  if (e.source !== window.parent) return;
  try { if (new URL(e.origin).hostname !== location.hostname) return; } catch { return; }
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  if (d.type === 'meeting:rejoin') rejoin(typeof d.room === 'string' ? d.room : '');
  else if (d.type === 'meeting:leave' && state.room) leave();
});

async function join() {
  joinStarted = true;
  joinBtn.disabled = true;
  await loadIceServers();
  const name = $('#name').value.trim() || 'Khách';
  let room = currentRoomFromHash();
  if (!room) {
    room = newRoomId();
    history.replaceState(null, '', `#${room}`);
  }
  state.room = room;
  state.name = name;

  // Users without mic/camera can still join as a listener/viewer.
  state.localStream = preview.stream || new MediaStream();
  preview.stream = null;
  stopPreviewMeter();

  // Carry the user's pre-join choices into the meeting.
  state.muted = !state.wantMic;
  state.camOff = !state.wantCam;
  for (const t of state.localStream.getAudioTracks()) t.enabled = state.wantMic;
  for (const t of state.localStream.getVideoTracks()) t.enabled = state.wantCam;

  const micBtn = $('#muteBtn');
  if (!state.hasMic) {
    micBtn.disabled = true;
    micBtn.querySelector('.label').textContent = 'Không có mic';
    micBtn.title = 'Không phát hiện micro';
    setButtonIcon(micBtn, 'mic', false);
  } else {
    micBtn.querySelector('.label').textContent = state.muted ? 'Bật mic' : 'Tắt mic';
    micBtn.setAttribute('aria-pressed', String(state.muted));
    micBtn.title = state.muted ? 'Micro đang tắt' : 'Tắt micro';
    setButtonIcon(micBtn, 'mic', !state.muted);
  }

  const camBtn = $('#camBtn');
  if (!state.hasCam) {
    camBtn.disabled = true;
    camBtn.querySelector('.label').textContent = 'Không có camera';
    camBtn.title = 'Không phát hiện camera';
    setButtonIcon(camBtn, 'cam', false);
  } else {
    camBtn.querySelector('.label').textContent = state.camOff ? 'Bật camera' : 'Tắt camera';
    camBtn.setAttribute('aria-pressed', String(state.camOff));
    camBtn.title = state.camOff ? 'Camera đang tắt' : 'Tắt camera';
    setButtonIcon(camBtn, 'cam', !state.camOff);
  }

  lobby.classList.add('hidden');
  call.classList.remove('hidden');

  const shareUrl = `${location.origin}${cleanPath()}#${room}`;
  $('#shareLink').value = shareUrl;

  for (const t of state.localStream.getTracks()) t.onended = () => onInputLost(t.kind === 'audio' ? 'audio' : 'video');
  addTile('me', `${name} (bạn)`, state.localStream, /* muted */ true);
  // If the socket isn't connected yet, the 'connect' handler sends the join.
  if (socket.connected) sendJoin();
}

function sendJoin() {
  socket.emit('join', { room: state.room, name: state.name, clientId: CLIENT_ID });
}

// Fires on the first connect and after every automatic reconnect (phone screen
// locked, app switched, Wi-Fi <-> 4G, server function timeout). The server
// forgot us when the socket dropped, so join again and rebuild the peers.
let wasConnected = false;
socket.on('connect', () => {
  if (!state.room) return;
  if (wasConnected) notifyParent('reconnected');
  wasConnected = true;
  for (const [id, peer] of state.peers) {
    peer.pc.close();
    removeTile(id);
  }
  state.peers.clear();
  sendJoin();
});

function leave() {
  notifyParent('left');
  recorder.stop();
  try { socket.disconnect(); } catch {}
  for (const [, peer] of state.peers) {
    try { peer.pc.close(); } catch {}
  }
  state.peers.clear();
  stopPreviewMeter();
  if (preview.stream) {
    for (const t of preview.stream.getTracks()) t.stop();
    preview.stream = null;
  }
  if (state.localStream) {
    for (const t of state.localStream.getTracks()) t.stop();
    state.localStream = null;
  }
  // Strip the room id from the URL so it isn't reused.
  history.replaceState(null, '', cleanPath() + location.search);
  location.reload();
}

// pathname with a single leading slash. A link like https://host:901//?name=x gives
// pathname "//", and "//" + "?name=x" is parsed as a protocol-relative URL, which
// history.replaceState rejects with a SecurityError.
function cleanPath() {
  return '/' + location.pathname.replace(/^\/+/, '');
}

function copyLink() {
  const input = $('#shareLink');
  input.select();
  navigator.clipboard?.writeText(input.value).catch(() => document.execCommand('copy'));
  const btn = $('#copyBtn');
  const label = btn.querySelector('.label');
  const prev = label.textContent;
  label.textContent = 'Đã sao chép!';
  btn.classList.add('show-tip');
  setTimeout(() => { label.textContent = prev; btn.classList.remove('show-tip'); }, 1200);
}

socket.on('peers', ({ peers, isHost }) => {
  state.isHost = !!isHost;
  notifyParent('joined', { name: state.name, isHost: !!isHost, peers: peers.length });
  // Newcomer initiates to existing peers (impolite side).
  for (const p of peers) createPeer(p.id, p.name, false);
});

socket.on('disconnect', (reason) => { if (state.room) notifyParent('disconnected', { reason }); });
socket.on('connect_error', (err) => { if (state.room) notifyParent('connect-error', { message: String(err?.message || err) }); });

socket.on('room-closed', () => {
  notifyParent('room-closed');
  showToast('Chủ phòng đã kết thúc cuộc họp.');
  setTimeout(leave, 2000);
});

let toastHideTimer = null;
function showToast(message, duration = 0) {
  const toast = $('#toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove('hidden');
  void toast.offsetWidth;
  toast.classList.add('show');
  clearTimeout(toastHideTimer);
  if (duration > 0) {
    toastHideTimer = setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.classList.add('hidden'), 220);
    }, duration);
  }
}

socket.on('peer-joined', ({ id, name }) => {
  // The newcomer will initiate to us; we are polite.
  createPeer(id, name, true);
  showToast(`${name || 'Có người'} đã tham gia cuộc họp.`, 2500);
  notifyParent('peer-joined', { id, name });
});

socket.on('peer-left', ({ id }) => {
  const peer = state.peers.get(id);
  notifyParent('peer-left', { id, name: peer?.name });
  if (peer) peer.pc.close();
  state.peers.delete(id);
  removeTile(id);
});

socket.on('signal', async ({ from, data }) => {
  const peer = state.peers.get(from);
  if (!peer) return;
  const { pc } = peer;

  try {
    if (data.media) {
      peer.media = data.media;
      renderTile(from);
    } else if (data.description) {
      const offerCollision =
        data.description.type === 'offer' &&
        (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return;

      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        socket.emit('signal', { to: from, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); }
      catch (err) { if (!peer.ignoreOffer) throw err; }
    }
  } catch (err) {
    console.error('signal error', err);
  }
});

function createPeer(id, name, polite) {
  const pc = new RTCPeerConnection({ iceServers });
  const peer = { pc, name, polite, makingOffer: false, ignoreOffer: false };
  state.peers.set(id, peer);
  // Show a tile right away: peers without mic/camera send no tracks, so
  // ontrack would never fire and they'd be invisible.
  addTile(id, name, new MediaStream(), false);
  sendMediaState(id);

  for (const track of state.localStream.getTracks()) {
    pc.addTrack(track, state.localStream);
  }
  // The newcomer always makes the first offer, so it must ask for both kinds
  // even if it has no mic or camera of its own.
  if (!polite) {
    for (const kind of ['audio', 'video']) {
      if (!state.localStream.getTracks().some((t) => t.kind === kind)) {
        pc.addTransceiver(kind, { direction: 'recvonly' });
      }
    }
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { to: id, data: { candidate: e.candidate } });
  };

  // A network change can break the media path. Keep the tile and renegotiate
  // the route; tiles are only removed when the server says the peer left.
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') peer.failed = false;
    if (pc.connectionState === 'failed') {
      peer.failed = true;
      notifyParent('peer-failed', { id, name: peer.name });
      pc.restartIce();
    }
    renderTile(id);
  };

  pc.onnegotiationneeded = async () => {
    // Offering from both sides at once left one side receiving no audio/video.
    if (polite && !pc.remoteDescription) return;
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      socket.emit('signal', { to: id, data: { description: pc.localDescription } });
    } catch (err) {
      console.error('negotiation error', err);
    } finally {
      peer.makingOffer = false;
    }
  };

  pc.ontrack = (e) => {
    const [stream] = e.streams;
    addTile(id, name, stream, false);
    if (e.track.kind === 'audio') recorder.addTrack(e.track);
    e.track.onmute = e.track.onunmute = e.track.onended = () => renderTile(id);
  };
}

function addTile(id, label, stream, muted) {
  let tile = document.getElementById(`t-${id}`);
  if (!tile) {
    tile = document.createElement('div');
    tile.id = `t-${id}`;
    tile.className = 'tile';
    const initial = (label || '?').trim()[0].toUpperCase();
    tile.innerHTML = `
      <div class="placeholder">${escapeHtml(initial)}</div>
      <video autoplay playsinline ${muted ? 'muted' : ''}></video>
      <div class="name">${escapeHtml(label)}</div>
      <div class="badges"></div>
      <div class="conn hidden"></div>
    `;
    grid.appendChild(tile);
  }
  const video = tile.querySelector('video');
  video.srcObject = stream;
  if (!muted && state.outputDeviceId && state.outputDeviceId !== 'default' && typeof video.setSinkId === 'function') {
    video.setSinkId(state.outputDeviceId).catch((err) => console.warn('setSinkId failed', err));
  }
  // Some phone browsers block autoplay; see the pointerup handler below.
  video.play().catch(() => {});
  renderTile(id);
}

// Retry blocked playback on the next tap.
document.addEventListener('pointerup', () => {
  for (const v of document.querySelectorAll('#grid video')) {
    if (v.paused) v.play().catch(() => {});
  }
});

function myMediaState() {
  return { mic: state.hasMic && !state.muted, cam: state.hasCam && !state.camOff };
}

function sendMediaState(to) {
  socket.emit('signal', { to, data: { media: myMediaState() } });
}

// Tell everyone after a mic/camera toggle and update our own tile.
function broadcastMediaState() {
  for (const id of state.peers.keys()) sendMediaState(id);
  renderTile('me');
}

// Sync a tile's video/placeholder, mic/camera icons and connection notice.
function renderTile(id) {
  const tile = document.getElementById(`t-${id}`);
  if (!tile) return;
  const peer = state.peers.get(id);
  const media = id === 'me' ? myMediaState() : peer?.media;

  // A switched-off camera still sends black frames, so trust the sender's state.
  const tracks = tile.querySelector('video').srcObject?.getVideoTracks() || [];
  const hasVideo = media?.cam !== false
    && tracks.some((t) => t.enabled && !t.muted && t.readyState === 'live');
  tile.classList.toggle('has-video', hasVideo);
  tile.classList.toggle('no-video', !hasVideo);

  tile.querySelector('.badges').innerHTML = !media ? '' : ['mic', 'cam']
    .map((k) => `<span class="badge ${media[k] ? 'on' : 'off'}" title="${k} ${media[k] ? 'on' : 'off'}">${ICONS[k][media[k] ? 'on' : 'off']}</span>`)
    .join('');

  const conn = tile.querySelector('.conn');
  const connected = !peer || peer.pc.connectionState === 'connected';
  conn.classList.toggle('hidden', connected);
  conn.textContent = connected ? '' : peer.failed ? 'Không kết nối được hình/tiếng' : 'Đang kết nối…';
}

function removeTile(id) {
  const tile = document.getElementById(`t-${id}`);
  if (tile) tile.remove();
}

function toggleMute() {
  if (!state.localStream) return;
  state.muted = !state.muted;
  for (const t of state.localStream.getAudioTracks()) t.enabled = !state.muted;
  const btn = $('#muteBtn');
  btn.querySelector('.label').textContent = state.muted ? 'Bật mic' : 'Tắt mic';
  btn.setAttribute('aria-pressed', String(state.muted));
  btn.title = state.muted ? 'Micro đang tắt' : 'Tắt micro';
  setButtonIcon(btn, 'mic', !state.muted);
  broadcastMediaState();
}

function toggleCam() {
  if (!state.localStream) return;
  state.camOff = !state.camOff;
  for (const t of state.localStream.getVideoTracks()) t.enabled = !state.camOff;
  const btn = $('#camBtn');
  btn.querySelector('.label').textContent = state.camOff ? 'Bật camera' : 'Tắt camera';
  btn.setAttribute('aria-pressed', String(state.camOff));
  btn.title = state.camOff ? 'Camera đang tắt' : 'Tắt camera';
  setButtonIcon(btn, 'cam', !state.camOff);
  broadcastMediaState();
}

// ---------- Đổi thiết bị ngay trong cuộc họp ----------
// Micro/camera: lấy thiết bị mới, thay track trong localStream rồi replaceTrack cho
// từng peer, nên không phải rời phòng hay đàm phán lại. Loa: setSinkId trên mọi <video>.
const devUI = {
  btn: $('#devBtn'), panel: $('#devicePanel'), status: $('#deviceStatus'),
  mic: $('#inMicSelect'), cam: $('#inCamSelect'), out: $('#inOutSelect'),
};
const outputSupported = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;

function deviceStatus(text) { devUI.status.textContent = text || ''; }

function currentInputId(kind) {
  const tracks = kind === 'audio' ? state.localStream?.getAudioTracks() : state.localStream?.getVideoTracks();
  return tracks?.[0]?.getSettings().deviceId || '';
}

async function refreshDeviceLists() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices;
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { return; }
  const fill = (select, kind, name, current, canUse = true) => {
    const list = devices.filter((d) => d.kind === kind && d.deviceId);
    select.innerHTML = '';
    if (!canUse || !list.length) {
      select.innerHTML = '<option value="">' + (canUse ? 'Không có thiết bị' : 'Mặc định hệ thống') + '</option>';
      select.disabled = true;
      return;
    }
    select.disabled = false;
    if (!current) {
      const none = document.createElement('option');
      none.value = '';
      none.textContent = 'Chưa dùng';
      none.disabled = true;
      select.appendChild(none);
    }
    list.forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || name + ' ' + (i + 1);
      select.appendChild(opt);
    });
    select.value = current && list.some((d) => d.deviceId === current) ? current : '';
  };
  fill(devUI.mic, 'audioinput', 'Micro', currentInputId('audio'));
  fill(devUI.cam, 'videoinput', 'Camera', currentInputId('video'));
  fill(devUI.out, 'audiooutput', 'Loa', state.outputDeviceId, outputSupported);

  // The chosen speaker was unplugged: go back to the system default.
  if (state.outputDeviceId && !devices.some((d) => d.kind === 'audiooutput' && d.deviceId === state.outputDeviceId)) {
    await setOutputDevice('');
    deviceStatus('Loa đã bị rút, đã chuyển về mặc định.');
  }
}

// Put a new track on a peer connection, reusing the existing sender when there is one.
async function attachTrack(peer, track) {
  const pc = peer.pc;
  const tr = pc.getTransceivers().find((t) => t.currentDirection !== 'stopped'
    && (t.sender.track?.kind === track.kind || (!t.sender.track && t.receiver.track.kind === track.kind)));
  try {
    if (tr) {
      if (tr.direction === 'recvonly') tr.direction = 'sendrecv';
      await tr.sender.replaceTrack(track);
    } else {
      pc.addTrack(track, state.localStream);
    }
  } catch (err) { console.warn('attachTrack failed', err); }
}

function refreshCallButtons() {
  const mic = $('#muteBtn');
  mic.disabled = !state.hasMic;
  mic.querySelector('.label').textContent = !state.hasMic ? 'Không có mic' : state.muted ? 'Bật mic' : 'Tắt mic';
  mic.title = !state.hasMic ? 'Không phát hiện micro' : state.muted ? 'Micro đang tắt' : 'Tắt micro';
  mic.setAttribute('aria-pressed', String(state.hasMic && state.muted));
  setButtonIcon(mic, 'mic', state.hasMic && !state.muted);

  const cam = $('#camBtn');
  cam.disabled = !state.hasCam;
  cam.querySelector('.label').textContent = !state.hasCam ? 'Không có camera' : state.camOff ? 'Bật camera' : 'Tắt camera';
  cam.title = !state.hasCam ? 'Không phát hiện camera' : state.camOff ? 'Camera đang tắt' : 'Tắt camera';
  cam.setAttribute('aria-pressed', String(state.hasCam && state.camOff));
  setButtonIcon(cam, 'cam', state.hasCam && !state.camOff);
}

let switching = false;
async function switchInput(kind, deviceId) {
  if (!state.localStream || switching) return;
  switching = true;
  const isAudio = kind === 'audio';
  const label = isAudio ? 'micro' : 'camera';
  const old = (isAudio ? state.localStream.getAudioTracks() : state.localStream.getVideoTracks())[0];
  const oldId = old?.getSettings().deviceId || '';
  const constraints = (id) => (isAudio
    ? { audio: { ...(id && { deviceId: { exact: id } }), echoCancellation: true, noiseSuppression: true, autoGainControl: true } }
    : { video: { ...(id && { deviceId: { exact: id } }), width: { ideal: 1280 }, height: { ideal: 720 } } });
  try {
    deviceStatus('Đang đổi ' + label + '…');
    // Many devices can't be opened twice, so release the old one first.
    if (old) {
      old.onended = null;
      old.stop();
      state.localStream.removeTrack(old);
    }
    let stream = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints(deviceId));
    } catch (err) {
      deviceStatus('Không mở được ' + label + ' đã chọn, đang quay lại thiết bị cũ…');
      try { stream = await navigator.mediaDevices.getUserMedia(constraints(oldId)); } catch {}
    }
    const track = stream?.getTracks()[0] || null;
    if (track) {
      track.enabled = isAudio ? !state.muted : !state.camOff;
      state.localStream.addTrack(track);
      track.onended = () => onInputLost(kind);
      await Promise.all([...state.peers.values()].map((p) => attachTrack(p, track)));
      if (isAudio && recorder.active) recorder.addTrack(track);
      deviceStatus('Đã đổi ' + label + '.');
    } else {
      deviceStatus('Không dùng được ' + label + '.');
    }
    if (isAudio) state.hasMic = !!track; else state.hasCam = !!track;
    refreshCallButtons();
    broadcastMediaState();
    notifyParent('device-changed', { kind, ok: !!track });
  } finally {
    switching = false;
    refreshDeviceLists();
  }
}

// The device vanished (unplugged, permission revoked, another app grabbed it):
// fall back to the system default instead of leaving the call without audio/video.
function onInputLost(kind) {
  notifyParent('device-lost', { kind });
  deviceStatus(kind === 'audio' ? 'Micro bị mất, đang chuyển sang thiết bị mặc định…' : 'Camera bị mất, đang chuyển sang thiết bị mặc định…');
  setTimeout(() => switchInput(kind, ''), 500);
}

function toggleDevicePanel(open = devUI.panel.classList.contains('hidden')) {
  devUI.panel.classList.toggle('hidden', !open);
  devUI.btn.setAttribute('aria-expanded', String(open));
  if (open) refreshDeviceLists();
}

devUI.btn.addEventListener('click', (e) => { e.stopPropagation(); toggleDevicePanel(); });
devUI.panel.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => toggleDevicePanel(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleDevicePanel(false); });
devUI.mic.addEventListener('change', (e) => switchInput('audio', e.target.value));
devUI.cam.addEventListener('change', (e) => switchInput('video', e.target.value));
devUI.out.addEventListener('change', async (e) => { await setOutputDevice(e.target.value); deviceStatus('Đã đổi loa.'); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  if (state.localStream) refreshDeviceLists();
});

// True once the user presses Join; devices that answer later are ignored.
let joinStarted = false;

async function startPreview() {
  const status = $('#previewStatus');
  const video = $('#previewVideo');
  const tile = $('#previewTile');

  // Users with no mic/camera can still join (e.g. view-only). Probe each
  // device independently so one missing device doesn't block the other.
  let audioStream = null;
  let videoStream = null;
  let audioErr = null;
  let videoErr = null;

  // The browser may never answer (permission prompt hidden or ignored, in-app
  // browser, camera held by another app), so don't keep Join locked forever.
  status.textContent = 'Vui lòng cho phép truy cập camera và micro…';

  // Links opened from chat/other apps often land in an embedded webview (iOS
  // WKWebView, Zalo, Messenger...) that has no camera/mic API: the tile stays
  // black. Say so up front instead of waiting.
  const ua = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/.test(ua);
  const inApp = /Zalo|FBAN|FBAV|Messenger|Instagram|Line\/|; wv\)/i.test(ua)
    || (isIOS && !/Safari\//.test(ua));
  if (!navigator.mediaDevices?.getUserMedia || inApp) {
    status.textContent = 'Trình duyệt trong ứng dụng này không dùng được camera/micro. Bấm ⋯ (hoặc biểu tượng chia sẻ) '
      + 'rồi chọn "Mở bằng Safari/Chrome", hoặc sao chép liên kết và dán vào Safari/Chrome.';
    if (!navigator.mediaDevices?.getUserMedia) {
      state.hasCam = false;
      state.hasMic = false;
      state.wantCam = false;
      state.wantMic = false;
      $('#previewTile').classList.add('no-video');
      joinBtn.disabled = false;
      return;
    }
  }

  const slowTimer = setTimeout(() => {
    if (joinStarted) return;
    status.textContent = 'Camera/micro không phản hồi. Bấm biểu tượng cạnh thanh địa chỉ để cho phép truy cập, '
      + 'đóng các ứng dụng khác đang dùng camera, hoặc mở liên kết này bằng Chrome/Safari. Tải lại để thử lại, hoặc tham gia không cần camera/micro.';
    joinBtn.disabled = false;
  }, 8000);

  // Keep each device as soon as it answers, in case the other one never does.
  const keep = (stream, wanted) => {
    if (joinStarted) {
      for (const t of stream.getTracks()) t.stop();
      return false;
    }
    if (!preview.stream) preview.stream = new MediaStream();
    for (const t of stream.getTracks()) {
      t.enabled = wanted();
      preview.stream.addTrack(t);
    }
    video.srcObject = preview.stream;
    return true;
  };

  try {
    audioStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    state.hasMic = keep(audioStream, () => state.wantMic);
  } catch (err) { audioErr = err; }

  try {
    videoStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    state.hasCam = keep(videoStream, () => state.wantCam);
  } catch (err) { videoErr = err; }

  clearTimeout(slowTimer);
  if (joinStarted) return;

  // No camera -> force wantCam false and disable the button.
  if (!state.hasCam) {
    state.wantCam = false;
    const camBtn = $('#previewCamBtn');
    camBtn.disabled = true;
    camBtn.title = 'Không phát hiện camera';
    camBtn.querySelector('.label').textContent = 'Không có camera';
  }
  // No mic -> force wantMic false, disable the button, blank the meter.
  if (!state.hasMic) {
    state.wantMic = false;
    const micBtn = $('#previewMicBtn');
    micBtn.disabled = true;
    micBtn.title = 'Không phát hiện micro';
    micBtn.querySelector('.label').textContent = 'Không có mic';
    setButtonIcon(micBtn, 'mic', false);
  }

  tile.classList.toggle('has-video', state.wantCam && state.hasCam);
  tile.classList.toggle('no-video', !(state.wantCam && state.hasCam));

  // Compose a status line that tells the user what's available and what isn't.
  const parts = [];
  if (state.hasCam) parts.push('camera sẵn sàng');
  else parts.push(videoErr?.name === 'NotAllowedError' ? 'camera bị chặn' : 'không có camera');
  if (state.hasMic) parts.push('micro sẵn sàng — hãy nói để thử');
  else parts.push(audioErr?.name === 'NotAllowedError' ? 'micro bị chặn' : 'không có micro');
  status.textContent = 'Thiết bị: ' + parts.join(', ') + '.';

  joinBtn.disabled = false;
  notifyParent('devices', {
    hasCam: state.hasCam, hasMic: state.hasMic,
    camError: videoErr?.name || null, micError: audioErr?.name || null,
  });
  if (state.hasMic) startPreviewMeter();

  await populateOutputDevices();
}

async function populateOutputDevices() {
  const select = $('#outputSelect');
  // Not all browsers expose output enumeration or setSinkId (e.g. Firefox, iOS).
  const supported = typeof HTMLMediaElement !== 'undefined'
    && 'setSinkId' in HTMLMediaElement.prototype
    && navigator.mediaDevices?.enumerateDevices;
  if (!supported) {
    select.innerHTML = '<option value="">Mặc định hệ thống (không hỗ trợ chọn loa)</option>';
    select.disabled = true;
    return;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    if (outputs.length === 0) {
      select.innerHTML = '<option value="">Mặc định hệ thống</option>';
      return;
    }
    select.innerHTML = '';
    for (const d of outputs) {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Loa ${select.length + 1}`;
      select.appendChild(opt);
    }
    // Restore previous selection if still available.
    if (state.outputDeviceId && outputs.some((d) => d.deviceId === state.outputDeviceId)) {
      select.value = state.outputDeviceId;
    } else {
      state.outputDeviceId = select.value;
    }
  } catch {
    select.innerHTML = '<option value="">Mặc định hệ thống</option>';
    select.disabled = true;
  }
}

async function setOutputDevice(deviceId) {
  state.outputDeviceId = deviceId || '';
  for (const sel of [$('#outputSelect'), devUI.out]) {
    if ([...sel.options].some((o) => o.value === state.outputDeviceId)) sel.value = state.outputDeviceId;
  }
  // Apply to every <video> already in the DOM (self tile + remote tiles).
  for (const v of document.querySelectorAll('video')) {
    if (typeof v.setSinkId === 'function') {
      try { await v.setSinkId(state.outputDeviceId); } catch (err) { console.warn('setSinkId failed', err); }
    }
  }
}

function setPreviewMic(on) {
  state.wantMic = !!on;
  if (preview.stream) {
    for (const t of preview.stream.getAudioTracks()) t.enabled = state.wantMic;
  }
  const btn = $('#previewMicBtn');
  btn.querySelector('.label').textContent = state.wantMic ? 'Mic bật' : 'Mic tắt';
  btn.setAttribute('aria-pressed', String(!state.wantMic));
  btn.title = state.wantMic ? 'Tắt micro' : 'Bật micro';
  setButtonIcon(btn, 'mic', state.wantMic);
}

function setPreviewCam(on) {
  state.wantCam = !!on;
  if (preview.stream) {
    for (const t of preview.stream.getVideoTracks()) t.enabled = state.wantCam;
  }
  const btn = $('#previewCamBtn');
  btn.querySelector('.label').textContent = state.wantCam ? 'Bật camera' : 'Tắt camera';
  btn.setAttribute('aria-pressed', String(!state.wantCam));
  btn.title = state.wantCam ? 'Tắt camera' : 'Bật camera';
  setButtonIcon(btn, 'cam', state.wantCam);
  const tile = $('#previewTile');
  tile.classList.toggle('has-video', state.wantCam);
  tile.classList.toggle('no-video', !state.wantCam);
}

function startPreviewMeter() {
  if (!preview.stream) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  preview.audioCtx = new AC();
  const source = preview.audioCtx.createMediaStreamSource(preview.stream);
  const analyser = preview.audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.fftSize);
  const bar = $('#micLevel');

  const tick = () => {
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i] - 128);
      if (v > peak) peak = v;
    }
    const pct = state.wantMic ? Math.min(100, (peak / 128) * 180) : 0;
    bar.style.width = pct.toFixed(0) + '%';
    preview.rafId = requestAnimationFrame(tick);
  };
  tick();
}

async function testSpeakers() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  const ctx = new AC();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = 440;
  osc.type = 'sine';
  const now = ctx.currentTime;
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(0.2, now + 0.05);
  gain.gain.setValueAtTime(0.2, now + 0.55);
  gain.gain.linearRampToValueAtTime(0, now + 0.6);

  // Route through an <audio> element so setSinkId can target the chosen output.
  const dest = ctx.createMediaStreamDestination();
  osc.connect(gain).connect(dest);
  const audio = new Audio();
  audio.srcObject = dest.stream;
  if (state.outputDeviceId && typeof audio.setSinkId === 'function') {
    try { await audio.setSinkId(state.outputDeviceId); } catch (err) { console.warn('setSinkId failed', err); }
  }
  await audio.play().catch(() => {});

  osc.start(now);
  osc.stop(now + 0.65);
  osc.onended = () => { audio.pause(); ctx.close().catch(() => {}); };

  const btn = $('#speakerTestBtn');
  const label = btn.querySelector('.label');
  const prev = label.textContent;
  label.textContent = 'Đang phát…';
  btn.classList.add('show-tip');
  btn.disabled = true;
  setTimeout(() => { label.textContent = prev; btn.classList.remove('show-tip'); btn.disabled = false; }, 700);
}

function stopPreviewMeter() {
  if (preview.rafId) cancelAnimationFrame(preview.rafId);
  preview.rafId = null;
  if (preview.audioCtx) {
    preview.audioCtx.close().catch(() => {});
    preview.audioCtx = null;
  }
  const bar = $('#micLevel');
  if (bar) bar.style.width = '0%';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ---- Recording -------------------------------------------------------------
// Records a mix of everyone's audio (you + remote peers) in the browser and
// downloads it when stopped. Nothing is uploaded to the server.
const recorder = {
  ctx: null,
  dest: null,
  mr: null,
  chunks: [],
  sources: new Map(), // track.id -> MediaStreamAudioSourceNode
  startedAt: 0,
  timer: null,

  get active() { return !!this.mr && this.mr.state !== 'inactive'; },

  addTrack(track) {
    if (!this.ctx || this.sources.has(track.id)) return;
    try {
      const src = this.ctx.createMediaStreamSource(new MediaStream([track]));
      src.connect(this.dest);
      this.sources.set(track.id, src);
      track.addEventListener('ended', () => {
        try { src.disconnect(); } catch {}
        this.sources.delete(track.id);
      });
    } catch (err) { console.warn('record addTrack failed', err); }
  },

  start() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || typeof MediaRecorder === 'undefined') {
      showToast('Trình duyệt này không hỗ trợ ghi hình.', 3000);
      return false;
    }
    this.ctx = new AC();
    this.dest = this.ctx.createMediaStreamDestination();

    for (const t of state.localStream?.getAudioTracks() || []) this.addTrack(t);
    for (const video of document.querySelectorAll('#grid .tile:not(#t-me) video')) {
      for (const t of video.srcObject?.getAudioTracks() || []) this.addTrack(t);
    }

    // Video: composite every tile in the grid onto a canvas and record that.
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1280;
    this.canvas.height = 720;
    this.g = this.canvas.getContext('2d');
    this.draw();
    // setInterval (not rAF) so drawing continues when the tab is in the background.
    this.drawTimer = setInterval(() => this.draw(), 1000 / 25);
    const out = new MediaStream([
      ...this.canvas.captureStream(25).getVideoTracks(),
      ...this.dest.stream.getAudioTracks(),
    ]);

    const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
      .find((m) => MediaRecorder.isTypeSupported(m));
    this.chunks = [];
    this.mr = new MediaRecorder(out, mime ? { mimeType: mime, videoBitsPerSecond: 2_500_000 } : undefined);
    this.mr.ondataavailable = (e) => { if (e.data.size) this.chunks.push(e.data); };
    this.mr.onstop = () => this.save();
    this.mr.start(1000);
    this.startedAt = Date.now();
    return true;
  },

  stop() {
    if (this.active) this.mr.stop(); // onstop -> save()
  },

  draw() {
    const { g, canvas } = this;
    const W = canvas.width, H = canvas.height;
    g.fillStyle = '#0f1115';
    g.fillRect(0, 0, W, H);
    const tiles = [...document.querySelectorAll('#grid .tile')];
    const n = tiles.length;
    if (!n) return;
    const cols = Math.ceil(Math.sqrt(n * (W / H)));
    const rows = Math.ceil(n / cols);
    const gap = 8;
    const cw = (W - gap * (cols + 1)) / cols;
    const ch = (H - gap * (rows + 1)) / rows;
    tiles.forEach((tile, i) => {
      const r = Math.floor(i / cols), c = i % cols;
      // Center a possibly short last row.
      const inRow = r === rows - 1 ? n - r * cols : cols;
      const x0 = gap + (cols - inRow) * (cw + gap) / 2 + c * (cw + gap);
      const y0 = gap + r * (ch + gap);
      g.fillStyle = '#1b1f27';
      g.fillRect(x0, y0, cw, ch);
      const video = tile.querySelector('video');
      const name = tile.querySelector('.name')?.textContent || '';
      if (tile.classList.contains('has-video') && video && video.videoWidth) {
        // Letterbox: fit video inside the cell.
        const s = Math.min(cw / video.videoWidth, ch / video.videoHeight);
        const w = video.videoWidth * s, h = video.videoHeight * s;
        g.drawImage(video, x0 + (cw - w) / 2, y0 + (ch - h) / 2, w, h);
      } else {
        g.fillStyle = '#3a4150';
        g.beginPath();
        g.arc(x0 + cw / 2, y0 + ch / 2, Math.min(cw, ch) / 5, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#fff';
        g.font = `600 ${Math.min(cw, ch) / 5}px sans-serif`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText((name.trim()[0] || '?').toUpperCase(), x0 + cw / 2, y0 + ch / 2);
      }
      g.font = '16px sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'alphabetic';
      const tw = g.measureText(name).width + 16;
      g.fillStyle = 'rgba(0,0,0,.55)';
      g.fillRect(x0 + 8, y0 + ch - 32, tw, 24);
      g.fillStyle = '#fff';
      g.fillText(name, x0 + 16, y0 + ch - 14);
    });
  },

  save() {
    clearInterval(this.timer);
    clearInterval(this.drawTimer);
    const type = this.mr.mimeType || 'video/webm';
    const ext = type.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(this.chunks, { type });
    this.chunks = [];
    this.sources.clear();
    this.ctx?.close().catch(() => {});
    this.ctx = this.dest = this.mr = this.canvas = this.g = null;

    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `meeting-${state.room || 'recording'}-${stamp}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
};

function toggleRecord() {
  const btn = $('#recBtn');
  const label = btn.querySelector('.label');
  if (recorder.active) {
    recorder.stop();
    clearInterval(recorder.timer);
    label.textContent = 'Ghi hình';
    btn.setAttribute('aria-pressed', 'false');
    btn.title = 'Ghi hình cuộc họp (hình + tiếng)';
    setButtonIcon(btn, 'rec', true);
    showToast('Đã lưu bản ghi.', 2500);
    return;
  }
  if (!recorder.start()) return;
  btn.setAttribute('aria-pressed', 'true');
  btn.title = 'Dừng ghi hình';
  setButtonIcon(btn, 'rec', false);
  const tick = () => {
    const s = Math.floor((Date.now() - recorder.startedAt) / 1000);
    label.textContent = `Dừng ${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  recorder.timer = setInterval(tick, 1000);
  showToast('Bắt đầu ghi hình (hình + tiếng của mọi người trong cuộc họp).', 2500);
}
