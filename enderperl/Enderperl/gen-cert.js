/**
 * Generates a self-signed TLS certificate for LAN HTTPS access
 * (camera/mic require a secure context on devices other than the host).
 * Run once: `npm run gen-cert`. Output goes to ./certs/{cert.pem,key.pem}.
 */
const fs = require('fs');
const path = require('path');
const selfsigned = require('selfsigned');

const CERTS_DIR = path.join(__dirname, 'certs');
if (!fs.existsSync(CERTS_DIR)) fs.mkdirSync(CERTS_DIR, { recursive: true });

const attrs = [{ name: 'commonName', value: 'enderperl.local' }];
const pems = selfsigned.generate(attrs, {
  days: 3650,
  keySize: 2048,
  extensions: [
    { name: 'basicConstraints', cA: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' }
      ]
    }
  ]
});

fs.writeFileSync(path.join(CERTS_DIR, 'cert.pem'), pems.cert);
fs.writeFileSync(path.join(CERTS_DIR, 'key.pem'), pems.private);

console.log('[enderperl] Self-signed certificate generated in ./certs/');
console.log('[enderperl] Run "npm start" again, then open https://<host-LAN-IP>:3443 from other devices.');
