'use strict';
/**
 * Serveur CartZ — aucune dépendance, Node.js 18 ou plus.
 *  - /api/quote            : calcule la distance (Mapbox) et le prix (km × tarif)
 *  - /api/checkout         : crée le paiement Stripe Checkout à partir d'un devis signé
 *  - /api/stripe-webhook   : reçoit la confirmation de paiement de Stripe
 *  - /api/session          : permet à la page « Merci » de vérifier le paiement
 *  - /admin                : liste des demandes payées (protégée par mot de passe)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// Configuration (fichier .env facultatif, sinon variables d'environnement)
// ---------------------------------------------------------------------------
(function loadEnv() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  } catch (_) {
    /* pas de fichier .env : on utilise les variables d'environnement */
  }
})();

const num = (v, fallback) => {
  const n = Number(String(v == null || v === '' ? fallback : v).replace(',', '.'));
  return Number.isFinite(n) ? n : fallback;
};

const PORT = num(process.env.PORT, 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const MAPBOX_TOKEN = process.env.MAPBOX_TOKEN || '';
const PRICE_PER_KM = num(process.env.PRICE_PER_KM, 1.9);
const MIN_PRICE_EUR = num(process.env.MIN_PRICE_EUR, 0);
const GEOCODE_COUNTRY = (process.env.GEOCODE_COUNTRY || '').trim();
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || '';
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const CRISP_WEBSITE_ID = process.env.CRISP_WEBSITE_ID || '';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const QUOTE_SECRET = process.env.QUOTE_SECRET || crypto.randomBytes(32).toString('hex');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.jsonl');

if (!(PRICE_PER_KM > 0)) {
  console.error('PRICE_PER_KM doit être un nombre positif.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Outils
// ---------------------------------------------------------------------------
function httpError(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(413, 'Requête trop volumineuse.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 20 * 1024);
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch (_) {
    throw httpError(400, 'Requête invalide.');
  }
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'inconnue';
}

// Limiteur très simple, en mémoire : protège votre quota Mapbox et Stripe.
const hits = new Map();
function rateLimited(ip, key, max, windowMs) {
  const now = Date.now();
  const k = `${key}:${ip}`;
  const recent = (hits.get(k) || []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(k, recent);
  return recent.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of hits) {
    if (!arr.some((t) => now - t < 3600000)) hits.delete(k);
  }
}, 600000).unref();

function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function todayInParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
}

function isValidFutureDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return false;
  return s >= todayInParis();
}

async function fetchJson(url, options = {}, timeoutMs = 10000) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ---------------------------------------------------------------------------
// Mapbox : adresse -> coordonnées, puis distance routière
// ---------------------------------------------------------------------------
async function geocode(query) {
  const params = new URLSearchParams({
    q: query,
    limit: '1',
    language: 'fr',
    autocomplete: 'false',
    access_token: MAPBOX_TOKEN,
  });
  if (GEOCODE_COUNTRY) params.set('country', GEOCODE_COUNTRY);
  const { ok, data } = await fetchJson(`https://api.mapbox.com/search/geocode/v6/forward?${params}`);
  if (!ok) throw httpError(502, "Le service d'adresses est indisponible. Réessayez dans un instant.");
  const feature = data.features && data.features[0];
  if (!feature) {
    throw httpError(422, `Adresse introuvable : « ${query} ». Ajoutez la ville ou le code postal.`);
  }
  const [lon, lat] = feature.geometry.coordinates;
  const props = feature.properties || {};
  return { lon, lat, label: props.full_address || props.name || query };
}

async function drivingDistanceMeters(a, b) {
  const params = new URLSearchParams({
    overview: 'false',
    alternatives: 'false',
    access_token: MAPBOX_TOKEN,
  });
  const coords = `${a.lon},${a.lat};${b.lon},${b.lat}`;
  const { ok, data } = await fetchJson(
    `https://api.mapbox.com/directions/v5/mapbox/driving/${coords}?${params}`
  );
  if (data.code === 'NoRoute') {
    throw httpError(422, "Aucun trajet routier n'a été trouvé entre ces deux adresses.");
  }
  if (!ok || !data.routes || !data.routes[0]) {
    throw httpError(502, 'Le calcul du trajet est indisponible. Réessayez dans un instant.');
  }
  return data.routes[0].distance;
}

// Prix de la prestation = kilomètres × tarif par kilomètre (1,9 € par défaut).
function computePrice(distanceMeters) {
  const km = Math.round(distanceMeters / 100) / 10; // 1 décimale
  let cents = Math.round(km * PRICE_PER_KM * 100);
  cents = Math.max(cents, Math.round(MIN_PRICE_EUR * 100));
  return { km, cents };
}

// ---------------------------------------------------------------------------
// Devis signé : le prix ne peut pas être modifié par le navigateur
// ---------------------------------------------------------------------------
function signQuote(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', QUOTE_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyQuote(token) {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', QUOTE_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Stockage des demandes payées (fichier). Stripe en garde aussi une copie.
// ---------------------------------------------------------------------------
function saveConfirmedOrder(order) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.appendFileSync(ORDERS_FILE, `${JSON.stringify(order)}\n`);
}

function readOrders() {
  let raw = '';
  try {
    raw = fs.readFileSync(ORDERS_FILE, 'utf8');
  } catch (_) {
    return [];
  }
  const bySession = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const order = JSON.parse(line);
      if (!bySession.has(order.sessionId)) bySession.set(order.sessionId, order);
    } catch (_) {
      /* ligne illisible : ignorée */
    }
  }
  return [...bySession.values()].sort((x, y) => String(y.paidAt).localeCompare(String(x.paidAt)));
}

// ---------------------------------------------------------------------------
// Routes de l'API
// ---------------------------------------------------------------------------
async function handleQuote(req, res) {
  if (!MAPBOX_TOKEN) throw httpError(503, "Le calcul du prix n'est pas encore activé.");
  if (rateLimited(clientIp(req), 'quote', 20, 60000)) {
    throw httpError(429, 'Trop de demandes. Réessayez dans une minute.');
  }
  const body = await readJson(req);
  const depart = cleanText(body.depart, 200);
  const arrivee = cleanText(body.arrivee, 200);
  if (depart.length < 3 || arrivee.length < 3) {
    throw httpError(400, "Indiquez une adresse de départ et une adresse d'arrivée.");
  }
  const [from, to] = await Promise.all([geocode(depart), geocode(arrivee)]);
  const meters = await drivingDistanceMeters(from, to);
  const { km, cents } = computePrice(meters);
  if (cents < 50) throw httpError(422, 'Ce trajet est trop court pour être commandé en ligne.');
  const token = signQuote({
    depart: from.label,
    arrivee: to.label,
    km,
    cents,
    exp: Date.now() + 30 * 60 * 1000,
  });
  sendJson(res, 200, { depart: from.label, arrivee: to.label, km, priceCents: cents, token });
}

async function handleCheckout(req, res) {
  if (!STRIPE_SECRET_KEY) throw httpError(503, "Le paiement n'est pas encore activé.");
  if (rateLimited(clientIp(req), 'checkout', 10, 60000)) {
    throw httpError(429, 'Trop de demandes. Réessayez dans une minute.');
  }
  const body = await readJson(req);
  const quote = verifyQuote(body.token);
  if (!quote) throw httpError(400, 'Votre estimation a expiré. Recalculez le prix.');
  const date = cleanText(body.date, 10);
  if (!isValidFutureDate(date)) throw httpError(400, "Choisissez une date valide, à partir d'aujourd'hui.");
  const vehicule = cleanText(body.vehicule, 100);
  if (vehicule.length < 2) throw httpError(400, 'Indiquez la marque et le modèle du véhicule.');

  const form = new URLSearchParams();
  form.set('mode', 'payment');
  form.set('locale', 'fr');
  form.set('success_url', `${BASE_URL}/merci.html?session_id={CHECKOUT_SESSION_ID}`);
  form.set('cancel_url', `${BASE_URL}/#commander`);
  form.set('phone_number_collection[enabled]', 'true');
  form.set('line_items[0][quantity]', '1');
  form.set('line_items[0][price_data][currency]', 'eur');
  form.set('line_items[0][price_data][unit_amount]', String(quote.cents));
  form.set('line_items[0][price_data][product_data][name]', `Convoyage CartZ – ${quote.km} km`);
  form.set(
    'line_items[0][price_data][product_data][description]',
    `${quote.depart} → ${quote.arrivee}`.slice(0, 300)
  );
  const metadata = {
    depart: quote.depart,
    arrivee: quote.arrivee,
    km: String(quote.km),
    date,
    vehicule,
    prix_par_km: String(PRICE_PER_KM),
  };
  for (const [key, value] of Object.entries(metadata)) {
    form.set(`metadata[${key}]`, String(value).slice(0, 450));
  }

  const { ok, status, data } = await fetchJson('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!ok || !data.url) {
    console.error('Erreur Stripe', status, data && data.error && data.error.message);
    throw httpError(502, 'Le paiement est momentanément indisponible. Réessayez.');
  }
  sendJson(res, 200, { url: data.url });
}

async function handleSession(req, res, url) {
  if (rateLimited(clientIp(req), 'session', 30, 60000)) {
    throw httpError(429, 'Trop de demandes. Réessayez dans une minute.');
  }
  const id = url.searchParams.get('id') || '';
  if (!/^cs_[A-Za-z0-9_]{10,200}$/.test(id)) throw httpError(400, 'Identifiant de commande invalide.');
  if (!STRIPE_SECRET_KEY) throw httpError(503, "Le paiement n'est pas encore activé.");
  const { ok, data } = await fetchJson(`https://api.stripe.com/v1/checkout/sessions/${id}`, {
    headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
  });
  if (!ok) throw httpError(404, 'Commande introuvable.');
  const meta = data.metadata || {};
  sendJson(res, 200, {
    paid: data.payment_status === 'paid',
    amountCents: data.amount_total,
    depart: meta.depart || '',
    arrivee: meta.arrivee || '',
    date: meta.date || '',
  });
}

function verifyStripeSignature(rawBody, header) {
  if (!STRIPE_WEBHOOK_SECRET || !header) return false;
  let timestamp = null;
  const signatures = [];
  for (const part of String(header).split(',')) {
    const [k, v] = part.split('=');
    if (k === 't') timestamp = v;
    else if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || !signatures.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = crypto
    .createHmac('sha256', STRIPE_WEBHOOK_SECRET)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
  const expectedBuf = Buffer.from(expected);
  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig);
    return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
  });
}

async function handleWebhook(req, res) {
  const raw = await readBody(req, 512 * 1024);
  if (!verifyStripeSignature(raw, req.headers['stripe-signature'])) {
    throw httpError(400, 'Signature invalide.');
  }
  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch (_) {
    throw httpError(400, 'Événement invalide.');
  }
  const type = event && event.type;
  if (type === 'checkout.session.completed' || type === 'checkout.session.async_payment_succeeded') {
    const session = event.data && event.data.object;
    if (session && session.payment_status === 'paid') {
      const meta = session.metadata || {};
      const customer = session.customer_details || {};
      saveConfirmedOrder({
        sessionId: session.id,
        amountCents: session.amount_total,
        name: customer.name || null,
        email: customer.email || null,
        phone: customer.phone || null,
        depart: meta.depart || '',
        arrivee: meta.arrivee || '',
        km: meta.km || '',
        date: meta.date || '',
        vehicule: meta.vehicule || '',
        paidAt: new Date().toISOString(),
      });
    }
  }
  sendJson(res, 200, { received: true });
}

// ---------------------------------------------------------------------------
// Page /admin : demandes confirmées (payées)
// ---------------------------------------------------------------------------
const esc = (v) =>
  String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function checkAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  const userOk = crypto.timingSafeEqual(hash(decoded.slice(0, idx)), hash(ADMIN_USER));
  const passOk = crypto.timingSafeEqual(hash(decoded.slice(idx + 1)), hash(ADMIN_PASSWORD));
  return userOk && passOk;
}

function handleAdmin(req, res) {
  if (!ADMIN_PASSWORD) throw httpError(404, 'Introuvable.');
  if (rateLimited(clientIp(req), 'admin', 30, 60000)) {
    throw httpError(429, 'Trop de tentatives. Réessayez dans une minute.');
  }
  if (!checkAdmin(req)) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="CartZ admin", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Authentification requise.');
    return;
  }
  const eur = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' });
  const when = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Paris' });
  const rows = readOrders()
    .map(
      (o) => `<tr>
<td>${esc(when.format(new Date(o.paidAt)))}</td>
<td>${esc(o.depart)}</td>
<td>${esc(o.arrivee)}</td>
<td>${esc(o.km)} km</td>
<td>${esc(o.date)}</td>
<td>${esc(o.vehicule)}</td>
<td>${esc(o.name)}<br>${esc(o.email)}<br>${esc(o.phone)}</td>
<td>${esc(eur.format((o.amountCents || 0) / 100))}</td>
</tr>`
    )
    .join('\n');
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>CartZ – demandes confirmées</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;color:#12161C}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #DDD8CC;padding:8px 10px;text-align:left;vertical-align:top;font-size:14px}th{background:#F6F4EF}
.wrap{overflow-x:auto}</style></head><body>
<h1>Demandes confirmées (payées)</h1>
<div class="wrap"><table><thead><tr><th>Payée le</th><th>Départ</th><th>Arrivée</th><th>Distance</th><th>Date souhaitée</th><th>Véhicule</th><th>Client</th><th>Montant</th></tr></thead>
<tbody>${rows || '<tr><td colspan="8">Aucune demande pour le moment.</td></tr>'}</tbody></table></div>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

// ---------------------------------------------------------------------------
// Fichiers du site (dossier public/)
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (_) {
    throw httpError(400, 'Adresse invalide.');
  }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw httpError(403, 'Accès refusé.');
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Page introuvable.');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  if (BASE_URL.startsWith('https://')) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  }
}

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  setSecurityHeaders(res);
  try {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const method = req.method;

    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, { crispWebsiteId: CRISP_WEBSITE_ID, pricePerKm: PRICE_PER_KM });
    }
    if (method === 'POST' && pathname === '/api/quote') return await handleQuote(req, res);
    if (method === 'POST' && pathname === '/api/checkout') return await handleCheckout(req, res);
    if (method === 'GET' && pathname === '/api/session') return await handleSession(req, res, url);
    if (method === 'POST' && pathname === '/api/stripe-webhook') return await handleWebhook(req, res);
    if (method === 'GET' && pathname === '/admin') return handleAdmin(req, res);
    if (method === 'GET' || method === 'HEAD') return serveStatic(req, res, pathname);
    return sendJson(res, 405, { error: 'Méthode non autorisée.' });
  } catch (err) {
    const status = err.status || 500;
    if (!err.expose && status >= 500) console.error(err);
    sendJson(res, status, { error: err.expose || status < 500 ? err.message : 'Erreur interne.' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`CartZ : http://localhost:${PORT}  (BASE_URL = ${BASE_URL})`);
    if (!MAPBOX_TOKEN) console.log('  ! MAPBOX_TOKEN manquant : le calcul du prix est désactivé.');
    if (!STRIPE_SECRET_KEY) console.log('  ! STRIPE_SECRET_KEY manquant : le paiement est désactivé.');
    if (!STRIPE_WEBHOOK_SECRET) console.log('  ! STRIPE_WEBHOOK_SECRET manquant : les confirmations de paiement ne seront pas enregistrées.');
    if (!CRISP_WEBSITE_ID) console.log('  ! CRISP_WEBSITE_ID manquant : le chat est désactivé.');
    if (!ADMIN_PASSWORD) console.log('  ! ADMIN_PASSWORD manquant : la page /admin est désactivée.');
    if (!process.env.QUOTE_SECRET) console.log('  ! QUOTE_SECRET manquant : un secret temporaire est utilisé (les devis en cours sautent à chaque redémarrage).');
  });
}

module.exports = { server, computePrice, signQuote, verifyQuote, verifyStripeSignature };
