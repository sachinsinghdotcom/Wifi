// server.js — tiny signaling server for the LAN push-to-talk app.
// It does NOT carry audio. Audio goes device-to-device directly via WebRTC.
// This just helps two devices on the same WiFi find each other and
// exchange the small handshake messages needed to start that direct link.

const http = require('http');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const PORT = process.env.PORT || 8080;

// --- minimal static file server for the client app ---
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  let filePath = req.url === '/' ? '/index.html' : req.url;
  filePath = path.join(__dirname, 'public', filePath);
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

// --- signaling over WebSocket ---
const wss = new WebSocket.Server({ server });

// peers: id -> { ws, name }
const peers = new Map();

function broadcastPeerList() {
  const list = Array.from(peers.entries()).map(([id, p]) => ({ id, name: p.name }));
  const msg = JSON.stringify({ type: 'peer-list', peers: list });
  for (const p of peers.values()) {
    if (p.ws.readyState === WebSocket.OPEN) p.ws.send(msg);
  }
}

wss.on('connection', (ws) => {
  let myId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'register') {
      myId = msg.id;
      peers.set(myId, { ws, name: msg.name || 'Unknown' });
      broadcastPeerList();
      return;
    }

    // Relay WebRTC signaling (offer/answer/ice) directly to the target peer
    if (['offer', 'answer', 'ice', 'ring', 'end'].includes(msg.type) && msg.to) {
      const target = peers.get(msg.to);
      if (target && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(JSON.stringify({ ...msg, from: myId }));
      }
      return;
    }
  });

  ws.on('close', () => {
    if (myId) {
      peers.delete(myId);
      broadcastPeerList();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Signaling server running.`);
  console.log(`On THIS device, open: http://localhost:${PORT}`);
  console.log(`On OTHER devices (same WiFi), open: http://<this-computer's-LAN-IP>:${PORT}`);
  console.log(`Find your LAN IP with: ifconfig (Mac/Linux) or ipconfig (Windows)`);
});
