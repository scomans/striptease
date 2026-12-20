// Installing mods (PLAN Phase 5): the service that runs installs one after another
// through the install dialog and the FOMOD wizard, and keeps review and import state.
import { Injectable, inject, signal } from '@angular/core';

import type { BackendApi, FomodImportOffer, GroupChoice, InstallResult, ModRow, ReviewEntry } from '../../../shared/backend-api';
import type { Client } from '../../../shared/rpc';
import { FomodWizardDialog, type WizardData, type WizardResult } from './fomod-wizard-dialog/fomod-wizard-dialog';
import { InstallDialog, type InstallChoice, type InstallDialogData } from './install-dialog/install-dialog';
import { PluginPlacementDialog, type PluginPlacementData } from './plugin-placement-dialog/plugin-placement-dialog';
import { Dialogs } from '../shell/dialogs';
import { Backend } from '../shell/services';
import { Pages } from '../shell/pages';
import { Workspace } from '../shell/workspace';

export interface Placement {
  target?: number;
  into?: number;
}

/** Runs installs (one after another) and keeps review and import state. */
@Injectable({ providedIn: 'root' })
export class Installer {
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  private readonly pages = inject(Pages);
  private readonly dialogs = inject(Dialogs);

  /** Installer options to review (re-evaluation after installs and removals). */
  readonly review = signal<ReviewEntry[]>([]);
  readonly importOffer = signal<FomodImportOffer | null>(null);
  /** Status line while working ("Installing x (2/3)…"). */
  readonly busy = signal('');
  /** Increases when downloads change (installed markers). */
  readonly downloadsSeq = signal(0);
  /** Mods installed in the current run that the AI CLI should sort into the list. */
  private toPlace: string[] = [];

  private async api(): Promise<Client<BackendApi>> {
    return this.backend.ready;
  }

  private handle(): number | undefined {
    return this.ws.session()?.handle;
  }

  async refreshReview(): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    try {
      this.review.set(await (await this.api()).fomodReview(h));
    } catch {
      this.review.set([]);
    }
  }

  async loadImportOffer(): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    try {
      this.importOffer.set(await (await this.api()).fomodImportOffer(h));
    } catch {
      this.importOffer.set(null);
    }
  }

  async answerImport(accept: boolean): Promise<number> {
    const h = this.handle();
    this.importOffer.set(null);
    if (h === undefined) return 0;
    const n = (await this.ws.edit(async () => (await this.api()).fomodImport(h, accept))) ?? 0;
    if (accept) void this.refreshReview();
    return n;
  }

  /**
   * Installs archives one after another at a list position: each one lands behind the
   * previous one. Returns the last result (undefined if nothing was installed).
   */
  async install(files: string[], place: Placement = {}): Promise<InstallResult | undefined> {
    let last: InstallResult | undefined;
    let next: Placement = place;
    this.toPlace = [];
    try {
      for (const [k, file] of files.entries()) {
        const label = file.split(/[\\/]/).pop() ?? file;
        this.busy.set(files.length > 1 ? `Installing ${label} (${k + 1}/${files.length})…` : `Installing ${label}…`);
        const r = await this.installOne(file, next);
        if (r) {
          last = r;
          if (r.index !== null && r.index !== undefined) next = { target: r.index + 1 };
        }
      }
    } finally {
      this.busy.set('');
    }
    if (last) void this.refreshReview();
    // One AI CLI run for all mods of this run that should be sorted in.
    const placeNames = this.toPlace;
    this.toPlace = [];
    if (placeNames.length) void this.ws.runInTerminal({ task: 'place-new-mods', args: placeNames });
    return last;
  }

  /** Reinstalls a mod from its download (FOMOD: with its recorded choices). */
  async reinstall(row: Pick<ModRow, 'index' | 'name'>): Promise<InstallResult | undefined> {
    const h = this.handle();
    if (h === undefined) return undefined;
    const api = await this.api();
    const rec = await api.fomodRecord(h, row.index);
    if (!rec.archive || !rec.archiveExists) {
      this.ws.editError.set(
        rec.archive
          ? `The download ${rec.archive} is not in the downloads folder.`
          : `${row.name} has no known download to reinstall from.`,
      );
      return undefined;
    }
    try {
      this.busy.set(`Reinstalling ${row.name}…`);
      const r = await this.installOne(rec.archive, {}, row.name);
      if (r) void this.refreshReview();
      return r;
    } finally {
      this.busy.set('');
    }
  }

  /** Installs a downloaded update over a mod by hand (installer choices needed). */
  async installUpdate(file: string, modName: string): Promise<InstallResult | undefined> {
    // `installOne` shows the busy text while it installs (not while the dialogs are open).
    const r = await this.installOne(file, {}, modName);
    if (r) void this.refreshReview();
    return r;
  }

  /** Activates the plugins of an installed mod (if it is enabled) and places them. */
  private async activatePlugins(mod: string, names: string[], place: boolean): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    const api = await this.api();
    const before = this.busy();
    this.busy.set(place ? 'Activating the plugins and sorting them in with LOOT…' : 'Activating the plugins…');
    const res = await this.ws.edit(() => api.addPlugins(h, names, place));
    this.busy.set(before);
    if (res?.error) this.ws.editError.set(`The plugins are active, but LOOT could not place them: ${res.error}`);
    this.ws.afterEdit(undefined, 0);
    if (res?.plugins?.length) {
      const show = await this.dialogs.open<'show', PluginPlacementData>(PluginPlacementDialog, { mod, result: res });
      if (show) {
        this.pages.showPlugins(res.plugins.map((p) => p.name));
      }
    }
  }

  private async installOne(file: string, place: Placement, reinstall?: string): Promise<InstallResult | undefined> {
    const h = this.handle();
    if (h === undefined) return undefined;
    const api = await this.api();
    const info = await this.ws.edit(() => api.inspectArchive(h, file));
    if (!info) return undefined;
    if (info.kind === 'broken' || info.kind === 'empty') {
      this.ws.editError.set(`${info.file}: ${info.kind === 'empty' ? 'the archive is empty' : 'the archive cannot be read'}.`);
      return undefined;
    }
    const names = await api.modNames(h);
    const choice = await this.dialogs.open<InstallChoice, InstallDialogData>(InstallDialog, {
      info,
      names,
      reinstall,
      placed: place.target !== undefined || place.into !== undefined,
    });
    if (!choice) return undefined;
    // Download tags linked to a separator place new mods there (and may enable them).
    let tagEnable = false;
    if (!reinstall && choice.mode === 'new' && place.target === undefined && place.into === undefined && !/[\\/]/.test(file)) {
      const t = await api.downloadInstallTarget(h, file);
      place = { target: t.target, into: t.into };
      tagEnable = t.enable;
    }
    let wizard: number | undefined;
    let choices: GroupChoice[] | undefined;
    let saveOnly = false;
    if (choice.wizard) {
      const view = await this.ws.edit(() => api.fomodOpen(h, file, choice.mode === 'new' ? undefined : choice.name));
      if (!view) return undefined;
      const dir = this.ws.session()?.instanceDir;
      const suggestion = dir ? ((await api.fomodSuggestions(dir))[choice.name] ?? null) : null;
      const res = await this.dialogs.open<WizardResult, WizardData>(FomodWizardDialog, {
        view,
        canSaveOnly: choice.mode !== 'new',
        suggestion: suggestion?.file === file ? suggestion : null,
        ai: dir && !/[\\/]/.test(file) ? { dir, mod: choice.name, file } : undefined,
      });
      if (!res) {
        api.fomodClose(view.id);
        return undefined;
      }
      wizard = view.id;
      choices = res.choices;
      saveOnly = res.saveOnly;
    }
    const before = this.busy();
    this.busy.set(`${choice.mode === 'new' ? 'Installing' : 'Updating'} ${choice.name}…`);
    const r = await this.ws.edit(() =>
      api.installArchive(h, {
        file,
        name: choice.name,
        mode: choice.mode,
        dataRoot: choice.dataRoot,
        packages: choice.packages,
        wizard,
        choices,
        saveOnly,
        target: place.target,
        into: place.into,
        enable: choice.enable || tagEnable,
      }),
    );
    this.busy.set(before);
    if (wizard !== undefined && !r) api.fomodClose(wizard);
    if (!r) return undefined;
    this.ws.afterEdit(r.edit);
    this.downloadsSeq.update((n) => n + 1);
    if (choice.plugins && r.plugins.length) await this.activatePlugins(r.name, r.plugins, choice.lootPlace);
    if (choice.aiPlace && !reinstall && !saveOnly) this.toPlace.push(r.name);
    return r;
  }
}
