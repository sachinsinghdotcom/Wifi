# Enderperl

Local ASRS / Dispatch communication terminal — chat + live voice/video.
Designed by **Sachin Singh**.

Runs entirely on your own PC or phone (Termux). It only listens on your
local WiFi network — there is no internet/cloud component, nothing leaves
your network.

---

## 1. Install

You need **Node.js** (v16+).

### On a PC
Install Node.js from https://nodejs.org, then:
```bash
cd enderperl
npm install
npm start
```

### On Android (Termux)
```bash
pkg update && pkg install nodejs
cd enderperl
npm install
npm start
```

You'll see:
```
[enderperl] HTTP listening:  http://localhost:3000
```

## 2. Open it

- On the **same device** running the server: open `http://localhost:3000`
- On **other phones/PCs on the same WiFi**: find the host's LAN IP
  (`ipconfig` on Windows, `ifconfig`/`ip addr` on Linux/Mac, `ifconfig` in Termux)
  and open `http://<that-ip>:3000` — e.g. `http://192.168.1.42:3000`

This only works when devices are on the **same WiFi/local network** as the
machine running `npm start`. It is not reachable from the internet.

## 3. Camera/mic note (important for multi-device calls)

Browsers only allow camera/mic access on `http://localhost` or on a secure
`https://` connection. So:
- On the **same device as the server**, plain `http://localhost:3000` works fine for camera/mic.
- From **other devices** on the WiFi (e.g. testing ASRS phone ↔ Dispatch PC), you need HTTPS:
  ```bash
  npm run gen-cert
  npm start
  ```
  Then open `https://<host-LAN-IP>:3443` on the other device and accept the
  one-time "not secure" certificate warning (it's a self-signed cert for
  your own LAN, this is expected and safe on a private network).

## 4. How it works

- **Login**: enter your name, pick a department (ASRS / Dispatch), enter a password.
  - ASRS → Server 1, Dispatch → Server 2 (shown automatically).
  - The **first time** a name is used, that password is saved for it.
    Using the same name later with a **different** password is rejected.
- **Remembers your device**: after logging in once, the browser stores a
  session token and logs you back in automatically next time — no need to
  re-enter your password on that device.
- **Chat**: text messages are saved per department and reload on login.
- **Voice/Video**: tap "Start Camera (Back)" to enable your back camera +
  mic, then tap "Call" next to anyone online in your department. Calls are
  peer-to-peer live only — **nothing video/audio is recorded or stored**.
- **Live indicators**: a blinking red dot appears next to anyone currently
  transmitting voice/video, in the online list and on the call panel.
- **Connectivity bar**: shows connection status to the server, how many
  people are online, and whether the admin is online.
- **Admin**: log in as `admin` / `admin#123` to unlock a "Logs" button — the
  only way to view the system log (logins, connects/disconnects, calls,
  messages). Regular users never see this.

## 5. Data storage

Everything is stored as plain JSON files in `./data/` next to the server:
- `users.json` — usernames + hashed passwords (never plaintext)
- `tokens.json` — remembered-device sessions
- `chat_asrs.json` / `chat_dispatch.json` — chat history per department
- `logs.json` — full system log (admin-only viewing)

To reset everything, stop the server and delete the `data` folder.
