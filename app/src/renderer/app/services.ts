// Connections to the main process (tRPC) and the backend (MessagePort RPC), and themes.
import { DOCUMENT, Injectable, inject, signal } from '@angular/core';
import { createTRPCClient } from '@trpc/client';
import { ipcLink } from 'electron-trpc/renderer';

import type { AppRouter } from '../../main/router';
import type { ThemeInfo } from '../../shared/app-api';
import type { BackendApi } from '../../shared/backend-api';
import { type Client, createClient } from '../../shared/rpc';

@Injectable({ providedIn: 'root' })
export class Trpc {
  readonly client = createTRPCClient<AppRouter>({ links: [ipcLink()] });
}

function backendPort(): Promise<MessagePort> {
  return new Promise((resolve) => {
    window.addEventListener('message', function handler(e) {
      if (e.data !== 'striptease:backend-port' || !e.ports[0]) return;
      window.removeEventListener('message', handler);
      resolve(e.ports[0]);
    });
  });
}

/** Typed client for the backend in the utility process. */
@Injectable({ providedIn: 'root' })
export class Backend {
  private readonly port = backendPort();
  readonly ready: Promise<Client<BackendApi>> = this.port.then((port) => {
    port.start();
    return createClient<BackendApi>({
      post: (m) => port.postMessage(m),
      onMessage: (h) => port.addEventListener('message', (e) => h(e.data)),
    });
  });
}

const THEME_LINK_ID = 'st-theme';

/**
 * Loads themes through the `striptease-theme://` protocol. A theme's CSS is linked after
 * the built-in styles, so its `--st-*` overrides win. The row height is read back from
 * the variables because VirtualList needs it as a number.
 */
@Injectable({ providedIn: 'root' })
export class Themes {
  private readonly doc = inject(DOCUMENT);
  private readonly trpc = inject(Trpc).client;

  readonly available = signal<ThemeInfo[]>([]);
  readonly current = signal('dark');
  readonly rowHeight = signal(24);

  async init(): Promise<void> {
    const [themes, settings] = await Promise.all([this.trpc.themes.list.query(), this.trpc.settings.get.query()]);
    this.available.set(themes);
    await this.apply(themes.some((t) => t.id === settings.theme) ? settings.theme : 'dark');
  }

  async select(id: string): Promise<void> {
    await this.apply(id);
    await this.trpc.settings.setTheme.mutate(id);
  }

  private apply(id: string): Promise<void> {
    let link = this.doc.getElementById(THEME_LINK_ID) as HTMLLinkElement | null;
    if (!link) {
      link = this.doc.createElement('link');
      link.id = THEME_LINK_ID;
      link.rel = 'stylesheet';
      this.doc.head.appendChild(link);
    }
    const loaded = new Promise<void>((resolve) => {
      link.onload = () => resolve();
      link.onerror = () => resolve();
    });
    link.href = `striptease-theme://${id}/theme.css`;
    this.current.set(id);
    return loaded.then(() => this.readMetrics());
  }

  private readMetrics() {
    const raw = getComputedStyle(this.doc.documentElement).getPropertyValue('--st-row-height');
    const px = Number.parseFloat(raw);
    this.rowHeight.set(Number.isFinite(px) && px > 0 ? px : 24);
  }
}
