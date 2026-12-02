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
    const paths = ['/', '/online-greeting-card', '/love-letter', '/digital-love-letter', '/proposal-website', '/christmas-letter', '/christmas-gift-website', '/birthday-surprise-website', '/anniversary-gift'];
    const urls = paths.map(pth => `  <url><loc>${baseUrl}${pth === '/' ? '/' : pth}</loc><lastmod>2026-12-02</lastmod></url>`).join('\n');
    return send(res, 200, `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`, 'application/xml; charset=utf-8');
  }

  // SEO landing routes: same app shell, unique keyword content per search intent
  function renderSeoLanding(page) {
    const cards = page.cards.map(([title, text]) => `<article><h3>${title}</h3><p>${text}</p></article>`).join('');
    const examples = page.examples.map(item => `<li>${item}</li>`).join('');
    const faq = page.faq.map(([q, a]) => `<article class="faq-item"><h3>${q}</h3><p>${a}</p></article>`).join('');
    const related = page.related.map(([href, label]) => `<a href="${href}">${label}</a>`).join('');
    return `<section id="seoLanding" class="shell seo-landing"><div class="seo-card"><p class="kicker">${page.kicker}</p><h2>${page.heading}</h2><p>${page.intro}</p><div class="seo-grid">${cards}</div><h3>${page.examplesTitle}</h3><ul>${examples}</ul><div class="seo-faq">${faq}</div><p style="margin-top:18px"><a class="btn rose" href="${page.ctaHref}" style="text-decoration:none">${page.ctaLabel}</a></p><nav class="seo-related" aria-label="Related MomentPages pages">${related}</nav></div></section>`;
  }
  function renderFaqSchema(page) {
    return `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: page.faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) })}</script>`;
  }
  const SEO = {
    '/online-greeting-card': {
      title: 'Online Greeting Card with Photos, Videos & Music | MomentPages',
      desc: 'Send an online greeting card as a tiny interactive website with photos, videos, music and your message. Preview free and share one private link.',
      h1: 'Send an <span>online greeting card</span> they open like a gift.',
      lead: 'MomentPages turns a greeting card into a tiny private website: your message, photos, videos and song unfold on their phone from one link.',
      kicker: 'Online greeting card maker',
      heading: 'More personal than a normal e-card',
      intro: 'A normal online greeting card is often one image and a short line. MomentPages lets you build a small experience instead: a message that unfolds, memories they can tap through, and a final note that feels made only for them.',
      cards: [['Add your message', 'Write the greeting in your own words, then preview exactly how it opens before you send it.'], ['Photos, videos and music', 'Upload the moments that make the card personal, from favourite photos to a song that already means something.'], ['Send one private link', 'No app and no account for the receiver. The greeting card opens in their phone browser.']],
      examplesTitle: 'Good moments for an online greeting card',
      examples: ['A birthday greeting card with photos and a song instead of a plain text.', 'A thank-you card that shows the memories behind the thanks.', 'A long-distance greeting card when you cannot be there in person.'],
      faq: [['Can I send an online greeting card for free?', 'Yes. MomentPages is free for now, including photos, videos and songs while the product grows.'], ['Do they need to download an app?', 'No. The greeting card opens from your private link in any phone browser.'], ['What makes this different from an e-card?', 'It is interactive: your person taps through notes, memories and a final message instead of reading one flat card.']],
      ctaHref: '#templates', ctaLabel: 'Choose a greeting card template',
      related: [['/love-letter', 'Love letter'], ['/christmas-letter', 'Christmas letter'], ['/proposal-website', 'Proposal website']]
    },
    '/love-letter': {
      title: 'Love Letter Online — Make a Digital Love Letter | MomentPages',
      desc: 'Write a love letter online and send it as a tiny interactive website with photos, videos and music. Preview free and share one private link.',
      h1: 'Write a <span>love letter online</span> and send it beautifully.',
      lead: 'Start with the words you actually want to say, then turn them into a private love letter website with memories, music and a final secret.',
      kicker: 'Love letter maker',
      heading: 'A love letter they can step inside',
      intro: 'The best love letters are specific: one true line, one shared memory, and one promise. MomentPages gives those words a setting, so the letter opens slowly instead of arriving as a block of text.',
      cards: [['Start with one true line', 'Say the thing you would say if they were in front of you. Specific beats perfect.'], ['Add the memories', 'Photos, short videos and a song turn the letter into proof, not just words.'], ['End with a secret', 'Finish with the line you want them to reread when the page closes.']],
      examplesTitle: 'Love letter ideas that work well',
      examples: ['A short love letter for an ordinary day, with one photo and one song.', 'An anniversary love letter built around the moments you still talk about.', 'A long-distance love letter they can open whenever the distance feels heavy.'],
      faq: [['What should I write in a love letter?', 'Write one honest opening line, one memory only the two of you understand, and one clear promise or thank-you.'], ['Can I make the love letter digital?', 'Yes. MomentPages turns your letter into a private web page with photos, videos and music.'], ['Is the love letter private?', 'Yes. You send one link to your person, and recipient pages are kept out of search indexes.']],
      ctaHref: '#/build/universe', ctaLabel: 'Make a love letter',
      related: [['/digital-love-letter', 'Digital love letter'], ['/anniversary-gift', 'Anniversary gift'], ['/online-greeting-card', 'Online greeting card']]
    },
    '/digital-love-letter': {
      title: 'Digital Love Letter Website with Photos, Videos & Music | MomentPages',
      desc: 'Create a digital love letter website with photos, videos and music. Preview it live and share one private link — no app to download.',
      h1: 'Make a <span>digital love letter</span> with photos and music.',
      lead: 'Build a starry love letter website with notes, memory stars, your song and a final secret, then send it as one private link.',
      kicker: 'Digital love letter website',
      heading: 'A love letter that unfolds moment by moment',
      intro: 'MomentPages turns a digital love letter into a small journey: a question before the letter begins, notes to open, memories under the stars, and the words you saved for last.',
      cards: [['Notes they open', 'Hide small messages across the page so the letter feels discovered, not delivered all at once.'], ['Memory stars', 'Add photos and captions that appear like constellations from your story.'], ['One private link', 'Preview the full letter first, then send the link when it feels right.']],
      examplesTitle: 'When a digital love letter fits',
      examples: ['An anniversary letter with photos from the year.', 'A quiet confession when speaking feels too hard.', 'A long-distance surprise they can open at night.'],
      faq: [['What is a digital love letter website?', 'It is a private web page where your letter, photos, videos and music unfold interactively on their phone.'], ['Can I add our song?', 'Yes. You can upload a song and preview how it feels with the letter before sending.'], ['Can I change it after preview?', 'Yes. The builder lets you edit the words and media before you generate the share link.']],
      ctaHref: '#/build/universe', ctaLabel: 'Make a digital love letter',
      related: [['/love-letter', 'Love letter'], ['/proposal-website', 'Proposal website'], ['/anniversary-gift', 'Anniversary gift']]
    },
    '/proposal-website': {
      title: 'Proposal Website with Your Song & Photos | MomentPages',
      desc: 'Make a proposal website where your song becomes a film, line by line, until your words begin. Free to create and preview.',
      h1: 'Create a <span>proposal website</span> with your song.',
      lead: 'Turn your song into a lyric film with photos and captions, then let the music end where your proposal words begin.',
      kicker: 'Proposal website maker',
      heading: 'A proposal that plays like a film',
      intro: 'Some proposals need timing. MomentPages syncs photos and lyric moments to your song, building toward the finale where your own words take over.',
      cards: [['Lyric film flow', 'Photos appear with the music so the story builds instead of starting with the question.'], ['Your words at the end', 'The finale is yours: the speech, the promise and the moment you want remembered.'], ['Preview before sending', 'Watch the full proposal flow first and adjust the words until it feels calm and clear.']],
      examplesTitle: 'Proposal moments this fits',
      examples: ['A long-distance proposal when you cannot kneel in the same room.', 'An anniversary promise that leads into the real question.', 'A private proposal link sent before a planned celebration.'],
      faq: [['Can I use our song?', 'Yes. Upload your song and add lyric lines or photo moments in the builder.'], ['Will it open on their phone?', 'Yes. The proposal website opens from one link in a phone browser.'], ['Can I preview it first?', 'Yes. You can play the preview before generating the share link.']],
      ctaHref: '#/build/proposal', ctaLabel: 'Make a proposal website',
      related: [['/digital-love-letter', 'Digital love letter'], ['/anniversary-gift', 'Anniversary gift'], ['/online-greeting-card', 'Online greeting card']]
    },
    '/christmas-letter': {
      title: 'Christmas Letter Online — Send a Christmas Greeting by Link | MomentPages',
      desc: 'Send a Christmas letter online with wishes, gifts, snow-globe photos, music and a letter by the fire. Preview free and share one private link.',
      h1: 'Send a <span>Christmas letter online</span> with photos and music.',
      lead: 'Write your Christmas wishes, decorate a tree with memories, and send a snowy letter they open on their phone before Dec 25.',
      kicker: 'Christmas letter online',
      heading: 'A Christmas greeting with a little magic in it',
      intro: 'A Christmas letter should feel warm before it feels clever. MomentPages lets your wishes hang on a tree, your memories sit inside a snow globe, and your letter arrive by the fire.',
      cards: [['Wishes on the tree', 'Tap ornaments to reveal small Christmas wishes that light the tree as they go.'], ['Snow-globe memories', 'Add up to twelve photos or videos with captions from the year you shared.'], ['Letter by the fire', 'End with the Christmas words you want them to keep after the lights fade.']],
      examplesTitle: 'Christmas letter ideas',
      examples: ['A Christmas letter for your partner with the year in photos.', 'A family Christmas greeting sent by link instead of a printed card.', 'A long-distance Christmas surprise for someone you miss this season.'],
      faq: [['Can I send a Christmas letter online?', 'Yes. Create the page, preview it, and send one private link by message or email.'], ['Can I add Christmas photos and a song?', 'Yes. You can upload a song and snow-globe photos or videos with captions.'], ['When should I send it?', 'Any time before Christmas works, but sending a few days early gives them time to enjoy it slowly.']],
      ctaHref: '#/build/christmas', ctaLabel: 'Make a Christmas letter',
      related: [['/christmas-gift-website', 'Christmas gift website'], ['/online-greeting-card', 'Online greeting card'], ['/love-letter', 'Love letter']]
    },
    '/christmas-gift-website': {
      title: 'Christmas Gift Website — Send a Surprise by Link | MomentPages',
      desc: 'Send a Christmas gift website with photos, videos and music by one private link. No app, no postage — it opens on their phone.',
      h1: 'Send a <span>Christmas gift website</span> by link.',
      lead: 'Make a snowy Christmas surprise with a decorated tree, gifts to unwrap, snow-globe memories and a letter by the fire.',
      kicker: 'Christmas gift website',
      heading: 'A Christmas surprise when a parcel cannot say enough',
      intro: 'When the gift is really the feeling, a Christmas gift website can carry more than a card: wishes, memories, music and the final lighting of the tree.',
      cards: [['Decorate the tree', 'Each ornament carries a wish and brings the tree closer to its final glow.'], ['Unwrap gift messages', 'Small gift boxes hide the lines you want discovered one by one.'], ['Grand lighting finale', 'The page ends with the tree fully lit and your Christmas message in focus.']],
      examplesTitle: 'Who this Christmas gift fits',
      examples: ['A partner who loves small surprises more than expensive gifts.', 'A friend or sibling far away during Christmas week.', 'A family member who would enjoy photos from the year.'],
      faq: [['Is this a Christmas card or a gift?', 'It works like both: a greeting card opening that becomes an interactive Christmas gift page.'], ['Can I add videos?', 'Yes. Snow-globe memories can include photos and videos with captions.'], ['Do they need an account?', 'No. They open your link in their browser.']],
      ctaHref: '#/build/christmas', ctaLabel: 'Make a Christmas surprise',
      related: [['/christmas-letter', 'Christmas letter'], ['/online-greeting-card', 'Online greeting card'], ['/digital-love-letter', 'Digital love letter']]
    },
    '/birthday-surprise-website': {
      title: 'Birthday Surprise Website with Photos & Music | MomentPages',
      desc: 'Create a birthday surprise website with photos, videos and music, shared by one private link they open on their phone.',
      h1: 'Make a <span>birthday surprise website</span> they open on their phone.',
      lead: 'Turn birthday wishes into a tiny interactive page with notes, memories, your song and a final message made only for them.',
      kicker: 'Birthday surprise website',
      heading: 'A birthday greeting with memories inside',
      intro: 'A birthday message lands better when it carries proof: the photos, the inside jokes and the song that sounds like them. MomentPages helps you gather those moments into one link.',
      cards: [['Birthday wishes', 'Write the wishes in your words and let them unfold instead of arriving as one long text.'], ['Photos and song', 'Add the memories that make the birthday feel personal, not generic.'], ['Private surprise link', 'Send it at midnight or before the celebration, and let them open it anywhere.']],
      examplesTitle: 'Birthday surprise ideas',
      examples: ['A midnight birthday surprise for your partner.', 'A friend birthday page with group memories and one final note.', 'A family birthday greeting when you cannot be home.'],
      faq: [['Can I make a birthday surprise for free?', 'Yes. MomentPages is free for now, including media uploads.'], ['Can I add a birthday song?', 'Yes. Upload a song and preview the page before sending.'], ['Will it work on mobile?', 'Yes. The page is made to open smoothly on phones.']],
      ctaHref: '#/build/universe', ctaLabel: 'Make a birthday surprise',
      related: [['/online-greeting-card', 'Online greeting card'], ['/love-letter', 'Love letter'], ['/anniversary-gift', 'Anniversary gift']]
    },
    '/anniversary-gift': {
      title: 'Anniversary Gift Website — Your Story in One Link | MomentPages',
      desc: 'Turn your story into an anniversary gift website with memory photos, your song and a letter, shared by one private link.',
      h1: 'Turn your story into an <span>anniversary gift website</span>.',
      lead: 'Build an anniversary page from the moments you keep returning to: photos, notes, your song and a letter for the years ahead.',
      kicker: 'Anniversary gift website',
      heading: 'An anniversary gift made from your timeline',
      intro: 'Anniversaries are not really about the date. They are about the moments that survived. MomentPages lets you arrange those moments into a private page they can revisit.',
      cards: [['Memory timeline', 'Add photos and captions from the moments that still feel close.'], ['Letter for the year ahead', 'Say what this year meant and what you want next, in your own words.'], ['Song that sounds like you', 'A familiar song can carry the page before the letter even begins.']],
      examplesTitle: 'Anniversary gift ideas',
      examples: ['A first anniversary page with the year in photos.', 'A long-distance anniversary surprise sent across time zones.', 'A milestone anniversary letter with a promise for the next chapter.'],
      faq: [['Can I make an anniversary gift online?', 'Yes. Create the page, preview it, and send one private link.'], ['What should I add?', 'Add a few strong memories, one honest letter and a song that already belongs to your story.'], ['Is it only for couples?', 'No. It can also work for family milestones and close friendships.']],
      ctaHref: '#/build/universe', ctaLabel: 'Make an anniversary gift',
      related: [['/digital-love-letter', 'Digital love letter'], ['/proposal-website', 'Proposal website'], ['/love-letter', 'Love letter']]
    }
  };
  if (SEO[pathname]) {
    const page = SEO[pathname];
    const pageUrl = `${baseUrl}${pathname}`;
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
      .replace(/<title>.*?<\/title>/, `<title>${page.title}</title>`)
      .replace(/<meta name="description" content=".*?" \/>/, `<meta name="description" content="${page.desc}" />`)
      .replace(/<link rel="canonical" href=".*?" \/>/, `<link rel="canonical" href="${pageUrl}" />`)
      .replace(/<meta property="og:url" content=".*?" \/>/, `<meta property="og:url" content="${pageUrl}" />`)
      .replace(/<meta property="og:title" content=".*?" \/>/, `<meta property="og:title" content="${page.title}" />`)
      .replace(/<meta property="og:description" content=".*?" \/>/, `<meta property="og:description" content="${page.desc}" />`)
      .replace('</head>', `${renderFaqSchema(page)}\n</head>`)
      .replace(/<h1>A tiny website, made only for <span>someone you love\.<\/span><\/h1>/, `<h1>${page.h1}</h1>`)
      .replace(/<p class="lead">Choose a template, add your words, photos, videos and songs, and send one private link\. They open it on their phone and discover each moment\.<\/p>/, `<p class="lead">${page.lead}</p>`)
      .replace('<section id="seoLanding" class="shell seo-landing" hidden></section>', renderSeoLanding(page));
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
