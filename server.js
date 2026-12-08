// Servidor do Stream: entrega a página e faz a "sinalização" do WebRTC.
// O vídeo NÃO passa por aqui — vai direto de quem transmite para quem assiste.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { WebSocketServer } = require('ws');
const stats = require('./stats');

const PORT = Number(process.env.PORT) || 3000;
// Só aceita conexões da própria máquina (o Caddy é quem fala com a internet)
const HOST = process.env.HOST || '127.0.0.1';
// Sites que podem abrir o WebSocket (contra sites de terceiros usando o navegador da pessoa)
const ORIGINS = (process.env.ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean); // ex.: https://meusite.com
const originOk = (o) => !o || ORIGINS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o);
const MAX_PER_ROOM = Number(process.env.MAX_PER_ROOM) || 12;
const PUBLIC = path.join(__dirname, 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || ''; // sem senha = painel desligado
const STARTED = Date.now();

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Servidores ICE. STUN resolve a maioria das conexões; TURN (opcional) cobre
// redes mais fechadas (4G, empresas). Com TURN_SECRET usamos credenciais
// temporárias no padrão do coturn (use-auth-secret).
function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const turnUrl = process.env.TURN_URL;
  if (turnUrl) {
    const urls = turnUrl.split(',').map((s) => s.trim());
    if (process.env.TURN_SECRET) {
      const username = String(Math.floor(Date.now() / 1000) + 12 * 3600); // vale 12h
      const credential = crypto.createHmac('sha1', process.env.TURN_SECRET).update(username).digest('base64');
      list.push({ urls, username, credential });
    } else if (process.env.TURN_USER) {
      list.push({ urls, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
    }
  }
  return list;
}

// IP real de quem acessa. Só confia no X-Forwarded-For quando quem conecta é o Caddy (na própria máquina)
function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return (local && fwd.length ? fwd[fwd.length - 1] : remote).slice(0, 64);
}

// Limite simples por chave (IP + ação): no máximo "max" eventos a cada "ms"
const buckets = new Map();
function limited(key, max, ms) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset < now) buckets.set(key, (b = { n: 0, reset: now + ms }));
  return ++b.n > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset < now) buckets.delete(k);
}, 60000).unref();

// Cabeçalhos de segurança em todas as respostas
function secureHeaders(res, kind = 'page') {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(self), fullscreen=(self), autoplay=(self), geolocation=(), payment=(), usb=()');
  const common = "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
  res.setHeader('Content-Security-Policy', kind === 'admin'
    // Painel: página única com script e estilo embutidos
    ? `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; ${common}`
    : `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' wss: ws:; frame-src 'none'; font-src 'self'; ${common}`);
}

const server = http.createServer((req, res) => {
  secureHeaders(res, req.url.startsWith('/admin') ? 'admin' : 'page');
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    res.writeHead(400);
    return res.end();
  }
  const ip = clientIp(req);

  if (url.pathname === '/config') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ iceServers: iceServers() }));
  }

  // Visita anônima (id aleatório do navegador + origem do link, ex.: ?ref=insta)
  if (url.pathname === '/api/visit') {
    if (!limited('visit|' + ip, 20, 60000)) {
      const q = url.searchParams;
      stats.visit(q.get('vid'), q.get('ref'), { mobile: q.get('m') === '1', invited: q.get('i') === '1', browser: q.get('b') });
    }
    res.writeHead(204, { 'cache-control': 'no-store' });
    return res.end();
  }

  // Cliques anônimos em telas do site (ex.: tela do celular). Só nomes conhecidos.
  if (url.pathname === '/api/event') {
    if (!limited('event|' + ip, 30, 60000)) stats.event(url.searchParams.get('e'), url.searchParams.get('vid'));
    res.writeHead(204, { 'cache-control': 'no-store' });
    return res.end();
  }

  // ---- Painel de administração ----
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    if (!ADMIN_PASSWORD) {
      res.writeHead(404);
      return res.end();
    }
    const fails = buckets.get('admin-fail|' + ip);
    if (fails && fails.n >= 10 && fails.reset > Date.now()) {
      res.writeHead(429, { 'retry-after': '900', 'cache-control': 'no-store' });
      return res.end('Muitas tentativas. Tente mais tarde.');
    }
    if (!isAdmin(req)) {
      if (req.headers.authorization) {
        limited('admin-fail|' + ip, 10, 15 * 60 * 1000); // 10 senhas erradas → bloqueia 15 min
        console.warn('admin: senha errada de', ip);
      }
      res.writeHead(401, { 'www-authenticate': 'Basic realm="Stream admin", charset="UTF-8"', 'cache-control': 'no-store' });
      return res.end('Senha necessária');
    }
    if (url.pathname === '/admin/api/status') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(adminStatus()));
    }
    return fs.readFile(path.join(__dirname, 'admin', 'index.html'), (err, html) => {
      res.writeHead(err ? 500 : 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
      res.end(err ? 'Erro' : html);
    });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    return res.end();
  }
  let file;
  try {
    file = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400); // endereço malformado (ex.: %E0%A4%A)
    return res.end();
  }
  const full = path.normalize(path.join(PUBLIC, file));
  // Só arquivos dentro de public/ e nada escondido (.git, .env…)
  if (!full.startsWith(PUBLIC + path.sep) || /[\\/]\./.test(full.slice(PUBLIC.length)) || file.includes('\0')) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Não encontrado');
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(full)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---- Admin: senha e informações ----
// Login pelo navegador (usuário: qualquer um, ex. "admin"; senha: ADMIN_PASSWORD)
function isAdmin(req) {
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// Tráfego de rede da máquina (Linux), para calcular a velocidade entre duas leituras
let lastNet = null;
function network() {
  try {
    let rx = 0;
    let tx = 0;
    for (const line of fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2)) {
      const [iface, rest] = line.trim().split(':');
      if (!rest || iface === 'lo') continue;
      const cols = rest.trim().split(/\s+/).map(Number);
      rx += cols[0];
      tx += cols[8];
    }
    const now = Date.now();
    const rate = lastNet ? { rxMbps: ((rx - lastNet.rx) * 8) / (now - lastNet.t) / 1000, txMbps: ((tx - lastNet.tx) * 8) / (now - lastNet.t) / 1000 } : null;
    lastNet = { rx, tx, t: now };
    return { rxTotal: rx, txTotal: tx, ...rate };
  } catch {
    return null; // Windows/Mac (testando no PC)
  }
}

function adminStatus() {
  let disk = null;
  try {
    const s = fs.statfsSync('/');
    disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {}
  const list = [...rooms.entries()].map(([name, peers]) => ({
    name,
    locked: locks.has(name),
    people: [...peers.values()].map((p) => ({ name: p.name, sharing: p.sharing, camera: p.camera, mic: p.mic, since: p.since, reconnecting: !p.ws })),
  }));
  const online = list.reduce((n, r) => n + r.people.length, 0);
  const sharing = list.reduce((n, r) => n + r.people.filter((p) => p.sharing).length, 0);
  const cameras = list.reduce((n, r) => n + r.people.filter((p) => p.camera).length, 0);
  const mics = list.reduce((n, r) => n + r.people.filter((p) => p.mic).length, 0);
  return {
    now: Date.now(),
    machine: {
      host: os.hostname(),
      cpus: os.cpus().length,
      load: os.loadavg(),
      memTotal: os.totalmem(),
      memFree: os.freemem(),
      uptime: os.uptime(),
      disk,
      net: network(),
    },
    app: { uptime: (Date.now() - STARTED) / 1000, rss: process.memoryUsage().rss, node: process.version },
    live: { online, sharing, cameras, mics, rooms: list.length, list },
    ...stats.summary(14),
  };
}

function countLive() {
  let people = 0;
  let sharing = 0;
  for (const peers of rooms.values()) {
    people += peers.size;
    for (const p of peers.values()) if (p.sharing) sharing++;
  }
  stats.peak(people, sharing);
}

// ---- Salas ----
const rooms = new Map(); // nomeDaSala -> Map(id -> pessoa)

// Sala com senha: guarda só um "resumo" (hash com sal) da senha, nunca a senha.
// Fica salvo em data/locks.json para sobreviver a um reinício; some quando a sala esvazia.
const LOCKS_FILE = path.join(__dirname, 'data', 'locks.json');
const locks = new Map(); // nomeDaSala -> { salt, hash, owner }
try {
  for (const [room, l] of Object.entries(JSON.parse(fs.readFileSync(LOCKS_FILE, 'utf8')))) {
    locks.set(room, { salt: Buffer.from(l.salt, 'hex'), hash: Buffer.from(l.hash, 'hex'), owner: l.owner });
  }
} catch {}
function saveLocks() {
  const out = {};
  for (const [room, l] of locks) out[room] = { salt: l.salt.toString('hex'), hash: l.hash.toString('hex'), owner: l.owner };
  try {
    fs.mkdirSync(path.dirname(LOCKS_FILE), { recursive: true });
    fs.writeFileSync(LOCKS_FILE + '.tmp', JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(LOCKS_FILE + '.tmp', LOCKS_FILE);
  } catch {}
}
// Depois de um reinício, quem estava na sala tem 2 minutos para voltar; senão a senha da sala vazia é apagada
setTimeout(() => {
  let changed = false;
  for (const room of locks.keys()) if (!rooms.get(room)?.size) changed = locks.delete(room) || changed;
  if (changed) saveLocks();
}, 2 * 60 * 1000).unref();
const hashPass = (pass, salt) => crypto.scryptSync(String(pass), salt, 32);
// "Passe" de quem já está na sala: assinado com um segredo salvo em disco, então continua valendo
// depois de um reinício do servidor (quem estava dentro volta sem precisar da senha)
const SECRET = (() => {
  const file = path.join(__dirname, 'data', 'room-secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const s = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, s, { mode: 0o600 });
    } catch {}
    return s;
  }
})();
const proofFor = (room, id) => crypto.createHmac('sha256', SECRET).update(room + ':' + id).digest('hex').slice(0, 32);
function proofOk(room, id, proof) {
  if (!id || typeof proof !== 'string' || proof.length !== 32) return false;
  return crypto.timingSafeEqual(Buffer.from(proofFor(room, id)), Buffer.from(proof));
}
function passOk(room, pass) {
  const lock = locks.get(room);
  if (!lock) return true;
  return crypto.timingSafeEqual(hashPass(String(pass || '').slice(0, 40), lock.salt), lock.hash);
}
// Dono da sala = quem colocou a senha (se ainda estiver nela); senão, quem está há mais tempo
function ownerOf(peers) {
  const room = peers.values().next().value?.room;
  const locked = room && locks.get(room);
  if (locked && peers.has(locked.owner)) return peers.get(locked.owner);
  let owner = null;
  for (const p of peers.values()) if (!owner || p.since < owner.since) owner = p;
  return owner;
}
// Limite de senhas erradas: 5 tentativas a cada 5 minutos por IP e sala (contra chute de senha)
const attempts = new Map(); // "ip|sala" -> { n, until }
const MAX_TRIES = 5;
const TRY_WINDOW = 5 * 60 * 1000;
function tooManyTries(key) {
  const a = attempts.get(key);
  return a && a.until > Date.now() && a.n >= MAX_TRIES;
}
function failTry(key) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.until < now) attempts.set(key, { n: 1, until: now + TRY_WINDOW });
  else a.n++;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of attempts) if (a.until < now) attempts.delete(k);
}, 60000).unref();

// Tipos de transmissão de cada pessoa: tela, câmera e microfone (cada um é uma conexão separada)
const KINDS = { screen: 'sharing', camera: 'camera', mic: 'mic' };
const kindOf = (k) => (k in KINDS ? k : 'screen');
const info = (p) => ({ id: p.id, name: p.name, sharing: p.sharing, camera: p.camera, mic: p.mic });
// ws pode ser null enquanto a pessoa está reconectando (mensagem se perde; ela recebe o estado novo ao voltar)
const send = (ws, msg) => ws && ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
const leaving = new WeakSet(); // conexões que avisaram que estão saindo (fechou a aba)
function broadcast(room, msg, exceptId) {
  const peers = rooms.get(room);
  if (!peers) return;
  for (const p of peers.values()) if (p.id !== exceptId) send(p.ws, msg);
}

const MAX_CONN_PER_IP = 20;
const connsPerIp = new Map();
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 64 * 1024,
  verifyClient: ({ req }, done) => {
    if (!originOk(req.headers.origin)) return done(false, 403, 'Origem não permitida');
    if ((connsPerIp.get(clientIp(req)) || 0) >= MAX_CONN_PER_IP) return done(false, 429, 'Conexões demais');
    done(true);
  },
});
// Nomes: sem caracteres invisíveis/de controle (evita nomes "fantasma" ou texto invertido)
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const cleanName = (n) => String(n || '').replace(BAD_CHARS, '').trim().slice(0, 24);

// Mensagens do chat: uma linha, sem caracteres invisíveis/de controle, até 300 caracteres
// No chat o caractere ZWJ fica: ele junta emojis compostos (ex.: familia, bandeira arco-iris)
const ZWJ = String.fromCharCode(0x200d);
const cleanText = (t) => String(t || '').replace(BAD_CHARS, (c) => (c === ZWJ ? c : ' ')).trim().slice(0, 300);

// Se a conexão de alguém cair (Wi-Fi oscilou, notebook "cochilou", servidor reiniciou),
// a pessoa continua na sala por GRACE_MS esperando voltar. Se voltar a tempo, ninguém percebe
// e a stream que já estava passando direto entre as pessoas não é interrompida.
const GRACE_MS = 20000;

// Dados de cada sala enquanto ela existe (só para estatística; nada disso é salvo com nome)
const roomInfo = new Map(); // sala -> { created, creatorVid, guest, max, passCounted }
const vidOf = (v) => String(v || '').replace(/[^\w-]/g, '').slice(0, 40);

// Soma o tempo de tela transmitida quando alguém para (ou sai transmitindo)
function endShare(me) {
  if (me.shareStart) stats.streamTime(Date.now() - me.shareStart);
  me.shareStart = 0;
}

function removeMember(me) {
  const peers = rooms.get(me.room);
  if (!peers || peers.get(me.id) !== me) return;
  const wasOwner = ownerOf(peers) === me;
  endShare(me);
  peers.delete(me.id);
  if (peers.size === 0) {
    const rinfo = roomInfo.get(me.room);
    if (rinfo) stats.roomEnded(Date.now() - rinfo.created, rinfo.max);
    roomInfo.delete(me.room);
    rooms.delete(me.room);
    if (locks.delete(me.room)) saveLocks(); // sala vazia: a senha some junto
  } else {
    broadcast(me.room, { type: 'peer-left', id: me.id });
    if (wasOwner) broadcast(me.room, { type: 'owner', id: ownerOf(peers).id });
  }
  countLive();
}

wss.on('connection', (ws, req) => {
  let me = null;
  const ip = clientIp(req);
  connsPerIp.set(ip, (connsPerIp.get(ip) || 0) + 1);
  ws.on('close', () => {
    const n = (connsPerIp.get(ip) || 1) - 1;
    if (n > 0) connsPerIp.set(ip, n);
    else connsPerIp.delete(ip);
  });
  // Limite de mensagens: a conversa normal (inclusive negociação de vídeo) fica bem abaixo disso
  let tokens = 300;
  let last = Date.now();
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (raw) => {
    const now = Date.now();
    tokens = Math.min(300, tokens + ((now - last) / 1000) * 60); // 60 mensagens/s, rajada de 300
    last = now;
    if (--tokens < 0) return ws.close(1008, 'Mensagens demais');
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    try {
      handleMessage(msg);
    } catch (err) {
      console.error('mensagem com erro:', err.message);
    }
  });

  function handleMessage(msg) {
    if (msg.type === 'join' && !me) {
      const room = String(msg.room || '').replace(/[^\w-]/g, '').slice(0, 40);
      const name = cleanName(msg.name);
      if (!room || !name) return send(ws, { type: 'error', message: 'Sala ou nome inválido.' });

      if (!rooms.has(room)) {
        rooms.set(room, new Map());
        roomInfo.set(room, { created: Date.now(), creatorVid: vidOf(msg.vid), guest: false, max: 0, passCounted: false, chat: [], title: '' });
        if (!msg.resume) stats.roomCreated(msg.vid);
      }
      const peers = rooms.get(room);
      const prevId = /^[a-f0-9]{8}$/.test(String(msg.resume?.id)) ? msg.resume.id : null;
      const ghost = prevId && peers.get(prevId);

      // Voltando dentro do período de tolerância: retoma o mesmo lugar, sem avisar ninguém
      if (ghost && ghost.token && ghost.token === msg.resume?.token) {
        clearTimeout(ghost.graceTimer);
        if (ghost.ws && ghost.ws !== ws) ghost.ws.terminate();
        ghost.ws = ws;
        ghost.name = name;
        me = ghost;
        send(ws, { type: 'welcome', id: me.id, token: me.token, proof: proofFor(room, me.id), resumed: true, locked: locks.has(room), title: roomInfo.get(room)?.title || '', owner: ownerOf(peers)?.id, peers: [...peers.values()].filter((p) => p !== me).map(info) });
        countLive();
        return;
      }

      if (peers.size >= MAX_PER_ROOM) return send(ws, { type: 'error', message: 'A sala está cheia.' });
      if (locks.has(room) && !proofOk(room, prevId, msg.resume?.proof)) {
        const key = ip + '|' + room;
        if (tooManyTries(key)) return send(ws, { type: 'error', code: 'too-many', message: 'Muitas senhas erradas. Espere alguns minutos e tente de novo.' });
        if (!msg.pass) return send(ws, { type: 'error', code: 'password', message: 'Esta sala tem senha. Peça a senha para quem te mandou o link.' });
        if (!passOk(room, msg.pass)) {
          failTry(key);
          return send(ws, { type: 'error', code: 'password-wrong', message: 'Senha errada.' });
        }
      }
      // Depois de um reinício do servidor: tenta manter o mesmo id (se estiver livre)
      const id = prevId && !peers.has(prevId) ? prevId : crypto.randomUUID().slice(0, 8);
      me = { id, token: crypto.randomBytes(16).toString('hex'), name, room, ws, sharing: false, camera: false, mic: false, since: Date.now(), vid: vidOf(msg.vid) };
      const ownerBefore = ownerOf(peers);
      broadcast(room, { type: 'peer-joined', peer: info(me) });
      peers.set(me.id, me);
      // O dono que colocou a senha voltou (ex.: depois de um reinício): avisa quem já estava
      if (ownerBefore && ownerOf(peers) !== ownerBefore) broadcast(room, { type: 'owner', id: ownerOf(peers).id }, me.id);
      send(ws, { type: 'welcome', id: me.id, token: me.token, proof: proofFor(room, me.id), resumed: false, locked: locks.has(room), title: roomInfo.get(room)?.title || '', owner: ownerOf(peers).id, peers: [...peers.values()].filter((p) => p !== me).map(info), chat: roomInfo.get(room)?.chat || [] });
      if (!msg.resume) stats.join(msg.vid, msg.ref);
      const rinfo = roomInfo.get(room);
      if (rinfo) {
        rinfo.max = Math.max(rinfo.max, peers.size);
        if (peers.size >= 2 && !rinfo.guest) {
          rinfo.guest = true; // chegou alguém além de quem criou: a sala foi usada de verdade
          stats.roomGuest(rinfo.creatorVid);
        }
      }
      countLive();
      return;
    }

    if (!me) return;
    const peers = rooms.get(me.room);
    if (!peers) return;

    if (msg.type === 'ping') {
      send(ws, { type: 'pong' });
    } else if (msg.type === 'leave') {
      leaving.add(ws); // fechou a aba: sai na hora, sem esperar o período de tolerância
      ws.close();
    } else if (msg.type === 'signal') {
      const target = peers.get(String(msg.to));
      const kind = kindOf(msg.kind);
      if (target) send(target.ws, { type: 'signal', from: me.id, fromSharer: !!msg.fromSharer, kind, data: msg.data });
    } else if (msg.type === 'want') {
      // Quem assiste pedindo para quem transmite (re)enviar a stream
      const target = peers.get(String(msg.to));
      const kind = kindOf(msg.kind);
      if (target) send(target.ws, { type: 'want', from: me.id, kind });
    } else if (msg.type === 'view-quality') {
      // Quem assiste pedindo uma resolução menor só para si (0 = automático)
      const target = peers.get(String(msg.to));
      const h = [0, 360, 480, 720, 1080].includes(msg.h) ? msg.h : 0;
      if (target && !limited('viewq|' + me.id, 20, 60000)) send(target.ws, { type: 'view-quality', from: me.id, h });
    } else if (msg.type === 'rename') {
      const name = cleanName(msg.name);
      if (!name || limited('rename|' + me.id, 5, 60000)) return;
      me.name = name;
      broadcast(me.room, { type: 'renamed', id: me.id, name });
    } else if (msg.type === 'set-pass') {
      // Só o dono da sala coloca, troca ou tira a senha
      if (ownerOf(peers) !== me) return send(ws, { type: 'error', message: 'Só quem criou a sala pode mudar a senha.' });
      if (limited('setpass|' + me.id, 10, 60000)) return;
      const pass = String(msg.pass || '').slice(0, 40);
      if (pass) {
        const salt = crypto.randomBytes(16);
        locks.set(me.room, { salt, hash: hashPass(pass, salt), owner: me.id });
        const rinfo = roomInfo.get(me.room);
        if (rinfo && !rinfo.passCounted) {
          rinfo.passCounted = true;
          stats.passwordRoom();
        }
      } else {
        locks.delete(me.room);
      }
      saveLocks();
      broadcast(me.room, { type: 'room-lock', locked: !!pass, by: me.name, quiet: !!msg.quiet });
    } else if (msg.type === 'set-title') {
      // Nome que aparece no topo da sala (o link continua o mesmo). Qualquer pessoa da sala pode mudar.
      if (limited('settitle|' + me.id, 6, 60000) || limited('settitle-room|' + me.room, 15, 60000)) return;
      const rinfo = roomInfo.get(me.room);
      if (!rinfo) return;
      rinfo.title = String(msg.title || '').replace(BAD_CHARS, '').trim().slice(0, 40);
      broadcast(me.room, { type: 'room-title', title: rinfo.title, by: me.name, quiet: !!msg.quiet });
    } else if (msg.type === 'chat') {
      // Chat de texto: só em memória enquanto a sala existe (últimas 50 mensagens para quem chegar depois)
      const text = cleanText(msg.text);
      if (!text || limited('chat|' + me.id, 8, 10000)) return;
      const m = { type: 'chat', id: me.id, name: me.name, text, at: Date.now() };
      const rinfo = roomInfo.get(me.room);
      if (rinfo) {
        rinfo.chat.push(m);
        if (rinfo.chat.length > 50) rinfo.chat.shift();
      }
      broadcast(me.room, m);
    } else if (msg.type === 'sharing') {
      const on = !!msg.on;
      const kind = kindOf(msg.kind);
      const field = KINDS[kind];
      if (on && !me[field]) stats.stream(kind, me.vid);
      if (kind === 'screen') {
        if (on && !me.shareStart) me.shareStart = Date.now();
        if (!on) endShare(me);
      }
      me[field] = on;
      broadcast(me.room, { type: 'sharing', id: me.id, on, kind }, me.id);
      countLive();
    }
  }

  ws.on('close', (code) => {
    if (!me || me.ws !== ws) return; // já reconectou por outra conexão
    me.ws = null;
    // Saiu de propósito: avisou, ou o navegador fechou/recarregou a aba (código 1001 "going away").
    // Queda de rede/servidor chega como 1006 e entra no período de tolerância.
    if (leaving.has(ws) || code === 1001 || code === 4000) return removeMember(me);
    me.graceTimer = setTimeout(() => removeMember(me), GRACE_MS);
  });
});

// Derruba conexões mortas (aba fechada sem aviso, internet caiu…)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

// Salva as estatísticas a cada 30s e ao desligar (o horário da VM desliga às 2h)
setInterval(() => stats.save(), 30000);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    for (const peers of rooms.values()) for (const p of peers.values()) endShare(p);
    stats.save();
    process.exit(0);
  });
}

server.listen(PORT, HOST, () => {
  console.log(`Stream rodando em http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  if (!ADMIN_PASSWORD) console.log('Painel /admin desligado (defina ADMIN_PASSWORD para ligar)');
});
