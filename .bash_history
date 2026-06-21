npm start
pkg install nodejs
ls
node server.js
npm start 
cd node.js
cd server.js
exit
ls
server.js
cat server.js
npm
npm run
npm start
cp -r /sdcard/Download/ptt-app ~/ptt-app
cd ~/ptt-app
exit
npm install
pkg install npm
npm start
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
});
// --- signaling over WebSocket ---
const wss = new WebSocket.Server({ server });
// peers: id -> { ws, name }
const peers = new Map();
function broadcastPeerList() {   const list = Array.from(peers.entries()).map(([id, p]) => ({ id, name: p.name }));
}
wss.on('connection', (ws) => {
});
server.listen(PORT, () => {
});
clr
clear
pkg install nodejs -y
node -v
pkg install termux-tools -y
termux-setup-storage
cp -r /sdcard/Download/ptt-app ~/ptt-app
cd ~/ptt-app
pkg install termux-tools -y
termux-setup-storage
cp -r /sdcard/Download/ptt-app ~/ptt-app
cd ~/ptt-app
ls
cd downloads
npm start
cleqr
clear
exit
cd
ls
cd storage
ls
cd downloads
ls
cd enderperl
ls
cd Enderperl
ls
npm start
npm install
cd ~/enderperl
rm -rf data
npm start
cd ~/enderperl
rm -rf data
npm start
