// App update offer: asks the main process once per start whether GitHub has a newer release,
// then downloads and installs it when the user agrees (the app restarts into the new version).
import { Injectable, inject, signal } from '@angular/core';

import { Trpc } from './services';

export type AppUpdateState =
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'failed'; version: string; message: string };

@Injectable({ providedIn: 'root' })
export class AppUpdate {
  private readonly trpc = inject(Trpc).client;

  /** `null`: nothing to offer (latest version, not checked yet, or dismissed). */
  readonly state = signal<AppUpdateState | null>(null);

  /** Looks for a newer release; a failed check (offline, rate limit) stays silent. */
  async check(): Promise<void> {
    try {
      const version = await this.trpc.updates.check.mutate();
      if (version) this.state.set({ kind: 'available', version });
    } catch (e) {
      console.warn('update check failed', e);
    }
  }

  /** Downloads the offered update, then quits and installs it. */
  install(): void {
    const s = this.state();
    if (!s || s.kind === 'downloading') return;
    const version = s.version;
    this.state.set({ kind: 'downloading', version, percent: 0 });
    const fail = (message: string) => this.state.set({ kind: 'failed', version, message });
    this.trpc.updates.download.subscribe(undefined, {
      onData: (event) => {
        if (event.type === 'progress') this.state.set({ kind: 'downloading', version, percent: event.percent });
        else if (event.type === 'error') fail(event.message);
        else this.trpc.updates.install.mutate().catch((e: unknown) => fail(String(e)));
      },
      onError: (e) => fail(e.message),
    });
  }

  dismiss(): void {
    if (this.state()?.kind !== 'downloading') this.state.set(null);
  }
}
