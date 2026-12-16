// Vercel Function that exports an HTTP server with Socket.IO attached
// (requires Fluid compute). Signaling state lives in module scope, so it is
// per instance — see the Vercel notes in README.

const http = require('http');
const { Server } = require('socket.io');

// room -> { host: clientId, peers: Map<socketId, { name, clientId }> }
const HOST_GRACE_MS = 30_000;
const rooms = new Map();

function attach(io) {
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

      const existing = [...peers.entries()].map(([id, info]) => ({ id, name: info.name }));
      socket.emit('peers', { peers: existing, isHost: roomInfo.host === who });

      peers.set(socket.id, { name: displayName, clientId: who });
      socket.to(joinedRoom).emit('peer-joined', { id: socket.id, name: displayName });
    });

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
