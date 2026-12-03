const path = require('path');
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

// room -> { host: socketId, peers: Map<socketId, { name }> }
const rooms = new Map();

io.on('connection', (socket) => {
  let joinedRoom = null;
  let displayName = 'Guest';

  socket.on('join', ({ room, name }) => {
    if (!room) return;
    joinedRoom = String(room).trim();
    displayName = (name && String(name).trim()) || 'Guest';

    socket.join(joinedRoom);
    if (!rooms.has(joinedRoom)) {
      rooms.set(joinedRoom, { host: socket.id, peers: new Map() });
    }
    const roomInfo = rooms.get(joinedRoom);
    const peers = roomInfo.peers;

    // Tell the newcomer about existing peers and whether they are the host
    const existing = [...peers.entries()].map(([id, info]) => ({ id, name: info.name }));
    socket.emit('peers', { peers: existing, isHost: roomInfo.host === socket.id });

    peers.set(socket.id, { name: displayName });

    // Notify others
    socket.to(joinedRoom).emit('peer-joined', { id: socket.id, name: displayName });
  });

  // Relay signaling messages to a specific peer
  socket.on('signal', ({ to, data }) => {
    if (!to) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('disconnect', () => {
    if (!joinedRoom) return;
    const roomInfo = rooms.get(joinedRoom);
    if (!roomInfo) return;

    if (roomInfo.host === socket.id) {
      // Host left: close the room for everyone.
      io.to(joinedRoom).emit('room-closed');
      for (const id of roomInfo.peers.keys()) {
        const s = io.sockets.sockets.get(id);
        if (s) s.leave(joinedRoom);
      }
      rooms.delete(joinedRoom);
    } else {
      roomInfo.peers.delete(socket.id);
      socket.to(joinedRoom).emit('peer-left', { id: socket.id });
      if (roomInfo.peers.size === 0) rooms.delete(joinedRoom);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Meeting server listening on http://localhost:${PORT}`);
});
