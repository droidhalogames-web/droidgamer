'use strict';

require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
require('fs').mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'conecta.sqlite'));
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  age INTEGER NOT NULL DEFAULT 25,
  gender TEXT NOT NULL DEFAULT 'prefiro_nao_dizer',
  looking_for TEXT NOT NULL DEFAULT 'todos',
  city TEXT NOT NULL DEFAULT '',
  bio TEXT NOT NULL DEFAULT '',
  interests TEXT NOT NULL DEFAULT '[]',
  photo TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS swipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  direction TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(from_id, to_id)
);
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user1 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user2 INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  origin TEXT NOT NULL DEFAULT 'swipe',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user1, user2)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_match ON messages(match_id, id);
CREATE INDEX IF NOT EXISTS idx_swipes_from ON swipes(from_id);
CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('friend','suitor')),
  accepted INTEGER NOT NULL DEFAULT 0,
  CHECK(sender != recipient)
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_pair ON contacts(min(sender,recipient), max(sender,recipient));
CREATE INDEX IF NOT EXISTS contacts_sender ON contacts(sender);
CREATE INDEX IF NOT EXISTS contacts_recipient ON contacts(recipient);
`);
db.function('search_name', { deterministic: true }, name =>
  name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());

// Migrações
try { db.prepare('ALTER TABLE users ADD COLUMN google_id TEXT').run(); } catch { /* coluna já existe */ }
try { db.prepare("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'").run(); } catch { /* coluna já existe */ }
try { db.prepare('ALTER TABLE messages ADD COLUMN file_data TEXT').run(); } catch { /* coluna já existe */ }
try { db.prepare('ALTER TABLE messages ADD COLUMN file_name TEXT').run(); } catch { /* coluna já existe */ }
try { db.prepare('ALTER TABLE messages ADD COLUMN file_type TEXT').run(); } catch { /* coluna já existe */ }

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: false },
  maxHttpBufferSize: 4e6,
});

app.set('trust proxy', 1);
// A entrada antiga deve abrir a mesma instalação que guarda as conversas.
if (process.env.RENDER === 'true') {
  const primarySite = process.env.PRIMARY_SITE_URL || 'https://notices-flags-territory-handle.trycloudflare.com';
  app.get(['/', '/index.html'], (_req, res) => res.redirect(302, primarySite));
}
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));

/* ------------------------------- helpers ------------------------------- */

const COOKIE = 'conecta_session';
const DAY = 24 * 60 * 60 * 1000;

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function createSession(res, req, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, userId);
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.secure;
  res.cookie(COOKIE, token, {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    maxAge: 30 * DAY,
  });
  return token;
}

function getToken(req) {
  const raw = req.headers.cookie || '';
  const found = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  return found ? decodeURIComponent(found.slice(COOKIE.length + 1)) : null;
}

function currentUser(req) {
  const token = getToken(req);
  if (!token) return null;
  return db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?
  `).get(token) || null;
}

function auth(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Entre na sua conta para continuar.' });
  req.user = user;
  next();
}

function parseInterests(value) {
  try {
    const arr = JSON.parse(value || '[]');
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').slice(0, 12) : [];
  } catch {
    return [];
  }
}

function publicUser(u, viewerId) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    age: u.age,
    gender: u.gender,
    lookingFor: u.looking_for,
    city: u.city,
    bio: u.bio,
    interests: parseInterests(u.interests),
    photo: u.photo || '',
    isSelf: viewerId === u.id,
    online: onlineUsers.has(u.id),
  };
}

function clean(str, max = 500) {
  return String(str == null ? '' : str).trim().slice(0, max);
}

const limiter = new Map();
function rateLimit(req, res, next) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || '?';
  const now = Date.now();
  const entry = limiter.get(ip) || { count: 0, reset: now + 60_000 };
  if (now > entry.reset) { entry.count = 0; entry.reset = now + 60_000; }
  entry.count += 1;
  limiter.set(ip, entry);
  if (entry.count > 40) return res.status(429).json({ error: 'Muitas tentativas. Aguarde um minuto.' });
  next();
}

/* --------------------------- REST endpoints ---------------------------- */

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *
Allow: /
Sitemap: ${requestOrigin(req)}/sitemap.xml
`);
});

app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${requestOrigin(req)}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>
</urlset>`);
});

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'Blind Date', time: new Date().toISOString() }));

app.get('/api/me', (req, res) => {
  const user = currentUser(req);
  res.json({ user: user ? publicUser(user, user.id) : null });
});

app.get('/api/stats', (_req, res) => {
  const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const matches = db.prepare('SELECT COUNT(*) AS n FROM matches').get().n;
  res.json({ users: total, matches, online: onlineUsers.size });
});

app.post('/api/register', rateLimit, (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || '');
  const name = clean(req.body.name, 40);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'E-mail inválido.' });
  if (password.length < 6 || password.length > 128) return res.status(400).json({ error: 'A senha deve ter entre 6 e 128 caracteres.' });
  if (name.length < 2) return res.status(400).json({ error: 'Informe seu nome.' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return res.status(409).json({ error: 'Este e-mail já está cadastrado.' });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const info = db.prepare(`
    INSERT INTO users (email, name, password_hash, salt, age, gender, looking_for, city, bio, interests, photo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    email, name, hashPassword(password, salt), salt,
    clampAge(req.body.age), cleanGender(req.body.gender), cleanLooking(req.body.lookingFor),
    clean(req.body.city, 60), clean(req.body.bio, 500), JSON.stringify(cleanInterests(req.body.interests)),
    cleanPhoto(req.body.photo)
  );
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  createSession(res, req, user.id);
  res.status(201).json({ user: publicUser(user, user.id) });
});

app.post('/api/login', rateLimit, (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !safeEqual(hashPassword(password, user.salt), user.password_hash)) {
    return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  }
  db.prepare('UPDATE users SET last_seen = datetime(\'now\') WHERE id = ?').run(user.id);
  createSession(res, req, user.id);
  res.json({ user: publicUser(user, user.id) });
});

app.post('/api/logout', (req, res) => {
  const token = getToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'lax' });
  res.json({ ok: true });
});

/* ------------------------- login com Google -------------------------- */

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_AUTH_URL = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = process.env.GOOGLE_USERINFO_URL || 'https://www.googleapis.com/oauth2/v3/userinfo';
const OAUTH_STATE_COOKIE = 'conecta_oauth_state';

function requestOrigin(req) {
  return process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}
function googleRedirectUri(req) {
  return `${requestOrigin(req)}/auth/google/callback`;
}
function googleEnabled(req, res) {
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) return true;
  res.redirect('/?auth_error=' + encodeURIComponent('Login com Google ainda não configurado no servidor. Use e-mail e senha.'));
  return false;
}

app.get('/auth/google', (req, res) => {
  if (!googleEnabled(req, res)) return;
  const state = crypto.randomBytes(16).toString('hex');
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.secure;
  res.cookie(OAUTH_STATE_COOKIE, state, { httpOnly: true, secure, sameSite: 'lax', maxAge: 10 * 60 * 1000 });
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account',
  });
  res.redirect(GOOGLE_AUTH_URL + '?' + params.toString());
});

app.get('/auth/google/callback', async (req, res) => {
  const stateCookie = (req.headers.cookie || '').split(';').map((c) => c.trim())
    .find((c) => c.startsWith(OAUTH_STATE_COOKIE + '='));
  const savedState = stateCookie ? decodeURIComponent(stateCookie.slice(OAUTH_STATE_COOKIE.length + 1)) : '';
  res.clearCookie(OAUTH_STATE_COOKIE, { httpOnly: true, sameSite: 'lax' });

  const fail = (msg) => res.redirect('/?auth_error=' + encodeURIComponent(msg));
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) return fail('Login com Google não configurado.');
  if (!req.query.code || !savedState || req.query.state !== savedState) return fail('Login cancelado ou inválido. Tente novamente.');

  try {
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(req.query.code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(req),
        grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokens.access_token) return fail('Não foi possível confirmar sua conta Google.');

    const infoRes = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const info = await infoRes.json();
    if (!info.email || info.email_verified !== true) return fail('Use uma conta Gmail verificada.');

    const email = String(info.email).toLowerCase();
    let user = db.prepare('SELECT * FROM users WHERE email = ? OR google_id = ?').get(email, info.sub);
    let isNew = false;
    if (!user) {
      const salt = crypto.randomBytes(16).toString('hex');
      const name = clean(info.name || email.split('@')[0], 40) || 'Usuario Google';
      const result = db.prepare(`
        INSERT INTO users (email, name, password_hash, salt, age, gender, looking_for, city, bio, interests, photo, google_id)
        VALUES (?, ?, ?, ?, ?, 'prefiro_nao_dizer', 'todos', '', '', '[]', ?, ?)
      `).run(email, name, hashPassword(crypto.randomBytes(24).toString('hex'), salt), salt, 25, cleanPhoto(info.picture || ''), info.sub);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
      isNew = true;
    } else if (!user.google_id && info.sub) {
      db.prepare('UPDATE users SET google_id = ?, photo = CASE WHEN photo = \'\' THEN ? ELSE photo END WHERE id = ?').run(info.sub, cleanPhoto(info.picture || ''), user.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }

    createSession(res, req, user.id);
    res.redirect(isNew ? '/?google_new=1' : '/');
  } catch (err) {
    console.error('Google OAuth:', err);
    fail('Erro ao entrar com Google. Tente novamente.');
  }
});

app.put('/api/profile', auth, (req, res) => {
  const b = req.body;
  const fields = [];
  const values = [];
  if (b.name !== undefined) { fields.push('name = ?'); values.push(clean(b.name, 40) || 'Anônimo'); }
  if (b.age !== undefined) { fields.push('age = ?'); values.push(clampAge(b.age)); }
  if (b.gender !== undefined) { fields.push('gender = ?'); values.push(cleanGender(b.gender)); }
  if (b.lookingFor !== undefined) { fields.push('looking_for = ?'); values.push(cleanLooking(b.lookingFor)); }
  if (b.city !== undefined) { fields.push('city = ?'); values.push(clean(b.city, 60)); }
  if (b.bio !== undefined) { fields.push('bio = ?'); values.push(clean(b.bio, 500)); }
  if (b.interests !== undefined) { fields.push('interests = ?'); values.push(JSON.stringify(cleanInterests(b.interests))); }
  if (b.photo !== undefined) { fields.push('photo = ?'); values.push(cleanPhoto(b.photo)); }
  if (!fields.length) return res.json({ user: publicUser(req.user, req.user.id) });
  values.push(req.user.id);
  db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user, user.id) });
});

app.get('/api/discover', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT u.* FROM users u
    WHERE u.id != ?
      AND u.id NOT IN (SELECT to_id FROM swipes WHERE from_id = ?)
    ORDER BY RANDOM() LIMIT 24
  `).all(req.user.id, req.user.id);
  res.json({ profiles: rows.map((u) => publicUser(u, req.user.id)) });
});

app.get('/api/contacts', auth, (req, res) => {
  const me = req.user.id;
  const contacts = db.prepare(`
    SELECT c.id AS contactId, c.kind, c.accepted, c.sender, u.id, u.name, u.age, u.city
    FROM contacts c JOIN users u ON u.id = CASE WHEN c.sender = ? THEN c.recipient ELSE c.sender END
    WHERE c.sender = ? OR c.recipient = ? ORDER BY c.id DESC
  `).all(me, me, me);
  const query = clean(req.query.q, 40);
  const results = query ? db.prepare(`
    SELECT id, name, age, city FROM users
    WHERE id != ? AND instr(search_name(name), search_name(?)) > 0
    ORDER BY search_name(name) = search_name(?) DESC, search_name(name), id LIMIT 25
  `).all(me, query, query) : [];
  res.json({ contacts, results });
});

function contactsChanged(userId) {
  socketsByUser.get(userId)?.forEach(sid => io.to(sid).emit('contacts-changed'));
}

app.post('/api/contacts', auth, (req, res) => {
  const { userId, kind } = req.body || {};
  if (!Number.isSafeInteger(userId) || userId === req.user.id || !['friend', 'suitor'].includes(kind)) {
    return res.status(400).json({ error: 'Escolha um perfil e um tipo de convite.' });
  }
  if (!db.prepare('SELECT id FROM users WHERE id = ?').get(userId)) {
    return res.status(404).json({ error: 'Perfil não encontrado.' });
  }
  const added = db.prepare('INSERT OR IGNORE INTO contacts(sender,recipient,kind) VALUES (?,?,?)')
    .run(req.user.id, userId, kind);
  if (!added.changes) return res.status(409).json({ error: 'Já existe um convite ou vínculo entre vocês.' });
  contactsChanged(userId);
  res.status(201).json({ ok: true });
});

app.get('/api/contacts/:id/profile', auth, (req, res) => {
  const me = req.user.id;
  const user = db.prepare(`
    SELECT u.* FROM contacts c JOIN users u ON u.id = CASE WHEN c.sender = ? THEN c.recipient ELSE c.sender END
    WHERE c.id = ? AND c.accepted = 1 AND (c.sender = ? OR c.recipient = ?)
  `).get(me, Number(req.params.id), me, me);
  if (!user) return res.status(404).json({ error: 'Perfil não encontrado.' });
  res.json({ user: publicUser(user, req.user.id) });
});

app.post('/api/contacts/:id/respond', auth, (req, res) => {
  const id = Number(req.params.id);
  const action = req.body?.action;
  if (!Number.isSafeInteger(id) || !['accept', 'decline'].includes(action)) {
    return res.status(400).json({ error: 'Resposta inválida.' });
  }
  const sql = action === 'accept' ? 'UPDATE contacts SET accepted = 1' : 'DELETE FROM contacts';
  const updated = db.prepare(`${sql} WHERE id = ? AND recipient = ? AND accepted = 0 RETURNING sender`)
    .get(id, req.user.id);
  if (!updated) return res.status(404).json({ error: 'Este convite não está mais disponível.' });
  contactsChanged(updated.sender);
  res.json({ ok: true });
});

app.post('/api/contacts/:id/chat', auth, (req, res) => {
  const id = Number(req.params.id);
  const contact = db.prepare(`
    SELECT * FROM contacts WHERE id = ? AND accepted = 1 AND (sender = ? OR recipient = ?)
  `).get(id, req.user.id, req.user.id);
  if (!contact) return res.status(404).json({ error: 'Contato não encontrado.' });
  const pair = [contact.sender, contact.recipient].sort((a, b) => a - b);
  let match = db.prepare('SELECT id FROM matches WHERE user1 = ? AND user2 = ?').get(pair[0], pair[1]);
  if (!match) {
    const info = db.prepare("INSERT INTO matches (user1, user2, origin) VALUES (?, ?, 'contact')").run(pair[0], pair[1]);
    match = { id: info.lastInsertRowid };
    notifyNewMatch(match.id, pair[0], pair[1]);
  }
  res.json({ matchId: match.id });
});

app.post('/api/swipe', auth, (req, res) => {
  const toId = Number(req.body.userId);
  const direction = ['like', 'pass', 'super'].includes(req.body.direction) ? req.body.direction : null;
  if (!toId || !direction) return res.status(400).json({ error: 'Dados inválidos.' });
  if (toId === req.user.id) return res.status(400).json({ error: 'Você não pode curtir a si mesmo.' });
  const target = db.prepare('SELECT id FROM users WHERE id = ?').get(toId);
  if (!target) return res.status(404).json({ error: 'Perfil não encontrado.' });

  db.prepare('INSERT OR IGNORE INTO swipes (from_id, to_id, direction) VALUES (?, ?, ?)').run(req.user.id, toId, direction);

  let matched = false;
  let matchId = null;
  if (direction !== 'pass') {
    const reciprocal = db.prepare("SELECT id FROM swipes WHERE from_id = ? AND to_id = ? AND direction != 'pass'").get(toId, req.user.id);
    if (reciprocal) {
      const pair = [req.user.id, toId].sort((a, b) => a - b);
      const existing = db.prepare('SELECT id FROM matches WHERE user1 = ? AND user2 = ?').get(pair[0], pair[1]);
      const info = existing || db.prepare("INSERT INTO matches (user1, user2, origin) VALUES (?, ?, 'swipe')").run(pair[0], pair[1]);
      matchId = existing ? existing.id : info.lastInsertRowid;
      matched = true;
      notifyNewMatch(matchId, req.user.id, toId);
    }
  }
  res.json({ matched, matchId });
});

app.post('/api/reset-discover', auth, (req, res) => {
  db.prepare('DELETE FROM swipes WHERE from_id = ?').run(req.user.id);
  res.json({ ok: true });
});

app.get('/api/matches', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT m.*,
      CASE WHEN m.user1 = ? THEN m.user2 ELSE m.user1 END AS partner_id,
      (SELECT text FROM messages WHERE match_id = m.id ORDER BY id DESC LIMIT 1) AS last_message,
      (SELECT created_at FROM messages WHERE match_id = m.id ORDER BY id DESC LIMIT 1) AS last_at,
      (SELECT COUNT(*) FROM messages WHERE match_id = m.id AND sender_id != ? AND read_at IS NULL) AS unread
    FROM matches m WHERE m.user1 = ? OR m.user2 = ?
    ORDER BY COALESCE((SELECT MAX(id) FROM messages WHERE match_id = m.id), 0) DESC, m.id DESC
  `).all(req.user.id, req.user.id, req.user.id, req.user.id);

  const matches = rows.map((m) => {
    const partner = db.prepare('SELECT * FROM users WHERE id = ?').get(m.partner_id);
    return {
      id: m.id,
      origin: m.origin,
      createdAt: m.created_at,
      partner: publicUser(partner, req.user.id),
      lastMessage: m.last_message || 'Vocês combinaram! Diga oi 👋',
      lastAt: m.last_at,
      unread: m.unread,
    };
  });
  res.json({ matches });
});

app.get('/api/matches/:id/messages', auth, (req, res) => {
  const matchId = Number(req.params.id);
  const match = db.prepare('SELECT * FROM matches WHERE id = ? AND (user1 = ? OR user2 = ?)').get(matchId, req.user.id, req.user.id);
  if (!match) return res.status(404).json({ error: 'Conversa não encontrada.' });
  const rows = db.prepare('SELECT * FROM messages WHERE match_id = ? ORDER BY id ASC LIMIT 300').all(matchId);
  db.prepare('UPDATE messages SET read_at = datetime(\'now\') WHERE match_id = ? AND sender_id != ? AND read_at IS NULL').run(matchId, req.user.id);
  res.json({
    messages: rows.map((m) => ({
      id: m.id,
      text: m.text,
      kind: m.kind || 'text',
      fileData: m.file_data || '',
      fileName: m.file_name || '',
      fileType: m.file_type || '',
      mine: m.sender_id === req.user.id,
      at: m.created_at,
    })),
  });
});

function clampAge(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(99, Math.max(18, Math.round(n))) : 25;
}
function cleanGender(v) {
  return ['mulher', 'homem', 'nao_binario', 'prefiro_nao_dizer'].includes(v) ? v : 'prefiro_nao_dizer';
}
function cleanLooking(v) {
  return ['mulheres', 'homens', 'todos'].includes(v) ? v : 'todos';
}
function cleanInterests(v) {
  if (Array.isArray(v)) return [...new Set(v.map((x) => clean(x, 24)).filter(Boolean))].slice(0, 12);
  return [];
}
function cleanPhoto(v) {
  const s = String(v || '');
  if (!s) return '';
  if (s.startsWith('data:image/') && s.length < 900_000) return s;
  if (/^https?:\/\/\S{4,500}$/.test(s)) return s;
  return '';
}

function cleanFile(file) {
  if (!file) return null;
  const data = String(file.data || '');
  const name = clean(file.name, 120) || 'arquivo';
  const type = clean(file.type, 80);
  if (!/^data:[^;,]+;base64,[A-Za-z0-9+/=\r\n]+$/.test(data) || data.length > 2_500_000) return null;
  return { data, name, type };
}

/* --------------------------- sockets / realtime ------------------------ */

const onlineUsers = new Set(); // ids with at least one socket
const socketsByUser = new Map(); // userId -> Set<socketId>
const socketUser = new Map(); // socketId -> userId
const randomQueue = new Map(); // socketId -> { userId, filters, since, searching }
const randomRooms = new Map(); // roomId -> { users: [{socketId,userId}], timer, spark:Set, startedAt }
const roomBySocket = new Map(); // socketId -> roomId
const pendingFriendCalls = new Map(); // callId -> { callerId, targetId, callerSocket, targetSocket }

function socketSession(socket) {
  const raw = socket.handshake.headers.cookie || '';
  const part = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
  if (!part) return null;
  const token = decodeURIComponent(part.slice(COOKIE.length + 1));
  return db.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?').get(token) || null;
}

function emitOnlineCount() {
  io.emit('online-count', onlineUsers.size);
}

function notifyNewMatch(matchId, aId, bId) {
  for (const id of [aId, bId]) {
    const set = socketsByUser.get(id);
    if (set) {
      for (const sid of set) {
        io.sockets.sockets.get(sid)?.join('match:' + matchId);
        io.to(sid).emit('new-match', { matchId });
      }
    }
  }
}

function partnerFor(userId) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  return publicUser(row, userId);
}

function compatible(a, b) {
  const fa = a.filters, fb = b.filters;
  const ua = db.prepare('SELECT * FROM users WHERE id = ?').get(a.userId);
  const ub = db.prepare('SELECT * FROM users WHERE id = ?').get(b.userId);
  if (!ua || !ub) return false;
  const genderMap = { mulheres: 'mulher', homens: 'homem', mulher: 'mulher', homem: 'homem' };
  const passes = (filter, user) => {
    if (!filter) return true;
    if (filter.gender && filter.gender !== 'todos') {
      const wanted = genderMap[filter.gender] || filter.gender;
      if (user.gender && user.gender !== wanted) return false;
    }
    if (filter.minAge && user.age < Number(filter.minAge)) return false;
    if (filter.maxAge && user.age > Number(filter.maxAge)) return false;
    return true;
  };
  return passes(fa, ub) && passes(fb, ua);
}

function tryMatchRandom() {
  const ids = [...randomQueue.keys()];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = randomQueue.get(ids[i]);
      const b = randomQueue.get(ids[j]);
      if (!a || !b || a.socketId === b.socketId || a.userId === b.userId) continue;
      if (Math.random() > 0.6) continue; // aleatoriedade real
      if (!compatible(a, b)) continue;
      startRandomRoom(a, b);
      return;
    }
  }
}

function completeRandomMatch(room, roomId) {
  const ids = room.users.map((u) => u.userId).sort((a, b) => a - b);
  let match = db.prepare('SELECT id FROM matches WHERE user1 = ? AND user2 = ?').get(ids[0], ids[1]);
  if (!match) {
    const info = db.prepare("INSERT INTO matches (user1, user2, origin) VALUES (?, ?, 'random')").run(ids[0], ids[1]);
    match = { id: info.lastInsertRowid };
  }
  io.to('random:' + roomId).emit('random:matched', { matchId: match.id });
  clearInterval(room.timer);
  randomRooms.delete(roomId);
  room.users.forEach((m) => roomBySocket.delete(m.socketId));
  notifyNewMatch(match.id, ids[0], ids[1]);
}

function startRandomRoom(a, b) {
  randomQueue.delete(a.socketId);
  randomQueue.delete(b.socketId);
  const roomId = crypto.randomBytes(5).toString('hex');
  const duration = 8 * 60; // 8 minutos
  const members = [a, b].map((m) => ({
    socketId: m.socketId,
    userId: m.userId,
    anonymous: m.anonymous !== false,
  }));
  const room = {
    id: roomId,
    users: members,
    spark: new Set(),
    endsAt: Date.now() + duration * 1000,
    timer: null,
  };
  randomRooms.set(roomId, room);
  members.forEach((m) => {
    const socket = io.sockets.sockets.get(m.socketId);
    if (!socket) return;
    socket.join('random:' + roomId);
    roomBySocket.set(m.socketId, roomId);
    const other = members.find((x) => x.socketId !== m.socketId);
    const otherUser = db.prepare('SELECT * FROM users WHERE id = ?').get(other.userId);
    socket.emit('random:found', {
      roomId,
      duration,
      partner: {
        alias: 'Pessoa na linha',
        name: other.anonymous ? '' : otherUser.name,
        age: otherUser ? otherUser.age : null,
        city: otherUser ? otherUser.city : '',
        photo: other.anonymous ? '' : (otherUser ? otherUser.photo : ''),
        anonymous: other.anonymous,
      },
    });
  });
  room.timer = setInterval(() => {
    const left = Math.max(0, Math.ceil((room.endsAt - Date.now()) / 1000));
    io.to('random:' + roomId).emit('random:tick', left);
    if (left <= 0) endRandomRoom(roomId, 'timeout');
  }, 1000);
}

function startFriendRoom(call) {
  const roomId = crypto.randomBytes(5).toString('hex');
  const members = [
    { socketId: call.callerSocket, userId: call.callerId, anonymous: false },
    { socketId: call.targetSocket, userId: call.targetId, anonymous: false },
  ];
  const room = { id: roomId, users: members, spark: new Set(), endsAt: Date.now() + 8 * 60 * 1000, timer: null };
  randomRooms.set(roomId, room);
  members.forEach((m) => {
    const socket = io.sockets.sockets.get(m.socketId);
    if (!socket) return;
    socket.join('random:' + roomId);
    roomBySocket.set(m.socketId, roomId);
  });
  members.forEach((m) => {
    const socket = io.sockets.sockets.get(m.socketId);
    if (!socket || roomBySocket.get(m.socketId) !== roomId) return;
    const other = members.find((x) => x.socketId !== m.socketId);
    const otherUser = db.prepare('SELECT * FROM users WHERE id = ?').get(other.userId);
    socket.emit('random:found', {
      roomId,
      duration: 480,
      friendCall: true,
      audioOnly: !!call.audioOnly,
      initiator: m.userId === call.callerId,
      partner: {
        alias: otherUser?.name || 'Amigo(a)',
        name: otherUser?.name || 'Amigo(a)',
        age: otherUser?.age || null,
        city: otherUser?.city || '',
        photo: otherUser?.photo || '',
        anonymous: false,
      },
    });
  });
  room.timer = setInterval(() => {
    const left = Math.max(0, Math.ceil((room.endsAt - Date.now()) / 1000));
    io.to('random:' + roomId).emit('random:tick', left);
    if (left <= 0) endRandomRoom(roomId, 'timeout');
  }, 1000);
}

function endRandomRoom(roomId, reason) {
  const room = randomRooms.get(roomId);
  if (!room) return;
  clearInterval(room.timer);
  io.to('random:' + roomId).emit('random:ended', { reason });
  room.users.forEach((m) => {
    roomBySocket.delete(m.socketId);
    const socket = io.sockets.sockets.get(m.socketId);
    if (socket) socket.leave('random:' + roomId);
  });
  randomRooms.delete(roomId);
}

io.use((socket, next) => {
  const user = socketSession(socket);
  if (!user) return next(new Error('Não autorizado'));
  socket.data.user = user;
  next();
});

io.on('connection', (socket) => {
  const user = socket.data.user;
  const userId = user.id;
  socketUser.set(socket.id, userId);
  if (!socketsByUser.has(userId)) socketsByUser.set(userId, new Set());
  socketsByUser.get(userId).add(socket.id);
  onlineUsers.add(userId);
  db.prepare('UPDATE users SET last_seen = datetime(\'now\') WHERE id = ?').run(userId);
  db.prepare('SELECT id FROM matches WHERE user1 = ? OR user2 = ?').all(userId, userId)
    .forEach((m) => socket.join('match:' + m.id));
  emitOnlineCount();

  socket.on('disconnect', () => {
    socketsByUser.get(userId)?.delete(socket.id);
    if (!socketsByUser.get(userId)?.size) {
      socketsByUser.delete(userId);
      onlineUsers.delete(userId);
    }
    socketUser.delete(socket.id);
    for (const [id, call] of pendingFriendCalls) {
      if (call.callerSocket !== socket.id && call.targetSocket !== socket.id) continue;
      pendingFriendCalls.delete(id);
      const other = call.callerSocket === socket.id ? call.targetSocket : call.callerSocket;
      io.to(other).emit('friend:call-error', 'A outra pessoa saiu antes de responder.');
    }
    randomQueue.delete(socket.id);
    const roomId = roomBySocket.get(socket.id);
    if (roomId) {
      const room = randomRooms.get(roomId);
      if (room && room.users.length === 2) {
        endRandomRoom(roomId, 'disconnect');
      } else {
        randomRooms.delete(roomId);
      }
    }
    emitOnlineCount();
  });

  socket.on('join-match', (matchId) => {
    const id = Number(matchId);
    const match = db.prepare('SELECT * FROM matches WHERE id = ? AND (user1 = ? OR user2 = ?)').get(id, userId, userId);
    if (!match) return;
    socket.join('match:' + id);
  });

  socket.on('friend:call', ({ userId: target, audioOnly } = {}) => {
    const targetId = Number(target);
    if (!Number.isSafeInteger(targetId) || targetId === userId) return;
    const contact = db.prepare(`
      SELECT id FROM contacts WHERE accepted = 1
        AND ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))
    `).get(userId, targetId, targetId, userId);
    const match = db.prepare('SELECT id FROM matches WHERE (user1 = ? AND user2 = ?) OR (user1 = ? AND user2 = ?)')
      .get(userId, targetId, targetId, userId);
    if (!contact && !match) return socket.emit('friend:call-error', 'Você precisa ser amigo(a) ou ter um match com essa pessoa para ligar.');
    const targets = [...(socketsByUser.get(targetId) || [])];
    if (!targets.length) return socket.emit('friend:call-error', 'Essa pessoa não está online agora.');
    const callId = crypto.randomBytes(5).toString('hex');
    pendingFriendCalls.set(callId, {
      callerId: userId, targetId, callerSocket: socket.id, targetSocket: targets[0], audioOnly: !!audioOnly,
    });
    io.to(targets[0]).emit('friend:incoming', { callId, from: user.name, fromId: userId, audioOnly: !!audioOnly });
    setTimeout(() => pendingFriendCalls.delete(callId), 60_000);
  });

  socket.on('friend:call-answer', ({ callId, accept } = {}) => {
    const call = pendingFriendCalls.get(callId);
    if (!call || call.targetSocket !== socket.id) return;
    pendingFriendCalls.delete(callId);
    if (!accept) return io.to(call.callerSocket).emit('friend:call-declined');
    startFriendRoom(call);
  });

  socket.on('chat-message', (payload) => {
    const matchId = Number(payload?.matchId);
    const text = clean(payload?.text, 2000);
    const file = cleanFile(payload?.file);
    if (!text && !file) return;
    const match = db.prepare('SELECT * FROM matches WHERE id = ? AND (user1 = ? OR user2 = ?)').get(matchId, userId, userId);
    if (!match) return;
    const kind = file ? (/^data:image\//.test(file.data) ? 'image' : 'file') : 'text';
    const info = db.prepare(`
      INSERT INTO messages (match_id, sender_id, text, kind, file_data, file_name, file_type)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(matchId, userId, text, kind, file?.data || null, file?.name || null, file?.type || null);
    io.to('match:' + matchId).emit('chat-message', {
      matchId,
      message: {
        id: info.lastInsertRowid, text, kind, at: new Date().toISOString(), senderId: userId,
        fileName: file?.name || '', fileType: file?.type || '', fileData: file?.data || '',
      },
    });
    const other = match.user1 === userId ? match.user2 : match.user1;
    const preview = file ? `📎 ${file.name}` : text;
    socketsByUser.get(other)?.forEach((sid) => io.to(sid).emit('push-match', { matchId, text: preview, from: user.name }));
  });

  socket.on('typing', (payload) => {
    const matchId = Number(payload?.matchId);
    const match = db.prepare('SELECT id FROM matches WHERE id = ? AND (user1 = ? OR user2 = ?)').get(matchId, userId, userId);
    if (!match) return;
    socket.to('match:' + matchId).emit('typing', { matchId, isTyping: !!payload.isTyping, name: user.name });
  });

  /* --------------- conexão automática aleatória --------------- */

  socket.on('random:queue', (filters = {}) => {
    const existingRoom = roomBySocket.get(socket.id);
    if (existingRoom) endRandomRoom(existingRoom, 'requeue');
    if (randomQueue.has(socket.id)) return;
    randomQueue.set(socket.id, {
      socketId: socket.id,
      userId,
      filters: {
        gender: ['todos', 'mulheres', 'homens'].includes(filters.gender) ? filters.gender : 'todos',
        minAge: clampAge(filters.minAge || 18),
        maxAge: clampAge(filters.maxAge || 99),
      },
      anonymous: filters.anonymous !== false,
      since: Date.now(),
      searching: true,
    });
    socket.emit('random:queued');
    tryMatchRandom();
  });

  socket.on('random:stop', () => {
    randomQueue.delete(socket.id);
    const roomId = roomBySocket.get(socket.id);
    if (roomId) endRandomRoom(roomId, 'stop');
    socket.emit('random:stopped');
  });

  socket.on('random:message', (payload) => {
    const roomId = roomBySocket.get(socket.id);
    const room = randomRooms.get(roomId);
    if (!room) return;
    const text = clean(payload?.text, 1000);
    if (!text) return;
    socket.to('random:' + roomId).emit('random:message', { text, at: Date.now() });
  });

  socket.on('random:typing', (isTyping) => {
    const roomId = roomBySocket.get(socket.id);
    if (!roomId) return;
    socket.to('random:' + roomId).emit('random:typing', !!isTyping);
  });

  socket.on('random:spark', () => {
    const roomId = roomBySocket.get(socket.id);
    const room = randomRooms.get(roomId);
    if (!room) return;
    room.spark.add(socket.id);
    socket.to('random:' + roomId).emit('random:spark', { by: 'other' });
    if (room.spark.size >= 2) completeRandomMatch(room, roomId);
  });

  socket.on('random:skip', () => {
    const roomId = roomBySocket.get(socket.id);
    if (roomId) endRandomRoom(roomId, 'skipped');
    randomQueue.delete(socket.id);
    randomQueue.set(socket.id, {
      socketId: socket.id, userId, anonymous: true, since: Date.now(), searching: true,
      filters: { gender: 'todos', minAge: 18, maxAge: 99 },
    });
    socket.emit('random:queued');
    tryMatchRandom();
  });

  /* --------------- sinalização WebRTC (voz/vídeo) --------------- */

  socket.on('rtc:signal', (payload) => {
    const roomId = roomBySocket.get(socket.id);
    if (!roomId || !payload) return;
    const room = randomRooms.get(roomId);
    if (!room) return;
    socket.to('random:' + roomId).emit('rtc:signal', { ...payload, roomId });
  });
});

// Limpeza periódica da fila (evita conexões "presas")
setInterval(() => {
  const now = Date.now();
  for (const [sid, entry] of randomQueue.entries()) {
    if (now - entry.since > 3 * 60 * 1000) {
      randomQueue.delete(sid);
      io.to(sid).emit('random:stopped', { reason: 'timeout' });
    }
  }
  tryMatchRandom();
}, 2500);

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Erro interno do servidor.' });
});

app.get('*', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Conecta rodando em http://localhost:${PORT}`);
});
