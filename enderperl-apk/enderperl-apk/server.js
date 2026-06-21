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

// Frozen = admin has temporarily paused new chat messages / new calls.
// Existing history stays intact; this just blocks new activity.
let frozen = { chat: false, calls: false };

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
// Web Push (VAPID) — pure Node crypto, no native/compiled deps
// Sends a push notification to a device even when its browser tab is
// closed.  The public key is served to clients so they can subscribe;
// the private key signs the VAPID JWT that authenticates our pushes.
//
// These keys were generated once with Node's built-in crypto.generateKeyPairSync.
// They are FIXED — changing them invalidates all saved subscriptions.
// To regenerate: node -e "const c=require('crypto');const {privateKey,publicKey}=
//   c.generateKeyPairSync('ec',{namedCurve:'P-256'});
//   const pub=publicKey.export({type:'spki',format:'der'});
//   const priv=privateKey.export({type:'pkcs8',format:'der'});
//   const b=s=>Buffer.from(s).toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
//   console.log('PUB:',b(pub.slice(-65)));console.log('PRIV:',b(priv.slice(36,68)));"
// ---------------------------------------------------------------------
const VAPID_PUBLIC_KEY  = 'BCsvuG9R0fEHDfViivjYycQeHcVSOLlr81pOqWbqBRv-CfjkBb3ux8tniWN2LN_V2PwmBWE3BYOl34D-gLARtEc';
const VAPID_PRIVATE_KEY = 'p9dJAV_bZT0kPi_yLjFuRCSSrxJV2p7-RZ92Mr2-15c';
const VAPID_SUBJECT     = 'mailto:enderperl@localhost'; // arbitrary, required by spec

const PUSH_SUBS_FILE = path.join(DATA_DIR, 'push_subs.json');
// Map: username.toLowerCase() -> [ { endpoint, keys: { p256dh, auth } }, … ]
// A user can have multiple devices/browsers subscribed at once.
let pushSubs = loadJSON(PUSH_SUBS_FILE, {});

function savePushSubs() { saveJSON(PUSH_SUBS_FILE, pushSubs); }

// ---- Base64url helpers ----
function b64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// Rebuild the ECDH private key object from our stored raw bytes.
// Done once so we don't repeat the DER construction on every push.
function buildVapidPrivateKey() {
  const privBytes = fromB64url(VAPID_PRIVATE_KEY);
  // PKCS8 DER wrapper for a P-256 (prime256v1) private key:
  //   SEQUENCE { INTEGER 0; SEQUENCE { OID id-ecPublicKey; OID prime256v1 }
  //              OCTET STRING { SEQUENCE { INTEGER 1; OCTET STRING <32 bytes> } } }
  const header = Buffer.from(
    '3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420', 'hex'
  );
  const pkcs8 = Buffer.concat([header, privBytes]);
  return crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
}
const VAPID_PRIVATE_KEY_OBJ = buildVapidPrivateKey();

// Build a VAPID Authorization header value for the given push endpoint.
function buildVapidJWT(endpointOrigin) {
  const now = Math.floor(Date.now() / 1000);
  const hdr = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const pay = b64url(JSON.stringify({ aud: endpointOrigin, iat: now, exp: now + 43200, sub: VAPID_SUBJECT }));
  const toSign = `${hdr}.${pay}`;
  // Sign with ES256 = ECDSA with SHA-256, output in raw (r||s) format per JWT spec.
  const sig = crypto.sign('SHA256', Buffer.from(toSign), {
    key: VAPID_PRIVATE_KEY_OBJ,
    dsaEncoding: 'ieee-p1363'   // raw r||s, not DER
  });
  return `vapid t=${toSign}.${b64url(sig)},k=${VAPID_PUBLIC_KEY}`;
}

// Encrypt the push payload using the Web Push encryption scheme (RFC 8291 / ece).
// We implement the minimal "aes128gcm" content encoding here so we have no
// compiled deps (the npm web-push package uses the same algorithm).
async function encryptPushPayload(plaintext, p256dhB64, authB64) {
  const recipientPublicKeyBytes = fromB64url(p256dhB64);   // 65 bytes uncompressed P-256
  const authSecret              = fromB64url(authB64);      // 16 bytes

  // 1. Generate a one-shot sender ECDH key pair
  const senderKeyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const senderPubSPKI = senderKeyPair.publicKey.export({ type: 'spki', format: 'der' });
  const senderPubRaw  = senderPubSPKI.slice(-65); // uncompressed point

  // 2. Import recipient public key
  const recipientKey = crypto.createPublicKey({
    key: Buffer.concat([
      Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'),
      recipientPublicKeyBytes
    ]),
    format: 'der', type: 'spki'
  });

  // 3. ECDH shared secret
  const sharedSecret = crypto.diffieHellman({
    privateKey: senderKeyPair.privateKey,
    publicKey: recipientKey
  });

  // 4. PRK_key via HKDF-SHA256(auth_secret, sharedSecret, "WebPush: info\0" || recipientPub || senderPub, 32)
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\x00'),
    recipientPublicKeyBytes,
    senderPubRaw
  ]);
  const prkKey = crypto.createHmac('sha256', authSecret).update(sharedSecret).digest();
  const ikm    = hkdfExpand(prkKey, keyInfo, 32);

  // 5. Salt (16 random bytes)
  const salt = crypto.randomBytes(16);

  // 6. Content-Encryption-Key & Nonce via HKDF
  const prkInfo = crypto.createHmac('sha256', salt).update(ikm).digest();
  const cek     = hkdfExpand(prkInfo, Buffer.from('Content-Encoding: aes128gcm\x00'), 16);
  const nonce   = hkdfExpand(prkInfo, Buffer.from('Content-Encoding: nonce\x00'), 12);

  // 7. Pad plaintext with \x02 suffix (minimal padding record)
  const plaintextBuf = Buffer.from(plaintext, 'utf8');
  const padded = Buffer.concat([plaintextBuf, Buffer.from([0x02])]);

  // 8. AES-128-GCM encrypt
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const enc1   = cipher.update(padded);
  cipher.final();
  const tag    = cipher.getAuthTag();
  const ciphertext = Buffer.concat([enc1, tag]);

  // 9. Build aes128gcm content-encoding header:
  //    salt (16) || rs (4, big-endian, 4096) || idlen (1) || keyid (65 bytes sender pub)
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096, 0);
  const idlen = Buffer.from([senderPubRaw.length]);
  const header = Buffer.concat([salt, rs, idlen, senderPubRaw]);

  return Buffer.concat([header, ciphertext]);
}

// Minimal single-step HKDF expand (RFC 5869 §2.3) for one block (len ≤ 32 for SHA-256)
function hkdfExpand(prk, info, len) {
  const mac = crypto.createHmac('sha256', prk);
  mac.update(info);
  mac.update(Buffer.from([0x01]));
  return mac.digest().slice(0, len);
}

// Send a Web Push notification to one subscription record.
// payload: plain JS object; will be JSON-stringified.
async function sendOnePush(sub, payload) {
  const payloadStr = JSON.stringify(payload);
  const url = new URL(sub.endpoint);
  const origin = url.origin;
  const vapidAuth = buildVapidJWT(origin);

  let body, contentEncoding;
  if (sub.keys && sub.keys.p256dh && sub.keys.auth) {
    body = await encryptPushPayload(payloadStr, sub.keys.p256dh, sub.keys.auth);
    contentEncoding = 'aes128gcm';
  } else {
    // No keys = can't send an encrypted body; send empty (some browsers accept, most don't)
    body = null;
  }

  return new Promise((resolve) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Authorization': vapidAuth,
        'TTL': '300',
        ...(body ? {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': contentEncoding,
          'Content-Length': body.length
        } : { 'Content-Length': '0' })
      }
    };
    const req = lib.request(options, (res) => {
      res.resume(); // drain
      resolve({ status: res.statusCode });
    });
    req.on('error', (err) => {
      console.error('[enderperl][push] request error:', err.message);
      resolve({ status: 0, error: err.message });
    });
    if (body) req.write(body);
    req.end();
  });
}

// Send push to ALL subscriptions for a given username. Stale/expired
// subscriptions (410 Gone) are pruned automatically.
async function sendPushToUser(toUsername, payload) {
  const key = String(toUsername).toLowerCase();
  const subs = pushSubs[key];
  if (!subs || subs.length === 0) return;

  const stillValid = [];
  await Promise.all(subs.map(async (sub) => {
    try {
      const result = await sendOnePush(sub, payload);
      if (result.status === 410 || result.status === 404) {
        console.log(`[enderperl][push] pruning stale sub for ${key} (${result.status})`);
      } else {
        stillValid.push(sub);
        console.log(`[enderperl][push] sent to ${key} -> ${result.status}`);
      }
    } catch (e) {
      console.error('[enderperl][push] error for', key, e.message);
      stillValid.push(sub); // keep on error, might be transient
    }
  }));

  if (stillValid.length !== subs.length) {
    pushSubs[key] = stillValid;
    savePushSubs();
  }
}

// ---------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------
const app = express();
app.use(express.json());
// Caching disabled on purpose: this is actively developed and re-deployed
// by copying files onto the host device, so a stale cached index.html/
// app.js/style.css on someone's phone has repeatedly caused "my changes
// aren't showing up" confusion. Every request always gets the current
// file from disk.
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  cacheControl: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
}));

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
    online: onlineByName.has(u.displayName.toLowerCase()),
    tag: u.tag || null
  }));
  res.json({ ok: true, users: list });
});

// Admin: set or clear a short label/tag on a user (e.g. "IC", "Technician"),
// shown next to their name everywhere they appear (presence list, admin
// panel). Purely cosmetic/organizational - has no effect on permissions.
app.post('/api/admin/tag', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { username, tag } = req.body || {};
  const key = username && String(username).toLowerCase();
  const user = key && users[key];
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  const cleanTag = tag ? String(tag).trim().slice(0, 24) : null;
  user.tag = cleanTag || null;
  saveJSON(USERS_FILE, users);
  addLog('USER_TAGGED', auth.rec.username, '-', `target: ${user.displayName} -> ${user.tag || '(cleared)'}`);
  broadcastPresence();
  res.json({ ok: true, username: user.displayName, tag: user.tag });
});

// Admin: permanently delete a user account (cannot delete an admin). Revokes
// their sessions and disconnects them immediately; their past chat messages
// stay in history as-is (deleting them would just be confusing - they'll
// still show under their old name), but they can sign up fresh as if new.
app.post('/api/admin/delete-user', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { username } = req.body || {};
  const key = username && String(username).toLowerCase();
  const user = key && users[key];
  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  if (user.isAdmin) return res.status(400).json({ ok: false, error: 'Cannot delete an admin' });

  delete users[key];
  saveJSON(USERS_FILE, users);

  Object.keys(tokens).forEach((t) => {
    if (tokens[t].username.toLowerCase() === key) delete tokens[t];
  });
  saveJSON(TOKENS_FILE, tokens);

  for (const [, s] of io.sockets.sockets) {
    if (s.data && s.data.username && s.data.username.toLowerCase() === key) {
      s.emit('force-disconnect', { reason: 'deleted' });
      s.disconnect(true);
    }
  }

  addLog('USER_DELETED', auth.rec.username, '-', `target: ${user.displayName}`);
  broadcastPresence();
  res.json({ ok: true, username: user.displayName });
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

// Admin: freeze or unfreeze chat and/or calls. While frozen, new chat
// messages and new call attempts are rejected server-side (existing
// history/active calls are untouched) and every client is told so it can
// disable its UI immediately.
app.post('/api/admin/freeze', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  const { chat, calls } = req.body || {};
  if (typeof chat === 'boolean') frozen.chat = chat;
  if (typeof calls === 'boolean') frozen.calls = calls;
  addLog('FREEZE_STATE', auth.rec.username, '-', `chat=${frozen.chat} calls=${frozen.calls}`);
  io.emit('freeze-state', frozen);
  res.json({ ok: true, frozen });
});

app.get('/api/freeze-state', (req, res) => {
  res.json({ ok: true, frozen });
});

// VAPID public key — clients need this to create a push subscription.
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ ok: true, publicKey: VAPID_PUBLIC_KEY });
});

// Save / update a push subscription for the authenticated user.
app.post('/api/push/subscribe', (req, res) => {
  const { token, subscription } = req.body || {};
  const rec = tokens[token];
  if (!rec) return res.status(401).json({ ok: false, error: 'Not authenticated' });
  if (!subscription || !subscription.endpoint) {
    return res.status(400).json({ ok: false, error: 'Missing subscription' });
  }
  const key = rec.username.toLowerCase();
  if (!pushSubs[key]) pushSubs[key] = [];
  // Replace any existing entry with the same endpoint (refresh / re-subscribe).
  const idx = pushSubs[key].findIndex(s => s.endpoint === subscription.endpoint);
  if (idx >= 0) {
    pushSubs[key][idx] = subscription;
  } else {
    pushSubs[key].push(subscription);
  }
  savePushSubs();
  console.log(`[enderperl][push] subscription saved for ${rec.username} (${pushSubs[key].length} total)`);
  res.json({ ok: true });
});

// Unsubscribe a specific endpoint (called when the user logs out or
// the browser unsubscribes on its own).
app.post('/api/push/unsubscribe', (req, res) => {
  const { token, endpoint } = req.body || {};
  const rec = tokens[token];
  if (!rec) return res.status(200).json({ ok: true }); // already gone, no-op
  const key = rec.username.toLowerCase();
  if (pushSubs[key] && endpoint) {
    pushSubs[key] = pushSubs[key].filter(s => s.endpoint !== endpoint);
    savePushSubs();
  }
  res.json({ ok: true });
});

// Admin: restart the server process. Spawns a fresh detached copy of the
// same start command, lets it bind, then exits this process - so unlike
// shutdown, the app comes back on its own a moment later.
app.post('/api/admin/restart', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  addLog('SERVER_RESTART', auth.rec.username, '-', 'initiated by admin via panel');
  io.emit('server-restarting', { by: auth.rec.username });
  res.json({ ok: true });
  console.log(`[enderperl] Restart requested by admin "${auth.rec.username}" - respawning in 1s.`);
  setTimeout(() => {
    const { spawn } = require('child_process');
    const child = spawn(process.argv[0], [path.join(__dirname, 'server.js')], {
      detached: true,
      stdio: 'inherit',
      env: process.env
    });
    child.unref();
    process.exit(0);
  }, 1000);
});

// Admin: shut down the entire Node process (stops the server for everyone).
// Warns every connected client first so they don't just see a silent drop,
// gives the response a moment to actually reach the admin's browser, then
// exits. Whoever is running `npm start` (e.g. in Termux) will need to start
// it again manually - this does not restart itself.
app.post('/api/admin/shutdown', (req, res) => {
  const auth = requireAdmin(req, res);
  if (!auth) return;
  addLog('SERVER_SHUTDOWN', auth.rec.username, '-', 'initiated by admin via panel');
  io.emit('server-shutdown', { by: auth.rec.username });
  res.json({ ok: true });
  console.log(`[enderperl] Shutdown requested by admin "${auth.rec.username}" - exiting in 1s.`);
  setTimeout(() => process.exit(0), 1000);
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

// Tracks usernames currently in an active (accepted) call, so a second
// incoming call to either party can be auto-rejected as "busy" instead of
// ringing forever or letting a single user join two calls at once.
const busyUsers = new Set(); // lowercase usernames

// When a tab refreshes, the socket disconnects and a brand-new one connects
// and re-joins a few hundred ms later. Without this, every refresh would
// briefly drop the user from onlineUsers and broadcast a presence update
// with them missing, then broadcast again once they rejoin - causing the
// "online count" to flicker for every other connected client. Instead, a
// disconnect starts a short grace timer; if the same username rejoins
// before it fires, the timer is cancelled and nothing is ever broadcast.
const DISCONNECT_GRACE_MS = 4000;
const disconnectGrace = new Map(); // username.toLowerCase() -> { timer, department }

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
    busy: busyUsers.has(u.username.toLowerCase()),
    bandwidthKbps: u.transmitting ? (u.bandwidthKbps || 0) : 0,
    bandwidthDownKbps: u.transmitting ? (u.bandwidthDownKbps || 0) : 0,
    tag: (users[u.username.toLowerCase()] && users[u.username.toLowerCase()].tag) || null
  }));
  const onlineNames = new Set(list.map(u => u.username.toLowerCase()));
  // Offline = any known user account not currently connected on any socket.
  const offline = Object.values(users)
    .filter(u => !onlineNames.has(u.displayName.toLowerCase()))
    .map(u => ({ username: u.displayName, isAdmin: !!u.isAdmin, blocked: !!u.blocked, tag: u.tag || null }));
  const adminOnline = list.some(u => u.isAdmin);
  // Total live voice bandwidth currently moving across all active calls,
  // for the admin panel's network-load readout.
  const totalUpKbps = list.reduce((sum, u) => sum + (u.bandwidthKbps || 0), 0);
  const totalDownKbps = list.reduce((sum, u) => sum + (u.bandwidthDownKbps || 0), 0);
  io.emit('presence', {
    online: list,
    offline,
    count: list.length,
    adminOnline,
    totalBandwidth: { upKbps: totalUpKbps, downKbps: totalDownKbps }
  });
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

    const isDeptChange = socket.data.department && socket.data.department !== finalDept;

    // If this username had a disconnect-grace timer pending (a quick page
    // refresh), cancel it now - nothing should ever have been broadcast as
    // "offline" for them, and this isn't really a fresh join either.
    const graceKey = finalUsername.toLowerCase();
    const graced = disconnectGrace.get(graceKey);
    if (graced) {
      clearTimeout(graced.timer);
      disconnectGrace.delete(graceKey);
    }

    // leave previous room if switching department
    if (isDeptChange) {
      socket.leave(socket.data.department);
    }

    socket.data.username = finalUsername;
    socket.data.department = finalDept;
    socket.data.isAdmin = isAdmin;
    socket.join(finalDept);

    onlineUsers.set(socket.id, { username: finalUsername, department: finalDept, isAdmin, transmitting: false, bandwidthKbps: 0, bandwidthDownKbps: 0 });
    addLog('CONNECT', finalUsername, finalDept, `socket ${socket.id}`);

    // Connects/department-switches are still recorded in the admin log
    // (above) and reflected instantly in the presence list - just no
    // longer posted into the chat itself, so chat stays purely conversation.

    broadcastPresence();
    socket.emit('joined', { server: SERVER_MAP[finalDept], department: finalDept });
    socket.emit('freeze-state', frozen);
  });

  socket.on('chat-message', ({ message }) => {
    const { username, department } = socket.data;
    if (!username || !department || !message) return;
    if (frozen.chat) {
      socket.emit('chat-blocked', { reason: 'Chat is currently frozen by an admin.' });
      return;
    }
    const entry = { username, message: String(message).slice(0, 2000), timestamp: new Date().toISOString() };
    chats[department].push(entry);
    if (chats[department].length > 2000) chats[department] = chats[department].slice(-2000);
    saveJSON(CHAT_FILES[department], chats[department]);
    addLog('MESSAGE', username, department, entry.message.slice(0, 100));
    io.to(department).emit('chat-message', entry);
  });

  socket.on('transmit-status', ({ active, kind, bandwidthKbps, bandwidthDownKbps }) => {
    const u = onlineUsers.get(socket.id);
    if (!u) return;
    u.transmitting = !!active;
    u.bandwidthKbps = active ? (Number(bandwidthKbps) || 0) : 0;
    u.bandwidthDownKbps = active ? (Number(bandwidthDownKbps) || 0) : 0;
    addLog(active ? 'TRANSMIT_START' : 'TRANSMIT_STOP', u.username, u.department, kind || 'voice');
    broadcastPresence();
  });

  // Periodic bandwidth-only update while a call is live, so the online panel
  // can show a roughly current kb/s without spamming the full presence list
  // and log on every tick.
  socket.on('transmit-bandwidth', ({ bandwidthKbps, bandwidthDownKbps }) => {
    const u = onlineUsers.get(socket.id);
    if (!u || !u.transmitting) return;
    u.bandwidthKbps = Number(bandwidthKbps) || 0;
    u.bandwidthDownKbps = Number(bandwidthDownKbps) || 0;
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

      if (evt === 'call-user' && frozen.calls) {
        socket.emit('call-blocked', { reason: 'Calls are currently frozen by an admin.' });
        return;
      }

      // If the person being called is already in an active call (with
      // anyone), tell the caller immediately instead of ringing forever.
      if (evt === 'call-user' && payload.to && busyUsers.has(String(payload.to).toLowerCase())) {
        console.log(`[enderperl][signal] call-user from=${from} to=${payload.to} -> BUSY`);
        addLog('CALL_BUSY', from, department, `to ${payload.to} (already on a call)`);
        socket.emit('call-busy', { from: payload.to });
        return;
      }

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

      // Mark both parties busy the moment the callee accepts; clear it the
      // moment either side ends, rejects, or cancels.
      if (evt === 'call-accept') {
        busyUsers.add(String(from).toLowerCase());
        busyUsers.add(String(payload.to).toLowerCase());
        broadcastPresence();
      } else if (evt === 'call-end' || evt === 'call-reject' || evt === 'call-cancel') {
        busyUsers.delete(String(from).toLowerCase());
        busyUsers.delete(String(payload.to).toLowerCase());
        broadcastPresence();
      }

      if (target) target.emit(evt, { ...payload, from });

      // For incoming calls: also fire a Web Push so the notification appears
      // even if the callee's tab is closed / backgrounded.  We send it
      // regardless of whether target exists (no socket = definitely need push;
      // has socket = push is a belt-and-suspenders backup for backgrounded tabs).
      if (evt === 'call-user' && payload.to) {
        sendPushToUser(payload.to, {
          type: 'INCOMING_CALL',
          from,
          department
        }).catch(() => {}); // fire-and-forget
      }
    });
  });

  socket.on('disconnect', () => {
    const u = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    if (!u) return;

    const key = u.username.toLowerCase();
    // If this user still has another active socket (e.g. a second tab),
    // the presence list is unaffected - no need for a grace timer at all.
    const stillOnlineElsewhere = Array.from(onlineUsers.values())
      .some(o => o.username.toLowerCase() === key);
    if (stillOnlineElsewhere) {
      return;
    }
    busyUsers.delete(key);

    // Otherwise, hold off telling everyone they went offline for a few
    // seconds in case this is just a page refresh reconnecting. See
    // disconnectGrace comment above onlineUsers for why.
    const timer = setTimeout(() => {
      disconnectGrace.delete(key);
      addLog('DISCONNECT', u.username, u.department);
      broadcastPresence();
    }, DISCONNECT_GRACE_MS);
    disconnectGrace.set(key, { timer, department: u.department });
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
