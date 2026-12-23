'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'rooms.json');
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const REDIS_KEY = (process.env.REDIS_KEY || 'jarikok:rooms:v1').trim();
const USE_UPSTASH = Boolean(UPSTASH_URL && UPSTASH_TOKEN);
const STORAGE_MODE = USE_UPSTASH ? 'upstash-redis' : 'local-file';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY_BYTES = 100 * 1024;
const MAX_ROWS = 12;
const MAX_COLS = 14;
const MAX_ROOMS = 200;
const MAX_LOG_ITEMS = 60;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

/** @type {Map<string, any>} */
const rooms = new Map();
/** @type {Map<string, Set<{ res: http.ServerResponse, clientId: string }>>} */
const roomClients = new Map();

let persistTimer = null;
let remotePersistInFlight = null;
let remotePersistPending = false;
let isShuttingDown = false;

// --- Helpers ---

function rowLabel(index) {
  let label = '';
  let n = index;
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  }
  return label;
}

function makeSeatId(r, c) {
  return `${rowLabel(r)}${c + 1}`;
}

function sanitizeText(value, maxLen = 40) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 50; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i++) {
      code += alphabet[bytes[i] % alphabet.length];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}

function hashSecret(secret, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 32).toString('hex');
  return { salt, hash };
}

function verifySecret(secret, salt, expectedHash) {
  if (!secret || !salt || !expectedHash) return false;
  try {
    const computed = crypto.scryptSync(String(secret), salt, 32);
    const expected = Buffer.from(expectedHash, 'hex');
    if (computed.length !== expected.length) return false;
    return crypto.timingSafeEqual(computed, expected);
  } catch {
    return false;
  }
}

function computeOwnerId(roomCode, sessionToken) {
  if (!sessionToken) return null;
  return crypto
    .createHash('sha256')
    .update(`${roomCode}:${sessionToken}`)
    .digest('hex')
    .slice(0, 16);
}

function formatTimeMs(ms) {
  const d = new Date(ms);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function csvCell(value) {
  let str = value == null ? '' : String(value);
  // Prevent CSV formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

// --- Persistence (Local JSON + Optional Upstash Redis REST) ---

async function upstashCommand(args) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Upstash HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data && data.error) throw new Error(data.error);
    return data ? data.result : null;
  } finally {
    clearTimeout(timer);
  }
}

function serializeAllRooms() {
  return JSON.stringify(
    { version: 1, savedAt: Date.now(), rooms: Array.from(rooms.values()) },
    null,
    0
  );
}

function persistLocalFile(serialized) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmpFile = `${DATA_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error('[persist:local] Failed to save rooms:', err.message);
  }
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistNow().catch((err) => {
      console.error('[persist] Unexpected error:', err.message);
    });
  }, 150);
}

async function persistNow() {
  const serialized = serializeAllRooms();
  persistLocalFile(serialized);

  if (!USE_UPSTASH) return;

  if (remotePersistInFlight) {
    remotePersistPending = true;
    await remotePersistInFlight;
    return;
  }

  remotePersistInFlight = (async () => {
    try {
      let payload = serialized;
      do {
        remotePersistPending = false;
        await upstashCommand(['SET', REDIS_KEY, payload]);
        if (remotePersistPending) {
          payload = serializeAllRooms();
        }
      } while (remotePersistPending);
    } catch (err) {
      console.error('[persist:upstash] Failed to save rooms:', err.message);
    } finally {
      remotePersistInFlight = null;
    }
  })();

  await remotePersistInFlight;
}

function createRoomObject({
  code,
  title,
  description = '',
  frontLabel = '스크린 · 전면',
  preset = 'custom',
  rows,
  cols,
  disabledSeats = [],
  openAt = Date.now(),
  locked = false,
  allowChange = true,
  allowDuplicateNames = false,
  showOccupantNames = true,
  adminPin,
  isDemo = false,
}) {
  const now = Date.now();
  const seats = {};
  const disabledSet = new Set(disabledSeats);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const id = makeSeatId(r, c);
      seats[id] = {
        id,
        row: r,
        col: c,
        disabled: disabledSet.has(id),
        occupant: null, // { name, ownerId, tokenHash, claimedAt, seq }
      };
    }
  }

  const { salt, hash } = hashSecret(adminPin);
  const adminToken = crypto.randomBytes(24).toString('hex');

  return {
    code,
    title,
    description,
    frontLabel,
    preset,
    rows,
    cols,
    openAt,
    locked,
    allowChange,
    allowDuplicateNames,
    showOccupantNames,
    isDemo,
    seq: 0,
    createdAt: now,
    updatedAt: now,
    adminSalt: salt,
    adminHash: hash,
    adminTokenHash: crypto.createHash('sha256').update(adminToken).digest('hex'),
    seats,
    logs: [],
    _initialAdminToken: adminToken, // stripped before persistence or only returned on creation
  };
}

function seedDemoRooms() {
  const now = Date.now();

  // Demo 1: Workshop with center aisle
  const workshopAisles = [];
  for (let r = 0; r < 6; r++) workshopAisles.push(makeSeatId(r, 3));
  const demo1 = createRoomObject({
    code: 'DEMO01',
    title: '2026 신년 워크숍 자리뽑기',
    description: '전면 스크린 기준 좌우 분단 배치입니다. 지금 바로 빈 자리를 클릭해 체험해 보세요.',
    frontLabel: '무대 · 대형 스크린',
    preset: 'seminar',
    rows: 6,
    cols: 7,
    disabledSeats: workshopAisles,
    openAt: now - 60_000,
    allowChange: true,
    allowDuplicateNames: false,
    showOccupantNames: true,
    adminPin: '1234',
    isDemo: true,
  });
  delete demo1._initialAdminToken;

  const seedOccupants1 = [
    { seat: 'A2', name: '김지민', offset: -54000 },
    { seat: 'A3', name: '박서준', offset: -48000 },
    { seat: 'A5', name: '이수현', offset: -41000 },
    { seat: 'B2', name: '최민재', offset: -33000 },
    { seat: 'B6', name: '정하은', offset: -28000 },
    { seat: 'C5', name: '한도윤', offset: -19000 },
    { seat: 'D1', name: '오유진', offset: -11000 },
  ];
  for (const item of seedOccupants1) {
    demo1.seq += 1;
    const t = now + item.offset;
    demo1.seats[item.seat].occupant = {
      name: item.name,
      ownerId: `seed-${demo1.seq}`,
      claimedAt: t,
      seq: demo1.seq,
    };
    demo1.logs.unshift({
      id: `log-${demo1.seq}`,
      type: 'claim',
      seatId: item.seat,
      name: item.name,
      seq: demo1.seq,
      at: t,
    });
  }
  rooms.set(demo1.code, demo1);

  // Demo 2: Classroom
  const demo2 = createRoomObject({
    code: 'CLASS1',
    title: '강의실 A-101 좌석 지정',
    description: '2분단 강의실 형태입니다. 원하는 분단과 열을 선착순으로 선택하세요.',
    frontLabel: '칠판 · 교탁',
    preset: 'classroom',
    rows: 5,
    cols: 7,
    disabledSeats: [0, 1, 2, 3, 4].map((r) => makeSeatId(r, 3)),
    openAt: now - 60_000,
    allowChange: true,
    allowDuplicateNames: false,
    showOccupantNames: true,
    adminPin: '1234',
    isDemo: true,
  });
  delete demo2._initialAdminToken;
  const seedOccupants2 = [
    { seat: 'A1', name: '강태우', offset: -45000 },
    { seat: 'A6', name: '윤서아', offset: -35000 },
    { seat: 'B3', name: '송재현', offset: -22000 },
    { seat: 'C5', name: '임채원', offset: -15000 },
  ];
  for (const item of seedOccupants2) {
    demo2.seq += 1;
    const t = now + item.offset;
    demo2.seats[item.seat].occupant = {
      name: item.name,
      ownerId: `seed-${demo2.seq}`,
      claimedAt: t,
      seq: demo2.seq,
    };
    demo2.logs.unshift({
      id: `log-${demo2.seq}`,
      type: 'claim',
      seatId: item.seat,
      name: item.name,
      seq: demo2.seq,
      at: t,
    });
  }
  rooms.set(demo2.code, demo2);
}

function hydrateRoomsFromJson(raw) {
  if (!raw || typeof raw !== 'string') return 0;
  const parsed = JSON.parse(raw);
  let loaded = 0;
  if (parsed && Array.isArray(parsed.rooms)) {
    for (const room of parsed.rooms) {
      if (room && room.code && room.seats) {
        rooms.set(room.code, room);
        loaded += 1;
      }
    }
  }
  return loaded;
}

async function loadRooms() {
  if (USE_UPSTASH) {
    try {
      const raw = await upstashCommand(['GET', REDIS_KEY]);
      if (raw) {
        const count = hydrateRoomsFromJson(raw);
        if (count > 0) {
          persistLocalFile(raw);
          console.log(`[load:upstash] Loaded ${count} room(s) from Upstash Redis`);
          return;
        }
      }
    } catch (err) {
      console.error('[load:upstash] Failed to load from Redis, falling back:', err.message);
    }
  }

  if (fs.existsSync(DATA_FILE)) {
    try {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const count = hydrateRoomsFromJson(raw);
      if (count > 0) {
        console.log(`[load:local] Loaded ${count} room(s) from ${DATA_FILE}`);
        if (USE_UPSTASH) await persistNow();
        return;
      }
    } catch (err) {
      console.error('[load:local] Failed to parse rooms.json, reseeding:', err.message);
    }
  }

  seedDemoRooms();
  await persistNow();
  console.log(`[load] Seeded ${rooms.size} demo room(s) (storage=${STORAGE_MODE})`);
}

// --- Projections & Stats ---

function getRoomStats(room) {
  let total = 0;
  let taken = 0;
  for (const seat of Object.values(room.seats)) {
    if (seat.disabled) continue;
    total += 1;
    if (seat.occupant) taken += 1;
  }
  return {
    total,
    taken,
    remaining: total - taken,
    viewers: (roomClients.get(room.code)?.size || 0),
  };
}

function serializeRoomSummary(room) {
  const stats = getRoomStats(room);
  const now = Date.now();
  let status = 'open';
  if (room.locked) status = 'locked';
  else if (now < room.openAt) status = 'scheduled';
  else if (stats.remaining === 0 && stats.total > 0) status = 'full';

  return {
    code: room.code,
    title: room.title,
    description: room.description,
    preset: room.preset,
    rows: room.rows,
    cols: room.cols,
    openAt: room.openAt,
    locked: room.locked,
    isDemo: Boolean(room.isDemo),
    status,
    stats,
    createdAt: room.createdAt,
  };
}

function serializeRoomPublic(room, viewerOwnerId = null) {
  const seats = {};
  for (const [id, seat] of Object.entries(room.seats)) {
    const occ = seat.occupant;
    seats[id] = {
      id: seat.id,
      row: seat.row,
      col: seat.col,
      disabled: Boolean(seat.disabled),
      occupant: occ
        ? {
            name: room.showOccupantNames || (viewerOwnerId && occ.ownerId === viewerOwnerId) ? occ.name : '선점됨',
            ownerId: occ.ownerId,
            claimedAt: occ.claimedAt,
            seq: occ.seq,
          }
        : null,
    };
  }

  const logs = room.logs.slice(0, 40).map((item) => ({
    id: item.id,
    type: item.type,
    seatId: item.seatId,
    name: room.showOccupantNames ? item.name : '참여자',
    seq: item.seq,
    at: item.at,
    previousSeatId: item.previousSeatId || null,
  }));

  return {
    code: room.code,
    title: room.title,
    description: room.description,
    frontLabel: room.frontLabel,
    preset: room.preset,
    rows: room.rows,
    cols: room.cols,
    openAt: room.openAt,
    locked: Boolean(room.locked),
    allowChange: Boolean(room.allowChange),
    allowDuplicateNames: Boolean(room.allowDuplicateNames),
    showOccupantNames: Boolean(room.showOccupantNames),
    isDemo: Boolean(room.isDemo),
    seq: room.seq,
    serverTime: Date.now(),
    stats: getRoomStats(room),
    seats,
    logs,
  };
}

// --- SSE Broadcasting ---

function broadcast(roomCode, eventName, payload) {
  const clients = roomClients.get(roomCode);
  if (!clients || clients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of Array.from(clients)) {
    try {
      client.res.write(frame);
    } catch {
      clients.delete(client);
    }
  }
}

function broadcastViewerCount(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  broadcast(roomCode, 'viewers', {
    viewers: roomClients.get(roomCode)?.size || 0,
    serverTime: Date.now(),
  });
}

function pushLog(room, entry) {
  room.logs.unshift(entry);
  if (room.logs.length > MAX_LOG_ITEMS) {
    room.logs.length = MAX_LOG_ITEMS;
  }
}

// --- HTTP Helpers ---

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, statusCode, message, extra = {}) {
  sendJson(res, statusCode, { error: message, ...extra });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('요청 크기가 너무 큽니다.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('잘못된 JSON 형식입니다.'), { status: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function isAdminAuthorized(room, req, body = {}) {
  const tokenHeader = req.headers['x-admin-token'] || body.adminToken;
  if (tokenHeader && typeof tokenHeader === 'string') {
    const tokenHash = crypto.createHash('sha256').update(tokenHeader).digest('hex');
    if (tokenHash.length === room.adminTokenHash.length) {
      const a = Buffer.from(tokenHash, 'hex');
      const b = Buffer.from(room.adminTokenHash, 'hex');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    }
  }
  const pinHeader = req.headers['x-admin-pin'] || body.adminPin;
  if (pinHeader && verifySecret(String(pinHeader).trim(), room.adminSalt, room.adminHash)) {
    return true;
  }
  return false;
}

function getSessionToken(req, body = {}, urlObj = null) {
  const raw =
    req.headers['x-session-token'] ||
    body.sessionToken ||
    (urlObj ? urlObj.searchParams.get('session') : '') ||
    '';
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, 128);
}

// --- Static File Serving ---

function serveStatic(req, res, pathname) {
  if (pathname === '/' || /^\/room\/[A-Za-z0-9_-]{3,12}\/?$/.test(pathname)) {
    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    fs.readFile(indexPath, (err, content) => {
      if (err) {
        res.writeHead(500);
        res.end('Internal Server Error');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'same-origin',
      });
      res.end(content);
    });
    return;
  }

  let safePath;
  try {
    safePath = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|\\|$))+/, '');
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }

  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(fullPath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

// --- API Route Handlers ---

async function handleApi(req, res, urlObj) {
  const pathname = urlObj.pathname;
  const method = req.method || 'GET';

  // Healthcheck
  if (pathname === '/api/health' || pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      rooms: rooms.size,
      storage: STORAGE_MODE,
      serverTime: Date.now(),
    });
  }

  // Server clock sync
  if (method === 'GET' && pathname === '/api/time') {
    return sendJson(res, 200, { serverTime: Date.now() });
  }

  // List public rooms
  if (method === 'GET' && pathname === '/api/rooms') {
    const list = Array.from(rooms.values())
      .sort((a, b) => {
        if (Boolean(a.isDemo) !== Boolean(b.isDemo)) return a.isDemo ? -1 : 1;
        return b.createdAt - a.createdAt;
      })
      .slice(0, 30)
      .map(serializeRoomSummary);
    return sendJson(res, 200, { rooms: list, serverTime: Date.now() });
  }

  // Create room
  if (method === 'POST' && pathname === '/api/rooms') {
    if (rooms.size >= MAX_ROOMS) {
      // Evict oldest non-demo room if capacity reached
      const oldest = Array.from(rooms.values())
        .filter((r) => !r.isDemo)
        .sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (oldest) rooms.delete(oldest.code);
      else return sendError(res, 429, '현재 생성 가능한 방 수를 초과했습니다.');
    }

    const body = await readJsonBody(req);
    const title = sanitizeText(body.title, 50);
    if (!title) return sendError(res, 400, '방 제목을 입력해 주세요.');

    const description = sanitizeText(body.description, 160);
    const frontLabel = sanitizeText(body.frontLabel, 30) || '스크린 · 전면';
    const preset = sanitizeText(body.preset, 20) || 'custom';
    const rows = Math.max(2, Math.min(MAX_ROWS, Number.parseInt(body.rows, 10) || 5));
    const cols = Math.max(2, Math.min(MAX_COLS, Number.parseInt(body.cols, 10) || 6));

    let disabledSeats = [];
    if (Array.isArray(body.disabledSeats)) {
      disabledSeats = body.disabledSeats
        .filter((s) => typeof s === 'string')
        .map((s) => s.toUpperCase().trim());
    }

    const now = Date.now();
    let openAt = now;
    if (body.openAt !== undefined && body.openAt !== null && body.openAt !== '') {
      const parsed = Number(body.openAt);
      if (Number.isFinite(parsed) && parsed > 0) openAt = parsed;
    } else if (body.openDelaySeconds !== undefined) {
      const sec = Math.max(0, Math.min(86400 * 30, Number(body.openDelaySeconds) || 0));
      openAt = now + sec * 1000;
    }

    const rawPin = sanitizeText(body.adminPin, 24);
    const adminPin = rawPin || String(Math.floor(1000 + Math.random() * 9000));

    const code = generateRoomCode();
    const room = createRoomObject({
      code,
      title,
      description,
      frontLabel,
      preset,
      rows,
      cols,
      disabledSeats,
      openAt,
      locked: Boolean(body.locked),
      allowChange: body.allowChange !== false,
      allowDuplicateNames: Boolean(body.allowDuplicateNames),
      showOccupantNames: body.showOccupantNames !== false,
      adminPin,
    });

    const initialAdminToken = room._initialAdminToken;
    delete room._initialAdminToken;
    rooms.set(code, room);
    schedulePersist();

    return sendJson(res, 201, {
      room: serializeRoomPublic(room),
      adminToken: initialAdminToken,
      adminPin,
    });
  }

  // Room-specific routes
  const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9_-]{3,12})(?:\/([a-z-]+))?(?:\/([A-Za-z0-9]+))?$/);
  if (!roomMatch) {
    return sendError(res, 404, '요청한 API 경로를 찾을 수 없습니다.');
  }

  const code = roomMatch[1].toUpperCase();
  const action = roomMatch[2] || '';
  const param = roomMatch[3] || '';
  const room = rooms.get(code);
  if (!room) {
    return sendError(res, 404, '존재하지 않는 방 코드입니다.');
  }

  // GET /api/rooms/:code
  if (method === 'GET' && !action) {
    const sessionToken = getSessionToken(req, {}, urlObj);
    const ownerId = computeOwnerId(code, sessionToken);
    return sendJson(res, 200, {
      room: serializeRoomPublic(room, ownerId),
      myOwnerId: ownerId,
      serverTime: Date.now(),
    });
  }

  // GET /api/rooms/:code/events (SSE)
  if (method === 'GET' && action === 'events') {
    const sessionToken = getSessionToken(req, {}, urlObj);
    const ownerId = computeOwnerId(code, sessionToken);
    const clientId = crypto.randomBytes(8).toString('hex');

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    if (!roomClients.has(code)) roomClients.set(code, new Set());
    const clientObj = { res, clientId };
    roomClients.get(code).add(clientObj);

    const snapshot = {
      room: serializeRoomPublic(room, ownerId),
      myOwnerId: ownerId,
      serverTime: Date.now(),
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
    broadcastViewerCount(code);

    const heartbeat = setInterval(() => {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(heartbeat);
      const set = roomClients.get(code);
      if (set) {
        set.delete(clientObj);
        if (set.size === 0) roomClients.delete(code);
      }
      broadcastViewerCount(code);
    });
    return;
  }

  // POST /api/rooms/:code/claim  (Atomic first-come-first-served!)
  if (method === 'POST' && action === 'claim') {
    const body = await readJsonBody(req);
    const now = Date.now();

    if (room.locked) {
      return sendError(res, 423, '현재 관리자가 좌석 선택을 일시 잠금했습니다.', { serverTime: now });
    }
    if (now < room.openAt) {
      return sendError(res, 425, '아직 오픈 시각 전입니다. 카운트다운이 끝나면 선택할 수 있어요.', {
        openAt: room.openAt,
        serverTime: now,
      });
    }

    const seatId = sanitizeText(body.seatId, 10).toUpperCase();
    const name = sanitizeText(body.name, 20);
    const sessionToken = getSessionToken(req, body);

    if (!sessionToken || sessionToken.length < 8) {
      return sendError(res, 400, '세션 정보가 올바르지 않습니다. 페이지를 새로고침 해주세요.');
    }
    if (!name) {
      return sendError(res, 400, '이름 또는 닉네임을 먼저 입력해 주세요.');
    }
    const targetSeat = room.seats[seatId];
    if (!targetSeat || targetSeat.disabled) {
      return sendError(res, 404, '선택할 수 없는 좌석입니다.');
    }

    const ownerId = computeOwnerId(code, sessionToken);

    // Find user's existing seat (if any)
    let existingSeat = null;
    for (const s of Object.values(room.seats)) {
      if (s.occupant && s.occupant.ownerId === ownerId) {
        existingSeat = s;
        break;
      }
    }

    // Already owns the target seat
    if (existingSeat && existingSeat.id === seatId) {
      existingSeat.occupant.name = name;
      schedulePersist();
      broadcast(code, 'room_update', {
        room: serializeRoomPublic(room),
        serverTime: now,
      });
      return sendJson(res, 200, {
        ok: true,
        seatId,
        seat: targetSeat.occupant,
        ownerId,
        unchanged: true,
        serverTime: now,
      });
    }

    // Check if seat is already claimed by someone else (CRITICAL ATOMIC CHECK)
    if (targetSeat.occupant && targetSeat.occupant.ownerId !== ownerId) {
      const winner = room.showOccupantNames ? targetSeat.occupant.name : '다른 참여자';
      return sendError(
        res,
        409,
        `아쉽지만 방금 ${winner}님이 ${seatId} 자리를 먼저 선점했어요.`,
        {
          seatId,
          takenBy: winner,
          takenSeq: targetSeat.occupant.seq,
          serverTime: now,
        }
      );
    }

    // Check change rule
    if (existingSeat && !room.allowChange) {
      return sendError(
        res,
        403,
        `이미 ${existingSeat.id} 자리를 확정했어요. 이 방은 자리 변경이 허용되지 않습니다.`,
        { existingSeatId: existingSeat.id, serverTime: now }
      );
    }

    // Duplicate name check
    if (!room.allowDuplicateNames) {
      const lower = name.toLowerCase();
      for (const s of Object.values(room.seats)) {
        if (
          s.occupant &&
          s.occupant.ownerId !== ownerId &&
          s.occupant.name.toLowerCase() === lower
        ) {
          return sendError(
            res,
            409,
            `'${name}' 이름으로 이미 ${s.id} 자리가 등록되어 있어요. 다른 이름이나 구분자를 붙여 주세요.`,
            { serverTime: now }
          );
        }
      }
    }

    // Atomic swap/assign
    let previousSeatId = null;
    if (existingSeat) {
      previousSeatId = existingSeat.id;
      existingSeat.occupant = null;
    }

    room.seq += 1;
    const seq = room.seq;
    targetSeat.occupant = {
      name,
      ownerId,
      claimedAt: now,
      seq,
    };
    room.updatedAt = now;

    const logEntry = {
      id: `log-${now}-${seq}`,
      type: previousSeatId ? 'move' : 'claim',
      seatId,
      previousSeatId,
      name,
      seq,
      at: now,
    };
    pushLog(room, logEntry);
    schedulePersist();

    broadcast(code, 'room_update', {
      room: serializeRoomPublic(room),
      event: {
        ...logEntry,
        name: room.showOccupantNames ? name : '참여자',
      },
      serverTime: now,
    });

    return sendJson(res, 200, {
      ok: true,
      seatId,
      previousSeatId,
      ownerId,
      occupant: targetSeat.occupant,
      room: serializeRoomPublic(room, ownerId),
      serverTime: now,
    });
  }

  // POST /api/rooms/:code/release
  if (method === 'POST' && action === 'release') {
    const body = await readJsonBody(req);
    const now = Date.now();
    const sessionToken = getSessionToken(req, body);
    const ownerId = computeOwnerId(code, sessionToken);
    const adminOk = isAdminAuthorized(room, req, body);

    const seatId = sanitizeText(body.seatId, 10).toUpperCase();
    let targetSeat = seatId ? room.seats[seatId] : null;
    if (!targetSeat && ownerId) {
      targetSeat = Object.values(room.seats).find((s) => s.occupant && s.occupant.ownerId === ownerId);
    }

    if (!targetSeat || !targetSeat.occupant) {
      return sendError(res, 404, '취소할 좌석이 없습니다.');
    }

    const isOwner = ownerId && targetSeat.occupant.ownerId === ownerId;
    if (!isOwner && !adminOk) {
      return sendError(res, 403, '본인이 선택한 좌석만 취소할 수 있습니다.');
    }
    if (isOwner && !adminOk && !room.allowChange) {
      return sendError(res, 403, '이 방은 좌석 취소 및 변경이 허용되지 않습니다.');
    }

    const releasedName = targetSeat.occupant.name;
    const releasedSeatId = targetSeat.id;
    targetSeat.occupant = null;
    room.updatedAt = now;

    const logEntry = {
      id: `log-${now}-${crypto.randomBytes(2).toString('hex')}`,
      type: adminOk && !isOwner ? 'admin_release' : 'release',
      seatId: releasedSeatId,
      name: releasedName,
      seq: null,
      at: now,
    };
    pushLog(room, logEntry);
    schedulePersist();

    broadcast(code, 'room_update', {
      room: serializeRoomPublic(room),
      event: {
        ...logEntry,
        name: room.showOccupantNames ? releasedName : '참여자',
      },
      serverTime: now,
    });

    return sendJson(res, 200, {
      ok: true,
      seatId: releasedSeatId,
      room: serializeRoomPublic(room, ownerId),
      serverTime: now,
    });
  }

  // POST /api/rooms/:code/admin-auth
  if (method === 'POST' && action === 'admin-auth') {
    const body = await readJsonBody(req);
    if (!isAdminAuthorized(room, req, body)) {
      return sendError(res, 401, '관리자 비밀번호가 올바르지 않습니다.');
    }
    const newToken = crypto.randomBytes(24).toString('hex');
    room.adminTokenHash = crypto.createHash('sha256').update(newToken).digest('hex');
    schedulePersist();
    return sendJson(res, 200, { ok: true, adminToken: newToken });
  }

  // Admin: update room settings (openAt, locked, title, allowChange, etc.)
  if (method === 'PATCH' && action === 'settings') {
    const body = await readJsonBody(req);
    if (!isAdminAuthorized(room, req, body)) {
      return sendError(res, 401, '관리자 권한이 필요합니다.');
    }
    const now = Date.now();
    if (body.title !== undefined) {
      const t = sanitizeText(body.title, 50);
      if (t) room.title = t;
    }
    if (body.description !== undefined) {
      room.description = sanitizeText(body.description, 160);
    }
    if (body.frontLabel !== undefined) {
      room.frontLabel = sanitizeText(body.frontLabel, 30) || '스크린 · 전면';
    }
    if (body.locked !== undefined) room.locked = Boolean(body.locked);
    if (body.allowChange !== undefined) room.allowChange = Boolean(body.allowChange);
    if (body.allowDuplicateNames !== undefined) room.allowDuplicateNames = Boolean(body.allowDuplicateNames);
    if (body.showOccupantNames !== undefined) room.showOccupantNames = Boolean(body.showOccupantNames);
    if (body.openAt !== undefined) {
      const parsed = Number(body.openAt);
      if (Number.isFinite(parsed) && parsed > 0) room.openAt = parsed;
    }
    if (body.openDelaySeconds !== undefined) {
      const sec = Math.max(0, Math.min(86400 * 30, Number(body.openDelaySeconds) || 0));
      room.openAt = now + sec * 1000;
    }
    room.updatedAt = now;
    schedulePersist();

    broadcast(code, 'room_update', {
      room: serializeRoomPublic(room),
      event: { type: 'settings', at: now },
      serverTime: now,
    });
    return sendJson(res, 200, { ok: true, room: serializeRoomPublic(room), serverTime: now });
  }

  // Admin: toggle seat disabled/aisle
  if (method === 'POST' && action === 'toggle-seat') {
    const body = await readJsonBody(req);
    if (!isAdminAuthorized(room, req, body)) {
      return sendError(res, 401, '관리자 권한이 필요합니다.');
    }
    const seatId = sanitizeText(body.seatId, 10).toUpperCase();
    const seat = room.seats[seatId];
    if (!seat) return sendError(res, 404, '좌석을 찾을 수 없습니다.');

    const nextDisabled = body.disabled !== undefined ? Boolean(body.disabled) : !seat.disabled;
    seat.disabled = nextDisabled;
    if (nextDisabled && seat.occupant) {
      pushLog(room, {
        id: `log-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        type: 'admin_release',
        seatId,
        name: seat.occupant.name,
        seq: null,
        at: Date.now(),
      });
      seat.occupant = null;
    }
    room.updatedAt = Date.now();
    schedulePersist();

    broadcast(code, 'room_update', {
      room: serializeRoomPublic(room),
      serverTime: Date.now(),
    });
    return sendJson(res, 200, { ok: true, seatId, disabled: seat.disabled, room: serializeRoomPublic(room) });
  }

  // Admin: reset all claimed seats
  if (method === 'POST' && action === 'reset') {
    const body = await readJsonBody(req);
    if (!isAdminAuthorized(room, req, body)) {
      return sendError(res, 401, '관리자 권한이 필요합니다.');
    }
    const now = Date.now();
    for (const seat of Object.values(room.seats)) {
      seat.occupant = null;
    }
    room.seq = 0;
    room.logs = [
      {
        id: `log-${now}-reset`,
        type: 'reset',
        seatId: '-',
        name: '관리자',
        seq: null,
        at: now,
      },
    ];
    room.updatedAt = now;
    schedulePersist();

    broadcast(code, 'room_update', {
      room: serializeRoomPublic(room),
      event: { type: 'reset', at: now },
      serverTime: now,
    });
    return sendJson(res, 200, { ok: true, room: serializeRoomPublic(room), serverTime: now });
  }

  // Admin: CSV export (with UTF-8 BOM for Excel)
  if (method === 'GET' && action === 'export') {
    const queryPin = urlObj.searchParams.get('pin');
    const queryToken = urlObj.searchParams.get('token');
    const fakeBody = { adminPin: queryPin, adminToken: queryToken };
    if (!isAdminAuthorized(room, req, fakeBody)) {
      return sendError(res, 401, '관리자 권한이 필요합니다.');
    }

    const lines = ['순번,좌석,상태,이름,선점시각'];
    const sorted = Object.values(room.seats).sort((a, b) => a.row - b.row || a.col - b.col);
    for (const seat of sorted) {
      if (seat.disabled) continue;
      if (seat.occupant) {
        const ts = new Date(seat.occupant.claimedAt).toLocaleString('ko-KR', {
          timeZone: 'Asia/Seoul',
        });
        lines.push(
          [
            csvCell(seat.occupant.seq),
            csvCell(seat.id),
            csvCell('선점됨'),
            csvCell(seat.occupant.name),
            csvCell(`${ts} (${formatTimeMs(seat.occupant.claimedAt)})`),
          ].join(',')
        );
      } else {
        lines.push([csvCell(''), csvCell(seat.id), csvCell('빈 자리'), csvCell(''), csvCell('')].join(','));
      }
    }

    const bom = '\uFEFF';
    const csv = bom + lines.join('\r\n');
    const filename = `seat-${room.code}.csv`;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    });
    res.end(csv);
    return;
  }

  return sendError(res, 404, '지원하지 않는 요청입니다.');
}

// --- Server Setup ---

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/') || urlObj.pathname === '/health') {
      await handleApi(req, res, urlObj);
      return;
    }
    serveStatic(req, res, urlObj.pathname);
  } catch (err) {
    console.error('[server] Request error:', err);
    if (!res.headersSent) {
      sendError(res, err.status || 500, err.status ? err.message : '서버 오류가 발생했습니다.');
    }
  }
});

async function start() {
  await loadRooms();
  server.listen(PORT, HOST, () => {
    console.log(`자리콕 (JariKok) server listening on http://${HOST}:${PORT} (storage=${STORAGE_MODE})`);
  });
}

start().catch((err) => {
  console.error('[boot] Fatal startup error:', err);
  process.exit(1);
});

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\nReceived ${signal}, saving state and shutting down...`);
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  await persistNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
