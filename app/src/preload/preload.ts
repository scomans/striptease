// Preload: exposes the tRPC bridge and forwards the backend MessagePort to the page.
import { ipcRenderer } from 'electron';
import { exposeElectronTRPC } from 'electron-trpc/preload';

exposeElectronTRPC();

// MessagePorts cannot cross contextBridge; forward via window.postMessage instead.
ipcRenderer.on('backend-port', (event) => {
  window.postMessage('striptease:backend-port', '*', event.ports);
});
