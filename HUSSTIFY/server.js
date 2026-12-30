const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.disable('x-powered-by');

const server = http.createServer(app);

// Security configuration
const PORT = Number(process.env.PORT) || 3000;
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || `http://localhost:${PORT},http://127.0.0.1:${PORT}`)
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);

const ROOM_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ROOM_CODE_LENGTH = 8;
const ROOM_CODE_PATTERN = /^[A-Z0-9]{8}$/;

const MAX_ROOMS = 1000;
const MAX_PARTICIPANTS_PER_ROOM = 50;
const MAX_CHAT_HISTORY = 200;
const MAX_NAME_LENGTH = 32;
const MAX_MESSAGE_LENGTH = 500;

function isOriginAllowed(origin) {
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

const io = new Server(server, {
  maxHttpBufferSize: 64000, // 64 KB cap (large enough for WebRTC SDP, tight against DoS)
  cors: {
    origin(origin, callback) {
      // Allow same-origin non-browser requests with no Origin header only via HTTP;
      // browser WebSocket handshakes are strictly checked in allowRequest below.
      if (!origin || isOriginAllowed(origin)) {
        callback(null, true);
      } else {
        callback(new Error('Origin not allowed'));
      }
    },
    methods: ['GET', 'POST']
  },
  allowRequest(req, callback) {
    const origin = req.headers.origin;
    if (!origin || !isOriginAllowed(origin)) {
      // Enforce same-origin match when ALLOWED_ORIGINS doesn't explicitly list it.
      // Proxies may forward the public host via x-forwarded-host instead of Host.
      const hosts = new Set();
      if (req.headers.host) hosts.add(String(req.headers.host).trim());
      const forwardedHost = req.headers['x-forwarded-host'];
      if (forwardedHost) {
        String(forwardedHost).split(',').forEach((value) => {
          const trimmed = value.trim();
          if (trimmed) hosts.add(trimmed);
        });
      }

      if (origin && hosts.size) {
        try {
          const originUrl = new URL(origin);
          if (hosts.has(originUrl.host) && (originUrl.protocol === 'https:' || originUrl.protocol === 'http:')) {
            callback(null, true);
            return;
          }
        } catch {
          // Invalid Origin header
        }
      }
      if (!origin) {
        // Reject missing Origin to prevent CSWSH from non-standard clients
        callback('Origin header required', false);
        return;
      }
      callback('Origin not allowed', false);
      return;
    }
    callback(null, true);
  }
});

// HTTP security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self), display-capture=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self';"
  );
  next();
});

// In-memory room storage
const rooms = new Map(); // roomCode -> { code, participants, adminId, chatMessages }

// Lightweight per-socket sliding-window rate limiter
const rateBuckets = new Map(); // socketId -> Map<action, number[]>

function isRateLimited(socketId, action, maxRequests, windowMs) {
  let socketBuckets = rateBuckets.get(socketId);
  if (!socketBuckets) {
    socketBuckets = new Map();
    rateBuckets.set(socketId, socketBuckets);
  }

  const now = Date.now();
  const timestamps = (socketBuckets.get(action) || []).filter((ts) => now - ts < windowMs);
  if (timestamps.length >= maxRequests) {
    socketBuckets.set(action, timestamps);
    return true;
  }

  timestamps.push(now);
  socketBuckets.set(action, timestamps);
  return false;
}

// Generate cryptographically secure 8-character uppercase alphanumeric room code
function generateRoomCode() {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
  }
  return code;
}

function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLength);
}

function normalizeRoomCode(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/-/g, '');
}

function removeParticipantFromRoom(socket) {
  const roomCode = socket.roomCode;
  if (!roomCode) return;

  const room = rooms.get(roomCode);
  socket.leave(roomCode);
  delete socket.roomCode;

  if (!room) return;

  const wasAdmin = room.adminId === socket.id;
  room.participants = room.participants.filter((p) => p.id !== socket.id);

  if (room.participants.length === 0) {
    rooms.delete(roomCode);
    return;
  }

  // Reassign admin cleanly if the previous admin left or disconnected
  if (wasAdmin) {
    room.isStreaming = false;
    const nextAdmin = room.participants[0];
    room.adminId = nextAdmin.id;
    room.participants.forEach((p) => {
      p.isAdmin = p.id === nextAdmin.id;
    });
    io.to(roomCode).emit('audio-playback-stopped');
    io.to(roomCode).emit('admin-transferred', {
      newAdminId: nextAdmin.id,
      newAdminName: nextAdmin.name
    });
  }

  io.to(roomCode).emit('user-left', {
    id: socket.id,
    adminId: room.adminId,
    participants: room.participants
  });
}

// Static assets — expose only index.html and images/, never server source or dotfiles
const INDEX_PATH = path.join(__dirname, 'index.html');

// Read per request (a few dozen KB) so edits or redeploys never need a server restart.
function getIndexTemplate() {
  return fs.readFileSync(INDEX_PATH, 'utf8');
}

function getRequestOrigin(req) {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const forwardedHost = req.headers['x-forwarded-host'];
  const proto = (forwardedProto ? String(forwardedProto).split(',')[0] : req.protocol || 'http').trim();
  const host = (forwardedHost ? String(forwardedHost).split(',')[0] : req.get('host') || '').trim();
  if (!host) return '';
  const origin = `${proto}://${host}`;
  try {
    return new URL(origin).origin;
  } catch {
    return '';
  }
}

function escapeHtmlAttribute(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Serve the app shell with socket-server-url pointed at this server, so a
// self-hosted deployment (or a local/preview run) never talks to a stale backend.
app.get('/', (req, res) => {
  try {
    let html = getIndexTemplate();
    const origin = getRequestOrigin(req);
    if (origin) {
      html = html.replace(
        /<meta\s+name="socket-server-url"\s+content="[^"]*"\s*>/,
        `<meta name="socket-server-url" content="${escapeHtmlAttribute(origin)}">`
      );
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(html);
  } catch (err) {
    console.error('Failed to serve index.html:', err.message);
    res.status(500).type('text').send('Unable to load the Husstify app shell.');
  }
});

app.use('/images', express.static(path.join(__dirname, 'images'), {
  dotfiles: 'ignore',
  index: false,
  fallthrough: false
}));

// Lets the page notice an edited index.html and reload itself while self-hosting.
// Static deployments simply 404 this and the client stops polling.
app.get('/api/app-version', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const stat = fs.statSync(INDEX_PATH);
    res.json({ version: String(Math.round(stat.mtimeMs)) });
  } catch {
    res.status(500).json({ version: '0' });
  }
});

// Routes — return aggregate stats only (do not expose private room codes or socket IDs)
app.get('/api/rooms', (req, res) => {
  let totalParticipants = 0;
  for (const room of rooms.values()) {
    totalParticipants += room.participants.length;
  }
  res.json({
    activeRooms: rooms.size,
    totalParticipants
  });
});

// Socket.io connection handling
io.on('connection', (socket) => {
  console.log(`User connected: ${socket.id}`);

  // Handle room creation - generates unique CSPRNG 8-character code
  socket.on('create-room', () => {
    if (isRateLimited(socket.id, 'create-room', 5, 60000)) {
      socket.emit('error', { message: 'Too many room creation requests. Please wait a moment.' });
      return;
    }

    if (rooms.size >= MAX_ROOMS) {
      socket.emit('error', { message: 'Server room capacity reached. Please try again later.' });
      return;
    }

    // Leave any existing room before creating a new one
    if (socket.roomCode) {
      removeParticipantFromRoom(socket);
    }

    let roomCode;
    let attempts = 0;
    do {
      roomCode = generateRoomCode();
      attempts++;
    } while (rooms.has(roomCode) && attempts < 100);

    if (rooms.has(roomCode)) {
      socket.emit('error', { message: 'Could not allocate a unique room code. Please retry.' });
      return;
    }

    const roomData = {
      code: roomCode,
      participants: [{ id: socket.id, name: 'Admin', isAdmin: true }],
      adminId: socket.id,
      isStreaming: false,
      chatMessages: []
    };

    rooms.set(roomCode, roomData);
    socket.join(roomCode);
    socket.roomCode = roomCode;
    socket.userName = 'Admin';
    socket.emit('room-created', { roomCode, userName: 'Admin', roomData });
  });

  // Handle room joining
  socket.on('join-room', (payload) => {
    if (isRateLimited(socket.id, 'join-room', 10, 60000)) {
      socket.emit('error', { message: 'Too many join attempts. Please wait a moment.' });
      return;
    }

    if (!payload || typeof payload !== 'object') {
      socket.emit('error', { message: 'Invalid join request.' });
      return;
    }

    const roomCode = normalizeRoomCode(payload.roomCode);
    if (!ROOM_CODE_PATTERN.test(roomCode)) {
      socket.emit('error', { message: 'Invalid room code format.' });
      return;
    }

    const room = rooms.get(roomCode);
    if (!room) {
      socket.emit('error', { message: 'Room not found. Create a new room or check the code.' });
      return;
    }

    // Avoid duplicate entries if the socket is already in this room
    if (socket.roomCode === roomCode && room.participants.some((p) => p.id === socket.id)) {
      socket.emit('user-joined', {
        id: socket.id,
        name: socket.userName,
        roomCode,
        roomData: room,
        participants: room.participants,
        chatMessages: room.chatMessages
      });
      return;
    }

    if (room.participants.length >= MAX_PARTICIPANTS_PER_ROOM) {
      socket.emit('error', { message: 'This room is full.' });
      return;
    }

    // Leave any previous room before joining another
    if (socket.roomCode) {
      removeParticipantFromRoom(socket);
    }

    const safeName = sanitizeText(payload.userName, MAX_NAME_LENGTH) || 'User';

    // Add participant to room
    room.participants.push({ id: socket.id, name: safeName, isAdmin: false });

    socket.join(roomCode);
    socket.userName = safeName;
    socket.roomCode = roomCode;

    // Notify all participants in the room
    io.to(roomCode).emit('user-joined', {
      id: socket.id,
      name: safeName,
      roomCode,
      roomData: room,
      participants: room.participants,
      chatMessages: room.chatMessages
    });

    // Send current admin info to the joining user
    socket.emit('current-admin', { adminId: room.adminId });
  });

  // Handle user leaving
  socket.on('leave-room', () => {
    removeParticipantFromRoom(socket);
  });

  // Clean up on disconnect to avoid phantom users and memory leaks
  socket.on('disconnect', () => {
    removeParticipantFromRoom(socket);
    rateBuckets.delete(socket.id);
    console.log(`User disconnected: ${socket.id}`);
  });

  // Handle chat messages
  socket.on('send-chat-message', (payload) => {
    if (isRateLimited(socket.id, 'send-chat-message', 10, 5000)) {
      socket.emit('error', { message: 'You are sending messages too fast.' });
      return;
    }

    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const requestedRoomCode = normalizeRoomCode(payload.roomCode);
    if (requestedRoomCode && requestedRoomCode !== socket.roomCode) {
      socket.emit('error', { message: 'Not authorized to send messages to this room.' });
      return;
    }

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    const participant = room.participants.find((p) => p.id === socket.id);
    if (!participant) return;

    const safeMessage = sanitizeText(payload.message, MAX_MESSAGE_LENGTH);
    if (!safeMessage) return;

    const entry = {
      id: crypto.randomUUID(),
      user: participant.name,
      isAdmin: room.adminId === socket.id,
      message: safeMessage,
      timestamp: new Date().toISOString()
    };

    room.chatMessages.push(entry);
    if (room.chatMessages.length > MAX_CHAT_HISTORY) {
      room.chatMessages.splice(0, room.chatMessages.length - MAX_CHAT_HISTORY);
    }

    io.to(socket.roomCode).emit('receive-chat-message', {
      user: entry.user,
      isAdmin: entry.isAdmin,
      message: entry.message,
      timestamp: entry.timestamp
    });
  });

  // Handle admin transfer - admin can promote any current participant
  socket.on('transfer-admin', (payload) => {
    if (isRateLimited(socket.id, 'transfer-admin', 5, 10000)) {
      socket.emit('error', { message: 'Too many admin transfer requests.' });
      return;
    }

    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId !== socket.id) {
      socket.emit('error', { message: 'Only the current admin can transfer admin status' });
      return;
    }

    const newAdminId = typeof payload.newAdminId === 'string' ? payload.newAdminId : '';
    if (!newAdminId || newAdminId === socket.id) {
      socket.emit('error', { message: 'Please select another participant to promote' });
      return;
    }

    const newAdmin = room.participants.find((p) => p.id === newAdminId);
    if (!newAdmin) {
      socket.emit('error', { message: 'User not found in this room' });
      return;
    }

    // Transfer admin status exclusively to the new admin and stop any prior stream
    room.isStreaming = false;
    room.adminId = newAdminId;
    room.participants.forEach((p) => {
      p.isAdmin = p.id === newAdminId;
    });

    io.to(socket.roomCode).emit('audio-playback-stopped');
    // Notify room of admin change
    io.to(socket.roomCode).emit('admin-transferred', {
      newAdminId,
      newAdminName: newAdmin.name
    });
  });

  // Handle audio playback - admin only
  socket.on('play-audio', (payload) => {
    if (isRateLimited(socket.id, 'audio-control', 15, 5000)) return;
    if (!socket.roomCode) return;

    const requestedRoomCode = payload && typeof payload === 'object'
      ? normalizeRoomCode(payload.roomCode)
      : socket.roomCode;
    if (requestedRoomCode && requestedRoomCode !== socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    // Authoritative check: must match room.adminId and be a current member
    const participant = room.participants.find((p) => p.id === socket.id);
    if (!participant || room.adminId !== socket.id) {
      socket.emit('error', { message: 'Only the admin can control audio playback' });
      return;
    }

    // Notify all participants that admin started playback
    room.isStreaming = true;
    io.to(socket.roomCode).emit('audio-playback-started', {
      adminId: socket.id,
      adminName: participant.name
    });
  });

  // Handle audio stop - admin only
  socket.on('stop-audio', (payload) => {
    if (isRateLimited(socket.id, 'audio-control', 15, 5000)) return;
    if (!socket.roomCode) return;

    const requestedRoomCode = payload && typeof payload === 'object'
      ? normalizeRoomCode(payload.roomCode)
      : socket.roomCode;
    if (requestedRoomCode && requestedRoomCode !== socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;

    const participant = room.participants.find((p) => p.id === socket.id);
    if (!participant || room.adminId !== socket.id) {
      socket.emit('error', { message: 'Only the admin can stop audio playback' });
      return;
    }

    // Notify all participants that audio stopped
    room.isStreaming = false;
    io.to(socket.roomCode).emit('audio-playback-stopped');
  });

  // WebRTC signaling relay (admin -> listener offers, listener -> admin answers, ICE exchange)
  socket.on('webrtc-offer', (payload) => {
    if (isRateLimited(socket.id, 'webrtc-sdp', 60, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId !== socket.id) return;

    const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
    const sdp = payload.sdp;
    if (!targetId || targetId === socket.id) return;
    if (!room.participants.some((p) => p.id === targetId)) return;
    if (!sdp || typeof sdp !== 'object' || sdp.type !== 'offer' || typeof sdp.sdp !== 'string' || sdp.sdp.length > 32000) {
      return;
    }

    io.to(targetId).emit('webrtc-offer', {
      fromId: socket.id,
      sdp: { type: 'offer', sdp: sdp.sdp }
    });
  });

  socket.on('webrtc-answer', (payload) => {
    if (isRateLimited(socket.id, 'webrtc-sdp', 60, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;
    if (!room.participants.some((p) => p.id === socket.id)) return;

    const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
    const sdp = payload.sdp;
    // Listeners only send answers back to the current room admin
    if (!targetId || targetId !== room.adminId || targetId === socket.id) return;
    if (!sdp || typeof sdp !== 'object' || sdp.type !== 'answer' || typeof sdp.sdp !== 'string' || sdp.sdp.length > 32000) {
      return;
    }

    io.to(targetId).emit('webrtc-answer', {
      fromId: socket.id,
      sdp: { type: 'answer', sdp: sdp.sdp }
    });
  });

  socket.on('webrtc-ice-candidate', (payload) => {
    if (isRateLimited(socket.id, 'webrtc-ice', 300, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room) return;
    if (!room.participants.some((p) => p.id === socket.id)) return;

    const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
    const candidate = payload.candidate;
    if (!targetId || targetId === socket.id) return;
    if (!room.participants.some((p) => p.id === targetId)) return;
    // Restrict ICE exchange strictly between admin and listeners
    if (socket.id !== room.adminId && targetId !== room.adminId) return;
    if (!candidate || typeof candidate !== 'object' || typeof candidate.candidate !== 'string') return;
    if (JSON.stringify(candidate).length > 4096) return;

    io.to(targetId).emit('webrtc-ice-candidate', {
      fromId: socket.id,
      candidate: {
        candidate: candidate.candidate,
        sdpMid: typeof candidate.sdpMid === 'string' ? candidate.sdpMid : null,
        sdpMLineIndex: typeof candidate.sdpMLineIndex === 'number' ? candidate.sdpMLineIndex : null
      }
    });
  });

  // A listener asks the room admin to (re)send a WebRTC offer.
  // Recovers from lost offers, failed ICE on flaky networks and silent connections.
  socket.on('request-stream', () => {
    if (isRateLimited(socket.id, 'request-stream', 10, 10000)) return;
    if (!socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || !room.isStreaming) return;
    if (room.adminId === socket.id) return;
    if (!room.participants.some((p) => p.id === socket.id)) return;

    io.to(room.adminId).emit('stream-request', { fromId: socket.id });
  });

  // ---------------------------------------------------------------------------
  // Native app control plane
  // Shared by the Android and desktop clients: clock synchronisation, playout
  // reports and transport selection. The server is a dumb, validated relay —
  // all timing values are produced by the clients, never by the server.
  // ---------------------------------------------------------------------------

  const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

  // Listener -> room host: start an NTP-style probe
  socket.on('clock-sync', (payload) => {
    if (isRateLimited(socket.id, 'clock-sync', 40, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId === socket.id) return;
    if (!room.participants.some((p) => p.id === socket.id)) return;
    if (!isFiniteNumber(payload.nonce) || !isFiniteNumber(payload.t1)) return;

    io.to(room.adminId).emit('clock-sync', {
      fromId: socket.id,
      nonce: payload.nonce,
      t1: payload.t1
    });
  });

  // Room host -> listener: probe reply (t2 = received, t3 = sent on the host clock)
  socket.on('clock-sync-reply', (payload) => {
    if (isRateLimited(socket.id, 'clock-sync-reply', 60, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId !== socket.id) return;

    const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
    if (!targetId || !room.participants.some((p) => p.id === targetId)) return;
    if (!isFiniteNumber(payload.nonce) || !isFiniteNumber(payload.t1)) return;
    if (!isFiniteNumber(payload.t2) || !isFiniteNumber(payload.t3)) return;

    io.to(targetId).emit('clock-sync-reply', {
      fromId: socket.id,
      nonce: payload.nonce,
      t1: payload.t1,
      t2: payload.t2,
      t3: payload.t3
    });
  });

  // Listener -> room host: measured playout health (drives the latency badges)
  socket.on('sync-report', (payload) => {
    if (isRateLimited(socket.id, 'sync-report', 20, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId === socket.id) return;
    if (!room.participants.some((p) => p.id === socket.id)) return;
    if (!isFiniteNumber(payload.measuredMs) || !isFiniteNumber(payload.bufferMs)) return;
    if (payload.measuredMs < 0 || payload.measuredMs > 60000) return;
    if (payload.bufferMs < 0 || payload.bufferMs > 5000) return;

    io.to(room.adminId).emit('sync-report', {
      fromId: socket.id,
      measuredMs: payload.measuredMs,
      bufferMs: payload.bufferMs,
      driftPpm: isFiniteNumber(payload.driftPpm) ? payload.driftPpm : null
    });
  });

  // Room host -> room: which transport the session settled on
  socket.on('transport-select', (payload) => {
    if (isRateLimited(socket.id, 'transport-select', 10, 10000)) return;
    if (!payload || typeof payload !== 'object' || !socket.roomCode) return;

    const room = rooms.get(socket.roomCode);
    if (!room || room.adminId !== socket.id) return;

    const mode = payload.mode;
    if (!['lan', 'p2p', 'relay', 'sfu'].includes(mode)) return;

    room.transport = mode;
    io.to(socket.roomCode).emit('transport-select', { mode });
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Husstify server running on port ${PORT}`);
});