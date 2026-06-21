/**
 * ENDERPERL - Local server (PC / Termux compatible)
 * Designed by Sachin Singh
 *
 * Department  <->  Server mapping (fixed, per spec):
 *   ASRS      ->  Server 1
 *   Dispatch  ->  Server 2
 *
 * Auth rule: a username's password is set on first use. If the same
 * username is later used with a DIFFERENT password, authentication fails.
 *
 * Storage: plain JSON files in ./data (no native/compiled deps, so this
 * runs the same way on a PC or inside Termux on Android).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');

// ---------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const TOKENS_FILE = path.join(DATA_DIR, 'tokens.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const CHAT_FILES = {
  ASRS: path.join(DATA_DIR, 'chat_asrs.json'),
  Dispatch: path.join(DATA_DIR, 'chat_dispatch.json')
};

function loadJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    console.error('[enderperl] failed reading', file, e.message);
    return fallback;
  }
}
function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let users = loadJSON(USERS_FILE, {});
let tokens = loadJSON(TOKENS_FILE, {});
let logs = loadJSON(LOGS_FILE, []);
let chats = {
  ASRS: loadJSON(CHAT_FILES.ASRS, []),
  Dispatch: loadJSON(CHAT_FILES.Dispatch, [])
};

// ---------------------------------------------------------------------
// Password hashing (Node built-in crypto.scrypt - no native deps)
// ---------------------------------------------------------------------
function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash, salt };
}
function verifyPassword(password, salt, hash) {
  try {
    const test = crypto.scryptSync(password, salt, 64).toString('hex');
    const a = Buffer.from(test, 'hex');
    const b = Buffer.from(hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// Seed the fixed admin account
if (!users['admin']) {
  const { hash, salt } = hashPassword('admin#123');
  users['admin'] = { hash, salt, displayName: 'admin', isAdmin: true, createdAt: Date.now() };
  saveJSON(USERS_FILE, users);
}

function addLog(type, username, department, details) {
  const entry = {
    timestamp: new Date().toISOString(),
    type,
    username: username || '-',
    department: department || '-',
    details: details || ''
  };
  logs.push(entry);
  if (logs.length > 5000) logs = logs.slice(-5000);
  saveJSON(LOGS_FILE, logs);
  return entry;
}

const SERVER_MAP = { ASRS: 'Server 1', Dispatch: 'Server 2' };

// ---------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/login', (req, res) => {
  let { name, department, password } = req.body || {};
  if (!name || !password || !department) {
    return res.status(400).json({ ok: false, error: 'Missing fields' });
  }
  name = String(name).trim();
  if (name.length < 2) return res.status(400).json({ ok: false, error: 'Name too short' });
  if (!SERVER_MAP[department]) return res.status(400).json({ ok: false, error: 'Invalid department' });

  const key = name.toLowerCase();
  let user = users[key];

  if (!user) {
    // First time this username is used -> its password is now fixed.
    const { hash, salt } = hashPassword(password);
    user = { hash, salt, displayName: name, isAdmin: key === 'admin', createdAt: Date.now() };
    users[key] = user;
    saveJSON(USERS_FILE, users);
    addLog('USER_CREATED', name, department);
  } else {
    if (!verifyPassword(password, user.salt, user.hash)) {
      addLog('LOGIN_FAIL', name, department, 'wrong password for existing username');
      return res.status(401).json({ ok: false, error: 'Incorrect password for this username' });
    }
  }

  const token = crypto.randomBytes(24).toString('hex');
  tokens[token] = { username: user.displayName, department, createdAt: Date.now() };
  saveJSON(TOKENS_FILE, tokens);
  addLog('LOGIN_SUCCESS', user.displayName, department);

  res.json({
    ok: true,
    token,
    username: user.displayName,
    department,
    server: SERVER_MAP[department],
    isAdmin: !!user.isAdmin
  });
});

app.post('/api/auto-login', (req, res) => {
  const { token, department } = req.body || {};
  const rec = tokens[token];
  if (!rec) return res.status(401).json({ ok: false, error: 'Device not recognized, please log in' });
  const user = users[rec.username.toLowerCase()];
  const dept = department && SERVER_MAP[department] ? department : rec.department;
  addLog('AUTO_LOGIN', rec.username, dept);
  res.json({
    ok: true,
    token,
    username: rec.username,
    department: dept,
    server: SERVER_MAP[dept],
    isAdmin: !!(user && user.isAdmin)
  });
});

app.post('/api/logout', (req, res) => {
  const { token } = req.body || {};
  if (token && tokens[token]) {
    addLog('LOGOUT', tokens[token].username, tokens[token].department);
    delete tokens[token];
    saveJSON(TOKENS_FILE, tokens);
  }
  res.json({ ok: true });
});

// Admin-only log viewer
app.get('/api/logs', (req, res) => {
  const token = req.query.token;
  const rec = tokens[token];
  const user = rec && users[rec.username.toLowerCase()];
  if (!user || !user.isAdmin) return res.status(403).json({ ok: false, error: 'Admins only' });
  res.json({ ok: true, logs: logs.slice(-500).reverse() });
});

app.get('/api/chat/:department', (req, res) => {
  const dept = req.params.department;
  if (!chats[dept]) return res.status(400).json({ ok: false });
  res.json({ ok: true, messages: chats[dept].slice(-200) });
});

// ---------------------------------------------------------------------
// HTTP + optional HTTPS (for LAN camera/mic access) + Socket.IO
// ---------------------------------------------------------------------
const HTTP_PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;

const httpServer = http.createServer(app);
const io = new Server(httpServer);

let httpsServer = null;
const certPath = path.join(__dirname, 'certs', 'cert.pem');
const keyPath = path.join(__dirname, 'certs', 'key.pem');
if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  httpsServer = https.createServer(
    { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) },
    app
  );
  io.attach(httpsServer); // same Socket.IO instance/handlers also served over HTTPS
}

// ---------------------------------------------------------------------
// Socket.IO: presence, chat, WebRTC signaling relay
// ---------------------------------------------------------------------
const onlineUsers = new Map(); // socket.id -> { username, department, isAdmin, transmitting }

function findSocketByUsername(username, department) {
  for (const [, s] of io.sockets.sockets) {
    if (s.data && s.data.username === username && s.data.department === department) return s;
  }
  return null;
}

function broadcastPresence() {
  const list = Array.from(onlineUsers.values()).map(u => ({
    username: u.username,
    department: u.department,
    isAdmin: u.isAdmin,
    transmitting: u.transmitting
  }));
  const adminOnline = list.some(u => u.isAdmin);
  io.emit('presence', { online: list, count: list.length, adminOnline });
}

io.on('connection', (socket) => {
  socket.on('join', ({ token, department }) => {
    const rec = tokens[token];
    if (!rec) {
      socket.emit('join-error', { error: 'Invalid session, please log in again' });
      return;
    }
    const user = users[rec.username.toLowerCase()];
    const finalUsername = rec.username;
    const finalDept = (department && SERVER_MAP[department]) ? department : rec.department;
    const isAdmin = !!(user && user.isAdmin);

    // leave previous room if switching department
    if (socket.data.department && socket.data.department !== finalDept) {
      socket.leave(socket.data.department);
    }

    socket.data.username = finalUsername;
    socket.data.department = finalDept;
    socket.data.isAdmin = isAdmin;
    socket.join(finalDept);

    onlineUsers.set(socket.id, { username: finalUsername, department: finalDept, isAdmin, transmitting: false });
    addLog('CONNECT', finalUsername, finalDept, `socket ${socket.id}`);
    broadcastPresence();
    socket.emit('joined', { server: SERVER_MAP[finalDept], department: finalDept });
  });

  socket.on('chat-message', ({ message }) => {
    const { username, department } = socket.data;
    if (!username || !department || !message) return;
    const entry = { username, message: String(message).slice(0, 2000), timestamp: new Date().toISOString() };
    chats[department].push(entry);
    if (chats[department].length > 2000) chats[department] = chats[department].slice(-2000);
    saveJSON(CHAT_FILES[department], chats[department]);
    addLog('MESSAGE', username, department, entry.message.slice(0, 100));
    io.to(department).emit('chat-message', entry);
  });

  socket.on('transmit-status', ({ active, kind }) => {
    const u = onlineUsers.get(socket.id);
    if (!u) return;
    u.transmitting = !!active;
    addLog(active ? 'TRANSMIT_START' : 'TRANSMIT_STOP', u.username, u.department, kind || '');
    broadcastPresence();
  });

  // Generic WebRTC / call signaling relay (peer-to-peer media, server only relays signaling)
  ['call-user', 'call-accept', 'call-reject', 'webrtc-signal', 'call-end'].forEach((evt) => {
    socket.on(evt, (payload = {}) => {
      const department = socket.data.department;
      const target = findSocketByUsername(payload.to, department);
      if (target) target.emit(evt, { ...payload, from: socket.data.username });
    });
  });

  socket.on('disconnect', () => {
    const u = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    if (u) addLog('DISCONNECT', u.username, u.department);
    broadcastPresence();
  });
});

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`[enderperl] HTTP listening:  http://localhost:${HTTP_PORT}`);
});
if (httpsServer) {
  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log(`[enderperl] HTTPS listening: https://localhost:${HTTPS_PORT}  (use this for camera/mic from other devices on the LAN)`);
  });
} else {
  console.log('[enderperl] No HTTPS certs found. Run "npm run gen-cert" to enable camera/mic access from other devices on the LAN.');
}
