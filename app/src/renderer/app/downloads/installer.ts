// Installing mods (PLAN Phase 5): the service that runs installs one after another
// through the install dialog and the FOMOD wizard, and keeps review and import state.
import { Injectable, inject, signal } from '@angular/core';

import type {
  BackendApi,
  FomodImportOffer,
  GroupChoice,
  InstallOptions,
  InstallResult,
  ModRow,
  ReviewEntry,
} from '../../../shared/backend-api';
import type { Client } from '../../../shared/rpc';
import { FomodWizardDialog, type WizardData, type WizardResult } from './fomod-wizard-dialog/fomod-wizard-dialog';
import { suggestionFor } from './installer-suggestions';
import { InstallDialog, type InstallChoice, type InstallDialogData } from './install-dialog/install-dialog';
import { PluginPlacementDialog, type PluginPlacementData } from './plugin-placement-dialog/plugin-placement-dialog';
import type { ReShadeChoice, ReShadeDialogData } from './reshade-dialog/reshade-dialog';
import { Dialogs } from '../shell/dialogs';
import { Backend } from '../shell/services';
import { Pages } from '../shell/pages';
import { Workspace } from '../shell/workspace';

export interface Placement {
  target?: number;
  into?: number;
}

/** An install the user went through the dialogs for, ready to run. */
interface Planned {
  handle: number;
  options: InstallOptions;
  choice: InstallChoice;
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
  /** The archive whose installer is being read (solid archives take a while); shown by the app. */
  readonly reading = signal<{ file: string; percent: number | null } | null>(null);
  /** The mod whose update the user is choosing options for ('' = none). */
  readonly asking = signal('');
  /** Updates the user chose options for: installed one after another in the background. */
  readonly updates = signal<ReadonlyMap<string, 'waiting' | 'installing'>>(new Map());
  private updateQueue: Promise<unknown> = Promise.resolve();
  /** Dialogs of this service open one at a time, also while installs run. */
  private dialogTurn: Promise<unknown> = Promise.resolve();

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
    /** Mods of this run that the AI CLI should sort into the list. */
    const toPlace: string[] = [];
    try {
      for (const [k, file] of files.entries()) {
        const label = file.split(/[\\/]/).pop() ?? file;
        this.busy.set(files.length > 1 ? `Installing ${label} (${k + 1}/${files.length})…` : `Installing ${label}…`);
        const r = await this.installOne(file, next, { toPlace });
        if (r) {
          last = r;
          if (r.index !== null && r.index !== undefined) next = { target: r.index + 1 };
        }
      }
    } finally {
      this.busy.set('');
    }
    if (last) void this.refreshReview();
    void this.ws.placeMods(toPlace);
    return last;
  }

  /**
   * Has the AI CLI pick the installer options of downloads before they are installed; the
   * wizard preselects them. Archives without an installer are left out.
   */
  async pickOptions(files: string[]): Promise<void> {
    const h = this.handle();
    if (h === undefined) return;
    const installs: { mod: string; file: string }[] = [];
    this.busy.set(files.length > 1 ? `Reading ${files.length} installers…` : 'Reading the installer…');
    try {
      for (const file of files) {
        const info = await this.whileReading(file, (a) => a.inspectArchive(h, file));
        if (info?.kind !== 'fomod') continue;
        const mod = info.installed?.name ?? info.suggested;
        // Picks are stored by mod name: two files of one mod must not replace each other's.
        installs.push({ mod: installs.some((i) => i.mod === mod) ? file : mod, file });
      }
    } finally {
      this.busy.set('');
    }
    // Reading takes a while; the terminal works on the instance that is open now.
    if (this.handle() === h) await this.ws.pickInstallerOptions(installs);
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
      const r = await this.installOne(rec.archive, {}, { reinstall: row.name });
      if (r) void this.refreshReview();
      return r;
    } finally {
      this.busy.set('');
    }
  }

  /**
   * Installs a downloaded update over a mod by hand (installer choices needed). Resolves
   * once the user went through the dialogs (false: cancelled); the install then runs in the
   * background, so the next installer can be opened meanwhile. `installed` runs after it,
   * unless it failed or only the choices were saved.
   */
  async installUpdate(file: string, modName: string, installed: () => Promise<unknown>): Promise<boolean> {
    this.asking.set(modName);
    let plan: Planned | undefined;
    try {
      plan = await this.ask(file, {}, modName);
    } finally {
      this.asking.set('');
    }
    if (!plan) return false;
    const planned = plan;
    this.setUpdate(modName, 'waiting');
    const run = this.updateQueue.then(async () => {
      this.setUpdate(modName, 'installing');
      if (!(await this.run(planned))) return;
      void this.refreshReview();
      if (!planned.options.saveOnly) await installed();
    });
    this.updateQueue = run
      .catch((e: unknown) => this.ws.editError.set(`${modName}: ${(e as Error).message}`))
      .finally(() => this.setUpdate(modName, null));
    return true;
  }

  private setUpdate(mod: string, state: 'waiting' | 'installing' | null) {
    this.updates.update((m) => {
      const n = new Map(m);
      if (state) n.set(mod, state);
      else n.delete(mod);
      return n;
    });
  }

  /** Runs `f`, which reads an archive's installer, and shows how far it is when it takes longer. */
  private async whileReading<T>(file: string, f: (api: Client<BackendApi>) => Promise<T>): Promise<T | undefined> {
    const api = await this.api();
    let busy = true;
    const poll = async () => {
      const p = await api.archiveReadProgress(file);
      if (busy && p) {
        // Large blocks arrive in pieces: no number until the first one is there.
        const percent = p.done ? Math.min(100, Math.floor((100 * p.done) / p.total)) : null;
        this.reading.set({ file: file.split(/[\\/]/).pop() ?? file, percent });
      }
    };
    const timer = setInterval(() => void poll().catch(() => undefined), 300);
    try {
      return await this.ws.edit(() => f(api));
    } finally {
      busy = false;
      clearInterval(timer);
      this.reading.set(null);
    }
  }

  /** Runs `f` (which opens dialogs) once no other dialog of this service is open. */
  private inTurn<T>(f: () => Promise<T>): Promise<T> {
    const r = this.dialogTurn.then(f);
    this.dialogTurn = r.catch(() => undefined);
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
      const show = await this.inTurn(() => this.dialogs.open<'show', PluginPlacementData>(PluginPlacementDialog, { mod, result: res }));
      if (show) {
        this.pages.showPlugins(res.plugins.map((p) => p.name));
      }
    }
  }

  /** `reinstall`: the mod to install over; `toPlace` collects mods the AI CLI should sort in. */
  private async installOne(
    file: string,
    place: Placement,
    { reinstall, toPlace }: { reinstall?: string; toPlace?: string[] },
  ): Promise<InstallResult | undefined> {
    const plan = await this.ask(file, place, reinstall);
    const r = plan && (await this.run(plan));
    if (r && plan.choice.aiPlace && !reinstall && !plan.options.saveOnly) toPlace?.push(r.name);
    return r;
  }

  /** The install dialogs of an archive; undefined when cancelled or not installable. */
  private ask(file: string, place: Placement, reinstall?: string): Promise<Planned | undefined> {
    return this.inTurn(() => this.askNow(file, place, reinstall));
  }

  private async askNow(file: string, place: Placement, reinstall?: string): Promise<Planned | undefined> {
    const h = this.handle();
    if (h === undefined) return undefined;
    const api = await this.api();
    const info = await this.whileReading(file, (a) => a.inspectArchive(h, file));
    if (!info) return undefined;
    if (info.kind === 'broken' || info.kind === 'empty') {
      this.ws.editError.set(`${info.file}: ${info.kind === 'empty' ? 'the archive is empty' : 'the archive cannot be read'}.`);
      return undefined;
    }
    if (info.kind === 'reshade') {
      const built = await this.buildReShade(h, info.path);
      return built ? this.askNow(built, place, reinstall) : undefined;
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
      const view = await this.whileReading(file, (a) => a.fomodOpen(h, file, choice.mode === 'new' ? undefined : choice.name));
      if (!view) return undefined;
      const dir = this.ws.session()?.instanceDir;
      const suggestion = dir ? suggestionFor(await api.fomodSuggestions(dir), choice.name, file) : undefined;
      const res = await this.dialogs.open<WizardResult, WizardData>(FomodWizardDialog, {
        view,
        canSaveOnly: choice.mode !== 'new',
        suggestion,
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
    const options: InstallOptions = {
      file,
      name: choice.name,
      mode: choice.mode,
      dataRoot: choice.dataRoot,
      gameFolder: choice.gameFolder,
      packages: choice.packages,
      wizard,
      choices,
      saveOnly,
      target: place.target,
      into: place.into,
      enable: choice.enable || tagEnable,
    };
    return { handle: h, options, choice };
  }

  /** Builds a mod from ReShade's setup program; its archive in the downloads folder, or undefined when cancelled. */
  private async buildReShade(handle: number, file: string): Promise<string | undefined> {
    const { ReShadeDialog } = await import('./reshade-dialog/reshade-dialog');
    const choice = await this.dialogs.open<ReShadeChoice, ReShadeDialogData>(ReShadeDialog, { file });
    if (!choice) return undefined;
    const before = this.busy();
    this.busy.set('Downloading the shaders and building the ReShade mod…');
    try {
      const api = await this.api();
      const built = await this.ws.edit(() => api.reshadeBuild(handle, file, choice.packages, choice.presets));
      if (built) this.downloadsSeq.update((n) => n + 1);
      return built;
    } finally {
      this.busy.set(before);
    }
  }

  private async run({ handle, options, choice }: Planned): Promise<InstallResult | undefined> {
    const api = await this.api();
    if (this.handle() !== handle) {
      this.ws.editError.set(`${options.name} was not installed: another profile or instance was opened meanwhile.`);
      if (options.wizard !== undefined) api.fomodClose(options.wizard);
      return undefined;
    }
    const before = this.busy();
    this.busy.set(`${options.mode === 'new' ? 'Installing' : 'Updating'} ${options.name}…`);
    const r = await this.ws.edit(() => api.installArchive(handle, options));
    this.busy.set(before);
    if (options.wizard !== undefined && !r) api.fomodClose(options.wizard);
    if (!r) return undefined;
    this.ws.afterEdit(r.edit);
    this.downloadsSeq.update((n) => n + 1);
    if (choice.plugins && r.plugins.length) await this.activatePlugins(r.name, r.plugins, choice.lootPlace);
    return r;
  }
}
