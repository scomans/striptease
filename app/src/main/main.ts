// Main process: window, protocols, tRPC (Electron features) and wiring of the backend port.
//
// Flags:
//   --selftest   open $STRIPTEASE_INSTANCE, measure, check MCP, print a JSON report, quit
//   --bench      run the VirtualList benchmark, print a JSON report, quit
// STRIPTEASE_SCREENSHOT=<file.png> saves a screenshot when the report arrives; in normal
// mode, STRIPTEASE_SCREENSHOT_AFTER_MS=<ms> takes it after that delay and quits (UI checks).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BrowserWindow, MessageChannelMain, type WebContents, app, shell, utilityProcess } from 'electron';
import { createIPCHandler } from 'electron-trpc/main';

import type { StartMode } from '../shared/app-api';
import type { McpInfo } from '../shared/backend-api';
import { APP_SCHEME, Themes, handleProtocols, registerSchemes } from './protocols';
import { createRouter } from './router';
import { InstanceStore, SettingsStore, configDir } from './store';
import { TerminalWindow } from './terminal-window';
import { Updater } from './updater';

const mode: StartMode = process.argv.includes('--selftest') ? 'selftest' : process.argv.includes('--bench') ? 'bench' : 'normal';
const headless = mode !== 'normal';

// Keep Chromium's profile next to our own config (also isolates tests).
const customConfig = !!process.env.STRIPTEASE_CONFIG_DIR;
app.setPath('userData', configDir());
registerSchemes();
// Windows shows notifications only for the id of the installed shortcut (`appId` in electron-builder.yml).
if (process.platform === 'win32' && !process.defaultApp) app.setAppUserModelId('io.github.scomans.striptease');

// nxm:// links (PLAN Phase 6): the browser starts the app with the link as argument. A
// running app gets it through the single-instance lock; the new process quits.
const nxmArg = (argv: readonly string[]) => argv.find((a) => /^nxm:\/\//i.test(a));
const pendingNxm: string[] = [];
let mainWindow: BrowserWindow | undefined;
let forwardNxm: ((url: string) => void) | undefined;
function onNxm(url: string): void {
  if (forwardNxm) forwardNxm(url);
  else pendingNxm.push(url);
}
function focusMainWindow(): void {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.focus();
}
const secondInstance = !headless && !app.requestSingleInstanceLock();
if (!headless) {
  if (secondInstance) {
    app.quit();
  } else {
    app.on('second-instance', (_event, argv) => {
      const url = nxmArg(argv);
      if (url) onNxm(url);
      focusMainWindow();
    });
  }
}
const firstNxm = nxmArg(process.argv);
if (firstNxm) pendingNxm.push(firstNxm);

/** The command line that opens this app with a link (registered on the user's click). */
function nxmCommand(): string[] {
  // A packaged app is its own executable; in development Electron runs the app folder.
  // `process.defaultApp` marks the latter (`app.isPackaged` is true there too in Electron 45).
  // An AppImage runs from a temporary mount; the link must start the AppImage file itself.
  const exe = process.env.APPIMAGE || process.execPath;
  const base = process.defaultApp ? [process.execPath, app.getAppPath()] : [exe];
  return process.platform === 'linux' ? [...base, '--ozone-platform=x11'] : base;
}

async function checkMcp(info: McpInfo, instanceDir: string) {
  const client = new Client({ name: 'striptease-selftest', version: '0.0.1' });
  const transport = new StreamableHTTPClientTransport(new URL(info.url), {
    requestInit: { headers: { Authorization: `Bearer ${info.token}` } },
  });
  const t0 = performance.now();
  await client.connect(transport);
  const tools = await client.listTools();
  const result = await client.callTool({ name: 'tree_stats', arguments: { instanceDir } });
  const ms = performance.now() - t0;
  await client.close();
  const content = result.content as { type: string; text: string }[];
  return { tools: tools.tools.map((t) => t.name), ms, treeStats: JSON.parse(content[0]?.text ?? 'null') as unknown };
}

/** Web links go to the system browser; any other navigation out of the app is dropped. */
function keepInApp(contents: WebContents) {
  contents.on('will-navigate', (event, url) => {
    if (new URL(url).protocol === `${APP_SCHEME}:`) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
}

async function createWindow() {
  const themes = new Themes([join(configDir(), 'themes'), join(__dirname, 'themes')]);
  handleProtocols(join(__dirname, 'renderer'), themes);
  const settings = new SettingsStore();

  const icon = join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    // Pages are laid out down to this size; the wide lists scroll sideways below theirs.
    minWidth: 600,
    minHeight: 480,
    show: false,
    backgroundColor: '#15161a',
    title: 'S.T.R.I.P.T.E.A.S.E.',
    icon,
    // The app has its own navigation; the default menu stays reachable with Alt for its shortcuts.
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Measurements in the hidden window must not be throttled.
      backgroundThrottling: !headless,
    },
  });
  mainWindow = win;
  win.once('closed', () => (mainWindow = undefined));
  // The detached terminal is the only window a page may open: web links go to the system
  // browser, the rest is dropped.
  const terminalWindow = new TerminalWindow(settings, icon);
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    const options = terminalWindow.options(url, frameName);
    if (options) return { action: 'allow', overrideBrowserWindowOptions: options };
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  keepInApp(win.webContents);
  win.webContents.on('did-create-window', (child) => {
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    keepInApp(child.webContents);
    terminalWindow.attach(win, child);
  });
  // Measurements need a visible window: hidden ones get almost no animation frames.
  win.once('ready-to-show', () => (headless ? win.showInactive() : win.show()));

  // Backend: utility process with a direct MessagePort to the renderer.
  const backend = utilityProcess.fork(join(__dirname, 'utility.js'), [], {
    serviceName: 'striptease-backend',
    env: {
      ...process.env,
      STRIPTEASE_CONFIG_DIR: configDir(),
      // A custom config folder gets its own keyring entry (tests never see the real key).
      STRIPTEASE_CUSTOM_CONFIG: customConfig ? '1' : '',
      STRIPTEASE_NXM_COMMAND: JSON.stringify(nxmCommand()),
      // Long native jobs (apply, analysis, installs) each hold a libuv pool thread; the
      // default of 4 leaves too little room for the calls that must stay responsive.
      UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '12',
    },
  });
  forwardNxm = (url) => backend.postMessage({ kind: 'nxm', url });
  for (const url of pendingNxm.splice(0)) forwardNxm(url);
  let mcpInfo: McpInfo | undefined;
  backend.on('message', (m: { mcp?: McpInfo }) => {
    if (m.mcp) mcpInfo = m.mcp;
  });

  createIPCHandler({
    router: createRouter({
      mode,
      defaultInstance: process.env.STRIPTEASE_INSTANCE ?? '',
      instances: new InstanceStore(),
      settings,
      themes,
      terminalWindow,
      // Development runs Electron on the app folder (`process.defaultApp`), which has no feed.
      updater: new Updater(mode === 'normal' && !process.defaultApp),
      focusMainWindow,
      onReport: async (kind, report) => {
        const r = report as { instance?: string };
        const mcp =
          kind === 'selftest' && mcpInfo && r.instance
            ? await checkMcp(mcpInfo, r.instance).catch((e: unknown) => ({ error: String(e) }))
            : undefined;
        console.log(JSON.stringify({ kind, ...r, mcp }, null, 2));
        const shot = process.env.STRIPTEASE_SCREENSHOT;
        if (shot) writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        if (headless) setTimeout(() => app.quit(), 100);
      },
    }),
    // We expose electron-trpc from our own preload; only our bundle may call it.
    preload: false,
    allow: (event) => event.senderFrame?.url.startsWith(`${APP_SCHEME}://`) ?? false,
  });

  // A fresh channel per page load, so reloading the window reconnects to the backend.
  // The terminal gets a channel of its own, so its stream never waits behind list slices.
  win.webContents.on('did-finish-load', () => {
    const { port1, port2 } = new MessageChannelMain();
    backend.postMessage(null, [port2]);
    win.webContents.postMessage('backend-port', null, [port1]);
    const term = new MessageChannelMain();
    backend.postMessage({ kind: 'terminal' }, [term.port2]);
    win.webContents.postMessage('terminal-port', null, [term.port1]);
  });

  const shotAfter = Number(process.env.STRIPTEASE_SCREENSHOT_AFTER_MS ?? 0);
  if (mode === 'normal' && shotAfter > 0 && process.env.STRIPTEASE_SCREENSHOT) {
    const file = process.env.STRIPTEASE_SCREENSHOT;
    win.webContents.once('did-finish-load', () =>
      setTimeout(async () => {
        writeFileSync(file, (await win.webContents.capturePage()).toPNG());
        app.quit();
      }, shotAfter),
    );
  }

  await win.loadURL(`${APP_SCHEME}://bundle/index.html`);
}

if (!secondInstance) app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
