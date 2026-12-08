// Cliente do Stream.
// Cada pessoa que transmite abre uma conexão WebRTC com cada pessoa da sala
// e manda a tela direto para ela (sem passar pelo servidor).
const $ = (s) => document.querySelector(s);

// ---- Sala vem do link (?sala=xxxx). Sem sala, cria uma nova. ----
const params = new URLSearchParams(location.search);
let room = (params.get('sala') || '').replace(/[^\w-]/g, '');
let createdHere = false; // fui eu que abri esta sala (não veio de convite)
if (!room) {
  room = Math.random().toString(36).slice(2, 8);
  createdHere = true;
}

// Origem da visita (ex.: link do Instagram ?ref=insta). Sai do endereço logo em seguida,
// para quem receber o link da sala não ser contado como vindo do Instagram também.
const ref = (params.get('ref') || '').replace(/[^\w-]/g, '').slice(0, 20);
if (params.get('sala') !== room || params.has('ref')) history.replaceState(null, '', `?sala=${room}`);
const roomLink = `${location.origin}${location.pathname}?sala=${room}`;

// Id anônimo deste navegador (aleatório), só para contar visitas e quem volta
let vid = safeGet('stream-vid');
if (!vid) {
  vid = Math.random().toString(36).slice(2) + Date.now().toString(36);
  safeSet('stream-vid', vid);
}
// (a visita é registrada mais abaixo, depois de saber o aparelho e o navegador)

let ws;
let myId = null;
let iceServers = [];
let localStream = null;  // minha tela
let camStream = null;    // minha câmera (só vídeo)
let micStream = null;    // meu microfone (só áudio)
const peers = new Map();  // id -> { name, sharing, camera, mic }
// Cada pessoa pode mandar 3 coisas independentes: tela, câmera e microfone.
// "sid" identifica cada uma: a tela usa o id da pessoa; a câmera, "<id>-cam"; o microfone, "<id>-mic".
const outPcs = new Map(); // sid -> conexão em que EU transmito
const inPcs = new Map();  // sid -> conexão em que EU assisto/ouço
const KINDS = ['screen', 'camera', 'mic'];
const FIELD = { screen: 'sharing', camera: 'camera', mic: 'mic' }; // campo de cada tipo em peers
const normKind = (k) => (KINDS.includes(k) ? k : 'screen');
const sidOf = (peerId, kind) => (kind === 'camera' ? `${peerId}-cam` : kind === 'mic' ? `${peerId}-mic` : peerId);
const peerOf = (sid) => String(sid).replace(/-(cam|mic)$/, '');
const kindOf = (sid) => (String(sid).endsWith('-cam') ? 'camera' : String(sid).endsWith('-mic') ? 'mic' : 'screen');
const streamOf = (kind) => (kind === 'camera' ? camStream : kind === 'mic' ? micStream : localStream);
let queue = Promise.resolve(); // processa mensagens em ordem
let myName = (safeGet('stream-name') || '').trim();
// Sala com senha. A senha que eu digitei fica só nesta aba (sessionStorage), para reconectar sozinho
let roomLocked = false;
let ownerId = null;   // dono da sala (quem pode mudar a senha)
const passKey = 'stream-pass-' + room;
const sessGet = (k) => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } };
const sessSet = (k, v) => { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch {} };
let roomPass = sessGet(passKey);
let layout = safeGet('stream-layout') === 'grid' ? 'grid' : 'spot';
let featuredId = null;   // stream em destaque
let featuredByUser = false;
let lastTile = null;     // último vídeo com o mouse em cima (para os atalhos)

// ---- O que este navegador consegue fazer ----
// Transmitir com som só funciona nos navegadores baseados no Chrome (Chrome, Edge, Opera, Brave).
function detectBrowser(ua = navigator.userAgent, nav = navigator) {
  const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1);
  const firefox = /Firefox\/|FxiOS/.test(ua);
  const edge = /Edg\//.test(ua);
  const opera = /OPR\//.test(ua);
  const chromium = /Chrome\/|Chromium\/|CriOS/.test(ua);
  const safari = /Safari\//.test(ua) && !chromium && !firefox;
  const name = firefox ? 'Firefox' : edge ? 'Edge' : opera ? 'Opera' : safari ? 'Safari' : chromium ? 'Chrome' : 'seu navegador';
  return {
    name,
    mobile,
    canWatch: typeof RTCPeerConnection !== 'undefined',
    canShare: !mobile && !!nav.mediaDevices?.getDisplayMedia,
    canCamera: !!nav.mediaDevices?.getUserMedia,
    shareAudio: chromium && !mobile,
  };
}
const BROWSER = detectBrowser();
// Dentro do app para Windows: escolhe qualquer janela e manda o som do PC junto
const DESKTOP = window.streamaDesktop || null;
// Link de baixar o app só aparece no computador e fora do app
if (DESKTOP || BROWSER.mobile) for (const el of document.querySelectorAll('.desktop-only')) el.hidden = true;
if (DESKTOP) for (const el of document.querySelectorAll('.app-only')) el.hidden = false;
const openApp = document.getElementById('open-app');
if (openApp) openApp.href = `streamapramim://sala/${room}`;
if (openApp) openApp.addEventListener('click', () => setTimeout(() => toast('Abrindo no app… Se nada acontecer, instale o app em "Baixar app". Depois pode fechar esta aba.', 8000), 300));

// ---- Entrar numa sala que já existe (no app, onde não dá para clicar no link) ----
// Aceita o link inteiro (…/?sala=abc) ou só o código (abc)
function roomFromText(text) {
  text = String(text || '').trim();
  try {
    const u = new URL(text);
    const code = u.searchParams.get('sala');
    if (code) return code.replace(/[^\w-]/g, '').slice(0, 40) || null;
    const m = /^streamapramim:\/\/sala\/([\w-]{1,40})/i.exec(text);
    return m ? m[1] : null;
  } catch {
    return /^[\w-]{1,40}$/.test(text) ? text : null;
  }
}
for (const f of document.querySelectorAll('.room-switch')) {
  const input = f.querySelector('input');
  const err = f.querySelector('.error');
  f.onsubmit = (e) => {
    e.preventDefault();
    const code = roomFromText(input.value);
    if (!code) {
      err.textContent = 'Não reconheci esse link. Cole o link que a pessoa mandou (ou só o código da sala).';
      err.hidden = false;
      return input.focus();
    }
    if (code === room) {
      err.textContent = 'Você já está nesta sala.';
      err.hidden = false;
      return;
    }
    location.href = `/?sala=${encodeURIComponent(code)}`;
  };
  input.oninput = () => (err.hidden = true);
}
{
  const btn = document.getElementById('switch-btn');
  const panel = document.getElementById('switch-panel');
  const open = (on) => {
    panel.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    if (on) setTimeout(() => panel.querySelector('input').focus());
  };
  btn.onclick = () => open(panel.hidden);
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !e.target.closest('.switch-wrap')) open(false);
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') open(false);
  });
}
// Conta a visita: origem (?ref=), se é celular, qual navegador e se veio pelo link de uma sala (convite)
// Convite = abriu o link de uma sala que não foi criada neste navegador (recarregar a própria sala não conta)
if (createdHere) safeSet('stream-myroom', room);
const invited = !createdHere && safeGet('stream-myroom') !== room;
fetch(`api/visit?vid=${vid}&ref=${ref}&m=${BROWSER.mobile ? 1 : 0}&b=${encodeURIComponent(BROWSER.name)}&i=${invited ? 1 : 0}`, { keepalive: true }).catch(() => {});

function browserNotice(b) {
  if (!b.canWatch) return { kind: 'error', text: `O ${b.name} não é compatível com este site. Abra o link no Chrome, Edge ou Firefox atualizado.` };
  if (b.mobile) return { kind: 'info', text: 'No celular dá para assistir e ligar a câmera 📷, mas não transmitir a tela (os navegadores de celular não permitem). Para transmitir a tela, use um computador.' };
  if (!b.canShare) return { kind: 'info', text: `O ${b.name} não permite transmitir a tela (dá para assistir). Para transmitir, use Chrome ou Edge.` };
  if (!b.shareAudio) return { kind: 'info', text: `No ${b.name} dá para transmitir a tela, mas sem som. Para transmitir com áudio, use Chrome ou Edge. Assistir funciona normalmente, com som.` };
  return null;
}

// Versão mais nova do app para Windows (mudou o app → atualizar aqui e em baixar.html)
const APP_LATEST = '1.1.0';
const older = (a, b) => {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  return false;
};
// App desatualizado: aviso com link para baixar (abre no navegador)
function showUpdateNotice() {
  const key = 'stream-update-' + APP_LATEST;
  if (!DESKTOP || !older(DESKTOP.version, APP_LATEST) || safeGet(key)) return false;
  const el = $('#notice');
  el.className = 'notice info';
  const span = el.querySelector('span');
  span.textContent = 'Nova versão do app disponível: agora dá para mandar só o som da janela escolhida (sem Discord e música). ';
  const a = document.createElement('a');
  a.href = 'baixar.html';
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = 'Baixar a versão nova';
  span.append(a);
  el.querySelector('button').onclick = () => {
    el.hidden = true;
    safeSet(key, '1');
  };
  el.hidden = false;
  return true;
}

function showBrowserNotice() {
  if (showUpdateNotice()) return;
  const n = browserNotice(BROWSER);
  const el = $('#notice');
  const key = `stream-notice-${BROWSER.name}-${BROWSER.mobile}`;
  if (!n || (n.kind !== 'error' && safeGet(key))) return (el.hidden = true);
  el.className = `notice ${n.kind}`;
  el.querySelector('span').textContent = n.text;
  el.querySelector('button').onclick = () => {
    el.hidden = true;
    safeSet(key, '1'); // não mostra de novo neste navegador
  };
  el.hidden = false;
}

// ---- Tela de entrada ----
$('#join-room').textContent = `Sala: ${room}`;
$('#name').value = myName;

$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('#name').value.trim();
  if (!$('#pass-row').hidden) {
    roomPass = $('#pass').value;
    if (!roomPass) return $('#pass').focus();
  }
  if (name) join(name);
});

// Celular sem convite (ex.: veio do anúncio): antes da sala, explica que transmitir é no PC.
// Quem abriu o link de uma sala que um amigo mandou entra direto (foi chamado para assistir).
if (BROWSER.mobile && createdHere && !sessGet('stream-gate-ok')) openGate();
else startJoin();

// Nome salvo neste navegador: entra direto (dá pra trocar dentro da sala)
function startJoin() {
  if (myName) {
    $('#join-form button').textContent = `Entrando como ${myName}…`;
    join(myName);
  } else {
    $('#name').focus();
  }
}

// ---- Tela "Você está no celular" ----
function openGate() {
  $('#join').hidden = true;
  const gate = $('#mobile-gate');
  gate.hidden = false;
  // Link para abrir no PC. O "-pc" no final mostra no painel quem voltou pelo computador.
  const pcLink = `${location.origin}/?ref=${(ref || 'celular').slice(0, 17)}-pc`;
  const msg = `Abrir no PC para transmitir minha tela com a galera: ${pcLink}`;
  $('#gate-wa').href = 'https://wa.me/?text=' + encodeURIComponent(msg);
  $('#gate-mail').href = 'mailto:?subject=' + encodeURIComponent('StreamaPraMim: abrir no PC') + '&body=' + encodeURIComponent(msg);
  // Conta no painel (anônimo) quantos viram a tela e qual botão usaram
  const ev = (e) => fetch(`api/event?e=${e}&vid=${vid}`, { keepalive: true }).catch(() => {});
  ev('gate_view');
  $('#gate-wa').onclick = () => ev('gate_wa');
  $('#gate-mail').onclick = () => ev('gate_mail');
  $('#gate-copy').onclick = async () => {
    ev('gate_copy');
    let ok = false;
    try {
      await navigator.clipboard.writeText(pcLink);
      ok = true;
    } catch {
      // Navegadores mais antigos/apps: copia selecionando um campo escondido
      const t = document.createElement('textarea');
      t.value = pcLink;
      t.setAttribute('readonly', '');
      t.style.cssText = 'position:fixed;opacity:0;top:0';
      document.body.append(t);
      t.select();
      try { ok = document.execCommand('copy'); } catch {}
      t.remove();
    }
    if (ok) toast('Link copiado! Abra no computador.', 4000);
    else prompt('Copie o link e abra no computador:', pcLink);
  };
  $('#gate-enter').onclick = () => {
    ev('gate_enter');
    sessSet('stream-gate-ok', '1'); // não mostra de novo nesta aba
    gate.hidden = true;
    $('#join').hidden = false;
    startJoin();
  };
}

async function join(name) {
  myName = name;
  safeSet('stream-name', name);
  $('#join-form button').disabled = true;
  try {
    iceServers = (await (await fetch('config')).json()).iceServers;
  } catch {
    iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  }
  connect(name);
}

// ---- Conexão com o servidor (reconecta sozinha) ----
// Se a conexão cair (Wi-Fi, notebook dormiu, servidor reiniciou), reconecta e retoma o
// mesmo lugar na sala. Sem isso, quem entrasse depois não encontraria quem já transmitia.
let resumeToken = null;
let myProof = null; // passe da sala (volta sem senha depois de um reinício do servidor)
let reconnectTries = 0;
let reconnectTimer = null;
let lastPong = Date.now();

function connect(name) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  if (ws && !myId) ws.onclose = null, ws.close(); // tentativa anterior (ex.: senha errada)
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => {
    lastPong = Date.now();
    const resume = myId && resumeToken ? { id: myId, token: resumeToken, proof: myProof } : myId ? { id: myId, proof: myProof } : undefined;
    wsSend({ type: 'join', room, name: myName || name, vid, ref, resume, pass: roomPass || undefined });
  };
  sock.onmessage = (e) => {
    lastPong = Date.now();
    const msg = JSON.parse(e.data);
    if (msg.type === 'pong') return;
    queue = queue.then(() => handle(msg)).catch((err) => console.error(err));
  };
  sock.onclose = () => {
    if (ws !== sock) return; // conexão antiga
    if (!myId) return showJoinError('Não foi possível conectar ao servidor.');
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const wait = [500, 1000, 2000, 4000, 8000][Math.min(reconnectTries, 4)];
  reconnectTries++;
  if (reconnectTries === 2) toast('Conexão com o servidor caiu. Reconectando…', 0);
  reconnectTimer = setTimeout(() => connect(myName), wait);
}

// Confere a cada 15s se o servidor ainda responde (detecta conexão "morta" sem aviso)
setInterval(() => {
  if (!myId || !ws) return;
  if (ws.readyState === WebSocket.OPEN) {
    if (Date.now() - lastPong > 40000) return ws.close(); // morta: força reconectar
    wsSend({ type: 'ping' });
  }
}, 15000);

// Fechou a aba: avisa para sair na hora (senão o servidor espera ~20s achando que é queda)
window.addEventListener('pagehide', () => {
  try {
    wsSend({ type: 'leave' });
    ws?.close(4000, 'leave');
  } catch {}
});

// Voltou da conexão: acerta a lista de pessoas e as streams com o que mudou enquanto estava fora
async function resync(msg) {
  const listed = new Map(msg.peers.map((p) => [p.id, p]));
  // Quem saiu enquanto eu estava fora
  for (const id of [...peers.keys()]) {
    if (!listed.has(id)) await handle({ type: 'peer-left', id });
  }
  for (const p of listed.values()) {
    const known = peers.get(p.id);
    peers.set(p.id, p);
    // Eu transmito: mando para quem é novo (ou para todos, se o servidor me recriou do zero)
    if (!known || !msg.resumed) {
      for (const k of KINDS) if (streamOf(k)) await callPeer(p.id, k);
    }
    // A outra pessoa transmite e eu não estou recebendo: peço para ela mandar
    for (const k of KINDS) {
      if (p[FIELD[k]] && !inPcs.has(sidOf(p.id, k))) wsSend({ type: 'want', to: p.id, kind: k });
    }
  }
  // Se o servidor me recriou do zero, avisa de novo o que eu estou transmitindo
  if (!msg.resumed) {
    for (const k of KINDS) if (streamOf(k)) wsSend({ type: 'sharing', on: true, kind: k });
  }
  updateLabels();
  renderPeople();
}

const wsSend = (msg) => ws && ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
const signal = (to, data, fromSharer, kind = 'screen') => wsSend({ type: 'signal', to, data, fromSharer, kind });

async function handle(msg) {
  switch (msg.type) {
    case 'error':
      if (/^password|^too-many/.test(msg.code || '')) {
        // Sala com senha: pede a senha na tela de entrada
        if (msg.code === 'password-wrong' || msg.code === 'password') sessSet(passKey, '');
        if (myId) {
          // Já estava dentro, mas o servidor reiniciou e a sala ganhou senha: volta para a entrada
          toast(msg.message, 4000);
          setTimeout(() => location.reload(), 1500);
          break;
        }
        $('#pass-row').hidden = false;
        $('#pass').value = '';
        showJoinError(msg.message);
        $('#pass').focus();
        break;
      }
      if (!myId) showJoinError(msg.message);
      else toast(msg.message);
      break;

    case 'welcome': {
      resumeToken = msg.token;
      myProof = msg.proof || null;
      const reconnecting = !!myId;
      roomLocked = !!msg.locked;
      roomTitle = msg.title || '';
      ownerId = msg.owner || null;
      if (roomPass) sessSet(passKey, roomPass);
      // Fui eu que coloquei a senha e o servidor reiniciou (a senha some com ele): coloca de novo
      const mine = sessGet('stream-mypass-' + room);
      if (reconnecting && !msg.resumed && mine && !roomLocked && ownerId === msg.id) wsSend({ type: 'set-pass', pass: mine, quiet: true });
      // Mesmo caso para o nome da sala
      const myTitle = sessGet('stream-mytitle-' + room);
      if (reconnecting && !msg.resumed && myTitle && !roomTitle) wsSend({ type: 'set-title', title: myTitle, quiet: true });
      if (reconnecting && msg.id !== myId) renameMyTiles(myId, msg.id);
      myId = msg.id;
      if (!reconnecting) {
        msg.peers.forEach((p) => peers.set(p.id, p));
        enterRoom();
        for (const m of msg.chat || []) addChat(m, true);
      } else {
        await resync(msg);
        if (reconnectTries > 1) toast('Reconectado ✓');
      }
      reconnectTries = 0;
      renderLock();
      renderTitle();
      break;
    }

    case 'room-lock': {
      roomLocked = msg.locked;
      renderLock();
      if (msg.quiet) break;
      const me = ownerId === myId;
      toast(
        msg.locked
          ? (me ? 'Senha colocada. Quem já está aqui continua; quem entrar precisa da senha.' : `${msg.by} colocou senha na sala`)
          : (me ? 'Senha removida: qualquer pessoa com o link pode entrar.' : `${msg.by} tirou a senha da sala`),
        5000
      );
      break;
    }

    case 'owner':
      ownerId = msg.id;
      renderPeople();
      renderLock();
      renderTitle();
      if (ownerId === myId) toast('👑 Agora você é o dono da sala (pode colocar ou tirar a senha)', 5000);
      break;

    case 'want':
      // Alguém pediu para eu (re)enviar a minha stream
      await callPeer(msg.from, normKind(msg.kind));
      break;

    case 'peer-joined':
      peers.set(msg.peer.id, msg.peer);
      renderPeople();
      toast(`${msg.peer.name} entrou`);
      for (const k of KINDS) if (streamOf(k)) await callPeer(msg.peer.id, k);
      break;

    case 'peer-left': {
      const p = peers.get(msg.id);
      peers.delete(msg.id);
      viewQ.delete(msg.id);
      for (const kind of KINDS) {
        const sid = sidOf(msg.id, kind);
        closePc(outPcs, sid);
        closePc(inPcs, sid);
        removeTile(sid);
        removeVoice(sid);
      }
      renderPeople();
      if (p) toast(`${p.name} saiu`);
      break;
    }

    case 'sharing': {
      const kind = normKind(msg.kind);
      const p = peers.get(msg.id);
      if (p) p[FIELD[kind]] = msg.on;
      if (!msg.on) {
        const sid = sidOf(msg.id, kind);
        closePc(inPcs, sid);
        removeTile(sid);
        removeVoice(sid);
      }
      renderPeople();
      break;
    }

    case 'room-title':
      roomTitle = msg.title;
      renderTitle();
      if (!msg.quiet) toast(msg.title ? `${msg.by} mudou o nome da sala para "${msg.title}"` : `${msg.by} voltou o nome da sala ao original`);
      break;

    case 'view-quality': {
      if (msg.h) viewQ.set(msg.from, msg.h);
      else viewQ.delete(msg.from);
      const pc = outPcs.get(sidOf(msg.from, 'screen'));
      if (pc) await tuneSenders(pc, 'screen');
      break;
    }

    case 'chat':
      addChat(msg);
      break;

    case 'renamed': {
      const p = peers.get(msg.id);
      if (!p) break;
      toast(`${p.name} agora é ${msg.name}`);
      p.name = msg.name;
      updateLabels();
      renderPeople();
      break;
    }

    case 'signal':
      await onSignal(msg);
      break;
  }
}

// ---- WebRTC ----
const BUFFER_MS = 100; // atraso extra em quem assiste, em troca de imagem mais estável

const retries = new Map(); // sid -> tentativas de reconectar o vídeo

// Se o servidor me deu um id diferente ao reconectar, troca o id dos meus vídeos
function renameMyTiles(oldId, newId) {
  for (const kind of ['screen', 'camera']) {
    const tile = document.getElementById(`tile-${sidOf(oldId, kind)}`);
    if (!tile) continue;
    tile.id = `tile-${sidOf(newId, kind)}`;
    tile.dataset.id = sidOf(newId, kind);
  }
  if (featuredId && peerOf(featuredId) === oldId) featuredId = sidOf(newId, kindOf(featuredId));
}

// Uma conexão por pessoa e por tipo de vídeo (tela ou câmera)
function newPc(peerId, kind, outgoing) {
  const sid = sidOf(peerId, kind);
  const pc = new RTCPeerConnection({ iceServers });
  pc.peerId = peerId;
  pc.onicecandidate = (e) => {
    if (e.candidate) signal(peerId, { candidate: e.candidate }, outgoing, kind);
  };
  if (!outgoing) {
    pc.ontrack = (e) => {
      // Segura ~100ms de reserva antes de mostrar: absorve oscilações da internet
      // (menos travadinhas). O navegador mantém áudio e vídeo sincronizados.
      if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = BUFFER_MS;
      else if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = BUFFER_MS / 1000;
      if (kind === 'mic') showVoice(sid, e.streams[0]); // voz: sem vídeo, só toca o som
      else showTile(sid, e.streams[0]);
    };
  }
  pc.onconnectionstatechange = () => {
    if (pc.connectionState !== 'failed' || outgoing) return;
    console.warn('Conexão falhou com', sid);
    // Quem assiste tenta de novo sozinho algumas vezes antes de desistir
    const tries = (retries.get(sid) || 0) + 1;
    retries.set(sid, tries);
    if (tries <= 3) {
      setTimeout(() => {
        if (inPcs.get(sid) === pc) wsSend({ type: 'want', to: peerId, kind });
      }, 1500 * tries);
    } else {
      const what = kind === 'camera' ? 'na câmera' : kind === 'mic' ? 'no microfone' : 'na tela';
      toast(`Não deu pra conectar ${what} de ${peers.get(peerId)?.name || 'alguém'} (sua rede pode estar bloqueando).`, 7000);
    }
  };
  // Conectou: zera as tentativas
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') retries.delete(sid);
  });
  (outgoing ? outPcs : inPcs).set(sid, pc);
  return pc;
}

function closePc(map, id) {
  const pc = map.get(id);
  if (pc) pc.close();
  map.delete(id);
}

// ---- Qualidade ----
// Cada opção define resolução, fps, bitrate máximo e o que sacrificar quando a internet aperta.
const QUALITY = {
  balanced: {
    label: 'Equilibrada (1080p 30fps)',
    width: 1920, height: 1080, fps: 30, bitrate: 8_000_000,
    hint: '', degradation: 'balanced',
    codecs: ['video/VP9', 'video/H264', 'video/VP8'],
  },
  games: {
    label: 'Jogos (1080p 60fps)',
    width: 1920, height: 1080, fps: 60, bitrate: 12_000_000,
    hint: 'motion', degradation: 'maintain-framerate',
    // H.264 costuma ter codificador na placa de vídeo: aguenta 60fps sem pesar no PC
    codecs: ['video/H264', 'video/VP9', 'video/VP8'],
  },
  sharp: {
    label: 'Nitidez (texto, até 1440p)',
    width: 2560, height: 1440, fps: 30, bitrate: 10_000_000,
    hint: 'detail', degradation: 'maintain-resolution',
    codecs: ['video/VP9', 'video/H264', 'video/VP8'],
  },
};
// Personalizada: a pessoa escolhe resolução, fps e bitrate
const RESOLUTIONS = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440], 2160: [3840, 2160] };
const FPS_OPTIONS = [15, 30, 60];
const BITRATES = [2, 4, 6, 8, 10, 12, 16, 20, 30]; // Mbps
function loadCustom() {
  let c = {};
  try { c = JSON.parse(safeGet('stream-quality-custom')) || {}; } catch {}
  return {
    res: RESOLUTIONS[c.res] ? Number(c.res) : 1080,
    fps: FPS_OPTIONS.includes(c.fps) ? c.fps : 60,
    mbps: BITRATES.includes(c.mbps) ? c.mbps : 12,
  };
}
function customQuality(c) {
  const [width, height] = RESOLUTIONS[c.res];
  const motion = c.fps >= 60;
  return {
    label: `Personalizada (${c.res === 2160 ? '4K' : c.res + 'p'} ${c.fps}fps ${c.mbps} Mbps)`,
    width, height, fps: c.fps, bitrate: c.mbps * 1_000_000,
    hint: motion ? 'motion' : c.res >= 1440 ? 'detail' : '',
    degradation: motion ? 'maintain-framerate' : c.res >= 1440 ? 'maintain-resolution' : 'balanced',
    codecs: motion ? ['video/H264', 'video/VP9', 'video/VP8'] : ['video/VP9', 'video/H264', 'video/VP8'],
  };
}
let custom = loadCustom();
QUALITY.custom = customQuality(custom);
let quality = QUALITY[safeGet('stream-quality')] ? safeGet('stream-quality') : 'balanced';

const videoConstraints = (q) => ({
  width: { max: q.width },
  height: { max: q.height },
  frameRate: { ideal: q.fps, max: q.fps },
});

// Câmera: bem mais leve que a tela (rosto não precisa de 1080p nem de 8 Mbps)
const CAMERA = { width: 1280, height: 720, fps: 30, bitrate: 1_500_000, degradation: 'balanced', codecs: ['video/VP9', 'video/H264', 'video/VP8'] };

// Prefere codecs melhores que o VP8 padrão (VP9/H.264 = mais qualidade com a mesma internet)
function preferCodecs(pc, kind = 'screen') {
  const caps = RTCRtpSender.getCapabilities?.('video');
  if (!caps) return;
  const order = (kind === 'camera' ? CAMERA : QUALITY[quality]).codecs;
  const rank = (c) => (order.includes(c.mimeType) ? order.indexOf(c.mimeType) : order.length);
  const codecs = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
  // Áudio: RED manda cada pedaço de som duas vezes; se um pacote se perde, o outro cobre
  const audioCaps = RTCRtpSender.getCapabilities?.('audio');
  const audioCodecs = audioCaps && [...audioCaps.codecs].sort((a, b) => (b.mimeType === 'audio/red') - (a.mimeType === 'audio/red'));
  for (const t of pc.getTransceivers()) {
    const kind = t.sender.track?.kind;
    try {
      if (kind === 'video') t.setCodecPreferences(codecs);
      else if (kind === 'audio' && audioCodecs) t.setCodecPreferences(audioCodecs);
    } catch {}
  }
}

// Qualidade que cada pessoa pediu para receber a minha tela (altura máxima; 0/ausente = automático)
const viewQ = new Map(); // peerId -> altura
const VIEW_BITRATE = { 360: 1_000_000, 480: 2_000_000, 720: 4_000_000, 1080: 8_000_000 };

// Limites de bitrate/fps e o que priorizar (aplicado depois que a conexão é negociada)
async function tuneSenders(pc, kind = 'screen') {
  const q = kind === 'camera' ? CAMERA : QUALITY[quality];
  for (const sender of pc.getSenders()) {
    if (!sender.track) continue;
    const params = sender.getParameters();
    if (!params.encodings?.length) params.encodings = [{}];
    const enc = params.encodings[0];
    if (sender.track.kind === 'video') {
      enc.maxBitrate = q.bitrate;
      enc.maxFramerate = q.fps;
      enc.scaleResolutionDownBy = 1;
      // Essa pessoa pediu menos: reduz só para ela (nunca aumenta além do que eu escolhi)
      const want = kind === 'screen' ? viewQ.get(pc.peerId) : 0;
      const srcH = sender.track.getSettings().height || q.height;
      if (want && want < srcH) {
        enc.scaleResolutionDownBy = srcH / want;
        enc.maxBitrate = Math.min(q.bitrate, VIEW_BITRATE[want]);
      }
      params.degradationPreference = q.degradation;
    } else {
      enc.maxBitrate = kind === 'screen' ? 128_000 : 64_000; // voz precisa de menos que música
    }
    try {
      await sender.setParameters(params);
    } catch {
      delete params.degradationPreference; // navegador sem suporte: aplica o resto
      await sender.setParameters(params).catch(() => {});
    }
  }
}

// Eu (transmitindo) inicio a conexão com quem vai assistir — uma para a tela, outra para a câmera
async function callPeer(id, kind = 'screen') {
  const stream = streamOf(kind);
  if (!stream) return;
  closePc(outPcs, sidOf(id, kind));
  const pc = newPc(id, kind, true);
  for (const track of stream.getTracks()) pc.addTrack(track, stream);
  preferCodecs(pc, kind);
  await pc.setLocalDescription(tuneSdp(await pc.createOffer()));
  signal(id, { sdp: pc.localDescription }, true, kind);
}

// Ajustes na negociação:
// - áudio em estéreo e com mais qualidade (o padrão do WebRTC é mono, pensado para voz)
// - vídeo começa já em ~3 Mbps (o padrão começa em ~0,3 e leva vários segundos para subir)
function tuneSdp(desc) {
  const lines = desc.sdp.split('\r\n');
  const videoPts = new Set();
  for (const l of lines) {
    const m = l.match(/^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\/90000/);
    if (m) videoPts.add(m[1]);
  }
  // Teto alto aqui; o limite de verdade é o bitrate escolhido (aplicado em tuneSenders)
  const rate = 'x-google-start-bitrate=3000;x-google-min-bitrate=500;x-google-max-bitrate=30000';
  const withFmtp = new Set();
  let out = lines.map((l) => {
    const m = l.match(/^a=fmtp:(\d+) (.*)/);
    if (!m) return l;
    const [, pt, p] = m;
    if (p.includes('useinbandfec=1') && !p.includes('stereo=1')) {
      return `a=fmtp:${pt} ${p};stereo=1;sprop-stereo=1;maxaveragebitrate=128000`;
    }
    if (videoPts.has(pt)) {
      withFmtp.add(pt);
      return p.includes('x-google-start-bitrate') ? l : `a=fmtp:${pt} ${p};${rate}`;
    }
    return l;
  });
  // Codecs de vídeo sem linha fmtp (ex.: VP8) ganham uma
  out = out.flatMap((l) => {
    const m = l.match(/^a=rtpmap:(\d+) (VP8|VP9|H264|AV1)\/90000/);
    return m && !withFmtp.has(m[1]) ? [l, `a=fmtp:${m[1]} ${rate}`] : [l];
  });
  return { type: desc.type, sdp: out.join('\r\n') };
}

async function onSignal({ from, data, fromSharer, kind }) {
  kind = normKind(kind);
  const sid = sidOf(from, kind);
  if (fromSharer) {
    // Alguém está transmitindo para mim
    if (data.sdp) {
      closePc(inPcs, sid);
      const pc = newPc(from, kind, false);
      await pc.setRemoteDescription(data.sdp);
      await pc.setLocalDescription(tuneSdp(await pc.createAnswer()));
      signal(from, { sdp: pc.localDescription }, false, kind);
    } else if (data.candidate) {
      await inPcs.get(sid)?.addIceCandidate(data.candidate);
    }
  } else {
    // Resposta de quem está me assistindo
    const pc = outPcs.get(sid);
    if (!pc) return;
    if (data.sdp) {
      await pc.setRemoteDescription(data.sdp);
      await tuneSenders(pc, kind);
    } else if (data.candidate) {
      await pc.addIceCandidate(data.candidate);
    }
  }
}

// ---- Compartilhar tela ----
async function startShare() {
  try {
    localStream = await navigator.mediaDevices.getDisplayMedia({
      video: videoConstraints(QUALITY[quality]),
      // Som da aba/sistema, sem os filtros de voz (que estragam música e filmes)
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true },
      systemAudio: 'include',
      suppressLocalAudioPlayback: false,
    });
  } catch {
    return; // usuário cancelou
  }
  // App para Windows: "só o som desta janela" chega à parte e entra na transmissão aqui
  if (DESKTOP?.appAudio) await attachAppAudio(localStream);
  const [track] = localStream.getVideoTracks();
  track.contentHint = QUALITY[quality].hint; // motion = fluidez, detail = nitidez
  track.onended = stopShare;                 // botão "Parar de compartilhar" do navegador
  const [audio] = localStream.getAudioTracks();
  if (audio) {
    audio.contentHint = 'music';
    // Tela inteira com som: navegadores novos tiram o som desta aba (vozes e streams da sala). Os antigos não.
    if (track.getSettings().displaySurface === 'monitor' && !navigator.mediaDevices.getSupportedConstraints().restrictOwnAudio)
      toast(`Seu ${BROWSER.name} vai transmitir também o som da sala (vozes). Atualize o navegador ou use fone de ouvido.`, 8000);
  } else if (DESKTOP) toast('Transmitindo sem som. Para mandar o som, escolha "Só o som desta janela" ou "Som do PC inteiro" ao escolher a janela.', 7000);
  else if (!BROWSER.shareAudio) toast(`Transmitindo sem som: o ${BROWSER.name} não captura áudio. Para ter som, use Chrome ou Edge ou o app para Windows.`, 7000);
  else toast('Transmitindo sem áudio. Janela sozinha não manda som no navegador: compartilhe a tela inteira com "Compartilhar áudio", ou use o app para Windows (baixar.html).', 9000);

  showTile(myId, localStream, true);
  setShareButton(true);
  wsSend({ type: 'sharing', on: true, kind: 'screen' });
  for (const id of peers.keys()) await callPeer(id, 'screen');
}

// Recebe o som do programa escolhido (PCM 16 bits / 48 kHz / estéreo) e vira uma faixa de áudio
async function attachAppAudio(stream) {
  const st = await DESKTOP.appAudio.status().catch(() => null);
  if (st?.error) toast(`Não deu para pegar só o som da janela (${st.error}). Mandando o som do PC inteiro.`, 8000);
  if (st?.mode !== 'app') return;
  if (typeof MediaStreamTrackGenerator === 'undefined') {
    DESKTOP.appAudio.stop();
    return toast('Este app não consegue mandar o som da janela. Baixe a versão nova do app.', 8000);
  }
  const gen = new MediaStreamTrackGenerator({ kind: 'audio' });
  const writer = gen.writable.getWriter();
  let ts = 0; // microssegundos
  DESKTOP.appAudio.onData((bytes) => {
    const frames = bytes.byteLength / 4;
    if (!frames) return;
    const data = new AudioData({ format: 's16', sampleRate: 48000, numberOfFrames: frames, numberOfChannels: 2, timestamp: ts, data: bytes });
    ts += Math.round((frames * 1e6) / 48000);
    writer.write(data).catch(() => {});
  });
  gen.contentHint = 'music';
  stream.addTrack(gen);
}

function stopShare() {
  if (!localStream) return;
  DESKTOP?.appAudio?.stop();
  localStream.getTracks().forEach((t) => t.stop());
  localStream = null;
  for (const id of peers.keys()) closePc(outPcs, sidOf(id, 'screen'));
  removeTile(myId);
  setShareButton(false);
  wsSend({ type: 'sharing', on: false, kind: 'screen' });
}

// ---- Câmera (só imagem; a voz vai pelo microfone) ----
let camFacing = 'user'; // 'user' = câmera da frente (selfie), 'environment' = traseira
const camConstraints = (facing) => ({
  video: { width: { ideal: CAMERA.width }, height: { ideal: CAMERA.height }, frameRate: { ideal: CAMERA.fps }, facingMode: facing },
});

async function startCamera() {
  try {
    camStream = await navigator.mediaDevices.getUserMedia(camConstraints(camFacing));
  } catch (err) {
    toast(
      err.name === 'NotAllowedError'
        ? 'Permissão da câmera negada. Libere no cadeado ao lado do endereço do site.'
        : err.name === 'NotFoundError' ? 'Nenhuma câmera encontrada neste aparelho.'
        : 'Não foi possível ligar a câmera (ela pode estar em uso por outro programa).',
      7000
    );
    return;
  }
  const [track] = camStream.getVideoTracks();
  track.contentHint = 'motion';
  track.onended = stopCamera; // câmera desconectada / permissão revogada
  showTile(sidOf(myId, 'camera'), camStream, true);
  setCameraButton(true);
  wsSend({ type: 'sharing', on: true, kind: 'camera' });
  for (const id of peers.keys()) await callPeer(id, 'camera');
  // O microfone NÃO liga junto: ele sempre começa desligado (liga no 🎤 ao lado do seu nome)
}

function stopCamera() {
  if (!camStream) return;
  camStream.getTracks().forEach((t) => t.stop());
  camStream = null;
  for (const id of peers.keys()) closePc(outPcs, sidOf(id, 'camera'));
  removeTile(sidOf(myId, 'camera'));
  setCameraButton(false);
  wsSend({ type: 'sharing', on: false, kind: 'camera' });
}

// ---- Microfone (conversar sem câmera e sem transmitir a tela) ----
// Filtros de voz ligados (tiram eco e ruído), ao contrário do som da tela
const MIC_AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

// Volume do meu microfone (o quão alto os outros me ouvem): 0–200%, lembrado no navegador
let micGain = (() => {
  const saved = safeGet('stream-mic-gain');
  const v = Number(saved);
  return saved && Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : 1;
})();

// Permissão do microfone no navegador: 'granted' (liberado), 'prompt' (ainda vai pedir), 'denied' (bloqueado)
let micPerm = 'unknown';
let micPermWatching = false;
async function checkMicPermission() {
  try {
    const st = await navigator.permissions.query({ name: 'microphone' });
    micPerm = st.state;
    if (!micPermWatching) {
      micPermWatching = true;
      st.onchange = () => {
        micPerm = st.state;
        renderPeople();
      };
    }
    renderPeople();
  } catch {} // navegador sem essa consulta (ex.: Firefox antigo): não mostra o ícone
}
let micRaw = null;   // o microfone de verdade
let micCtx = null;   // passa o som por um controle de volume antes de mandar
let micGainNode = null;

function setMicGain(v) {
  micGain = Math.min(2, Math.max(0, Math.round(v * 100) / 100));
  safeSet('stream-mic-gain', String(micGain));
  if (micGainNode) micGainNode.gain.value = micGain;
}

async function startMic(quiet = false) {
  if (micStream) return true;
  try {
    micRaw = await navigator.mediaDevices.getUserMedia({ audio: MIC_AUDIO });
  } catch (err) {
    checkMicPermission();
    toast(
      err.name === 'NotAllowedError'
        ? 'Permissão do microfone negada. Libere no cadeado ao lado do endereço do site.'
        : err.name === 'NotFoundError' ? 'Nenhum microfone encontrado neste aparelho.'
        : 'Não foi possível ligar o microfone (ele pode estar em uso por outro programa).',
      7000
    );
    return false;
  }
  checkMicPermission();
  const [raw] = micRaw.getAudioTracks();
  raw.onended = stopMic; // microfone desconectado / permissão revogada
  // Microfone → controle de volume → o que vai para a sala
  try {
    micCtx = new AudioContext();
    micCtx.resume().catch(() => {});
    micGainNode = micCtx.createGain();
    micGainNode.gain.value = micGain;
    const dest = micCtx.createMediaStreamDestination();
    micCtx.createMediaStreamSource(micRaw).connect(micGainNode).connect(dest);
    micStream = dest.stream;
  } catch {
    micStream = micRaw; // navegador sem Web Audio: manda o microfone direto (sem controle de volume)
  }
  const [track] = micStream.getAudioTracks();
  track.contentHint = 'speech';
  watchVoice(sidOf(myId, 'mic'), micStream); // acende meu nome quando eu falo
  setMicButton(true);
  wsSend({ type: 'sharing', on: true, kind: 'mic' });
  for (const id of peers.keys()) await callPeer(id, 'mic');
  if (!quiet) toast('🎤 Microfone ligado: todos da sala ouvem você');
  return true;
}

function stopMic() {
  if (!micStream) return;
  micStream.getTracks().forEach((t) => t.stop());
  micRaw?.getTracks().forEach((t) => t.stop());
  micCtx?.close().catch(() => {});
  micStream = micRaw = micCtx = micGainNode = null;
  for (const id of peers.keys()) closePc(outPcs, sidOf(id, 'mic'));
  unwatchVoice(sidOf(myId, 'mic'));
  setMicButton(false);
  wsSend({ type: 'sharing', on: false, kind: 'mic' });
}

function toggleMic() {
  if (micStream) {
    stopMic();
    toast('🔇 Microfone desligado');
  } else {
    startMic();
  }
}

// O botão do microfone fica ao lado do meu nome na lista de pessoas
function setMicButton() {
  updateMyCamControls();
  renderPeople();
}

// ---- Vozes de quem está na sala ----
const voices = new Map(); // sid -> elemento <audio> tocando a voz da pessoa
const voiceBefore = new Map(); // sid -> volume antes de silenciar

function showVoice(sid, stream) {
  let audio = voices.get(sid);
  if (!audio) {
    audio = new Audio();
    audio.autoplay = true;
    voices.set(sid, audio);
  }
  if (audio.srcObject !== stream) audio.srcObject = stream;
  const v = savedVolume(sid);
  audio.volume = v;
  audio.muted = v === 0;
  playVoice(audio);
  watchVoice(sid, stream);
  renderPeople();
}

function removeVoice(sid) {
  const audio = voices.get(sid);
  if (!audio) return;
  audio.srcObject = null;
  voices.delete(sid);
  unwatchVoice(sid);
  renderPeople();
}

// O navegador só deixa tocar som depois de um clique na página
let voicesBlocked = false;
function playVoice(audio) {
  audio.play().catch(() => {
    if (voicesBlocked) return;
    voicesBlocked = true;
    toast('🔇 Tem gente falando: clique em qualquer lugar da página para ouvir', 8000);
    const resume = () => {
      voicesBlocked = false;
      for (const a of voices.values()) a.play().catch(() => {});
      voiceCtx?.resume().catch(() => {});
    };
    document.addEventListener('pointerdown', resume, { once: true });
    document.addEventListener('keydown', resume, { once: true });
  });
}

// Volume da voz de alguém. Vale mesmo antes de a pessoa ligar o microfone (fica guardado pelo nome)
function setVoiceVolume(sid, v) {
  v = Math.min(1, Math.max(0, Math.round(v * 100) / 100));
  const all = volumes();
  all[volumeKey(sid)] = v;
  safeSet('stream-volumes', JSON.stringify(all));
  const audio = voices.get(sid);
  if (!audio) return;
  audio.volume = v;
  audio.muted = v === 0;
  playVoice(audio);
}
const voiceLevel = (sid) => {
  const a = voices.get(sid);
  return a ? (a.muted ? 0 : a.volume) : savedVolume(sid);
};

// Quem está falando: o nome acende na lista de pessoas
let voiceCtx = null;
const meters = new Map(); // sid -> { analyser, source, buf, until }
const speaking = new Set(); // ids de quem está falando agora
function watchVoice(sid, stream) {
  try {
    voiceCtx ||= new AudioContext();
    if (voiceCtx.state === 'suspended') voiceCtx.resume().catch(() => {});
    unwatchVoice(sid);
    const source = voiceCtx.createMediaStreamSource(stream);
    const analyser = voiceCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser); // só mede o volume, não toca nada
    meters.set(sid, { analyser, source, buf: new Uint8Array(analyser.fftSize), until: 0 });
  } catch {}
}
function unwatchVoice(sid) {
  const m = meters.get(sid);
  if (!m) return;
  try { m.source.disconnect(); } catch {}
  meters.delete(sid);
  setSpeaking(peerOf(sid), false);
}
function setSpeaking(id, on) {
  if (on === speaking.has(id)) return;
  if (on) speaking.add(id);
  else speaking.delete(id);
  document.querySelector(`#people li[data-id="${CSS.escape(id)}"]`)?.classList.toggle('speaking', on);
}
setInterval(() => {
  const now = Date.now();
  for (const [sid, m] of meters) {
    m.analyser.getByteTimeDomainData(m.buf);
    let sum = 0;
    for (const x of m.buf) sum += (x - 128) ** 2;
    const level = Math.sqrt(sum / m.buf.length) / 128;
    const muted = sid === sidOf(myId, 'mic') ? false : voices.get(sid)?.muted;
    if (level > 0.03 && !muted) m.until = now + 400; // segura aceso um pouquinho entre as palavras
    setSpeaking(peerOf(sid), now < m.until);
  }
}, 120);

// Troca entre câmera da frente e traseira (celular) ou entre câmeras (PC)
async function flipCamera() {
  if (!camStream) return;
  const old = camStream.getVideoTracks()[0];
  let fresh;
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    if (BROWSER.mobile || cams.length < 2) {
      camFacing = camFacing === 'user' ? 'environment' : 'user';
      old.stop(); // celulares não abrem as duas câmeras ao mesmo tempo
      fresh = (await navigator.mediaDevices.getUserMedia({ video: camConstraints(camFacing).video })).getVideoTracks()[0];
    } else {
      const i = cams.findIndex((c) => c.deviceId === old.getSettings().deviceId);
      const next = cams[(i + 1) % cams.length];
      fresh = (await navigator.mediaDevices.getUserMedia({ video: { ...camConstraints(camFacing).video, facingMode: undefined, deviceId: { exact: next.deviceId } } })).getVideoTracks()[0];
      old.stop();
    }
  } catch {
    return toast('Não foi possível trocar de câmera.');
  }
  fresh.contentHint = 'motion';
  fresh.onended = stopCamera;
  camStream.removeTrack(old);
  camStream.addTrack(fresh);
  // Troca a imagem para quem assiste sem reconectar
  for (const [sid, pc] of outPcs) {
    if (kindOf(sid) !== 'camera') continue;
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video' || s.track === old);
    await sender?.replaceTrack(fresh).catch(() => {});
  }
  const tile = document.getElementById(`tile-${sidOf(myId, 'camera')}`);
  if (tile) {
    tile.querySelector('video').srcObject = null;
    tile.querySelector('video').srcObject = camStream;
  }
  updateMyCamControls();
}

function setCameraButton(on) {
  const b = $('#camera');
  b.textContent = on ? '📷 Desligar câmera' : '📷 Câmera';
  b.classList.toggle('stop', on);
  renderPeople();
}

// Troca de qualidade: vale na hora, mesmo no meio da transmissão
async function setQuality(value, prevCodecs = QUALITY[quality].codecs.join()) {
  quality = value;
  safeSet('stream-quality', value);
  $('#quality-edit').hidden = value !== 'custom' || $('#quality').hidden;
  if (!localStream) return;
  const q = QUALITY[value];
  const [track] = localStream.getVideoTracks();
  track.contentHint = q.hint;
  await track.applyConstraints(videoConstraints(q)).catch(() => {});
  if (q.codecs.join() === prevCodecs) {
    // Mesmo codec: só ajusta bitrate/fps nas conexões que já existem (sem piscar)
    for (const id of peers.keys()) {
      const pc = outPcs.get(sidOf(id, 'screen'));
      if (pc) await tuneSenders(pc, 'screen');
    }
  } else {
    // Reconecta com cada pessoa para trocar o codec (a imagem da tela pisca por um instante)
    for (const id of peers.keys()) await callPeer(id, 'screen');
  }
  toast(`Qualidade: ${q.label}`);
}

// Painel da qualidade personalizada (resolução, fps, bitrate)
function setupQualityPanel() {
  const sel = $('#quality');
  const panel = $('#quality-panel');
  const edit = $('#quality-edit');
  const fill = (el, items, label, value) => {
    for (const v of items) el.add(new Option(label(v), v, false, v === value));
  };
  fill($('#q-res'), Object.keys(RESOLUTIONS).map(Number), (v) => (v === 2160 ? '4K (2160p)' : v + 'p'), custom.res);
  fill($('#q-fps'), FPS_OPTIONS, (v) => v + ' fps', custom.fps);
  fill($('#q-bitrate'), BITRATES, (v) => v + ' Mbps', custom.mbps);
  const open = (on) => {
    panel.hidden = !on;
    edit.setAttribute('aria-expanded', String(on));
  };
  const onChange = () => {
    const prevCodecs = QUALITY[quality].codecs.join();
    custom = { res: Number($('#q-res').value), fps: Number($('#q-fps').value), mbps: Number($('#q-bitrate').value) };
    safeSet('stream-quality-custom', JSON.stringify(custom));
    QUALITY.custom = customQuality(custom);
    sel.querySelector('option[value="custom"]').textContent = QUALITY.custom.label;
    if (quality === 'custom') setQuality('custom', prevCodecs);
  };
  for (const id of ['#q-res', '#q-fps', '#q-bitrate']) $(id).onchange = onChange;
  edit.onclick = () => open(panel.hidden);
  $('#q-close').onclick = () => open(false);
  sel.onchange = () => {
    setQuality(sel.value);
    open(sel.value === 'custom');
  };
  // Clicar fora ou apertar Esc fecha
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !e.target.closest('.quality-wrap')) open(false);
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      open(false);
      edit.focus();
    }
  });
  edit.hidden = quality !== 'custom' || sel.hidden;
}

function setShareButton(on) {
  const b = $('#share');
  b.textContent = on ? 'Parar transmissão' : 'Compartilhar tela';
  b.classList.toggle('stop', on);
  renderPeople();
}

// ---- Interface ----
function enterRoom() {
  $('#join').hidden = true;
  $('#room').hidden = false;
  renderTitle();
  renderPeople();

  const share = $('#share');
  if (!BROWSER.canShare) {
    share.disabled = true;
    share.title = 'Seu navegador/dispositivo não permite compartilhar a tela (dá pra assistir normalmente).';
  }
  showBrowserNotice();
  if (BROWSER.canCamera) checkMicPermission();
  share.onclick = () => (localStream ? stopShare() : startShare());

  // Câmera: funciona também no celular (que não consegue transmitir a tela)
  const cam = $('#camera');
  cam.hidden = !BROWSER.canCamera;
  cam.onclick = () => (camStream ? stopCamera() : startCamera());
  // No celular o botão de tela some (não funciona lá); fica só a câmera
  if (BROWSER.mobile && BROWSER.canCamera) share.hidden = true;
  if (!BROWSER.canShare) {
    $('#empty').textContent = BROWSER.canCamera
      ? 'Ninguém está transmitindo agora. Você pode ligar sua câmera no botão 📷 Câmera.'
      : 'Ninguém está transmitindo agora. Quando alguém começar, a tela aparece aqui.';
  }

  const sel = $('#quality');
  sel.hidden = share.disabled;
  for (const [key, q] of Object.entries(QUALITY)) sel.add(new Option(q.label, key, false, key === quality));
  setupQualityPanel();
  setupChat();
  setInterval(updateStats, 2000);

  $('#copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(roomLink);
      toast(roomLocked ? 'Link copiado! A sala tem senha: mande a senha separado.' : 'Link copiado! Mande para seus amigos.', roomLocked ? 5000 : 3000);
    } catch {
      prompt('Copie o link:', roomLink);
    }
  };

  for (const b of document.querySelectorAll('#layout-switch button')) {
    b.onclick = () => setLayout(b.dataset.layout);
  }

  // Atalhos: F = tela cheia, M = som, ↑/↓ = volume, H = ocultar/mostrar pessoas
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input:not([type=range]), textarea, select')) return;
    const key = e.key.toLowerCase();
    if (key === 'h') return toggleSidebar();
    if (key === 'v' && BROWSER.canCamera) return toggleMic();
    const tile = targetTile();
    if (!tile) return;
    if (key === 'f') toggleFullscreen(tile);
    else if (key === 'm') toggleSound(tile);
    else if (key === 'arrowup' || key === 'arrowdown') {
      if (!tile.classList.contains('has-audio')) return;
      e.preventDefault(); // não rolar a página
      const video = tile.querySelector('video');
      const base = video.muted ? 0 : video.volume;
      setVolume(tile, base + (key === 'arrowup' ? 0.1 : -0.1));
    }
  });

  // Ocultar a lista de pessoas (só a stream na tela)
  $('#side-toggle').onclick = (e) => {
    e.stopPropagation();
    toggleSidebar();
  };
  $('#side-toggle').addEventListener('pointerdown', (e) => e.stopPropagation()); // não começa a arrastar a borda
  setSidebarHidden(safeGet('stream-hide-side') === '1');

  // Largura da lateral: arrastar a borda
  const sideW = Number(safeGet('stream-side-w'));
  if (sideW) $('#room').style.setProperty('--side-w', sideW + 'px');
  $('#side-resizer').addEventListener('pointerdown', startResizeSide);
  $('#side-resizer').ondblclick = () => {
    $('#room').style.removeProperty('--side-w');
    safeSet('stream-side-w', '');
  };
  // Tamanho da stream salvo da última vez
  applyStreamSize();
  document.addEventListener('fullscreenchange', updateFullscreenButtons);
  document.addEventListener('webkitfullscreenchange', updateFullscreenButtons);
}

// ---- Lista de pessoas ----
function renderPeople() {
  const ul = $('#people');
  ul.innerHTML = '';
  const list = [{ id: myId, name: myName, sharing: !!localStream, camera: !!camStream, mic: !!micStream, me: true }, ...peers.values()];
  for (const p of list) {
    const li = document.createElement('li');
    li.dataset.id = p.id;
    if (speaking.has(p.id)) li.classList.add('speaking');
    if (p.me && editingName) {
      li.append(nameEditor());
      ul.append(li);
      continue;
    }
    const live = p.sharing || p.camera;
    const name = document.createElement(live ? 'button' : 'span');
    name.className = live ? 'person live-link' : 'person';
    name.textContent = p.me ? `${p.name} (você)` : p.name;
    if (live) {
      name.title = 'Assistir em destaque';
      // Clicar no nome mostra a tela; se só tiver câmera, mostra a câmera
      name.onclick = () => focusStream(p.sharing ? sidOf(p.id, 'screen') : sidOf(p.id, 'camera'));
      if (p.sharing) {
        const tag = document.createElement('span');
        tag.className = 'live';
        tag.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5.5 14h5M8 11v3" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>AO VIVO';
        tag.title = 'Transmitindo a tela';
        name.append(tag);
      }
      if (p.camera) {
        const tag = document.createElement('span');
        tag.className = 'cam-tag';
        tag.textContent = '📷';
        tag.title = 'Câmera ligada';
        name.append(tag);
      }
    }
    if (p.id === ownerId) {
      const tag = document.createElement('span');
      tag.className = 'cam-tag';
      tag.textContent = '👑';
      tag.title = 'Dono da sala (pode colocar senha)';
      name.append(tag);
    }
    if (p.mic && !p.me) {
      const tag = document.createElement('span');
      tag.className = 'cam-tag';
      tag.textContent = '🎤';
      tag.title = 'Microfone ligado';
      name.append(tag);
    }
    if (live && peerOf(featuredId || '') === p.id && isSpot()) li.classList.add('watching');
    if (p.sharing) li.classList.add('streaming');
    li.append(name);
    if (p.me) {
      const startEdit = () => {
        editingName = true;
        nameDraft = myName;
        renderPeople();
      };
      const edit = document.createElement('button');
      edit.className = 'icon';
      edit.textContent = '✏️';
      edit.title = 'Trocar meu nome';
      edit.setAttribute('aria-label', 'Trocar meu nome');
      edit.onclick = startEdit;
      li.append(edit);
      // Clicar no próprio nome também abre a edição (quando não está transmitindo)
      if (!live) {
        name.classList.add('editable');
        name.title = 'Clique para trocar seu nome';
        name.onclick = startEdit;
      }
    }
    if (!p.me || BROWSER.canCamera) li.append(voiceControl(p));
    ul.append(li);
  }
}

// Ao lado de cada pessoa: no meu nome, ligar/desligar meu microfone;
// nos outros, volume da voz da pessoa + mutar (sempre visível, vale quando ela falar)
const volIcon = (v) => (v === 0 ? '🔇' : v < 0.34 ? '🔈' : v < 0.67 ? '🔉' : '🔊');
function voiceControl(p) {
  const box = document.createElement('span');
  box.className = 'voice';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon voice-btn';
  if (p.me) {
    const on = !!micStream;
    btn.innerHTML = '<span class="ico">🎤</span>';
    btn.classList.add('mic-me');
    btn.classList.toggle('on', on);
    btn.title = on ? 'Desligar meu microfone (V)' : 'Ligar meu microfone para falar com a sala (V)';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', String(on));
    btn.onclick = toggleMic;
    // Aviso: microfone ainda não permitido (ou bloqueado) no navegador
    if (micPerm === 'prompt' || micPerm === 'denied') {
      const warn = document.createElement('button');
      warn.type = 'button';
      warn.className = 'icon mic-perm ' + micPerm;
      if (micPerm === 'denied') warn.textContent = '⚠️';
      else warn.innerHTML = LOCK_SVG(false);
      warn.title = micPerm === 'denied'
        ? 'Microfone bloqueado: clique no cadeado ao lado do endereço do site e permita o microfone'
        : 'Microfone ainda não permitido: clique no microfone e aceite o pedido do navegador';
      warn.setAttribute('aria-label', warn.title);
      warn.onclick = () => (micPerm === 'denied' ? toast(warn.title, 8000) : toggleMic());
      box.append(warn);
    }
    // Volume do meu microfone (como os outros me ouvem)
    const vol = document.createElement('input');
    vol.type = 'range';
    vol.min = 0;
    vol.max = 200;
    vol.className = 'vol voice-vol';
    const paint = () => {
      const pct = Math.round(micGain * 100);
      vol.value = pct;
      vol.style.setProperty('--pct', pct / 2 + '%');
      vol.title = `Volume do meu microfone: ${pct}% (como os outros me ouvem)`;
      vol.setAttribute('aria-label', 'Volume do meu microfone');
    };
    paint();
    vol.oninput = () => {
      setMicGain(Number(vol.value) / 100);
      paint();
    };
    box.append(btn, vol);
    return box;
  }
  const sid = sidOf(p.id, 'mic');
  const v = voiceLevel(sid);
  const vol = document.createElement('input');
  vol.type = 'range';
  vol.min = 0;
  vol.max = 100;
  vol.className = 'vol voice-vol';
  const paint = (level) => {
    const pct = Math.round(level * 100);
    vol.value = pct;
    vol.style.setProperty('--pct', pct + '%');
    vol.title = `Volume de ${p.name}: ${pct}%`;
    vol.setAttribute('aria-label', `Volume de ${p.name}`);
    btn.textContent = volIcon(level);
    btn.classList.toggle('off', level === 0);
    btn.title = level === 0 ? `Desmutar ${p.name}` : `Mutar ${p.name}`;
    btn.setAttribute('aria-label', btn.title);
  };
  paint(v);
  btn.onclick = () => {
    const now = voiceLevel(sid);
    if (now > 0) voiceBefore.set(sid, now); // lembra o volume para quando desmutar
    const next = now > 0 ? 0 : voiceBefore.get(sid) || 1;
    setVoiceVolume(sid, next);
    paint(next);
  };
  vol.oninput = () => {
    const next = Number(vol.value) / 100;
    setVoiceVolume(sid, next);
    paint(next);
  };
  box.append(btn, vol);
  return box;
}

// Ícones de cadeado (fechado/aberto), no lugar dos emojis
const LOCK_SVG = (open) =>
  '<svg class="i-lock" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3" y="7" width="10" height="7.5" rx="1.6" fill="currentColor"/>' +
  (open ? '<path d="M5.3 7V5.2a2.7 2.7 0 0 1 5.3-.7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' : '<path d="M5.3 7V5.2a2.7 2.7 0 0 1 5.4 0V7" fill="none" stroke="currentColor" stroke-width="1.7"/>') +
  '</svg>';

// ---- Senha da sala (na lateral, embaixo de "Na sala") ----
let editingPass = false;
function renderLock() {
  const box = $('#room-lock');
  if (!box) return;
  box.innerHTML = '';
  const isOwner = ownerId && ownerId === myId;
  box.hidden = !roomLocked && !isOwner;
  if (box.hidden) return;
  if (isOwner && editingPass) {
    const form = document.createElement('form');
    form.className = 'rename lock-form';
    const input = document.createElement('input');
    input.type = 'text';
    input.maxLength = 40;
    input.placeholder = 'Nova senha';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'Senha da sala');
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.textContent = 'Salvar';
    form.onsubmit = (e) => {
      e.preventDefault();
      const pass = input.value.trim();
      if (!pass) return input.focus();
      sessSet('stream-mypass-' + room, pass);
      roomPass = pass;
      sessSet(passKey, pass);
      wsSend({ type: 'set-pass', pass });
      editingPass = false;
      renderLock();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        editingPass = false;
        renderLock();
      }
    });
    form.append(input, ok);
    box.append(form);
    setTimeout(() => input.focus());
    return;
  }
  const label = document.createElement('span');
  label.className = 'lock-label';
  label.innerHTML = LOCK_SVG(!roomLocked) + (roomLocked ? '<span>Sala com senha</span>' : '<span>Sala aberta</span>');
  label.classList.toggle('locked', roomLocked);
  label.title = roomLocked ? 'Quem entrar precisa da senha' : 'Qualquer pessoa com o link pode entrar';
  box.append(label);
  if (!isOwner) return;
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'link-btn';
  edit.textContent = roomLocked ? 'Trocar' : 'Colocar senha';
  edit.onclick = () => {
    editingPass = true;
    renderLock();
  };
  box.append(edit);
  if (roomLocked) {
    const off = document.createElement('button');
    off.type = 'button';
    off.className = 'link-btn';
    off.textContent = 'Tirar';
    off.onclick = () => {
      sessSet('stream-mypass-' + room, '');
      wsSend({ type: 'set-pass', pass: '' });
    };
    box.append(off);
  }
}

// ---- Nome da sala (no topo). O link continua o mesmo; qualquer pessoa da sala pode mudar. ----
let roomTitle = '';
let editingTitle = false;
function renderTitle() {
  const box = $('#room-name');
  if (!box) return;
  const shown = roomTitle || room;
  document.title = `${shown} · StreamaPraMim`;
  box.innerHTML = '';
  if (editingTitle) {
    const form = document.createElement('form');
    form.className = 'title-form';
    const input = document.createElement('input');
    input.maxLength = 40;
    input.value = roomTitle;
    input.placeholder = room;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'Nome da sala');
    const ok = document.createElement('button');
    ok.type = 'submit';
    ok.textContent = 'Salvar';
    form.onsubmit = (e) => {
      e.preventDefault();
      const title = input.value.trim();
      sessSet('stream-mytitle-' + room, title);
      wsSend({ type: 'set-title', title });
      editingTitle = false;
      renderTitle();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        editingTitle = false;
        renderTitle();
      }
    });
    form.append(input, ok);
    box.append(form);
    setTimeout(() => input.select());
    return;
  }
  const name = document.createElement('span');
  name.className = 'title-text';
  name.textContent = shown;
  name.title = roomTitle ? `Link da sala: ${room}` : '';
  box.append(name);
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'icon title-edit';
  edit.textContent = '✏️';
  edit.title = 'Mudar o nome da sala (o link continua o mesmo)';
  edit.setAttribute('aria-label', edit.title);
  edit.onclick = () => {
    editingTitle = true;
    renderTitle();
  };
  box.append(edit);
}

// ---- Trocar o próprio nome ----
let editingName = false;
let nameDraft = ''; // o que a pessoa já digitou (sobrevive se a lista for redesenhada)
function nameEditor() {
  const form = document.createElement('form');
  form.className = 'rename';
  const input = document.createElement('input');
  input.value = nameDraft;
  input.maxLength = 24;
  input.autocomplete = 'nickname';
  input.setAttribute('aria-label', 'Seu nome');
  input.oninput = () => (nameDraft = input.value);
  const ok = document.createElement('button');
  ok.type = 'submit';
  ok.textContent = 'Salvar';
  const close = () => {
    editingName = false;
    renderPeople();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (name && name !== myName) {
      myName = name;
      safeSet('stream-name', name);
      wsSend({ type: 'rename', name });
      toast(`Agora você é ${name}`);
    }
    close();
  };
  // Esc cancela. (Atenção: não retornar false aqui, senão o navegador bloqueia a digitação.)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  form.append(input, ok);
  setTimeout(() => {
    input.focus();
    input.select();
  });
  return form;
}

// ---- Vídeos ----
function showTile(id, stream, isMine = false) {
  let tile = document.getElementById(`tile-${id}`);
  if (!tile) {
    tile = createTile(id, isMine);
    $('#tiles').append(tile);
  }
  const video = tile.querySelector('video');
  if (video.srcObject !== stream) video.srcObject = stream;
  // Sua própria tela fica sempre muda (senão o som tocaria duas vezes)
  const hadAudio = tile.classList.contains('has-audio');
  tile.classList.toggle('has-audio', !isMine && stream.getAudioTracks().length > 0);
  updateLabels();
  updateSoundUI(tile);
  if (!hadAudio) autoUnmute(tile);
  applyLayout();
}

function createTile(id, isMine) {
  const tile = document.createElement('div');
  tile.className = 'tile';
  tile.id = `tile-${id}`;
  tile.dataset.id = id;
  tile.dataset.mine = isMine ? '1' : '';
  tile.dataset.kind = kindOf(id);
  if (kindOf(id) === 'camera') tile.classList.add('camera');
  tile.innerHTML = `
    <video autoplay playsinline muted></video>
    <div class="label"></div>
    <div class="stats"></div>
    <button class="unmute" type="button">🔇 Clique para ouvir</button>
    <div class="bar">
      <div class="audio">
        <button class="sound" type="button"></button>
        <input class="vol" type="range" min="0" max="100" step="1" value="100" aria-label="Volume">
        <span class="vol-pct"></span>
      </div>
      <div class="my-cam">
        <button class="mic" type="button" title="Ligar/desligar meu microfone"></button>
        <button class="flip" type="button" title="Trocar de câmera"><span class="ico">🔄</span><span class="txt"> Trocar câmera</span></button>
      </div>
      <span class="spacer"></span>
      <select class="view-q" title="Qualidade que VOCÊ recebe desta tela" aria-label="Qualidade que você recebe">
        <option value="0">Auto</option>
        <option value="1080">1080p</option>
        <option value="720">720p</option>
        <option value="480">480p</option>
        <option value="360">360p</option>
      </select>
      <button class="pin" type="button" title="Mostrar esta stream grande"><span class="ico">⭐</span><span class="txt"> Destacar</span></button>
      <button class="fs" type="button" title="Tela cheia (F)"><span class="ico">⛶</span><span class="txt"> Tela cheia</span></button>
    </div>
    <div class="size-handle" title="Arraste para mudar o tamanho · duplo clique volta ao normal"></div>`;
  const video = tile.querySelector('video');
  const vol = tile.querySelector('.vol');
  if (!isMine) video.volume = savedVolume(id);

  // Começa mudo (navegador bloqueia som automático); a pessoa liga no botão
  for (const b of tile.querySelectorAll('.sound, .unmute')) {
    b.onclick = (e) => {
      e.stopPropagation();
      toggleSound(tile);
    };
  }
  vol.oninput = () => setVolume(tile, Number(vol.value) / 100);
  vol.onclick = (e) => e.stopPropagation();
  // Rodinha do mouse em cima da barra de volume
  vol.addEventListener('wheel', (e) => {
    e.preventDefault();
    setVolume(tile, video.volume + (e.deltaY < 0 ? 0.05 : -0.05));
  }, { passive: false });
  tile.querySelector('.size-handle').addEventListener('pointerdown', (e) => startResizeStream(e, tile));
  tile.querySelector('.size-handle').ondblclick = (e) => {
    e.stopPropagation();
    resetStreamSize();
  };
  tile.querySelector('.pin').onclick = (e) => {
    e.stopPropagation();
    focusStream(id);
  };
  // Minha câmera: microfone e trocar câmera
  tile.querySelector('.mic').onclick = (e) => {
    e.stopPropagation();
    toggleMic();
  };
  tile.querySelector('.flip').onclick = (e) => {
    e.stopPropagation();
    flipCamera();
  };
  // Qualidade que eu recebo desta tela (só telas de outras pessoas)
  const vq = tile.querySelector('.view-q');
  if (!isMine && kindOf(id) === 'screen') {
    vq.value = String(viewQuality());
    vq.onclick = (e) => e.stopPropagation();
    vq.onchange = () => {
      safeSet('stream-view-q', vq.value);
      requestViewQuality(id, Number(vq.value));
      toast(vq.value === '0' ? 'Qualidade automática: você recebe o máximo que a sua internet aguentar' : `Você vai receber esta tela em até ${vq.value}p`);
    };
    if (viewQuality()) requestViewQuality(id, viewQuality());
  } else vq.remove();
  tile.querySelector('.fs').onclick = (e) => {
    e.stopPropagation();
    toggleFullscreen(tile);
  };
  // Miniatura: um clique troca o destaque. Vídeo: duplo clique = tela cheia
  tile.onclick = () => {
    if (tile.classList.contains('thumb')) focusStream(id);
  };
  video.ondblclick = () => {
    if (!tile.classList.contains('thumb')) toggleFullscreen(tile);
  };
  tile.onmouseenter = () => (lastTile = tile);

  // No celular não existe "passar o mouse": um toque mostra os controles por 3s
  let hideTimer;
  tile.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    tile.classList.add('show-controls');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => tile.classList.remove('show-controls'), 3000);
  });
  return tile;
}

function removeTile(id) {
  const tile = document.getElementById(`tile-${id}`);
  if (!tile) return;
  if (document.fullscreenElement === tile) document.exitFullscreen().catch(() => {});
  tile.remove();
  if (lastTile === tile) lastTile = null;
  applyLayout();
}

function updateLabels() {
  for (const tile of document.querySelectorAll('.tile')) {
    const cam = tile.dataset.kind === 'camera';
    const name = peers.get(peerOf(tile.dataset.id))?.name || '';
    tile.querySelector('.label').textContent = tile.dataset.mine
      ? (cam ? '📷 Sua câmera' : 'Sua tela')
      : (cam ? `📷 ${name}` : name);
  }
  updateMyCamControls();
}

// Botões da minha câmera: microfone ligado/desligado, espelho da câmera da frente
function updateMyCamControls() {
  const tile = document.getElementById(`tile-${sidOf(myId, 'camera')}`);
  if (!tile || !camStream) return;
  const b = tile.querySelector('.mic');
  b.innerHTML = micStream
    ? '<span class="ico">🎤</span><span class="txt"> Microfone</span>'
    : '<span class="ico">🔇</span><span class="txt"> Mic desligado</span>';
  b.classList.toggle('off', !micStream);
  // A câmera da frente aparece espelhada só para você (como um espelho); os outros veem normal
  const facing = camStream.getVideoTracks()[0]?.getSettings().facingMode;
  tile.classList.toggle('mirror', facing !== 'environment');
}

// ---- Som e volume ----
// Volume lembrado por pessoa (pelo nome), para cada amigo ficar no volume que você gosta
function volumes() {
  try {
    return JSON.parse(safeGet('stream-volumes') || '{}');
  } catch {
    return {};
  }
}
// Tela e câmera da mesma pessoa têm volumes separados (ex.: jogo alto, voz baixa)
const volumeKey = (sid) => (peers.get(peerOf(sid))?.name || sid) + ({ camera: ' 📷', mic: ' 🎤' }[kindOf(sid)] || '');
function savedVolume(id) {
  const v = volumes()[volumeKey(id)];
  return typeof v === 'number' ? Math.min(1, Math.max(0, v)) : 1;
}

function toggleSound(tile) {
  if (!tile.classList.contains('has-audio')) return;
  const video = tile.querySelector('video');
  tile.dataset.touched = '1';
  video.muted = !video.muted;
  if (!video.muted && video.volume === 0) video.volume = 0.5;
  safeSet('stream-sound', video.muted ? 'off' : 'on');
  video.play().catch(() => {});
  updateSoundUI(tile);
}

function setVolume(tile, v) {
  if (!tile?.classList.contains('has-audio')) return;
  const video = tile.querySelector('video');
  tile.dataset.touched = '1';
  video.volume = Math.min(1, Math.max(0, Math.round(v * 100) / 100));
  video.muted = video.volume === 0;
  if (!video.muted) video.play().catch(() => {});
  const all = volumes();
  all[volumeKey(tile.dataset.id)] = video.volume;
  safeSet('stream-volumes', JSON.stringify(all));
  updateSoundUI(tile);
}

function updateSoundUI(tile) {
  const video = tile.querySelector('video');
  const btn = tile.querySelector('.sound');
  const off = video.muted || video.volume === 0;
  const v = video.volume;
  btn.textContent = off ? '🔇' : v < 0.34 ? '🔈' : v < 0.67 ? '🔉' : '🔊';
  btn.title = off ? 'Ligar o som (M)' : 'Silenciar (M)';
  btn.setAttribute('aria-label', btn.title);
  btn.classList.toggle('off', off);
  const pct = Math.round((off ? 0 : v) * 100);
  const vol = tile.querySelector('.vol');
  vol.value = pct;
  vol.style.setProperty('--pct', pct + '%');
  vol.title = `Volume ${pct}% (↑/↓ no teclado)`;
  tile.querySelector('.vol-pct').textContent = pct + '%';
  // Antes de a pessoa ligar o som pela primeira vez, um botão grande no meio do vídeo
  // (depois que a pessoa mexe no som, silenciar de propósito não mostra o botão grande de novo)
  tile.classList.toggle('needs-sound', video.muted && tile.classList.contains('has-audio') && !tile.dataset.touched);
}

// Se a pessoa já ligou o som antes e já clicou na página, liga sozinho
function autoUnmute(tile) {
  if (!tile.classList.contains('has-audio') || safeGet('stream-sound') !== 'on') return;
  if (!navigator.userActivation?.hasBeenActive) return;
  const video = tile.querySelector('video');
  video.muted = false;
  video.play().catch(() => {
    video.muted = true; // navegador não deixou: volta para mudo
    updateSoundUI(tile);
  });
  updateSoundUI(tile);
}

// Última escolha de qualidade de quem assiste (vale para as próximas telas também)
const viewQuality = () => ([360, 480, 720, 1080].includes(Number(safeGet('stream-view-q'))) ? Number(safeGet('stream-view-q')) : 0);
function requestViewQuality(sid, h) {
  wsSend({ type: 'view-quality', to: peerOf(sid), kind: 'screen', h });
}

// ---- Indicador de qualidade em cada vídeo (ex.: "1080p · 30 fps · 6,1 Mbps") ----
const lastBytes = new WeakMap(); // pc -> { bytes, ts }
async function readStats(pc, type) {
  let rtp, codec;
  (await pc.getStats()).forEach((r) => {
    if (r.type === type && r.kind === 'video') rtp = r;
  });
  if (!rtp) return null;
  (await pc.getStats()).forEach((r) => {
    if (r.id === rtp.codecId) codec = r.mimeType?.split('/')[1];
  });
  const bytes = type === 'inbound-rtp' ? rtp.bytesReceived : rtp.bytesSent;
  const prev = lastBytes.get(pc);
  lastBytes.set(pc, { bytes, ts: rtp.timestamp });
  const mbps = prev ? ((bytes - prev.bytes) * 8) / (rtp.timestamp - prev.ts) / 1000 : null;
  return { h: rtp.frameHeight, fps: Math.round(rtp.framesPerSecond || 0), mbps, codec, limit: rtp.qualityLimitationReason };
}

function statsText(s) {
  if (!s?.h) return '';
  const mb = s.mbps == null ? '' : ` · ${s.mbps.toFixed(1).replace('.', ',')} Mbps`;
  return `${s.h}p · ${s.fps} fps${mb}${s.codec ? ` · ${s.codec}` : ''}`;
}

async function updateStats() {
  for (const [id, pc] of inPcs) {
    const el = document.querySelector(`#tile-${id} .stats`);
    if (el) el.textContent = statsText(await readStats(pc, 'inbound-rtp').catch(() => null));
  }
  // Na sua tela/câmera: o que está saindo, e um aviso se algo está segurando a qualidade
  for (const kind of ['screen', 'camera']) {
    const el = document.querySelector(`#tile-${sidOf(myId, kind)} .stats`);
    if (!el) continue;
    const pc = [...outPcs.entries()].find(([sid]) => kindOf(sid) === kind)?.[1];
    if (!pc) {
      el.textContent = 'Ninguém assistindo ainda';
      el.classList.remove('warn');
      continue;
    }
    const s = await readStats(pc, 'outbound-rtp').catch(() => null);
    const why = { bandwidth: 'sua internet (upload)', cpu: 'o processador' }[s?.limit];
    el.textContent = `Enviando ${statsText(s)}${why ? ` · ⚠ limitado por ${why}` : ''}`;
    el.classList.toggle('warn', !!why);
  }
}

// ---- Chat de texto (na lateral, embaixo das pessoas) ----
let unread = 0;
function setupChat() {
  const input = $('#chat-input');
  $('#chat-form').onsubmit = (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) return toast('Sem conexão agora: a mensagem não foi enviada.');
    wsSend({ type: 'chat', text });
    input.value = '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') input.blur();
  });
  setupEmojis(input);
  // Enter fora de um campo de texto: vai para o chat
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest('input, textarea, select, button, a, [contenteditable]')) return;
    if ($('#room').hidden) return;
    e.preventDefault();
    if ($('#room').classList.contains('hide-side')) setSidebarHidden(false);
    input.focus();
  });
}

// Emojis do chat: grade que abre no botão 😊 e coloca o emoji onde está o cursor
const EMOJIS = [
  '😀', '😂', '🤣', '😅', '😊', '😍', '😎', '🤔', '😮', '😢', '😭', '😡',
  '🥳', '😴', '🤯', '😱', '🙄', '😏', '🤡', '💀', '👍', '👎', '👏', '🙌',
  '🙏', '💪', '👀', '🤝', '❤️', '🔥', '💯', '✨', '🎉', '🎮', '🏆', '⚽',
  '🍿', '🍕', '🍺', '☕', '⚡', '💤', '✅', '❌', '⚠️', '🚀', '👑', '💬',
];
function setupEmojis(input) {
  const btn = $('#emoji-btn');
  const panel = $('#emoji-panel');
  for (const em of EMOJIS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = em;
    b.setAttribute('aria-label', em);
    b.onclick = () => {
      // Insere na posição do cursor (ou no fim) sem passar do limite do campo
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      const next = input.value.slice(0, start) + em + input.value.slice(end);
      if (next.length > input.maxLength) return;
      input.value = next;
      input.focus();
      input.setSelectionRange(start + em.length, start + em.length);
    };
    panel.append(b);
  }
  const open = (on) => {
    panel.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
  };
  btn.onclick = () => open(panel.hidden);
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !e.target.closest('#emoji-panel, #emoji-btn')) open(false);
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      open(false);
      input.focus();
    }
  });
  // Enviou a mensagem: fecha a grade
  $('#chat-form').addEventListener('submit', () => open(false));
}

// Texto com links clicáveis (só http/https), sem nunca interpretar HTML
function chatText(text) {
  const span = document.createElement('span');
  span.className = 'chat-text';
  for (const part of text.split(/(https?:\/\/[^\s<>"]+)/g)) {
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement('a');
      a.href = part;
      a.textContent = part;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow';
      span.append(a);
    } else if (part) span.append(part);
  }
  return span;
}

function addChat(m, old = false) {
  const list = $('#chat-list');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const li = document.createElement('li');
  if (m.id === myId) li.className = 'mine';
  const who = document.createElement('b');
  who.textContent = m.name;
  const time = document.createElement('time');
  const at = new Date(m.at);
  time.dateTime = at.toISOString();
  time.textContent = at.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  li.append(who, time, chatText(m.text));
  list.append(li);
  while (list.children.length > 200) list.firstElementChild.remove();
  if (atBottom || m.id === myId || old) list.scrollTop = list.scrollHeight;
  if (old || m.id === myId) return;
  // Lista escondida: avisa com um ponto no botão da borda e um aviso rápido
  if ($('#room').classList.contains('hide-side')) {
    unread++;
    $('#side-toggle').classList.add('unread');
    toast(`💬 ${m.name}: ${m.text.length > 80 ? m.text.slice(0, 80) + '…' : m.text}`, 4000);
  }
}

// ---- Ocultar pessoas: só a stream na tela ----
function setSidebarHidden(hide) {
  $('#room').classList.toggle('hide-side', hide);
  const b = $('#side-toggle');
  if (!hide) {
    unread = 0;
    b.classList.remove('unread');
  }
  b.title = (hide ? 'Mostrar' : 'Ocultar') + ' a lista de pessoas (H)';
  b.setAttribute('aria-label', b.title);
  b.setAttribute('aria-expanded', String(!hide));
  safeSet('stream-hide-side', hide ? '1' : '');
}
const toggleSidebar = () => setSidebarHidden(!$('#room').classList.contains('hide-side'));

// ---- Arrastar para redimensionar ----
// Arrasto genérico: chama onMove(dx, dy) enquanto o mouse/dedo se move
function drag(e, onMove, onEnd) {
  e.preventDefault();
  e.stopPropagation();
  const el = e.currentTarget;
  const x0 = e.clientX;
  const y0 = e.clientY;
  el.setPointerCapture(e.pointerId);
  document.body.classList.add('dragging');
  const move = (ev) => onMove(ev.clientX - x0, ev.clientY - y0);
  const up = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    document.body.classList.remove('dragging');
    onEnd?.();
  };
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}

// Lateral (lista de pessoas): arrastar a borda esquerda
function startResizeSide(e) {
  if ($('#room').classList.contains('hide-side')) return; // lateral oculta: a borda só tem o botão de mostrar
  const start = $('aside.side').getBoundingClientRect().width;
  let w = start;
  drag(
    e,
    (dx) => {
      w = Math.min(520, Math.max(170, start - dx));
      $('#room').style.setProperty('--side-w', w + 'px');
    },
    () => safeSet('stream-side-w', String(Math.round(w)))
  );
}

// Tamanho da stream: arrastar o canto do vídeo.
// No Destaque/vídeo único muda a largura do vídeo; na Grade muda quantas cabem por linha.
let streamSize = { main: Number(safeGet('stream-main-w')) || 0, grid: Number(safeGet('stream-grid-w')) || 0 };
function applyStreamSize() {
  const st = $('#stage');
  if (streamSize.main) st.style.setProperty('--main-w', streamSize.main + 'px');
  else st.style.removeProperty('--main-w');
  if (streamSize.grid) st.style.setProperty('--grid-min', streamSize.grid + 'px');
  else st.style.removeProperty('--grid-min');
}
function startResizeStream(e, tile) {
  const gridMode = $('#stage').classList.contains('grid');
  const area = $('#tiles').getBoundingClientRect().width;
  const start = tile.getBoundingClientRect().width;
  drag(
    e,
    (dx, dy) => {
      // Usa o maior dos dois movimentos (dá para arrastar na horizontal ou na diagonal)
      const delta = Math.abs(dx) > Math.abs(dy * 16 / 9) ? dx : (dy * 16) / 9;
      // Vídeo centralizado cresce para os dois lados: o dobro do movimento do mouse
      let w = Math.round(start + delta * (gridMode ? 1 : 2));
      w = Math.max(240, Math.min(area, w));
      if (gridMode) streamSize.grid = w >= area - 4 ? area : w;
      else streamSize.main = w >= area - 4 ? 0 : w; // 0 = ocupar todo o espaço
      applyStreamSize();
    },
    () => {
      safeSet('stream-main-w', streamSize.main ? String(streamSize.main) : '');
      safeSet('stream-grid-w', streamSize.grid ? String(streamSize.grid) : '');
    }
  );
}
function resetStreamSize() {
  streamSize = { main: 0, grid: 0 };
  safeSet('stream-main-w', '');
  safeSet('stream-grid-w', '');
  applyStreamSize();
  toast('Tamanho da stream voltou ao normal');
}

// ---- Tela cheia ----
function toggleFullscreen(tile) {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    if (fsEl === tile) return;
  }
  const req = tile.requestFullscreen || tile.webkitRequestFullscreen;
  if (req) req.call(tile).catch?.(() => {});
  else tile.querySelector('video').webkitEnterFullscreen?.(); // iPhone
}

function updateFullscreenButtons() {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  for (const tile of document.querySelectorAll('.tile')) {
    const b = tile.querySelector('.fs');
    b.innerHTML = fsEl === tile
      ? '<span class="ico">✕</span><span class="txt"> Sair da tela cheia</span>'
      : '<span class="ico">⛶</span><span class="txt"> Tela cheia</span>';
  }
}

// ---- Layouts: Destaque (1 grande + miniaturas) ou Grade ----
const isSpot = () => layout === 'spot' && document.querySelectorAll('.tile').length > 1;

function setLayout(value) {
  layout = value;
  safeSet('stream-layout', value);
  applyLayout();
}

function focusStream(id) {
  const tile = document.getElementById(`tile-${id}`);
  if (!tile) return;
  featuredId = id;
  featuredByUser = true;
  if (layout !== 'spot') setLayout('spot');
  else applyLayout();
  tile.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function applyLayout() {
  const tiles = [...document.querySelectorAll('.tile')];
  const ids = tiles.map((t) => t.dataset.id);

  // Quem fica em destaque: a escolha da pessoa; senão, a stream de outra pessoa
  if (!ids.includes(featuredId)) featuredByUser = false;
  // Ordem de preferência: tela de outra pessoa > câmera de outra pessoa > minha tela > minha câmera
  if (!featuredByUser) {
    const others = ids.filter((i) => peerOf(i) !== myId);
    featuredId = others.find((i) => kindOf(i) === 'screen') || others[0] || ids.find((i) => kindOf(i) === 'screen') || ids[0] || null;
  }

  const spot = isSpot();
  const main = $('#tiles');
  const thumbs = $('#thumbs');
  for (const tile of tiles) {
    const isThumb = spot && tile.dataset.id !== featuredId;
    tile.classList.toggle('thumb', isThumb);
    tile.classList.toggle('featured', spot && !isThumb);
    tile.querySelector('.pin').hidden = tiles.length < 2 || (spot && !isThumb);
    const parent = isThumb ? thumbs : main;
    if (tile.parentElement !== parent) {
      parent.append(tile); // mover no mesmo instante não pausa o vídeo
      tile.querySelector('video').play().catch(() => {});
    }
  }
  $('#stage').classList.toggle('spot', spot);
  $('#stage').classList.toggle('grid', !spot && tiles.length > 1);
  $('#layout-switch').hidden = tiles.length < 2;
  for (const b of document.querySelectorAll('#layout-switch button')) {
    b.setAttribute('aria-pressed', String(b.dataset.layout === layout));
  }
  $('#waiting').hidden = tiles.length > 0;
  updateFullscreenButtons();
  renderPeople();
}

// Vídeo que recebe os atalhos: o que está em tela cheia, o do mouse, o destaque ou o único
function targetTile() {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl?.classList.contains('tile')) return fsEl;
  if (lastTile?.isConnected && !lastTile.classList.contains('thumb')) return lastTile;
  return document.querySelector('.tile.featured') || document.querySelector('#tiles .tile');
}

function showJoinError(text) {
  const el = $('#join-error');
  el.textContent = text;
  el.hidden = false;
  const b = $('#join-form button');
  b.disabled = false;
  b.textContent = 'Entrar na sala';
  $('#name').focus();
}

let toastTimer;
function toast(text, ms = 3000) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function safeGet(k) {
  try { return localStorage.getItem(k); } catch { return null; }
}
function safeSet(k, v) {
  try { localStorage.setItem(k, v); } catch {}
}
