// StreamaPraMim para Windows.
// Abre o site normal numa janela própria. A diferença para o navegador: ao compartilhar,
// dá para escolher QUALQUER janela (ex.: só o jogo) e mesmo assim mandar o som do PC.
const { app, BrowserWindow, session, desktopCapturer, ipcMain, shell, Menu } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

const SITE = process.env.STREAMA_URL || 'https://SEU-DOMINIO'; // troque pelo endereço do seu site antes de gerar o instalador
const ORIGIN = new URL(SITE).origin;
const isOurs = (url) => {
  try {
    return new URL(url).origin === ORIGIN;
  } catch {
    return false;
  }
};

// Link de sala aberto com o app (ex.: streamapramim://sala/abc ou o link https colado)
function roomUrlFrom(args) {
  for (const a of args) {
    if (isOurs(a)) return a;
    const m = /^streamapramim:\/\/sala\/([\w-]{1,40})/i.exec(a);
    if (m) return `${SITE}/?sala=${m[1]}`;
  }
  return null;
}

let win = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const url = roomUrlFrom(argv);
    if (url) win.loadURL(url);
  });
  if (process.defaultApp) app.setAsDefaultProtocolClient('streamapramim', process.execPath, [path.resolve(process.argv[1])]);
  else app.setAsDefaultProtocolClient('streamapramim');
  app.whenReady().then(start);
}

function start() {
  Menu.setApplicationMenu(null);
  const ses = session.defaultSession;

  // Só o nosso site pode pedir câmera, microfone e captura de tela
  ses.setPermissionRequestHandler((wc, permission, done, details) => {
    const ok = isOurs(details.requestingUrl || wc.getURL());
    done(ok && ['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen'].includes(permission));
  });
  ses.setPermissionCheckHandler((wc, permission, origin) => isOurs(origin) && ['media', 'display-capture', 'clipboard-sanitized-write', 'fullscreen'].includes(permission));

  // "Compartilhar tela": abre a nossa tela de escolha (janela ou tela + som)
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    if (!isOurs(request.securityOrigin || request.frame?.url || '')) return callback({});
    const choice = await pickSource().catch(() => null);
    if (!choice) return callback({});
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
    const source = sources.find((s) => s.id === choice.id);
    if (!source) return callback({});
    stopAppAudio();
    appAudio = { mode: choice.audio, error: null };
    // Só o som da janela escolhida: o capturador manda o áudio à parte; o vídeo vai sem áudio
    if (choice.audio === 'app') {
      const hwnd = /^window:(\d+):/.exec(source.id)?.[1];
      const err = hwnd ? await startAppAudio(hwnd) : 'não é uma janela';
      if (!err) return callback({ video: source });
      appAudio = { mode: 'system', error: err }; // não deu: manda o som do PC inteiro
    }
    callback(appAudio.mode === 'none' ? { video: source } : { video: source, audio: 'loopback' });
  });

  // O site pergunta como ficou o som desta transmissão e pede para parar o capturador
  ipcMain.handle('app-audio:status', (e) => (e.sender === win?.webContents ? appAudio : null));
  ipcMain.on('app-audio:stop', (e) => {
    if (e.sender === win?.webContents) stopAppAudio();
  });

  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: '#0f1115',
    title: 'StreamaPraMim',
    icon: path.join(__dirname, 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false, // transmissão não pode ficar lenta com a janela minimizada
    },
  });

  // Fica só no nosso site; o resto abre no navegador normal
  const external = (url) => {
    if (/^https?:\/\//.test(url) || url.startsWith('mailto:')) shell.openExternal(url);
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!isOurs(url)) {
      e.preventDefault();
      external(url);
    }
  });
  // Sem internet / site fora do ar: tela simples com "tentar de novo"
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = carregamento cancelado (normal ao trocar de página)
    win.loadFile(path.join(__dirname, 'offline.html'), { query: { url, site: SITE } });
  });

  win.loadURL(roomUrlFrom(process.argv) || `${SITE}/?ref=app`);
}

// ---- Som só da janela escolhida (capturador appaudio.exe) ----
// O capturador acha o programa dono da janela e grava só o som dele (e dos processos filhos),
// em PCM 16 bits / 48 kHz / estéreo pelo stdout. Repassamos para a página em pedaços.
let appAudio = { mode: 'none', error: null };
let appAudioProc = null;
const APPAUDIO_EXE = app.isPackaged
  ? path.join(process.resourcesPath, 'appaudio.exe')
  : path.join(__dirname, 'build', 'appaudio', 'appaudio.exe');

function startAppAudio(hwnd) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      resolve(err);
    };
    let proc;
    try {
      proc = spawn(APPAUDIO_EXE, [hwnd], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return done('capturador não encontrado');
    }
    appAudioProc = proc;
    let rest = Buffer.alloc(0);
    proc.stdout.on('data', (chunk) => {
      if (appAudioProc !== proc || !win || win.isDestroyed()) return;
      // Manda só quadros inteiros (4 bytes = esquerda + direita em 16 bits)
      const all = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const whole = all.length - (all.length % 4);
      rest = all.subarray(whole);
      if (whole) win.webContents.send('app-audio:data', all.subarray(0, whole));
    });
    let errText = '';
    proc.stderr.on('data', (d) => {
      errText += d;
      if (/READY/.test(errText)) done(null);
      const m = /ERROR (.*)/.exec(errText);
      if (m) done(m[1].trim());
    });
    proc.on('error', () => done('capturador não encontrado'));
    proc.on('exit', () => {
      done('o capturador fechou');
      if (appAudioProc === proc) appAudioProc = null;
    });
    setTimeout(() => done('o capturador não respondeu'), 5000);
  });
}

function stopAppAudio() {
  const p = appAudioProc;
  appAudioProc = null;
  if (!p) return;
  try { p.stdin.end(); } catch {}
  setTimeout(() => { try { p.kill(); } catch {} }, 1000);
}
app.on('before-quit', stopAppAudio);

// ---- Tela de escolha (janela/tela + som) ----
let picker = null;
function pickSource() {
  if (picker) {
    picker.focus();
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      ipcMain.removeHandler('picker:sources');
      ipcMain.removeAllListeners('picker:choose');
      resolve(v);
      if (picker && !picker.isDestroyed()) picker.close();
      picker = null;
    };
    picker = new BrowserWindow({
      parent: win,
      modal: true,
      width: 860,
      height: 640,
      minWidth: 560,
      minHeight: 420,
      backgroundColor: '#0f1115',
      title: 'O que você quer transmitir?',
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    ipcMain.handle('picker:sources', async () => {
      const own = new Set([win, picker].filter((w) => w && !w.isDestroyed()).map((w) => w.getMediaSourceId()));
      const list = await desktopCapturer.getSources({
        types: ['window', 'screen'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true,
      });
      return list
        // Esconde as janelas do próprio app (transmitir a si mesmo vira um túnel infinito)
        .filter((s) => !own.has(s.id))
        .map((s) => ({
          id: s.id,
          name: s.name,
          screen: s.id.startsWith('screen:'),
          thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
          icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : '',
        }));
    });
    ipcMain.on('picker:choose', (_e, v) => finish(v && typeof v.id === 'string' ? { id: v.id, audio: ['app', 'system', 'none'].includes(v.audio) ? v.audio : 'system' } : null));
    picker.on('closed', () => finish(null));
    picker.once('ready-to-show', () => picker.show());
    picker.loadFile(path.join(__dirname, 'picker.html'));
  });
}

app.on('window-all-closed', () => app.quit());
