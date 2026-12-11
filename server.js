'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, 'public');
const CONFIG_PATH = path.join(__dirname, 'config.json');
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PORT = Number(process.env.PORT || config.port || 10000);
const HOST = '0.0.0.0';
const MAX_DISTANCE = Number(config.voiceRadius || 20.0);
const SESSION_TTL_MS = Number(config.sessionTtlSeconds || 28800) * 1000;
const MAX_BODY = 131072;
const SERVER_ID = String(process.env.SERVER_ID || process.env.MKRP_SERVER_ID || config.serverId || 'mkrp-br9lo-8424');
const SERVER_TOKEN = String(process.env.VOICE_SERVER_TOKEN || '');
const HEARTBEAT_STALE_MS = Number(config.heartbeatStaleMs || 8000);
const STUN_URLS = String(process.env.STUN_URLS || config.stunUrls || 'stun:stun.l.google.com:19302').split(',').map(v => v.trim()).filter(Boolean);
const TURN_URLS = String(process.env.TURN_URLS || config.turnUrls || '').split(',').map(v => v.trim()).filter(Boolean);
const TURN_USERNAME = String(process.env.TURN_USERNAME || '');
const TURN_CREDENTIAL = String(process.env.TURN_CREDENTIAL || '');
const TURN_SECRET = String(process.env.TURN_SHARED_SECRET || '');
const TURN_TTL_SECONDS = Math.max(300, Math.min(86400, Number(process.env.TURN_CREDENTIAL_TTL_SECONDS || config.turnTtlSeconds || 3600)));
const REQUIRE_HTTPS = config.requireHttps !== false;
const sessions = new Map();
const sockets = new Map();
const loginLimits = new Map();
let onlineSnapshot = new Map();
let onlineFresh = false;
let lastHeartbeatAt = 0;
let lastHeartbeatError = 'waiting for first heartbeat';
let lastSequence = -1;
let lastInstanceId = '';
let lastHeartbeatLogAt = 0;

function log(message) { process.stdout.write(`[MKRP Voice] ${message}\n`); }
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

// Exact port of the gamemode's udb_hash() for single-byte (ASCII/Latin-1) passwords.
function udbHash(password) {
  const bytes = Buffer.from(password, 'latin1');
  let s1 = 1;
  let s2 = 0;
  for (const byte of bytes) {
    s1 = (s1 + byte) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) + s1) | 0;
}

function validNick(name) {
  return typeof name === 'string' && name.length >= 1 && name.length <= 24 && /^[A-Za-z0-9_\[\]()@$.-]+$/.test(name);
}

function makeIceServers(username) {
  const servers = STUN_URLS.map(url => ({ urls: url }));

  // Metered static credentials (TURN username + password) take priority.
  if (TURN_URLS.length && TURN_USERNAME && TURN_CREDENTIAL) {
    servers.push({ urls: TURN_URLS, username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  } else if (TURN_URLS.length && TURN_SECRET) {
    // Backwards-compatible TURN REST API credentials using a shared secret.
    const expiry = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
    const turnUsername = `${expiry}:${username}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(turnUsername).digest('base64');
    servers.push({ urls: TURN_URLS, username: turnUsername, credential });
  }

  return servers;
}

function playerEligible(p) {
  return !!p && p.loggedIn === true && Number(p.reg) === 1 && Number(p.level) >= 3 && Number(p.mute) === 0 && Number(p.voiceMute || 0) === 0;
}

function bearerMatches(req) {
  if (!SERVER_TOKEN || SERVER_TOKEN.length < 32) return false;
  const header = String(req.headers.authorization || '');
  const supplied = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return safeEqual(supplied, SERVER_TOKEN);
}

async function acceptHeartbeat(req, res) {
  if (REQUIRE_HTTPS && !secureRequest(req)) return json(res, 426, { error: 'HTTPS required.' });
  if (!bearerMatches(req)) return json(res, 401, { error: 'Unauthorized' });
  let body;
  try { body = await readJsonBody(req); } catch { return json(res, 400, { error: 'Invalid heartbeat JSON' }); }
  if (String(body.serverId || '') !== SERVER_ID || typeof body.instanceId !== 'string' || !body.instanceId || !Number.isInteger(Number(body.sequence)) || !Array.isArray(body.players)) {
    return json(res, 400, { error: 'Invalid heartbeat payload' });
  }
  if (body.players.length > 200) return json(res, 413, { error: 'Too many players' });
  const sequence = Number(body.sequence);
  if (body.instanceId === lastInstanceId && sequence <= lastSequence) return json(res, 409, { error: 'Replay or out-of-order heartbeat' });
  const next = new Map();
  for (const raw of body.players) {
    if (!raw || !validNick(raw.name)) continue;
    const loggedIn = raw.loggedIn === true || raw.loggedIn === 1;
    const passwordHash = Number(raw.passwordHash);
    next.set(String(raw.name).toLowerCase(), {
      name: raw.name,
      playerId: Number(raw.playerId),
      level: Number(raw.level),
      reg: Number(raw.reg),
      loggedIn,
      passwordHash: loggedIn && Number.isInteger(passwordHash) ? passwordHash : null,
      mute: Number(raw.mute),
      voiceMute: Number(raw.voiceMute || 0),
      organization: Number(raw.organization || 0),
      x: Number(raw.x), y: Number(raw.y), z: Number(raw.z),
      interior: Number(raw.interior), virtualWorld: Number(raw.virtualWorld)
    });
  }
  onlineSnapshot = next;
  onlineFresh = true;
  lastHeartbeatAt = Date.now();
  lastHeartbeatError = '';
  lastSequence = sequence;
  lastInstanceId = body.instanceId;
  const now = Date.now();
  if (!lastHeartbeatLogAt || now - lastHeartbeatLogAt >= 30000) {
    log(`Heartbeat ACCEPTED: server=${SERVER_ID}, sequence=${sequence}, players=${next.size}, instance=${body.instanceId}`);
    lastHeartbeatLogAt = now;
  }
  return json(res, 200, { ok: true, accepted: next.size, serverId: SERVER_ID });
}

function refreshHeartbeatFreshness() {
  onlineFresh = !!lastHeartbeatAt && Date.now() - lastHeartbeatAt <= HEARTBEAT_STALE_MS;
  if (!onlineFresh) onlineSnapshot = new Map();
}

function findOnline(name) {
  refreshHeartbeatFreshness();
  if (!onlineFresh) return null;
  return onlineSnapshot.get(String(name).toLowerCase()) || null;
}

function getCurrentPlayer(session) {
  const p = findOnline(session.username);
  return playerEligible(p) ? p : null;
}

function distance(a, b) {
  const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function canHear(a, b) {
  if (!playerEligible(a) || !playerEligible(b)) return false;
  if (Number(a.interior) !== Number(b.interior) || Number(a.virtualWorld) !== Number(b.virtualWorld)) return false;
  const coords = [a.x, a.y, a.z, b.x, b.y, b.z];
  if (!coords.every(Number.isFinite)) return false;
  return distance(a, b) <= MAX_DISTANCE;
}

function sessionCanHear(listenerSession, speakerSession) {
  const listener = getCurrentPlayer(listenerSession);
  const speaker = getCurrentPlayer(speakerSession);
  if (!listener || !speaker) return false;
  if (listenerSession.voiceMode === 'org') {
    return Number(listener.organization) > 0 && Number(listener.organization) === Number(speaker.organization);
  }
  const local = canHear(listener, speaker);
  if (listenerSession.voiceMode === 'hybrid') {
    return local || listenerSession.contacts.has(String(speaker.name).toLowerCase());
  }
  return local;
}

function canExchange(aSession, bSession) {
  return sessionCanHear(aSession, bSession) || sessionCanHear(bSession, aSession);
}

function peerListFor(session) {
  if (!getCurrentPlayer(session)) return [];
  const list = [];
  for (const [ws, otherSession] of sockets) {
    if (ws === session.ws) continue;
    const other = getCurrentPlayer(otherSession);
    if (!other) continue;
    const canHear = sessionCanHear(session, otherSession);
    const otherCanHear = sessionCanHear(otherSession, session);
    if (!canHear && !otherCanHear) continue;
    list.push({ id: otherSession.peerId, name: other.name, level: other.level,
      talking: !!otherSession.talking, canHear, otherCanHear,
      channel: canHear && otherCanHear ? 'Двонасочно' : (canHear ? 'Слушаш' : 'Те слуша') });
  }
  return list;
}

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function broadcastPeerLists() {
  for (const [ws, session] of sockets) send(ws, { type: 'peers', peers: peerListFor(session) });
}

function closeSocket(ws, code = 4001, reason = 'Voice permission revoked') {
  const session = sockets.get(ws);
  if (session) {
    sockets.delete(ws);
    session.ws = null;
    session.talking = false;
  }
  if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
}

function pruneSessions() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now || !getCurrentPlayer(session)) {
      sessions.delete(token);
      if (session.ws) closeSocket(session.ws, 4003, 'Player offline or voice permission revoked');
    }
  }
  broadcastPeerLists();
}

function getClientIp(req) {
  if (config.trustProxy && req.headers['x-forwarded-for']) {
    return String(req.headers['x-forwarded-for']).split(',')[0].trim().slice(0, 64);
  }
  return req.socket.remoteAddress || 'unknown';
}

function secureRequest(req) {
  if (req.socket.encrypted) return true;
  return !!(config.trustProxy && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https');
}

function rateLimit(ip, username) {
  const now = Date.now();
  const windowMs = Number(config.loginWindowMs || 900000);
  const max = Number(config.maxLoginAttempts || 5);
  const keys = [`ip:${ip}`, `user:${String(username).toLowerCase()}`];
  for (const key of keys) {
    const item = loginLimits.get(key);
    if (item && now - item.start < windowMs && item.count >= max) return false;
  }
  for (const key of keys) {
    let item = loginLimits.get(key);
    if (!item || now - item.start >= windowMs) item = { start: now, count: 0 };
    item.count++;
    loginLimits.set(key, item);
  }
  return true;
}

function clearRateLimit(ip, username) {
  loginLimits.delete(`ip:${ip}`);
  loginLimits.delete(`user:${String(username).toLowerCase()}`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > MAX_BODY) {
        reject(new Error('Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  });
  res.end(JSON.stringify(body));
}

async function login(req, res) {
  if (REQUIRE_HTTPS && !secureRequest(req)) return json(res, 426, { error: 'HTTPS е задолжителен.' });
  let body;
  try { body = await readJsonBody(req); } catch { return json(res, 400, { error: 'Невалидно барање.' }); }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const ip = getClientIp(req);
  if (!validNick(username) || password.length < 1 || password.length > 64) return json(res, 400, { error: 'Погрешно корисничко име или лозинка.' });
  if (!rateLimit(ip, username)) return json(res, 429, { error: 'Премногу обиди. Обидете се повторно подоцна.' });

  const live = findOnline(username);
  if (!onlineFresh) return json(res, 503, { error: 'MKRP серверот моментално не испраќа heartbeat. Обиди се повторно.' });
  if (!live || !live.loggedIn || Number(live.reg) !== 1) return json(res, 403, { error: 'Мора да бидеш online и најавен во MKRP со овој акаунт.' });
  if (!playerEligible(live)) return json(res, 403, { error: 'Voice е достапен од Level 3 и само кога нема активен mute.' });
  if (!Number.isInteger(live.passwordHash)) return json(res, 503, { error: 'GameMode не испрати credential verifier. Провери ја Pawn верзијата.' });

  const suppliedHash = udbHash(password);
  if (!safeEqual(String(suppliedHash), String(live.passwordHash))) {
    return json(res, 401, { error: 'Погрешно корисничко име или лозинка.' });
  }

  clearRateLimit(ip, username);
  const token = crypto.randomBytes(32).toString('base64url');
  const session = { token, username: live.name, expiresAt: Date.now() + SESSION_TTL_MS, ws: null, peerId: crypto.randomUUID(), talking: false, voiceMode: 'local', contacts: new Set() };
  sessions.set(token, session);
  return json(res, 200, { token, expiresAt: session.expiresAt, player: { username: live.name, level: live.level }, iceServers: makeIceServers(live.name) });
}

function serveStatic(req, res, pathname) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const file = path.resolve(ROOT, relative);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'Not found' });
    const ext = path.extname(file).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch { return json(res, 400, { error: 'Bad request' }); }
  if (req.method === 'GET' && pathname === '/healthz') return json(res, 200, { ok: true, service: 'mkrp-voice' });
  if (req.method === 'POST' && pathname === '/api/server/heartbeat') return acceptHeartbeat(req, res);
  if (req.method === 'GET' && pathname === '/api/status') {
    refreshHeartbeatFreshness();
    return json(res, 200, { integrationOnline: onlineFresh, onlinePlayers: onlineSnapshot.size, voiceRadius: MAX_DISTANCE, heartbeatAgeMs: lastHeartbeatAt ? Date.now() - lastHeartbeatAt : null });
  }
  if (req.method === 'POST' && pathname === '/api/login') return login(req, res);
  if (req.method === 'POST' && pathname === '/api/logout') {
    let body;
    try { body = await readJsonBody(req); } catch { return json(res, 400, { error: 'Невалидно барање.' }); }
    const session = sessions.get(String(body.token || ''));
    if (session) {
      sessions.delete(session.token);
      if (session.ws) closeSocket(session.ws, 4003, 'Logged out');
    }
    return json(res, 200, { ok: true });
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'Method not allowed' });
  return serveStatic(req, res, pathname);
});

const wss = new WebSocket.Server({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname !== '/ws' || (REQUIRE_HTTPS && !secureRequest(req))) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', ws => {
  let authenticated = false;
  const authTimeout = setTimeout(() => { if (!authenticated) ws.close(4001, 'Authentication required'); }, 5000);
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!authenticated) {
      if (msg.type !== 'auth' || typeof msg.token !== 'string') return ws.close(4001, 'Authentication required');
      const session = sessions.get(msg.token);
      if (!session || session.expiresAt <= Date.now() || !getCurrentPlayer(session)) return ws.close(4003, 'Invalid or expired session');
      if (session.ws && session.ws !== ws) closeSocket(session.ws, 4004, 'Session replaced');
      session.ws = ws;
      session.talking = false;
      session.voiceMode = 'local';
      session.contacts = new Set();
      session.peerId = crypto.randomUUID();
      sockets.set(ws, session);
      authenticated = true;
      clearTimeout(authTimeout);
      const authenticatedPlayer = getCurrentPlayer(session);
      send(ws, { type: 'welcome', id: session.peerId, expiresAt: session.expiresAt, organization: Number(authenticatedPlayer?.organization || 0) });
      broadcastPeerLists();
      return;
    }
    const session = sockets.get(ws);
    if (!session) return ws.close(4003, 'Session revoked');
    const own = getCurrentPlayer(session);
    if (!own) return closeSocket(ws, 4003, 'Player offline or voice permission revoked');
    if (msg.type === 'talking') {
      session.talking = !!msg.value;
      broadcastPeerLists();
      return;
    }
    if (msg.type === 'set-mode') {
      const currentPlayer = getCurrentPlayer(session);
      let mode = ['local', 'org', 'hybrid'].includes(msg.mode) ? msg.mode : 'local';
      if (mode === 'org' && (!currentPlayer || Number(currentPlayer.organization) <= 0)) mode = 'local';
      const rawContacts = Array.isArray(msg.contacts) ? msg.contacts : [];
      const contacts = new Set();
      for (const value of rawContacts.slice(0, 30)) {
        const nick = String(value || '').trim();
        if (validNick(nick) && nick.toLowerCase() !== session.username.toLowerCase()) contacts.add(nick.toLowerCase());
      }
      session.voiceMode = mode;
      session.contacts = contacts;
      send(ws, { type: 'mode-saved', mode, contacts: [...contacts], organization: Number(currentPlayer?.organization || 0) });
      broadcastPeerLists();
      return;
    }
    if (['offer', 'answer', 'ice'].includes(msg.type) && typeof msg.to === 'string') {
      const targetEntry = [...sockets.entries()].find(([, peerSession]) => peerSession.peerId === msg.to);
      if (!targetEntry) return;
      const [targetWs, targetSession] = targetEntry;
      const targetPlayer = getCurrentPlayer(targetSession);
      if (!targetPlayer || !canExchange(session, targetSession)) {
        send(ws, { type: 'revoke', id: msg.to });
        return;
      }
      const forwarded = { type: msg.type, from: session.peerId };
      if (msg.type === 'offer' || msg.type === 'answer') {
        if (!msg.description || typeof msg.description.sdp !== 'string' || msg.description.sdp.length > 50000) return;
        forwarded.description = msg.description;
      } else {
        if (!msg.candidate || typeof msg.candidate.candidate !== 'string' || msg.candidate.candidate.length > 4096) return;
        forwarded.candidate = msg.candidate;
      }
      send(targetWs, forwarded);
    }
  });
  ws.on('close', () => {
    clearTimeout(authTimeout);
    const session = sockets.get(ws);
    if (session) {
      sockets.delete(ws);
      session.ws = null;
      session.talking = false;
      broadcastPeerLists();
    }
  });
  ws.on('error', () => closeSocket(ws));
});

setInterval(() => {
  refreshHeartbeatFreshness();
  pruneSessions();
}, 1000);
setInterval(() => {
  const now = Date.now();
  for (const [key, value] of loginLimits) if (now - value.start > Number(config.loginWindowMs || 900000)) loginLimits.delete(key);
}, 60000).unref();

if (!SERVER_TOKEN || SERVER_TOKEN.length < 32) {
  log('FATAL: VOICE_SERVER_TOKEN is missing or too short.');
  process.exit(1);
}
server.listen(PORT, HOST, () => {
  log(`Listening on ${HOST}:${PORT}`);
  log(`Heartbeat API: /api/server/heartbeat (server ID: ${SERVER_ID})`);
  log('Authentication: existing MKRP username/password + live logged-in heartbeat; no codes and no local account files.');
});

process.on('SIGINT', () => {
  for (const ws of sockets.keys()) closeSocket(ws, 1001, 'Server shutting down');
  server.close(() => process.exit(0));
});
