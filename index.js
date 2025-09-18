const express = require('express');
const bodyParser = require('body-parser');
const fs = require('fs');
const { URL } = require('url');

const app = express();
app.use(bodyParser.json());

const LOG_FILE = './logs.txt';

function loggerMiddleware(req, res, next) {
  const start = Date.now();
  const bodySnapshot = (() => {
    try {
      if (!req.body) return undefined;
      const copy = JSON.parse(JSON.stringify(req.body));
      return copy;
    } catch (e) {
      return undefined;
    }
  })();
  res.on('finish', () => {
    const logEntry = {
      ts: new Date().toISOString(),
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      durationMs: Date.now() - start,
      ip: req.ip || req.connection.remoteAddress,
      body: bodySnapshot
    };
    fs.appendFile(LOG_FILE, JSON.stringify(logEntry) + '\n', err => {
      if (err) console.error('Failed to write log:', err);
    });
  });
  next();
}

app.use(loggerMiddleware);

const store = { shortcodes: {} };

function isValidUrl(u) {
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function randomBase62(len = 6) {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function generateShortcode(preferred) {
  if (preferred) {
    const ok = /^[0-9A-Za-z\-_]{3,64}$/.test(preferred);
    if (!ok) return { err: 'Invalid shortcode format' };
    if (store.shortcodes[preferred]) return { err: 'Shortcode already taken' };
    return { code: preferred, custom: true };
  }
  for (let attempts = 0; attempts < 5; attempts++) {
    const candidate = randomBase62(6);
    if (!store.shortcodes[candidate]) return { code: candidate, custom: false };
  }
  let candidate;
  do {
    candidate = randomBase62(8);
  } while (store.shortcodes[candidate]);
  return { code: candidate, custom: false };
}

function nowTs() { return Date.now(); }
function isoFromTs(ts) { return new Date(ts).toISOString(); }

app.post('/shorturls', (req, res) => {
  const payload = req.body || {};
  const url = payload.url;
  if (!url) return res.status(400).json({ error: 'Missing "url"' });
  if (!isValidUrl(url)) return res.status(400).json({ error: 'Invalid URL format' });

  let validityMinutes = 30;
  if (payload.validity !== undefined) {
    if (!Number.isInteger(payload.validity) || payload.validity <= 0) {
      return res.status(400).json({ error: '"validity" must be positive integer' });
    }
    validityMinutes = payload.validity;
  }

  const codeResult = generateShortcode(payload.shortcode);
  if (codeResult.err) return res.status(409).json({ error: codeResult.err });

  const shortcode = codeResult.code;
  const createdAt = nowTs();
  const expiryTs = createdAt + validityMinutes * 60 * 1000;

  store.shortcodes[shortcode] = {
    originalUrl: url,
    createdAt,
    expiryTs,
    shortcode,
    clicks: [],
    createdByCustom: !!codeResult.custom
  };

  const port = serverPort || 3000;
  const host = req.headers.host || `localhost:${port}`;
  const shortLink = `http://${host}/${shortcode}`;

  fs.appendFile(LOG_FILE, JSON.stringify({
    ts: new Date().toISOString(),
    event: 'create_shorturl',
    shortcode,
    originalUrl: url,
    createdByCustom: !!codeResult.custom,
    expiry: isoFromTs(expiryTs),
    validityMinutes
  }) + '\n', () => {});

  return res.status(201).json({ shortLink, expiry: isoFromTs(expiryTs) });
});

app.get('/shorturls/:code', (req, res) => {
  const code = req.params.code;
  const record = store.shortcodes[code];
  if (!record) return res.status(404).json({ error: 'Shortcode not found' });

  const now = nowTs();
  const isExpired = now > record.expiryTs;
  const clicksFormatted = record.clicks.map(c => ({
    ts: c.ts,
    referrer: c.referrer,
    ip: c.ip,
    geo: c.geo || 'unknown'
  }));

  return res.json({
    totalClicks: record.clicks.length,
    originalUrl: record.originalUrl,
    createdAt: isoFromTs(record.createdAt),
    expiry: isoFromTs(record.expiryTs),
    expired: isExpired,
    shortcode: record.shortcode,
    clicks: clicksFormatted
  });
});

app.get('/:code', (req, res) => {
  const code = req.params.code;
  const record = store.shortcodes[code];
  if (!record) return res.status(404).json({ error: 'Shortcode not found' });

  const now = nowTs();
  if (now > record.expiryTs) {
    fs.appendFile(LOG_FILE, JSON.stringify({
      ts: new Date().toISOString(),
      event: 'access_expired',
      shortcode: code,
      ip: req.ip
    }) + '\n', () => {});
    return res.status(410).json({ error: 'Short link expired' });
  }

  const click = {
    ts: isoFromTs(now),
    referrer: req.get('Referer') || null,
    ip: req.ip || req.connection.remoteAddress,
    geo: 'unknown'
  };
  record.clicks.push(click);

  fs.appendFile(LOG_FILE, JSON.stringify({
    ts: new Date().toISOString(),
    event: 'redirect',
    shortcode: code,
    to: record.originalUrl,
    ip: click.ip,
    referrer: click.referrer
  }) + '\n', () => {});

  return res.redirect(302, record.originalUrl);
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

const serverPort = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
app.listen(serverPort, () => {
  console.log(`Listening on port ${serverPort}`);
  try { fs.writeFileSync(LOG_FILE, '', { flag: 'a' }); } catch (e) { console.error('Log file error:', e); }
});
