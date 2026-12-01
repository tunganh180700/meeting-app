// Vercel serverless entrypoint that attaches Socket.IO to the underlying
// Node server on first invocation. Signaling state lives in module scope,
// which Vercel keeps warm per instance — see README "Vercel caveats".

const { Server } = require('socket.io');

// room -> { host: socketId, peers: Map<socketId, { name }> }
const rooms = new Map();

function attach(io) {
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

      const existing = [...peers.entries()].map(([id, info]) => ({ id, name: info.name }));
      socket.emit('peers', { peers: existing, isHost: roomInfo.host === socket.id });

      peers.set(socket.id, { name: displayName });
      socket.to(joinedRoom).emit('peer-joined', { id: socket.id, name: displayName });
    });

    socket.on('signal', ({ to, data }) => {
      if (!to) return;
      io.to(to).emit('signal', { from: socket.id, data });
    });

    socket.on('disconnect', () => {
      if (!joinedRoom) return;
      const roomInfo = rooms.get(joinedRoom);
      if (!roomInfo) return;

      if (roomInfo.host === socket.id) {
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
}

module.exports = (req, res) => {
  if (res.socket.server.io) {
    res.end();
    return;
  }
  const io = new Server(res.socket.server, {
    path: '/api/socket',
    addTrailingSlash: false,
    cors: { origin: '*' },
    transports: ['websocket'],
  });
  res.socket.server.io = io;
  attach(io);
  res.end();
};

module.exports.config = { api: { bodyParser: false } };
