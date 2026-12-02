# MomentPages — real MVP

Tiny interactive gift websites (digital love letters, proposals, birthdays, Christmas and more) with photos, videos and music, shared by one short link.

## What is real now

- **Backend** (`server.js`, Node built-ins only — no `npm install` needed):
  - `POST /api/pages` creates a page and returns a short slug like `/p/mia-99e735`.
  - `GET /api/pages/:slug` returns the page data.
  - Uploaded media (sent as data URLs by the builder) is stored as real files in `uploads/` and served at `/uploads/...`.
  - Pages are stored in `data/pages.json`.
- **Frontend** (`index.html`): homepage with occasions + interactive template previews, separate step-by-step builder with device uploads, live preview, short-link generation, recipient view at `/p/:slug`. If the API is unreachable (e.g. opening the file directly), it falls back to an encoded hash link so the preview still works.

## Run locally

```bash
cd momentpages
node server.js
# open http://localhost:4173
```

## Setup for public launch

Done in code: SEO occasion routes (`/digital-love-letter`, `/proposal-website`, `/christmas-gift-website`, `/birthday-surprise-website`, `/anniversary-gift`) with per-route title/meta, upload safety (media allowlist + per-file caps: image 8 MB, audio 15 MB, video 40 MB), page deletion with edit token, and deploy configs (`Dockerfile`, `render.yaml`, `Procfile`).

Your steps:

1. **Push to GitHub** — create a repo (e.g. `Aryan96jh/momentpages`) and push this folder. `data/` and `uploads/` are gitignored.
2. **Deploy** — on Render: New → Web Service → connect the repo (it reads `render.yaml`). Railway/Fly.io work too (Dockerfile included). Note: free tiers may wipe disk on redeploy — fine for testing, not for real users.
3. **Domain** — `momentpages.com/.in/.app` showed no DNS records on 2026-12-02 (verify at a registrar before buying). Point the domain at the host and enable HTTPS.
4. **Move storage off disk before real users** — swap `data/pages.json` for Neon Postgres and `uploads/` for Cloudflare R2 so pages/media survive redeploys.
5. **Later** — accounts/edit-after-send, QR codes, password-protected pages, Christmas/Birthday templates, payments only after a user base exists (media stays free for now).

## Templates

1. **A Little Universe** (digital love letter) — starry scenes, notes, quiz, letter, memory stars, final secret.
2. **Lyric Film Proposal** — song-synced lines, photo/video cues, finale speech.
3. **Little World** (long-distance/comfort) — door, mood café, flowers, teddy, rainy room, memory train, theatre.

No private content from the original personal sites is included.
