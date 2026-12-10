// Executables editor and launcher (PLAN Phase 4): MO2's `[customExecutables]` with the
// profile's output mods, SKSE/SKSEVR as the default, and a Run button that starts the
// program through `striptease-launch` with the profile's mods.
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';

import type { Executable, LaunchInfo } from '../../../shared/backend-api';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

const EMPTY: Executable = {
  title: '',
  binary: '',
  arguments: '',
  workingDirectory: null,
  steamAppId: '',
  hide: false,
  toolbar: false,
  outputMod: null,
  cpuAffinity: '',
};

@Component({
  selector: 'st-executables-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="st-toolbar">
      <strong>Executables</strong>
      <span class="muted">profile {{ ws.session()?.profile }}</span>
      <span class="st-spacer"></span>
      <button class="st-button" [disabled]="readOnly()" (click)="add()">Add</button>
      <button class="st-button" [disabled]="readOnly()" title="Add SKSE, the game and its launcher if missing" (click)="addDefaults()">
        Add defaults
      </button>
      <button class="st-button primary" [disabled]="readOnly() || !dirty()" (click)="save()">Save</button>
    </div>
    @if (error()) {
      <div class="st-banner msg">
        {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
      </div>
    }
    @if (info()) {
      <div class="st-banner msg ok">{{ info() }}</div>
    }
    <div class="body">
      <div class="list">
        @for (e of list(); track $index; let k = $index) {
          <div class="exe" [class.selected]="k === current()" tabindex="0" (click)="current.set(k)" (keydown.enter)="current.set(k)">
            <div class="exe-main">
              <strong>{{ e.title || '(untitled)' }}</strong>
              @if (k === 0) {
                <span class="st-badge" title="The first entry is the default">default</span>
              }
              @if (e.exists === false) {
                <span class="st-badge bad" title="The program file does not exist">missing</span>
              }
              <div class="muted mono small">{{ e.binary }}</div>
            </div>
            <button
              class="st-button"
              [disabled]="dirty() || e.exists === false || !e.title"
              [title]="dirty() ? 'Save first' : 'Start with the mods of this profile'"
              (click)="$event.stopPropagation(); run(e)"
            >
              Run
            </button>
          </div>
        } @empty {
          <p class="muted">No executables yet. "Add defaults" adds SKSE and the game.</p>
        }
      </div>
      @if (selectedExe(); as e) {
        <form class="editor" (submit)="$event.preventDefault()">
          <label>Title <input class="st-input" [value]="e.title" (input)="patch({ title: $any($event.target).value })" /></label>
          <label
            >Program
            <span class="row">
              <input class="st-input mono grow" [value]="e.binary" (input)="patch({ binary: $any($event.target).value })" />
              <button type="button" class="st-button" (click)="pickBinary()">Browse…</button>
            </span>
          </label>
          <label
            >Arguments <input class="st-input mono" [value]="e.arguments" (input)="patch({ arguments: $any($event.target).value })"
          /></label>
          <label
            >Working folder
            <span class="row">
              <input
                class="st-input mono grow"
                [value]="e.workingDirectory ?? ''"
                placeholder="the program's folder"
                (input)="patch({ workingDirectory: $any($event.target).value || null })"
              />
              <button type="button" class="st-button" (click)="pickCwd()">Browse…</button>
            </span>
          </label>
          <label
            >Output mod
            <select class="st-select" (change)="patch({ outputMod: $any($event.target).value || null })">
              <option value="" [selected]="!e.outputMod">Overwrite folder</option>
              @for (m of modNames(); track m) {
                <option [value]="m" [selected]="m === e.outputMod">{{ m }}</option>
              }
            </select>
            <span class="muted small">New files the program writes go here (e.g. BodySlide or Nemesis output). Stored per profile.</span>
          </label>
          <label
            >Steam app ID
            <input
              class="st-input"
              [value]="e.steamAppId"
              placeholder="the game's"
              (input)="patch({ steamAppId: $any($event.target).value })"
            />
          </label>
          <label
            >CPU affinity
            <input
              class="st-input"
              [value]="e.cpuAffinity"
              placeholder="all CPUs, or e.g. 0-7 or 0,2,4"
              (input)="patch({ cpuAffinity: $any($event.target).value })"
            />
            <span class="muted small">The program and everything it starts run only on these CPUs (stored by S.T.R.I.P.T.E.A.S.E.).</span>
          </label>
          <label class="check"
            ><input type="checkbox" [checked]="e.hide" (change)="patch({ hide: $any($event.target).checked })" /> Hide in MO2's list</label
          >
          <div class="row">
            <button type="button" class="st-button" [disabled]="current() === 0" (click)="moveUp()">Make default / move up</button>
            <span class="st-spacer"></span>
            <button type="button" class="st-button danger" (click)="removeCurrent()">Remove</button>
          </div>
        </form>
      }
    </div>
    @if (launches().length) {
      <div class="launches">
        <h3>Started from here</h3>
        @for (l of launches(); track l.pid) {
          <div class="launch">
            <span>{{ l.title }}</span>
            <span class="muted">{{ l.profile }}</span>
            <span [class.bad]="l.exitCode !== null && l.exitCode !== 0">
              {{ l.exitCode === null ? 'running (pid ' + l.pid + ')' : 'exited with ' + l.exitCode }}
            </span>
            @if (l.error) {
              <span class="bad">{{ l.error }}</span>
            }
            @if (l.overwriteRules; as o) {
              <span class="muted" title="Overwrite rules applied after the program exited">
                overwrite rules: {{ o.moved }} moved, {{ o.discarded }} discarded
              </span>
            }
            @if (l.pluginsSwitchedOff; as off) {
              <span class="bad" [title]="switchedOffText(off)">{{ off.length }} plugins were switched off while it ran</span>
            }
            <span class="muted mono small">{{ l.log }}</span>
          </div>
        }
      </div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-height: 0;
    }
    .msg {
      margin: var(--st-space-2) var(--st-space-3) 0;
    }
    .msg.ok {
      background: color-mix(in srgb, var(--st-color-success) 18%, transparent);
    }
    .body {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(320px, 1fr) minmax(360px, 1.2fr);
      gap: var(--st-space-3);
      padding: var(--st-space-3);
      overflow: auto;
    }
    /* Narrow window: the editor goes below the list. */
    @media (max-width: 780px) {
      .body {
        grid-template-columns: minmax(0, 1fr);
        align-content: start;
      }
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .exe {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-2);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .exe.selected {
      border-color: var(--st-color-accent);
      background: var(--st-color-selection);
    }
    .exe-main {
      flex: 1;
      min-width: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
      overflow-wrap: anywhere;
    }
    .editor {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
    }
    .editor label {
      display: flex;
      flex-direction: column;
      gap: 2px;
      color: var(--st-color-fg-muted);
    }
    .editor label.check {
      flex-direction: row;
      align-items: center;
      gap: var(--st-space-1);
    }
    .editor .st-input,
    .editor .st-select {
      color: var(--st-color-fg);
    }
    .row {
      display: flex;
      gap: var(--st-space-2);
      align-items: center;
    }
    .grow {
      flex: 1;
    }
    .bad {
      color: var(--st-color-danger);
    }
    /* Angular drops the whitespace between the title and the badges. */
    .exe-main .st-badge {
      margin-left: var(--st-space-2);
      vertical-align: 1px;
    }
    .st-badge.bad {
      background: color-mix(in srgb, var(--st-color-danger) 25%, transparent);
      color: var(--st-color-fg);
    }
    .launches {
      flex: none;
      max-height: 30%;
      overflow: auto;
      border-top: 1px solid var(--st-color-border);
      padding: var(--st-space-2) var(--st-space-3);
      background: var(--st-color-surface);
    }
    .launch {
      display: flex;
      gap: var(--st-space-3);
      align-items: baseline;
    }
    h3 {
      margin: 0 0 var(--st-space-1);
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
      text-transform: uppercase;
    }
  `,
})
export class ExecutablesPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly list = signal<Executable[]>([]);
  readonly current = signal(0);
  readonly dirty = signal(false);
  readonly error = signal('');
  readonly info = signal('');
  readonly modNames = signal<string[]>([]);
  readonly launches = signal<LaunchInfo[]>([]);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly selectedExe = computed(() => this.list()[this.current()] ?? null);
  private timer?: ReturnType<typeof setInterval>;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      if (s) untracked(() => void this.load());
    });
    this.timer = setInterval(() => void this.refreshLaunches(), 2000);
    inject(DestroyRef).onDestroy(() => clearInterval(this.timer));
  }

  private async load() {
    const s = this.ws.session();
    if (!s || this.dirty()) return;
    const b = await this.backend.ready;
    try {
      this.list.set(await b.listExecutables(s.instanceDir, s.profile));
      this.modNames.set(await b.modNames(s.handle));
    } catch (e) {
      this.error.set((e as Error).message);
    }
    void this.refreshLaunches();
  }

  private async refreshLaunches() {
    this.launches.set(await (await this.backend.ready).launches());
  }

  switchedOffText(off: NonNullable<LaunchInfo['pluginsSwitchedOff']>): string {
    return off.map((o) => (o.mod ? `${o.plugin} (${o.mod})` : o.plugin)).join('\n');
  }

  patch(p: Partial<Executable>) {
    const k = this.current();
    this.list.update((l) => l.map((e, i) => (i === k ? { ...e, ...p } : e)));
    this.dirty.set(true);
  }

  add() {
    this.list.update((l) => [...l, { ...EMPTY, title: 'New program' }]);
    this.current.set(this.list().length - 1);
    this.dirty.set(true);
  }

  async addDefaults() {
    const s = this.ws.session();
    if (!s) return;
    const defaults = await (await this.backend.ready).defaultExecutables(s.instanceDir);
    const have = new Set(this.list().map((e) => e.binary.toLowerCase().replaceAll('\\', '/')));
    const missing = defaults.filter((d) => !have.has(d.binary.toLowerCase().replaceAll('\\', '/')));
    if (!missing.length) {
      this.info.set('All defaults are already in the list.');
      setTimeout(() => this.info.set(''), 3000);
      return;
    }
    // SKSE goes first (the default), the rest to the end.
    const skse = missing.filter((d) => /skse/i.test(d.title));
    const rest = missing.filter((d) => !/skse/i.test(d.title));
    this.list.update((l) => [...skse, ...l, ...rest]);
    this.dirty.set(true);
  }

  moveUp() {
    const k = this.current();
    if (k === 0) return;
    this.list.update((l) => {
      const next = l.slice();
      [next[k - 1], next[k]] = [next[k]!, next[k - 1]!];
      return next;
    });
    this.current.set(k - 1);
    this.dirty.set(true);
  }

  removeCurrent() {
    const k = this.current();
    this.list.update((l) => l.filter((_, i) => i !== k));
    this.current.set(Math.max(0, k - 1));
    this.dirty.set(true);
  }

  async pickBinary() {
    const d = await this.trpc.pickFile.mutate({
      title: 'Program (.exe)',
      filters: [{ name: 'Programs', extensions: ['exe', 'bat', 'cmd', 'jar'] }],
    });
    if (d) this.patch({ binary: d });
  }

  async pickCwd() {
    const d = await this.trpc.pickFolder.mutate({ title: 'Working folder' });
    if (d) this.patch({ workingDirectory: d });
  }

  async save() {
    const s = this.ws.session();
    if (!s) return;
    const titles = this.list().map((e) => e.title.trim());
    if (titles.some((t) => !t)) return this.error.set('Every executable needs a title.');
    if (new Set(titles).size !== titles.length) return this.error.set('Titles must be unique.');
    this.error.set('');
    try {
      await (await this.backend.ready).saveExecutables(s.instanceDir, s.profile, this.list());
      this.dirty.set(false);
      this.ws.executablesSeq.update((n) => n + 1);
      this.info.set('Saved.');
      setTimeout(() => this.info.set(''), 2000);
      await this.load();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    }
  }

  async run(e: Executable) {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    try {
      await (await this.backend.ready).launch(s.instanceDir, s.profile, e.title);
      await this.refreshLaunches();
    } catch (err) {
      this.error.set((err as Error).message);
    }
  }
}
