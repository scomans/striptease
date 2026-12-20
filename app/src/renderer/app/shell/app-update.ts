// App updates: whether the app looks for a newer GitHub release at every start (asked once,
// on the first start; changeable in the settings), the check itself, and the offer that
// downloads and installs the update when the user agrees (the app restarts into it).
import { Injectable, inject, signal } from '@angular/core';

import { Trpc } from './services';

export type AppUpdateState =
  | { kind: 'ask' }
  | { kind: 'available'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'failed'; version: string; message: string };

/** Outcome of a check the user started in the settings. */
export type CheckResult = 'available' | 'latest' | 'failed';

@Injectable({ providedIn: 'root' })
export class AppUpdate {
  private readonly trpc = inject(Trpc).client;

  /** `null`: nothing to show (no question, latest version, not checked yet, or dismissed). */
  readonly state = signal<AppUpdateState | null>(null);
  /** Whether this build can update itself at all (not in development or unpacked builds). */
  readonly applies = signal(false);
  /** Check at every start; `undefined` until the user answered. */
  readonly automatic = signal<boolean | undefined>(undefined);

  /** At start: asks the first time, then checks only when the user turned automatic checks on. */
  async start(): Promise<void> {
    const [applies, settings] = await Promise.all([this.trpc.updates.applies.query(), this.trpc.settings.get.query()]);
    this.applies.set(applies);
    this.automatic.set(settings.autoUpdates);
    if (!applies) return;
    if (settings.autoUpdates === undefined) this.state.set({ kind: 'ask' });
    else if (settings.autoUpdates) await this.check();
  }

  /** Turns the check at start on or off (the first-start question and the settings). */
  async setAutomatic(on: boolean): Promise<void> {
    this.automatic.set(on);
    if (this.state()?.kind === 'ask') this.state.set(null);
    await this.trpc.settings.setAutoUpdates.mutate(on);
    if (on && !this.state()) await this.check();
  }

  /** Looks for a newer release; a failed check (offline, rate limit) shows no banner. */
  async check(): Promise<CheckResult> {
    try {
      const version = await this.trpc.updates.check.mutate();
      if (!version) return 'latest';
      if (this.state()?.kind !== 'downloading') this.state.set({ kind: 'available', version });
      return 'available';
    } catch (e) {
      console.warn('update check failed', e);
      return 'failed';
    }
  }

  /** Downloads the offered update, then quits and installs it. */
  install(): void {
    const s = this.state();
    if (!s || s.kind === 'ask' || s.kind === 'downloading') return;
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

  /** Hides the offer until the next start (the first-start question stays until answered). */
  dismiss(): void {
    const kind = this.state()?.kind;
    if (kind !== 'downloading' && kind !== 'ask') this.state.set(null);
  }
}
