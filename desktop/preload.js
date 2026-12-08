// Avisa o site que ele está rodando dentro do app e entrega o som "só desta janela"
const { contextBridge, ipcRenderer } = require('electron');

let onData = null;
ipcRenderer.on('app-audio:data', (_e, chunk) => {
  if (onData) onData(chunk);
});

contextBridge.exposeInMainWorld('streamaDesktop', {
  version: '1.1.0',
  systemAudio: true, // qualquer janela pode ir com som
  appAudio: {
    // Como ficou o som da transmissão que acabou de começar: { mode: 'app' | 'system' | 'none', error }
    status: () => ipcRenderer.invoke('app-audio:status'),
    // Recebe pedaços de áudio PCM 16 bits / 48 kHz / estéreo (Uint8Array)
    onData: (cb) => {
      onData = typeof cb === 'function' ? cb : null;
    },
    stop: () => {
      onData = null;
      ipcRenderer.send('app-audio:stop');
    },
  },
});
