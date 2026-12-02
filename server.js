// MomentPages real MVP server — Node built-ins only (no npm install needed).
// Serves the app and gives every page a short link.
//
// Storage: disk by default (data/pages.json + uploads/).
// Set DATABASE_URL (Neon Postgres connection string) to store pages in Neon,
// and the R2_* variables to store uploaded media in Cloudflare R2.
// With those set, user pages survive redeploys on hosts with ephemeral disks.
// See STORAGE.md for the setup steps. Secrets belong in host env vars only.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PORT = process.env.PORT || 4173;
const DATA_FILE = process.env.DATA_FILE || path.join(ROOT, 'data', 'pages.json');
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(ROOT, 'uploads');
const MAX_BODY = 60 * 1024 * 1024; // 60 MB JSON (base64 media included)

const DATABASE_URL = process.env.DATABASE_URL || '';
const R2 = {
  accountId: process.env.R2_ACCOUNT_ID || '',
  accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  bucket: process.env.R2_BUCKET || '',
  publicUrl: (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '')
};
const USE_DB = Boolean(DATABASE_URL);
const USE_R2 = Boolean(R2.accountId && R2.accessKeyId && R2.secretAccessKey && R2.bucket && R2.publicUrl);

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, '{}');

function readPages() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { return {}; }
}
function writePages(pages) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(pages, null, 2));
}

// --- Neon Postgres over its HTTP API (no driver dependency) ---
async function neonQuery(query, params = []) {
  const host = new URL(DATABASE_URL).host;
  const res = await fetch(`https://${host}/sql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': DATABASE_URL },
    body: JSON.stringify({ query, params })
  });
  if (!res.ok) throw new Error(`Neon query failed: ${res.status}`);
  return res.json();
}
let dbReady = null;
function ensureDb() {
  if (!dbReady) {
    dbReady = neonQuery('CREATE TABLE IF NOT EXISTS pages (slug TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), edit_token TEXT NOT NULL, data JSONB NOT NULL)')
      .catch(err => { dbReady = null; throw err; });
  }
  return dbReady;
}

// Page storage: Neon when DATABASE_URL is set, disk otherwise.
// On a Neon error we log and fall back to disk so page creation never hard-fails.
async function getPage(slug) {
  if (USE_DB) {
    try {
      await ensureDb();
      const out = await neonQuery('SELECT data, edit_token FROM pages WHERE slug = $1', [slug]);
      const row = out.rows && out.rows[0];
      if (row) return { data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data, editToken: row.edit_token };
      return null;
    } catch (err) { console.error('Neon getPage failed, using disk:', err.message); }
  }
  const page = readPages()[slug];
  return page ? { data: page.data, editToken: page.editToken } : null;
}
async function insertPage(slug, editToken, data) {
  if (USE_DB) {
    try {
      await ensureDb();
      const out = await neonQuery('INSERT INTO pages (slug, edit_token, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (slug) DO NOTHING RETURNING slug', [slug, editToken, JSON.stringify(data)]);
      return Boolean(out.rows && out.rows[0]); // false = slug taken
    } catch (err) { console.error('Neon insertPage failed, using disk:', err.message); }
  }
  const pages = readPages();
  if (pages[slug]) return false;
  pages[slug] = { slug, createdAt: new Date().toISOString(), editToken, data };
  writePages(pages);
  return true;
}
async function deletePage(slug) {
  if (USE_DB) {
    try {
      await ensureDb();
      await neonQuery('DELETE FROM pages WHERE slug = $1', [slug]);
      return;
    } catch (err) { console.error('Neon deletePage failed, using disk:', err.message); }
  }
  const pages = readPages();
  delete pages[slug];
  writePages(pages);
}

function slugify(name) {
  const base = String(name || 'moment').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'moment';
  return `${base}-${crypto.randomBytes(3).toString('hex')}`;
}
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/webm': '.webm' };

// --- Cloudflare R2 upload (S3 SigV4 signed with Node crypto, no SDK) ---
function sha256hex(data) { return crypto.createHash('sha256').update(data).digest('hex'); }
function hmac(key, data) { return crypto.createHmac('sha256', key).update(data).digest(); }
async function r2Put(name, buf, contentType) {
  const host = `${R2.accountId}.r2.cloudflarestorage.com`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(buf);
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', `/${R2.bucket}/${name}`, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  let key = hmac(`AWS4${R2.secretAccessKey}`, dateStamp);
  key = hmac(key, 'auto'); key = hmac(key, 's3'); key = hmac(key, 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
  const res = await fetch(`https://${host}/${R2.bucket}/${name}`, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${R2.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    },
    body: buf
  });
  if (!res.ok) throw new Error(`R2 upload failed: ${res.status}`);
  return `${R2.publicUrl}/${name}`;
}

const CAPS = { image: 8 * 1024 * 1024, audio: 15 * 1024 * 1024, video: 40 * 1024 * 1024 };
// Replace any data: URL in the page data with a stored media file (R2 or /uploads/).
// Safety: only allowlisted media types, with per-file size caps; anything else is dropped.
async function storeMedia(value) {
  if (typeof value !== 'string') return value;
  const re = /data:([a-z0-9/+.-]+);base64,([A-Za-z0-9+/=]+)/gi;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(value)) !== null) {
    out += value.slice(last, m.index);
    last = m.index + m[0].length;
    const type = m[1].toLowerCase();
    const ext = EXT[type];
    if (!ext) continue;
    const buf = Buffer.from(m[2], 'base64');
    const cap = type.startsWith('image/') ? CAPS.image : type.startsWith('audio/') ? CAPS.audio : CAPS.video;
    if (buf.length > cap) continue;
    const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    if (USE_R2) {
      try { out += await r2Put(name, buf, type); continue; }
      catch (err) { console.error('R2 upload failed, using disk:', err.message); }
    }
    fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
    out += `/uploads/${name}`;
  }
  out += value.slice(last);
  return out;
}
async function storePageData(data) {
  const out = {};
  for (const [k, v] of Object.entries(data)) out[k] = await storeMedia(v);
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

  // Health + active storage backends (for deploy verification)
  if (req.method === 'GET' && pathname === '/healthz') {
    return send(res, 200, JSON.stringify({ ok: true, pages: USE_DB ? 'neon' : 'disk', media: USE_R2 ? 'r2' : 'disk' }));
  }

  // Create a page -> short slug
  if (req.method === 'POST' && pathname === '/api/pages') {
    const chunks = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
    req.on('end', async () => {
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!data.recipient || !data.sender || !data.template) return send(res, 400, JSON.stringify({ error: 'recipient, sender and template are required' }));
        const stored = await storePageData(data);
        const editToken = crypto.randomBytes(16).toString('hex');
        let slug = slugify(data.recipient);
        while (!(await insertPage(slug, editToken, stored))) slug = slugify(data.recipient);
        send(res, 201, JSON.stringify({ slug, url: `/p/${slug}`, editToken }));
      } catch (e) { send(res, 400, JSON.stringify({ error: 'invalid request' })); }
    });
    return;
  }

  // Fetch a page by slug
  const apiMatch = pathname.match(/^\/api\/pages\/([a-z0-9-]+)$/);
  if (req.method === 'GET' && apiMatch) {
    getPage(apiMatch[1]).then(page => {
      if (!page) return send(res, 404, JSON.stringify({ error: 'page not found' }));
      return send(res, 200, JSON.stringify(page.data));
    }).catch(() => send(res, 500, JSON.stringify({ error: 'server error' })));
    return;
  }

  // Delete a page (requires the edit token issued at creation)
  if (req.method === 'DELETE' && apiMatch) {
    getPage(apiMatch[1]).then(async page => {
      if (!page) return send(res, 404, JSON.stringify({ error: 'page not found' }));
      if (req.headers['x-edit-token'] !== page.editToken) return send(res, 403, JSON.stringify({ error: 'invalid edit token' }));
      await deletePage(apiMatch[1]);
      return send(res, 200, JSON.stringify({ deleted: true }));
    }).catch(() => send(res, 500, JSON.stringify({ error: 'server error' })));
    return;
  }

  // Uploaded media (disk mode; in R2 mode media URLs point at R2 directly)
  if (pathname.startsWith('/uploads/')) {
    const file = path.join(UPLOAD_DIR, path.basename(pathname));
    return sendFile(res, file);
  }

  // Google Search Console ownership verification file
  if (pathname === '/googleeafef2c40c158785.html') {
    return send(res, 200, 'google-site-verification: googleeafef2c40c158785.html', 'text/html; charset=utf-8');
  }

  const baseUrl = `https://${req.headers.host || 'yapfi.tech'}`;

  // robots.txt + sitemap.xml for search engines
  if (pathname === '/robots.txt') {
    return send(res, 200, `User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /p/\nDisallow: /uploads/\n\nSitemap: ${baseUrl}/sitemap.xml\n`, 'text/plain; charset=utf-8');
  }
  if (pathname === '/sitemap.xml') {
    const paths = ['/', '/digital-love-letter', '/proposal-website', '/christmas-gift-website', '/birthday-surprise-website', '/anniversary-gift'];
    const urls = paths.map(pth => `  <url><loc>${baseUrl}${pth === '/' ? '/' : pth}</loc><lastmod>2026-12-02</lastmod></url>`).join('\n');
    return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`, 'application/xml; charset=utf-8');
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
      .replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${SEO[pathname].desc}" />`)
      .replace(/<link rel="canonical" href=".*?" \/>/, `<link rel="canonical" href="${baseUrl}${pathname}" />`)
      .replace(/<meta property="og:url" content=".*?" \/>/, `<meta property="og:url" content="${baseUrl}${pathname}" />`)
      .replace(/<meta property="og:title" content=".*?" \/>/, `<meta property="og:title" content="${SEO[pathname].title}" />`)
      .replace(/<meta property="og:description" content=".*?" \/>/, `<meta property="og:description" content="${SEO[pathname].desc}" />`);
    return send(res, 200, html, 'text/html; charset=utf-8');
  }

  // Recipient short links serve the shell but stay out of search indexes
  if (/^\/p\/[a-z0-9-]+$/.test(pathname)) {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
      .replace(/<link rel="canonical" href=".*?" \/>\n?/, '')
      .replace('</head>', '  <meta name="robots" content="noindex,nofollow" />\n</head>');
    return send(res, 200, html, 'text/html; charset=utf-8');
  }

  if (pathname === '/' || pathname === '/index.html') {
    return sendFile(res, path.join(ROOT, 'index.html'));
  }

  send(res, 404, JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => console.log(`MomentPages running at http://localhost:${PORT} (pages: ${USE_DB ? 'neon' : 'disk'}, media: ${USE_R2 ? 'r2' : 'disk'})`));
