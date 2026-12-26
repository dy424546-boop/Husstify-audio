const crypto = require('crypto');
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
      // Enforce same-origin match when ALLOWED_ORIGINS doesn't explicitly list it
      const host = req.headers.host;
      if (origin && host) {
        try {
          const originUrl = new URL(origin);
          if (originUrl.host === host && (originUrl.protocol === 'https:' || originUrl.protocol === 'http:')) {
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
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use('/images', express.static(path.join(__dirname, 'images'), {
  dotfiles: 'ignore',
  index: false,
  fallthrough: false
}));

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
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Husstify server running on port ${PORT}`);
});