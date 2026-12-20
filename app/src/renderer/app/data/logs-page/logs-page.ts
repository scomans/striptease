// Logs tab (PLAN Phase 8 / 4.10 "SKSE-Log-Tab", "Crash-Log-Viewer"): the SKSE plugin
// logs and crash logs of the profile, matched to the mod that wrote them and grouped by
// that mod's separator. A log opens in a viewer with a line filter; crash logs also get
// a short analysis (exception, modules of the call stack, plugins mentioned). "Freeze
// check" (PLAN Phase 9) collects what the logs show for a hang without a crash log.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import type { CrashSummary, FreezeReport, LogFileInfo } from '../../../../shared/backend-api';
import { AssetCheck } from '../asset-check/asset-check';
import { formatSize } from '../../shell/format';
import { Backend, Trpc } from '../../shell/services';
import { Workspace } from '../../shell/workspace';

const MAX_BYTES = 2 * 1024 * 1024;

interface Group {
  name: string;
  logs: LogFileInfo[];
}

@Component({
  selector: 'st-logs-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AssetCheck],
  templateUrl: './logs-page.html',
  styleUrl: './logs-page.css',
})
export class LogsPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly logs = signal<LogFileInfo[]>([]);
  readonly separators = signal<Map<string, string>>(new Map());
  readonly loading = signal(false);
  readonly error = signal('');
  readonly text = signal('');
  readonly kind = signal<'' | 'skse' | 'crash'>('');
  readonly grouped = signal(true);
  readonly selected = signal<LogFileInfo | null>(null);
  readonly content = signal<{ text: string; truncated: boolean } | null>(null);
  readonly crash = signal<CrashSummary | null>(null);
  readonly freeze = signal<FreezeReport | null>(null);
  readonly grep = signal('');
  readonly maxBytes = MAX_BYTES;
  readonly size = formatSize;
  private grepTimer?: ReturnType<typeof setTimeout>;
  private seq = 0;

  readonly visible = computed(() => {
    const t = this.text().trim().toLowerCase();
    const k = this.kind();
    return this.logs().filter(
      (l) => (!k || l.kind === k) && (!t || l.name.toLowerCase().includes(t) || (l.mod ?? '').toLowerCase().includes(t)),
    );
  });

  /** Crash logs first (newest first), then SKSE logs grouped by the separator of their mod. */
  readonly groups = computed<Group[]>(() => {
    const logs = this.visible();
    if (!this.grouped()) return [{ name: '', logs }];
    const seps = this.separators();
    const out = new Map<string, LogFileInfo[]>();
    for (const l of logs) {
      const g = l.kind === 'crash' ? 'Crash logs' : l.mod ? (seps.get(l.mod) ?? 'No separator') : 'Not matched to a mod';
      if (!out.has(g)) out.set(g, []);
      out.get(g)!.push(l);
    }
    const order = (n: string) => (n === 'Crash logs' ? 0 : n === 'Not matched to a mod' ? 2 : 1);
    return [...out.entries()].map(([name, logs]) => ({ name, logs })).sort((a, b) => order(a.name) - order(b.name));
  });

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
  }

  async load() {
    const s = this.ws.session();
    if (!s) return;
    this.loading.set(true);
    try {
      const b = await this.backend.ready;
      const logs = await b.skseLogs(s.handle);
      logs.sort((a, b) => (a.kind === b.kind ? b.modified - a.modified : a.kind === 'crash' ? -1 : 1));
      const mods = [...new Set(logs.map((l) => l.mod).filter((m): m is string => !!m))];
      const seps = await b.modSeparators(s.handle, mods);
      this.separators.set(new Map(mods.map((m, i) => [m, seps[i] ?? 'No separator'])));
      this.logs.set(logs);
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.loading.set(false);
    }
  }

  async toggleFreeze() {
    if (this.freeze()) {
      this.freeze.set(null);
      return;
    }
    const s = this.ws.session();
    if (!s) return;
    try {
      this.freeze.set(await (await this.backend.ready).freezeReport(s.handle));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  openByName(name: string) {
    const l = this.logs().find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (l) this.open(l);
    else this.error.set(`${name} is not in the list (reload).`);
  }

  time(ms: number): string {
    return new Date(ms).toLocaleTimeString();
  }

  open(l: LogFileInfo) {
    this.freeze.set(null);
    this.selected.set(l);
    this.crash.set(null);
    void this.read();
    if (l.kind === 'crash') void this.loadCrash(l);
  }

  private async loadCrash(l: LogFileInfo) {
    const s = this.ws.session();
    if (!s) return;
    try {
      const c = await (await this.backend.ready).crashSummary(s.handle, l.name);
      if (this.selected()?.path === l.path) this.crash.set(c);
    } catch {
      this.crash.set(null);
    }
  }

  setGrep(v: string) {
    this.grep.set(v);
    clearTimeout(this.grepTimer);
    this.grepTimer = setTimeout(() => void this.read(), 150);
  }

  private async read() {
    const s = this.ws.session();
    const l = this.selected();
    if (!s || !l) return;
    const seq = ++this.seq;
    this.content.set(null);
    try {
      const r = await (await this.backend.ready).readSkseLog(s.handle, l.name, this.grep().trim() || null, MAX_BYTES);
      if (seq === this.seq) this.content.set({ text: r.text, truncated: r.truncated });
    } catch (e) {
      if (seq === this.seq) this.content.set({ text: '', truncated: false });
      this.error.set((e as Error).message);
    }
  }

  openExternal(path: string) {
    void this.trpc.openTextFile.mutate(path).catch((e: Error) => this.error.set(e.message));
  }

  age(ms: number): string {
    const d = (Date.now() - ms) / 1000;
    if (d < 3600) return `${Math.max(1, Math.round(d / 60))} min`;
    if (d < 86400) return `${Math.round(d / 3600)} h`;
    return `${Math.round(d / 86400)} d`;
  }

  date(ms: number): string {
    return new Date(ms).toLocaleString();
  }
}
