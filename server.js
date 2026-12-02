// MomentPages real MVP server — Node built-ins only (no npm install needed).
// Serves the app, stores uploaded media on disk, and gives every page a short link.
// Production swaps (later): data/pages.json -> Neon Postgres, uploads/ -> Cloudflare R2.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = process.env.PORT || 4173;
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data', 'pages.json');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, 'uploads');
const MAX_BODY = 60 * 1024 * 1024; // 60 MB JSON (base64 media included)

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '{}');

function readPages() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; }
}
function writePages(pages) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(pages, null, 2));
}
function slugify(name) {
  const base = String(name || 'moment').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'moment';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/webm': '.webm' };

const CAPS = { image: 8 * 1024 * 1024, audio: 15 * 1024 * 1024, video: 40 * 1024 * 1024 };
// Replace any data: URL in the page data with a stored /uploads/ file.
// Safety: only allowlisted media types, with per-file size caps; anything else is dropped.
function storeMedia(value) {
  if (typeof value !== 'string') return value;
  return value.replace(/data:([a-z0-9/+.-]+);base64,([A-Za-z0-9+/=]+)/gi, (match, mime, b64) => {
    const type = mime.toLowerCase();
    const ext = EXT[type];
    if (!ext) return '';
    const buf = Buffer.from(b64, 'base64');
    const cap = type.startsWith('image/') ? CAPS.image : type.startsWith('audio/') ? CAPS.audio : CAPS.video;
    if (buf.length > cap) return '';
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    return `/uploads/${name}`;
  });
}
function storePageData(data) {
  const out = {};
  for (const [k, v] of Object.entries(data)) out[k] = storeMedia(v);
  return out;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg' };
function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, JSON.stringify({ error: 'not found' }));
    send(res, 200, buf, MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  // Create a page -> short slug
  if (req.method === 'POST' && pathname === '/api/pages') {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!data.recipient || !data.sender || !data.template) return send(res, 400, JSON.stringify({ error: 'recipient, sender and template are required' }));
        const pages = readPages();
        let slug = slugify(data.recipient);
        while (pages[slug]) slug = slugify(data.recipient);
        const editToken = crypto.randomBytes(16).toString('hex');
        pages[slug] = { slug, createdAt: new Date().toISOString(), editToken, data: storePageData(data) };
        writePages(pages);
        send(res, 201, JSON.stringify({ slug, url: `/p/${slug}`, editToken }));
      } catch (e) { send(res, 400, JSON.stringify({ error: 'invalid request' })); }
    });
    return;
  }

  // Fetch a page by slug
  const apiMatch = pathname.match(/^\/api\/pages\/([a-z0-9-]+)$/);
  if (req.method === 'GET' && apiMatch) {
    const page = readPages()[apiMatch[1]];
    if (!page) return send(res, 404, JSON.stringify({ error: 'page not found' }));
    return send(res, 200, JSON.stringify(page.data));
  }

  // Delete a page (requires the edit token issued at creation)
  if (req.method === 'DELETE' && apiMatch) {
    const pages = readPages();
    const page = pages[apiMatch[1]];
    if (!page) return send(res, 404, JSON.stringify({ error: 'page not found' }));
    if (req.headers['x-edit-token'] !== page.editToken) return send(res, 403, JSON.stringify({ error: 'invalid edit token' }));
    delete pages[apiMatch[1]];
    writePages(pages);
    return send(res, 200, JSON.stringify({ deleted: true }));
  }

  // Uploaded media
  if (pathname.startsWith('/uploads/')) {
    const file = path.join(UPLOAD_DIR, path.basename(pathname));
    return sendFile(res, file);
  }

  // SEO occasion routes: same app shell, keyword title/meta per occasion
  const SEO = {
    '/digital-love-letter': { title: 'Digital Love Letter Website with Photos, Videos & Music | MomentPages', desc: 'Create a digital love letter website with photos, videos and music. Preview it live and share one private link — no app to download.' },
    '/proposal-website': { title: 'Proposal Website with Your Song & Photos | MomentPages', desc: 'Make a proposal website where your song becomes a film, line by line, until your words begin. Free to create and preview.' },
    '/christmas-gift-website': { title: 'Christmas Gift Website — Send a Surprise by Link | MomentPages', desc: 'Send a Christmas gift website with photos, videos and music by one private link. No app, no postage — it opens on their phone.' },
    '/birthday-surprise-website': { title: 'Birthday Surprise Website with Photos & Music | MomentPages', desc: 'Create a birthday surprise website with photos, videos and music, shared by one private link they open on their phone.' },
    '/anniversary-gift': { title: 'Anniversary Gift Website — Your Story in One Link | MomentPages', desc: 'Turn your story into an anniversary gift website with memory photos, your song and a letter, shared by one private link.' }
  };
  if (SEO[pathname]) {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
      .replace(/<title>.*?<\/title>/, `<title>${SEO[pathname].title}</title>`)
      .replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${SEO[pathname].desc}" />`);
    return send(res, 200, html, 'text/html; charset=utf-8');
  }

  // Recipient short link + homepage both serve the app shell
  if (pathname === '/' || pathname === '/index.html' || /^\/p\/[a-z0-9-]+$/.test(pathname)) {
    return sendFile(res, path.join(ROOT, 'index.html'));
  }

  send(res, 404, JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => console.log(`MomentPages running at http://localhost:${PORT}`));
