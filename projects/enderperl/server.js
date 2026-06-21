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
  users['admin'] = { hash, salt, displayName: 'admin', isAdmin: true, blocked: false, createdAt: Date.now() };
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
    user = { hash, salt, displayName: name, isAdmin: key === 'admin', blocked: false, createdAt: Date.now() };
    users[key] = user;
    saveJSON(USERS_FILE, users);
    addLog('USER_CREATED', name, department);
  } else {
    if (!verifyPassword(password, user.salt, user.hash)) {
      addLog('LOGIN_FAIL', name, department, 'wrong password for existing username');
      return res.status(401).json({ ok: false, error: 'Incorrect password for this username' });
    }
    if (user.blocked) {
      addLog('LOGIN_BLOCKED', name, department, 'blocked user attempted login');
      return res.status(403).json({ ok: false, error: 'This account has been blocked by an admin' });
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
  if (user && user.blocked) {
    delete tokens[token];
    saveJSON(TOKENS_FILE, tokens);
    addLog('LOGIN_BLOCKED', rec.username, rec.department, 'blocked user attempted auto-login');
    return res.status(403).json({ ok: false, error: 'This account has been blocked by an admin' });
  }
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

function requireAdmin(req, res) {
  const token = req.query.token || (req.body && req.body.token);
  const rec = tokens[token];
  const user = rec && users[rec.username.toLowerCase()];
  if (!user || !user.isAdmin) {
    res.status(403).json({ ok: false, error: 'Admins only' });
    return null;
  }
  return { rec, user };
}

// Admin: clear chat history for one or more departments
app.post('/api/admin/clear-chat', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { departments } = req.body || {};
  const list = Array.isArray(departments) ? departments : [departments];
  const cleared = [];
  list.forEach((dept) => {
    if (chats[dept]) {
      chats[dept] = [];
      saveJSON(CHAT_FILES[dept], chats[dept]);
      cleared.push(dept);
      io.to(dept).emit('chat-cleared', { department: dept, by: auth.rec.username });
    }
  });
  addLog('CHAT_CLEARED', auth.rec.username, cleared.join(','), `cleared by admin`);
  res.json({ ok: true, cleared });
});

// Admin: list all known users with online/blocked status
app.get('/api/admin/users', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const onlineByName = new Set(Array.from(onlineUsers.values()).map(u => u.username.toLowerCase()));
  const list = Object.values(users).map(u => ({
    username: u.displayName,
    isAdmin: !!u.isAdmin,
    blocked: !!u.blocked,
    online: onlineByName.has(u.displayName.toLowerCase())
  }));
  res.json({ ok: true, users: list });
});

// Admin: block or unblock a user (blocked users cannot log in or auto-login)
app.post('/api/admin/block', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { username, blocked } = req.body || {};
  const key = username && String(username).toLowerCase();
  const user = key && users[key];
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  if (user.isAdmin) return res.status(400).json({ ok: false, error: 'Cannot block an admin' });
  user.blocked = !!blocked;
  saveJSON(USERS_FILE, users);
  addLog(blocked ? 'USER_BLOCKED' : 'USER_UNBLOCKED', auth.rec.username, '-', `target: ${user.displayName}`);
  if (blocked) {
    // Revoke their remembered-device sessions and disconnect them right now.
    Object.keys(tokens).forEach((t) => {
      if (tokens[t].username.toLowerCase() === key) delete tokens[t];
    });
    saveJSON(TOKENS_FILE, tokens);
    for (const [, s] of io.sockets.sockets) {
      if (s.data && s.data.username && s.data.username.toLowerCase() === key) {
        s.emit('force-disconnect', { reason: 'blocked' });
        s.disconnect(true);
      }
    }
  }
  res.json({ ok: true, username: user.displayName, blocked: !!user.blocked });
});

// Admin: forcibly disconnect a user's current session (they CAN rejoin/log back in)
app.post('/api/admin/disconnect', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { username } = req.body || {};
  const key = username && String(username).toLowerCase();
  if (!key) return res.status(400).json({ ok: false, error: 'username required' });
  let count = 0;
  for (const [, s] of io.sockets.sockets) {
    if (s.data && s.data.username && s.data.username.toLowerCase() === key) {
      s.emit('force-disconnect', { reason: 'admin' });
      s.disconnect(true);
      count++;
    }
  }
  addLog('USER_DISCONNECTED', auth.rec.username, '-', `target: ${username} (${count} socket(s))`);
  res.json({ ok: true, disconnected: count });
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
  if (!username || !department) return null;
  const wantUser = String(username).toLowerCase();
  const wantDept = String(department).toLowerCase();
  for (const [, s] of io.sockets.sockets) {
    if (
      s.data &&
      typeof s.data.username === 'string' &&
      typeof s.data.department === 'string' &&
      s.data.username.toLowerCase() === wantUser &&
      s.data.department.toLowerCase() === wantDept
    ) {
      return s;
    }
  }
  return null;
}

function broadcastPresence() {
  const list = Array.from(onlineUsers.values()).map(u => ({
    username: u.username,
    department: u.department,
    isAdmin: u.isAdmin,
    transmitting: u.transmitting,
    bandwidthKbps: u.transmitting ? (u.bandwidthKbps || 0) : 0
  }));
  const onlineNames = new Set(list.map(u => u.username.toLowerCase()));
  // Offline = any known user account not currently connected on any socket.
  const offline = Object.values(users)
    .filter(u => !onlineNames.has(u.displayName.toLowerCase()))
    .map(u => ({ username: u.displayName, isAdmin: !!u.isAdmin, blocked: !!u.blocked }));
  const adminOnline = list.some(u => u.isAdmin);
  io.emit('presence', { online: list, offline, count: list.length, adminOnline });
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

    const isNewConnection = !socket.data.username;
    const isDeptChange = socket.data.department && socket.data.department !== finalDept;

    // leave previous room if switching department
    if (isDeptChange) {
      socket.leave(socket.data.department);
    }

    socket.data.username = finalUsername;
    socket.data.department = finalDept;
    socket.data.isAdmin = isAdmin;
    socket.join(finalDept);

    onlineUsers.set(socket.id, { username: finalUsername, department: finalDept, isAdmin, transmitting: false, bandwidthKbps: 0 });
    addLog('CONNECT', finalUsername, finalDept, `socket ${socket.id}`);

    // Only announce in chat for a genuinely new connection or an actual
    // department switch - not on every redundant re-join (e.g. a brief
    // reconnect that lands back on the same department).
    if (isNewConnection || isDeptChange) {
      const joinEntry = {
        username: 'System',
        message: `${finalUsername} joined ${finalDept}`,
        timestamp: new Date().toISOString(),
        system: true
      };
      io.to(finalDept).emit('chat-message', joinEntry);
    }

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

  socket.on('transmit-status', ({ active, kind, bandwidthKbps }) => {
    const u = onlineUsers.get(socket.id);
    if (!u) return;
    u.transmitting = !!active;
    u.bandwidthKbps = active ? (Number(bandwidthKbps) || 0) : 0;
    addLog(active ? 'TRANSMIT_START' : 'TRANSMIT_STOP', u.username, u.department, kind || 'voice');
    broadcastPresence();
  });

  // Periodic bandwidth-only update while a call is live, so the online panel
  // can show a roughly current kb/s without spamming the full presence list
  // and log on every tick.
  socket.on('transmit-bandwidth', ({ bandwidthKbps }) => {
    const u = onlineUsers.get(socket.id);
    if (!u || !u.transmitting) return;
    u.bandwidthKbps = Number(bandwidthKbps) || 0;
    broadcastPresence();
  });

  // Generic WebRTC / call signaling relay (peer-to-peer media, server only relays signaling)
  // 'call-cancel' lets a caller tell the callee "never mind" before they answer,
  // so the callee's incoming-call modal/listeners get cleaned up even if the
  // caller hangs up before showIncomingCall() is ever resolved by Accept/Decline.
  ['call-user', 'call-accept', 'call-reject', 'call-cancel', 'webrtc-signal', 'call-end'].forEach((evt) => {
    socket.on(evt, (payload = {}) => {
      const department = socket.data.department;
      const from = socket.data.username;
      const target = findSocketByUsername(payload.to, department);

      // Lightweight signaling trace to help diagnose call issues (console + admin log).
      // webrtc-signal is logged at console-level only (high volume from ICE candidates);
      // the call-lifecycle events also get an admin log entry.
      const signalKind = evt === 'webrtc-signal' && payload.signal ? `:${payload.signal.type}` : '';
      console.log(
        `[enderperl][signal] ${evt}${signalKind} from=${from || '?'} to=${payload.to || '?'} dept=${department || '?'} -> ${target ? 'relayed' : 'NO TARGET FOUND'}`
      );
      if (evt !== 'webrtc-signal') {
        addLog(
          `CALL_${evt.replace('call-', '').toUpperCase()}`,
          from,
          department,
          target ? `to ${payload.to}` : `to ${payload.to} (NOT FOUND / OFFLINE)`
        );
      }

      if (target) target.emit(evt, { ...payload, from });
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
