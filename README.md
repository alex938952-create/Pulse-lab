# PulseLab — camera PPG heart-rate estimate

Static site: HTML + CSS + vanilla JS. No build step, no dependencies, no backend.
**Experimental wellness estimate. Not a medical device. Not clinically validated.**

## Files
`index.html`, `styles.css`, `app.js`, `manifest.webmanifest`, `sw.js`, `favicon.svg`, `README.md`, `PRIVACY.md`

## How it measures
Rear camera + torch, fingertip over lens. Per frame: mean red value of the centre crop → resample to 30 Hz → detrend (1 s) + smooth (0.13 s) → autocorrelation and peak detection. BPM is shown only if both agree, rhythm is regular and quality ≥ 55%. The final result needs enough reliable one-second estimates; otherwise it is rejected and not saved.

## Run locally
```bash
cd pulselab
python3 -m http.server 8000     # then open http://localhost:8000
```
`localhost` counts as secure, so the camera works on your computer. Phones need **HTTPS**.

## Test on Android
1. Deploy over HTTPS (below) or use a tunnel: `npx localtunnel --port 8000`.
2. Open the HTTPS link in Chrome on Android, allow the camera.
3. Cover lens **and** flashlight, press lightly, stay still. Try 30 s first.
4. Chrome menu → "Install app" for the PWA.
If the torch is unsupported, the app says so; accuracy drops. iOS Safari generally has no torch control.

## Deploy with HTTPS
Upload the folder to any static host: Netlify (drag-drop), Cloudflare Pages, Vercel, or GitHub Pages. They provide HTTPS automatically. Bump `CACHE` in `sw.js` after each update.

## Accuracy validation (required before trusting results)
Compare at least 30 resting measurements per person against an ECG or a validated pulse oximeter taken at the same time. Report mean error and the rejection rate. Test different phones, skin tones, and lighting. Until then, make no accuracy claims.

## Scalability
Being fully static and client-side, it can be served from a CDN, and all signal processing runs on the user's device. This has **not** been load-tested, so no million-user claim is made. If a backend is added later, keep it separate and require explicit consent for any upload.
