# Enderperl — Android APK via GitHub Actions

This repo builds a real installable `.apk` automatically every time you push to `main`.
The APK is a thin Android shell (via Capacitor) that opens your Enderperl server's
LAN address full-screen, like a native app — calls, push notifications, and the
home-screen icon all work the same as the PWA, but it installs as a normal `.apk`,
no Chrome/"Add to Home Screen" needed.

## 1. One-time setup before your first push

Edit **`capacitor.config.json`** and change the `server.url` field to the LAN IP
of the device that will run `npm start` (the "host" / server device):

```json
"server": {
  "url": "https://192.168.1.50:3443"
}
```

Find that IP on the host device with `ipconfig` (Windows) or `ip addr` / `ifconfig`
(Linux/Termux). It must be reachable from the phone installing the APK — same WiFi.

> Note: if your host's IP changes later (new router, DHCP renewal, etc.), update
> this file and push again — the next build will pick up the new address.
> A future improvement would be adding a "Server address" settings screen inside
> the app instead of hardcoding it, so it never needs a rebuild.

## 2. Push to GitHub

```bash
git init
git add .
git commit -m "Enderperl APK build setup"
git branch -M main
git remote add origin https://github.com/<your-username>/<your-repo>.git
git push -u origin main
```

## 3. Download the APK

After pushing, go to your repo on GitHub → **Actions** tab → open the latest
"Build Android APK" run → wait for it to finish (a few minutes) → download the
**`enderperl-debug-apk`** artifact at the bottom of the run page.

Alternatively, check the repo's **Releases** page — the workflow also publishes
the same APK to a release tagged `latest-build`, which is easier to open directly
from a phone browser.

## 4. Install on Android

1. Transfer the `.apk` to the phone (download link, USB, etc.)
2. Tap it. Android will warn about "installing from unknown sources" — allow it
   for your browser/file manager once.
3. Since the server uses a self-signed certificate, the in-app WebView will show
   a security warning the first time it loads — this is expected for a LAN-only
   self-signed setup.

## 5. Run the server

On the host device:

```bash
npm install
npm run gen-cert
npm start
```

Then open the installed Enderperl app on any phone on the same WiFi.

## Notes / limitations

- This is a **debug** build (unsigned for release, but installable). For wider
  distribution you'd want a signed release build — ask if you want the workflow
  extended to produce a signed release APK using GitHub Secrets for the keystore.
- Background push notifications (calls while the app is fully closed) only work
  while the phone is on the same WiFi as the host, since Enderperl has no
  internet-based push relay — by design, for LAN-only privacy.
