// WebRTC mesh audio+video client using the "perfect negotiation" pattern.

const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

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
    micBtn.querySelector('.label').textContent = 'No mic';
    micBtn.title = 'No microphone detected';
    setButtonIcon(micBtn, 'mic', false);
  } else {
    micBtn.querySelector('.label').textContent = state.muted ? 'Unmute' : 'Mute';
    micBtn.setAttribute('aria-pressed', String(state.muted));
    micBtn.title = state.muted ? 'Microphone is muted' : 'Mute microphone';
    setButtonIcon(micBtn, 'mic', !state.muted);
  }

  const camBtn = $('#camBtn');
  if (!state.hasCam) {
    camBtn.disabled = true;
    camBtn.querySelector('.label').textContent = 'No camera';
    camBtn.title = 'No camera detected';
    setButtonIcon(camBtn, 'cam', false);
  } else {
    camBtn.querySelector('.label').textContent = state.camOff ? 'Camera on' : 'Camera off';
    camBtn.setAttribute('aria-pressed', String(state.camOff));
    camBtn.title = state.camOff ? 'Camera is off' : 'Turn camera off';
    setButtonIcon(camBtn, 'cam', !state.camOff);
  }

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
  showToast(`${name || 'Someone'} joined the meeting.`, 2500);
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

  // Clean up the tile when the peer connection actually drops — Vercel may
  // terminate the signaling socket long before the peer leaves, so we can't
  // rely only on the server's "peer-left" event.
  // Track how long we've been in a transient "disconnected" state; drop the
  // peer only if it doesn't recover within ~6 s, or immediately on failed/closed.
  let disconnectTimer = null;
  const dropPeer = () => {
    if (state.peers.get(id) !== peer) return;
    try { pc.close(); } catch {}
    state.peers.delete(id);
    removeTile(id);
    showToast(`${name || 'A participant'} disconnected.`, 2500);
  };
  const handleStateChange = () => {
    const s = pc.connectionState;
    const ice = pc.iceConnectionState;
    if (s === 'failed' || s === 'closed' || ice === 'failed' || ice === 'closed') {
      clearTimeout(disconnectTimer);
      dropPeer();
    } else if (s === 'disconnected' || ice === 'disconnected') {
      clearTimeout(disconnectTimer);
      disconnectTimer = setTimeout(dropPeer, 6000);
    } else if (s === 'connected' || ice === 'connected' || ice === 'completed') {
      clearTimeout(disconnectTimer);
    }
  };
  pc.onconnectionstatechange = handleStateChange;
  pc.oniceconnectionstatechange = handleStateChange;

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
  if (state.outputDeviceId && typeof video.setSinkId === 'function') {
    video.setSinkId(state.outputDeviceId).catch((err) => console.warn('setSinkId failed', err));
  }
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

  // Users with no mic/camera can still join (e.g. view-only). Probe each
  // device independently so one missing device doesn't block the other.
  let audioStream = null;
  let videoStream = null;
  let audioErr = null;
  let videoErr = null;

  try {
    audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) { audioErr = err; }

  try {
    videoStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
    });
  } catch (err) { videoErr = err; }

  state.hasMic = !!audioStream;
  state.hasCam = !!videoStream;

  // Merge whatever tracks we got into a single preview stream.
  const tracks = [];
  if (audioStream) tracks.push(...audioStream.getAudioTracks());
  if (videoStream) tracks.push(...videoStream.getVideoTracks());
  preview.stream = tracks.length ? new MediaStream(tracks) : null;

  // No camera -> force wantCam false and disable the button.
  if (!state.hasCam) {
    state.wantCam = false;
    const camBtn = $('#previewCamBtn');
    camBtn.disabled = true;
    camBtn.title = 'No camera detected';
    camBtn.querySelector('.label').textContent = 'No camera';
  }
  // No mic -> force wantMic false, disable the button, blank the meter.
  if (!state.hasMic) {
    state.wantMic = false;
    const micBtn = $('#previewMicBtn');
    micBtn.disabled = true;
    micBtn.title = 'No microphone detected';
    micBtn.querySelector('.label').textContent = 'No mic';
    setButtonIcon(micBtn, 'mic', false);
  }

  if (preview.stream) video.srcObject = preview.stream;
  if (preview.stream) {
    for (const t of preview.stream.getAudioTracks()) t.enabled = state.wantMic;
    for (const t of preview.stream.getVideoTracks()) t.enabled = state.wantCam;
  }
  tile.classList.toggle('has-video', state.wantCam && state.hasCam);
  tile.classList.toggle('no-video', !(state.wantCam && state.hasCam));

  // Compose a status line that tells the user what's available and what isn't.
  const parts = [];
  if (state.hasCam) parts.push('camera ready');
  else parts.push(videoErr?.name === 'NotAllowedError' ? 'camera blocked' : 'no camera');
  if (state.hasMic) parts.push('microphone ready — speak to test');
  else parts.push(audioErr?.name === 'NotAllowedError' ? 'microphone blocked' : 'no microphone');
  status.textContent = 'Devices: ' + parts.join(', ') + '.';

  joinBtn.disabled = false;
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
    select.innerHTML = '<option value="">System default (output selection not supported)</option>';
    select.disabled = true;
    return;
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    if (outputs.length === 0) {
      select.innerHTML = '<option value="">System default</option>';
      return;
    }
    select.innerHTML = '';
    for (const d of outputs) {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `Output ${select.length + 1}`;
      select.appendChild(opt);
    }
    // Restore previous selection if still available.
    if (state.outputDeviceId && outputs.some((d) => d.deviceId === state.outputDeviceId)) {
      select.value = state.outputDeviceId;
    } else {
      state.outputDeviceId = select.value;
    }
  } catch {
    select.innerHTML = '<option value="">System default</option>';
    select.disabled = true;
  }
}

async function setOutputDevice(deviceId) {
  state.outputDeviceId = deviceId || '';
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
  const prev = btn.textContent;
  btn.textContent = 'Playing…';
  btn.disabled = true;
  setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 700);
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
