// Vercel Function that exports an HTTP server with Socket.IO attached
// (requires Fluid compute). Signaling state lives in module scope, so it is
// per instance — see the Vercel notes in README.

const http = require('http');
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

const server = http.createServer();

// The client connects to /api/socket/socket.io. Drop the function prefix (if
// Vercel passes it through) so Socket.IO sees its default /socket.io path.
// Must be registered before Socket.IO attaches its own listeners.
function stripPrefix(req) {
  req.url = req.url.replace(/^\/api\/socket(?=\/socket\.io)/, '');
}
server.on('request', stripPrefix);
server.on('upgrade', stripPrefix);

const io = new Server(server, {
  cors: { origin: '*' },
  transports: ['websocket'],
});
attach(io);

// Vercel runs the exported server itself, so there is no listen() call.
module.exports = server;
