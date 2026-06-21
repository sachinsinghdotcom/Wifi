// ╔══════════════════════════════════════════════════════╗
// ║              ENDERPERL — Local Network Server        ║
// ║         WiFi-only · LAN chat · Device memory         ║
// ╚══════════════════════════════════════════════════════╝

const express    = require('express');
const http       = require('http');
const WebSocket  = require('ws');
const path       = require('path');
const os         = require('os');
const fs         = require('fs');

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;

// ── COLORS FOR TERMINAL ──────────────────────────────────
const C = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  cyan:   '\x1b[36m',
  green:  '\x1b[32m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
  blue:   '\x1b[34m',
  magenta:'\x1b[35m',
  white:  '\x1b[37m',
  gray:   '\x1b[90m',
};

// ── DEVICE MEMORY (simple JSON file) ────────────────────
const DEVICES_FILE = path.join(__dirname, 'devices.json');

function loadDevices() {
  try {
    if (fs.existsSync(DEVICES_FILE)) {
      return JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    }
  } catch(e) {}
  return {};
}

function saveDevices(devices) {
  try { fs.writeFileSync(DEVICES_FILE, JSON.stringify(devices, null, 2)); } catch(e) {}
}

let devices = loadDevices(); // { deviceId: { name, icon, role, server, lastSeen } }

// ── ACTIVE CLIENTS ───────────────────────────────────────
// Map: ws → { deviceId, name, icon, role, server, channel, ip }
const clients = new Map();

// ── SERVER PASSKEYS ──────────────────────────────────────
const SERVER_PASSKEYS = {
  'Home Hub':     'home123',
  'Office Node':  'office456',
  'Lab Station':  'lab789',
  'Game Lobby':   'gg2024',
};

// ── LOGGING HELPERS ──────────────────────────────────────
function timestamp() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2,'0');
  const m = String(now.getMinutes()).padStart(2,'0');
  const s = String(now.getSeconds()).padStart(2,'0');
  return `${C.gray}[${h}:${m}:${s}]${C.reset}`;
}

function log(symbol, color, label, msg) {
  console.log(`${timestamp()} ${color}${symbol}${C.reset} ${C.bold}${color}${label}${C.reset} ${msg}`);
}

function logConnect(info) {
  console.log('');
  console.log(`${timestamp()} ${C.green}●${C.reset} ${C.bold}${C.green}CONNECTED${C.reset}`);
  console.log(`         ${C.dim}├${C.reset} Name    : ${C.cyan}${info.name}${C.reset} ${info.icon}`);
  console.log(`         ${C.dim}├${C.reset} Role    : ${C.yellow}${info.role}${C.reset}`);
  console.log(`         ${C.dim}├${C.reset} Server  : ${C.magenta}${info.server}${C.reset}`);
  console.log(`         ${C.dim}├${C.reset} IP      : ${C.gray}${info.ip}${C.reset}`);
  console.log(`         ${C.dim}├${C.reset} Device  : ${C.gray}${info.deviceId}${C.reset}`);
  console.log(`         ${C.dim}└${C.reset} Members : ${C.white}${clients.size} online${C.reset}`);
  console.log('');
}

function logDisconnect(info) {
  console.log('');
  console.log(`${timestamp()} ${C.red}○${C.reset} ${C.bold}${C.red}DISCONNECTED${C.reset}`);
  console.log(`         ${C.dim}├${C.reset} Name    : ${C.cyan}${info.name}${C.reset} ${info.icon}`);
  console.log(`         ${C.dim}├${C.reset} IP      : ${C.gray}${info.ip}${C.reset}`);
  console.log(`         ${C.dim}└${C.reset} Members : ${C.white}${clients.size} online${C.reset}`);
  console.log('');
}

function logMessage(info) {
  const typeTag =
    info.type === 'broadcast' ? `${C.blue}[BROADCAST]${C.reset}` :
    info.type === 'private'   ? `${C.magenta}[PRIVATE → ${info.targetName}]${C.reset}` :
                                `${C.gray}[msg]${C.reset}`;
  log('→', C.white, `${info.name}`, `${typeTag} ${C.dim}#${info.channel}${C.reset} ${info.text.substring(0,80)}`);
}

function logAuth(name, ok, reason='') {
  if (ok) {
    log('✓', C.green, 'AUTH OK', `${C.cyan}${name}${C.reset}`);
  } else {
    log('✗', C.red, 'AUTH FAIL', `${C.cyan}${name}${C.reset} ${C.red}${reason}${C.reset}`);
  }
}

function logStream(name, action) {
  const icon = action === 'start' ? '📹' : '⏹';
  log(icon, C.yellow, 'STREAM', `${C.cyan}${name}${C.reset} ${action === 'start' ? C.green+'started live'+C.reset : C.red+'stopped live'+C.reset}`);
}

// ── SERVE STATIC FILES ───────────────────────────────────
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ── REST ENDPOINTS ───────────────────────────────────────

// Check if device is remembered
app.get('/api/device/:deviceId', (req, res) => {
  const d = devices[req.params.deviceId];
  if (d) {
    log('⟳', C.cyan, 'RESUME', `Device ${C.gray}${req.params.deviceId}${C.reset} → ${C.cyan}${d.name}${C.reset}`);
    res.json({ found: true, user: d });
  } else {
    res.json({ found: false });
  }
});

// Validate server passkey
app.post('/api/auth', (req, res) => {
  const { name, server, passkey, deviceId, icon, role } = req.body;
  const expected = SERVER_PASSKEYS[server];

  if (!expected || passkey !== expected) {
    logAuth(name || '?', false, `wrong passkey for "${server}"`);
    return res.status(401).json({ ok: false, error: 'Wrong server passkey' });
  }

  // Remember device
  devices[deviceId] = { name, icon, role, server, lastSeen: new Date().toISOString() };
  saveDevices(devices);
  logAuth(name, true);

  res.json({ ok: true });
});

// Online members list
app.get('/api/members', (req, res) => {
  const list = [];
  clients.forEach(c => {
    list.push({ name: c.name, icon: c.icon, role: c.role, channel: c.channel });
  });
  res.json(list);
});

// ── WEBSOCKET ────────────────────────────────────────────
wss.on('connection', (ws, req) => {
  const ip = req.socket.remoteAddress || req.headers['x-forwarded-for'] || 'unknown';

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch(e) { return; }

    switch (msg.type) {

      // ── JOIN ──
      case 'join': {
        const info = {
          deviceId: msg.deviceId,
          name:     msg.name,
          icon:     msg.icon,
          role:     msg.role,
          server:   msg.server,
          channel:  msg.channel || 'general',
          ip,
        };
        clients.set(ws, info);
        logConnect(info);

        // Confirm to this client
        ws.send(JSON.stringify({ type: 'joined', members: getMemberList() }));

        // Notify others
        broadcast({ type: 'member_joined', name: msg.name, icon: msg.icon, role: msg.role }, ws);
        broadcastMemberList();
        break;
      }

      // ── CHANNEL CHANGE ──
      case 'channel': {
        const c = clients.get(ws);
        if (c) {
          c.channel = msg.channel;
          clients.set(ws, c);
        }
        break;
      }

      // ── CHAT MESSAGE ──
      case 'message': {
        const sender = clients.get(ws);
        if (!sender) break;

        const payload = {
          type:       'message',
          author:     sender.name,
          icon:       sender.icon,
          role:       sender.role,
          text:       msg.text,
          msgType:    msg.msgType,   // 'public' | 'broadcast' | 'private'
          targetName: msg.targetName || null,
          channel:    msg.channel,
          time:       new Date().toISOString(),
        };

        logMessage({
          name:       sender.name,
          type:       msg.msgType,
          targetName: msg.targetName,
          channel:    msg.channel,
          text:       msg.text,
        });

        if (msg.msgType === 'private' && msg.targetName) {
          // Send only to target + sender
          clients.forEach((info, clientWs) => {
            if (info.name === msg.targetName || clientWs === ws) {
              safeSend(clientWs, payload);
            }
          });
        } else {
          // Public or broadcast — send to everyone in same channel (or all for broadcast)
          clients.forEach((info, clientWs) => {
            if (msg.msgType === 'broadcast' || info.channel === msg.channel) {
              safeSend(clientWs, payload);
            }
          });
        }
        break;
      }

      // ── STREAM EVENTS ──
      case 'stream_start': {
        const s = clients.get(ws);
        if (s) {
          logStream(s.name, 'start');
          broadcast({ type: 'stream_started', by: s.name, icon: s.icon }, ws);
        }
        break;
      }
      case 'stream_stop': {
        const s = clients.get(ws);
        if (s) {
          logStream(s.name, 'stop');
          broadcast({ type: 'stream_stopped', by: s.name });
        }
        break;
      }
    }
  });

  ws.on('close', () => {
    const info = clients.get(ws);
    if (info) {
      clients.delete(ws);
      logDisconnect({ name: info.name, icon: info.icon, ip: info.ip });
      broadcast({ type: 'member_left', name: info.name });
      broadcastMemberList();
    }
  });

  ws.on('error', (err) => {
    log('!', C.red, 'WS ERROR', err.message);
  });
});

// ── HELPERS ─────────────────────────────────────────────
function safeSend(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(data, excludeWs = null) {
  clients.forEach((_, ws) => {
    if (ws !== excludeWs) safeSend(ws, data);
  });
}

function getMemberList() {
  const list = [];
  clients.forEach(c => list.push({ name: c.name, icon: c.icon, role: c.role, channel: c.channel }));
  return list;
}

function broadcastMemberList() {
  const list = getMemberList();
  clients.forEach((_, ws) => safeSend(ws, { type: 'member_list', members: list }));
}

// ── GET LOCAL IP ─────────────────────────────────────────
function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

// ── START ─────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();

  console.clear();
  console.log('');
  console.log(`${C.bold}${C.cyan}  ╔══════════════════════════════════════╗${C.reset}`);
  console.log(`${C.bold}${C.cyan}  ║         ENDERPERL  SERVER  v1.0      ║${C.reset}`);
  console.log(`${C.bold}${C.cyan}  ╚══════════════════════════════════════╝${C.reset}`);
  console.log('');
  console.log(`  ${C.green}●${C.reset} Status   : ${C.bold}${C.green}RUNNING${C.reset}`);
  console.log(`  ${C.white}◈${C.reset} Local    : ${C.cyan}http://localhost:${PORT}${C.reset}`);
  console.log(`  ${C.white}◈${C.reset} Network  : ${C.cyan}http://${ip}:${PORT}${C.reset}  ${C.gray}← share this on WiFi${C.reset}`);
  console.log(`  ${C.white}◈${C.reset} WS       : ${C.cyan}ws://${ip}:${PORT}${C.reset}`);
  console.log(`  ${C.gray}◌${C.reset} Devices  : ${C.gray}${DEVICES_FILE}${C.reset}`);
  console.log('');
  console.log(`  ${C.dim}─────────────── Servers ───────────────${C.reset}`);
  Object.entries(SERVER_PASSKEYS).forEach(([name, key]) => {
    console.log(`  ${C.yellow}⬡${C.reset}  ${name.padEnd(14)} ${C.gray}passkey: ${C.reset}${C.white}${key}${C.reset}`);
  });
  console.log('');
  console.log(`  ${C.dim}────────────── Activity log ───────────${C.reset}`);
  console.log('');
});
