// Preload: exposes the tRPC bridge and forwards the backend and terminal MessagePorts.
import { ipcRenderer } from 'electron';
import { exposeElectronTRPC } from 'electron-trpc/preload';

exposeElectronTRPC();

// MessagePorts cannot cross contextBridge; forward via window.postMessage instead.
for (const name of ['backend-port', 'terminal-port']) {
  ipcRenderer.on(name, (event) => {
    window.postMessage(`striptease:${name}`, '*', event.ports);
  });
}
