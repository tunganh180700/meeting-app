// WebRTC mesh audio+video client using the "perfect negotiation" pattern.

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

const socket = io();
const state = {
  localStream: null,
  muted: false,
  camOff: false,
  room: null,
  isHost: false,
  peers: new Map(), // id -> { pc, name, polite, makingOffer, ignoreOffer }
  // Pre-join preferences (set from the preview panel).
  wantMic: true,
  wantCam: false,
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
    lobbyTitle.textContent = 'Join meeting';
    lobbySubtitle.textContent = `You've been invited to room ${room}.`;
    joinBtn.textContent = 'Join';
  } else {
    lobbyTitle.textContent = 'Start a meeting';
    lobbySubtitle.textContent = 'A shareable link will be created for you.';
    joinBtn.textContent = 'Create & join';
  }
}
renderLobby();
window.addEventListener('hashchange', renderLobby);

joinBtn.addEventListener('click', join);
$('#leaveBtn').addEventListener('click', leave);
$('#muteBtn').addEventListener('click', toggleMute);
$('#camBtn').addEventListener('click', toggleCam);
$('#copyBtn').addEventListener('click', copyLink);
$('#previewMicBtn').addEventListener('click', () => setPreviewMic(!state.wantMic));
$('#previewCamBtn').addEventListener('click', () => setPreviewCam(!state.wantCam));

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
setButtonIcon($('#previewMicBtn'), 'mic', true);
setButtonIcon($('#previewCamBtn'), 'cam', false);

startPreview();

function newRoomId() {
  // Short, URL-safe room id.
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

async function join() {
  const name = $('#name').value.trim() || 'Guest';
  let room = currentRoomFromHash();
  if (!room) {
    room = newRoomId();
    history.replaceState(null, '', `#${room}`);
  }
  state.room = room;

  try {
    state.localStream = preview.stream
      || await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      });
  } catch (err) {
    return alert('Could not access camera/microphone: ' + err.message);
  }
  // The preview panel now hands its stream off to the call.
  preview.stream = null;
  stopPreviewMeter();

  // Carry the user's pre-join choices into the meeting.
  state.muted = !state.wantMic;
  state.camOff = !state.wantCam;
  for (const t of state.localStream.getAudioTracks()) t.enabled = state.wantMic;
  for (const t of state.localStream.getVideoTracks()) t.enabled = state.wantCam;

  const micBtn = $('#muteBtn');
  micBtn.querySelector('.label').textContent = state.muted ? 'Unmute' : 'Mute';
  micBtn.setAttribute('aria-pressed', String(state.muted));
  micBtn.title = state.muted ? 'Microphone is muted' : 'Mute microphone';
  setButtonIcon(micBtn, 'mic', !state.muted);

  const camBtn = $('#camBtn');
  camBtn.querySelector('.label').textContent = state.camOff ? 'Camera on' : 'Camera off';
  camBtn.setAttribute('aria-pressed', String(state.camOff));
  camBtn.title = state.camOff ? 'Camera is off' : 'Turn camera off';
  setButtonIcon(camBtn, 'cam', !state.camOff);

  lobby.classList.add('hidden');
  call.classList.remove('hidden');

  const shareUrl = `${location.origin}${location.pathname}#${room}`;
  $('#shareLink').value = shareUrl;

  addTile('me', `${name} (you)`, state.localStream, /* muted */ true);
  const meTile = document.getElementById('t-me');
  if (meTile) {
    meTile.classList.toggle('has-video', !state.camOff);
    meTile.classList.toggle('no-video', state.camOff);
  }

  socket.emit('join', { room, name });
}

function leave() {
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
  history.replaceState(null, '', location.pathname + location.search);
  location.reload();
}

function copyLink() {
  const input = $('#shareLink');
  input.select();
  navigator.clipboard?.writeText(input.value).catch(() => document.execCommand('copy'));
  const btn = $('#copyBtn');
  const prev = btn.textContent;
  btn.textContent = 'Copied!';
  setTimeout(() => (btn.textContent = prev), 1200);
}

socket.on('peers', ({ peers, isHost }) => {
  state.isHost = !!isHost;
  // Newcomer initiates to existing peers (impolite side).
  for (const p of peers) createPeer(p.id, p.name, false);
});

socket.on('room-closed', () => {
  showToast('The host ended the meeting.');
  setTimeout(leave, 2000);
});

function showToast(message) {
  const toast = $('#toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.remove('hidden');
  // Force reflow so the transition runs after display changes.
  void toast.offsetWidth;
  toast.classList.add('show');
}

socket.on('peer-joined', ({ id, name }) => {
  // The newcomer will initiate to us; we are polite.
  createPeer(id, name, true);
});

socket.on('peer-left', ({ id }) => {
  const peer = state.peers.get(id);
  if (peer) peer.pc.close();
  state.peers.delete(id);
  removeTile(id);
});

socket.on('signal', async ({ from, data }) => {
  const peer = state.peers.get(from);
  if (!peer) return;
  const { pc } = peer;

  try {
    if (data.description) {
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
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const peer = { pc, name, polite, makingOffer: false, ignoreOffer: false };
  state.peers.set(id, peer);

  for (const track of state.localStream.getTracks()) {
    pc.addTrack(track, state.localStream);
  }

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { to: id, data: { candidate: e.candidate } });
  };

  pc.onnegotiationneeded = async () => {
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
    // Toggle no-video class based on whether video tracks are live.
    const tile = document.getElementById(`t-${id}`);
    const update = () => {
      const hasLiveVideo = stream.getVideoTracks().some((t) => !t.muted && t.enabled && t.readyState === 'live');
      tile.classList.toggle('has-video', hasLiveVideo);
      tile.classList.toggle('no-video', !hasLiveVideo);
    };
    update();
    for (const t of stream.getVideoTracks()) {
      t.onmute = update;
      t.onunmute = update;
      t.onended = update;
    }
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
    `;
    grid.appendChild(tile);
  }
  const video = tile.querySelector('video');
  video.srcObject = stream;
  const hasVideo = stream.getVideoTracks().some((t) => t.enabled && t.readyState === 'live');
  tile.classList.toggle('has-video', hasVideo);
  tile.classList.toggle('no-video', !hasVideo);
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
  btn.querySelector('.label').textContent = state.muted ? 'Unmute' : 'Mute';
  btn.setAttribute('aria-pressed', String(state.muted));
  btn.title = state.muted ? 'Microphone is muted' : 'Mute microphone';
  setButtonIcon(btn, 'mic', !state.muted);
}

function toggleCam() {
  if (!state.localStream) return;
  state.camOff = !state.camOff;
  for (const t of state.localStream.getVideoTracks()) t.enabled = !state.camOff;
  const btn = $('#camBtn');
  btn.querySelector('.label').textContent = state.camOff ? 'Camera on' : 'Camera off';
  btn.setAttribute('aria-pressed', String(state.camOff));
  btn.title = state.camOff ? 'Camera is off' : 'Turn camera off';
  setButtonIcon(btn, 'cam', !state.camOff);
  const tile = document.getElementById('t-me');
  if (tile) {
    tile.classList.toggle('has-video', !state.camOff);
    tile.classList.toggle('no-video', state.camOff);
  }
}

async function startPreview() {
  const status = $('#previewStatus');
  const video = $('#previewVideo');
  const tile = $('#previewTile');
  try {
    preview.stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (err) {
    status.textContent = 'Could not access camera/microphone: ' + err.message;
    joinBtn.disabled = false;
    return;
  }
  video.srcObject = preview.stream;

  // Apply the current preferences (mic on, cam off by default).
  for (const t of preview.stream.getAudioTracks()) t.enabled = state.wantMic;
  for (const t of preview.stream.getVideoTracks()) t.enabled = state.wantCam;
  tile.classList.toggle('has-video', state.wantCam);
  tile.classList.toggle('no-video', !state.wantCam);

  status.textContent = 'Camera and microphone are ready. Speak to test your mic.';
  joinBtn.disabled = false;

  startPreviewMeter();
}

function setPreviewMic(on) {
  state.wantMic = !!on;
  if (preview.stream) {
    for (const t of preview.stream.getAudioTracks()) t.enabled = state.wantMic;
  }
  const btn = $('#previewMicBtn');
  btn.querySelector('.label').textContent = state.wantMic ? 'Mic on' : 'Mic off';
  btn.setAttribute('aria-pressed', String(!state.wantMic));
  btn.title = state.wantMic ? 'Mute microphone' : 'Unmute microphone';
  setButtonIcon(btn, 'mic', state.wantMic);
}

function setPreviewCam(on) {
  state.wantCam = !!on;
  if (preview.stream) {
    for (const t of preview.stream.getVideoTracks()) t.enabled = state.wantCam;
  }
  const btn = $('#previewCamBtn');
  btn.querySelector('.label').textContent = state.wantCam ? 'Camera on' : 'Camera off';
  btn.setAttribute('aria-pressed', String(!state.wantCam));
  btn.title = state.wantCam ? 'Turn camera off' : 'Turn camera on';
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
