const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  path: '/api/socket/socket.io',
  // Allow the Vercel-hosted frontend to connect to this server.
  cors: { origin: process.env.CORS_ORIGIN || '*' },
});

app.use(express.static(path.join(__dirname, 'public')));

// TURN relay settings, written by setup-turn.sh. Without it only STUN is used.
let turn = null;
try {
  turn = JSON.parse(fs.readFileSync(path.join(__dirname, 'turn.json'), 'utf8'));
} catch (err) {
  if (err.code !== 'ENOENT') console.error('Invalid turn.json:', err.message);
}

app.get('/api/ice', (req, res) => {
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (turn) {
    // Temporary credentials (coturn use-auth-secret), valid for 12 hours.
    const username = String(Math.floor(Date.now() / 1000) + 12 * 3600);
    const credential = crypto.createHmac('sha1', turn.secret).update(username).digest('base64');
    const urls = [`turn:${turn.host}?transport=udp`, `turn:${turn.host}?transport=tcp`];
    iceServers.push({ urls, username, credential });
  }
  res.set('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*');
  res.set('Cache-Control', 'no-store');
  res.json({ iceServers });
});

// room -> { host: clientId, peers: Map<socketId, { name, clientId }> }
const HOST_GRACE_MS = 30_000;
const rooms = new Map();

io.on('connection', (socket) => {
  let joinedRoom = null;
  let displayName = 'Guest';

  socket.on('join', ({ room, name, clientId }) => {
    if (!room) return;
    joinedRoom = String(room).trim();
    displayName = (name && String(name).trim()) || 'Guest';

    const who = clientId || socket.id;

    socket.join(joinedRoom);
    if (!rooms.has(joinedRoom)) {
      rooms.set(joinedRoom, { host: who, peers: new Map() });
    }
    const roomInfo = rooms.get(joinedRoom);
    const peers = roomInfo.peers;

    // Same person reconnecting before the old socket timed out: drop the ghost.
    for (const [id, info] of peers) {
      if (info.clientId === who && id !== socket.id) {
        peers.delete(id);
        socket.to(joinedRoom).emit('peer-left', { id });
      }
    }
    // Host is back within the grace period: keep the meeting open.
    if (roomInfo.host === who) {
      clearTimeout(roomInfo.closeTimer);
      roomInfo.closeTimer = null;
    }

    // Tell the newcomer about existing peers and whether they are the host
    const existing = [...peers.entries()].map(([id, info]) => ({ id, name: info.name }));
    socket.emit('peers', { peers: existing, isHost: roomInfo.host === who });

    peers.set(socket.id, { name: displayName, clientId: who });

    // Notify others
    socket.to(joinedRoom).emit('peer-joined', { id: socket.id, name: displayName });
  });

  // Relay signaling messages to a specific peer
  socket.on('signal', ({ to, data }) => {
    if (!to) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('disconnect', (reason) => {
    const roomInfo = rooms.get(joinedRoom);
    const me = roomInfo?.peers.get(socket.id);
    if (!me) return;
    roomInfo.peers.delete(socket.id);
    socket.to(joinedRoom).emit('peer-left', { id: socket.id });

    if (roomInfo.host !== me.clientId) {
      // Keep an empty room while we're still waiting for the host.
      if (roomInfo.peers.size === 0 && !roomInfo.closeTimer) rooms.delete(joinedRoom);
      return;
    }

    const room = joinedRoom;
    const close = () => {
      io.to(room).emit('room-closed');
      io.in(room).socketsLeave(room);
      rooms.delete(room);
    };
    // "Leave" button: end now. Lost connection: give the host time to come back.
    if (reason === 'client namespace disconnect') close();
    else roomInfo.closeTimer = setTimeout(close, HOST_GRACE_MS);
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Meeting server listening on http://localhost:${PORT}`);
});
