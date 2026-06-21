/**
 * Enderperl - gen-cert.js
 * Generates a self-signed HTTPS certificate so that other devices on the
 * same network can use camera/microphone (browsers block getUserMedia on
 * plain http:// for any host other than "localhost").
 *
 * Run once:   npm run gen-cert
 * Then start: npm start
 * The server will automatically also listen on https:// if certs exist.
 */
const fs = require('fs');
const path = require('path');
const selfsigned = require('selfsigned');

const certDir = path.join(__dirname, 'certs');
if (!fs.existsSync(certDir)) fs.mkdirSync(certDir);

const attrs = [{ name: 'commonName', value: 'enderperl.local' }];
const pems = selfsigned.generate(attrs, {
  days: 3650,
  keySize: 2048,
  extensions: [{ name: 'basicConstraints', cA: true }]
});

fs.writeFileSync(path.join(certDir, 'key.pem'), pems.private);
fs.writeFileSync(path.join(certDir, 'cert.pem'), pems.cert);

console.log('Self-signed certificate created in ./certs');
console.log('Start the server with "npm start" - it will listen on https:// too.');
console.log('On other devices, open https://<this-PC-LAN-IP>:3443 and accept the security warning.');
