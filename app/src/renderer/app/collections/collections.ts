// Nexus collections of the opened instance: opening a link, installing into a profile of its
// own, following the background installation, updating and removing.
import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import type { BackendApi } from '../../../shared/backend-api';
import type { CollectionEntry, CollectionView } from '../../../shared/collections';
import type { Client } from '../../../shared/rpc';
import { Installer } from '../downloads/installer';
import { Nexus } from '../downloads/nexus-service';
import { Dialogs } from '../shell/dialogs';
import { Pages } from '../shell/pages';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';
import type { StartChoice, StartData } from './collection-start-dialog/collection-start-dialog';
import type { UpdateData } from './collection-update-dialog/collection-update-dialog';

const POLL_MS = 1000;

@Injectable({ providedIn: 'root' })
export class Collections {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);
  private readonly nexus = inject(Nexus);
  private readonly installer = inject(Installer);
  private readonly dialogs = inject(Dialogs);
  private readonly pages = inject(Pages);

  readonly list = signal<CollectionView[]>([]);
  /** What is being prepared ('' = nothing): only one thing at a time. */
  readonly busy = signal('');
  /** What came of the last action, when that is not obvious. */
  readonly message = signal('');
  readonly running = computed(() => this.list().find((c) => c.live.running));

  private timer?: ReturnType<typeof setTimeout>;
  /** The collection being installed: its end can come before the list ever showed it running. */
  private started = '';

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      untracked(() => {
        if (s) void this.refresh();
        else this.list.set([]);
      });
    });
  }

  /** A link from the browser ("Add to mod manager" on a collection's page). */
  async openLink(url: string): Promise<void> {
    await this.pages.go('collections');
    if (this.busy()) this.message.set('A link to a collection was not opened: something else is running. Click it again afterwards.');
    else await this.open(url);
  }

  /** Reads the collections, and again in a moment while one is being installed. */
  async refresh(): Promise<void> {
    clearTimeout(this.timer);
    const h = this.ws.session()?.handle;
    if (h === undefined) return;
    try {
      const api = await this.backend.ready;
      const list = await api.collections(h);
      if (this.ws.session()?.handle !== h) return;
      const slug = this.running()?.slug || this.started;
      this.list.set(list);
      if (this.running()) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.refresh(), POLL_MS);
      } else if (slug) {
        this.started = '';
        const c = list.find((c) => c.slug === slug);
        if (c?.finished && !c.live.error) this.message.set(`${c.name}: order, plugins, INI values and LOOT rules are set.`);
        // The backend changed the lists: the pages read them again.
        this.installer.downloadsSeq.update((n) => n + 1);
        this.ws.afterEdit(await api.refreshSession(h));
      }
    } catch (e) {
      this.ws.editError.set((e as Error).message);
    }
  }

  /** Shows what a link leads to and installs it if the user wants that. */
  async open(url: string): Promise<void> {
    const preview = await this.work('Reading the collection…', (api, h) => api.collectionPreview(h, url));
    if (!preview) return;
    const { revision, installed } = preview;
    if (installed) {
      this.message.set(`${revision.name} is already installed in the profile “${installed.profile}”. Use “Check for update” there.`);
      return;
    }
    const { CollectionStartDialog } = await import('./collection-start-dialog/collection-start-dialog');
    const data = { preview, profiles: this.ws.session()?.profiles ?? [], premium: this.nexus.premium() };
    const choice = await this.dialogs.open<StartChoice, StartData>(CollectionStartDialog, data, '.st-input');
    if (!choice) return;
    const started = await this.work('Downloading the collection…', async (api, h) => {
      await api.collectionStart(h, revision.slug, revision.revision, choice.profile, choice.without);
      return true;
    });
    if (started) await this.install({ slug: revision.slug, profile: choice.profile });
  }

  /** Installs what is missing and sets the order again; opens the collection's profile first. */
  async install(c: Pick<CollectionView, 'slug' | 'profile'>): Promise<void> {
    if (!(await this.enter(c.profile))) return;
    await this.work('Starting…', async (api, h) => {
      await api.collectionRun(h, c.slug);
      this.started = c.slug;
    });
  }

  stop(c: CollectionView, enough: boolean): Promise<void> {
    return this.change('Stopping…', (api, h) => api.collectionStop(h, c.slug, enough));
  }

  leaveOut(c: CollectionView, entry: CollectionEntry): Promise<void> {
    return this.change('Saving…', (api, h) => api.collectionSettle(h, c.slug, entry.entry, null, false));
  }

  /** Installs an open mod with the install dialogs, from its download. */
  async choose(c: CollectionView, entry: CollectionEntry): Promise<void> {
    if (!(await this.enter(c.profile))) return;
    const rows = await this.work('Looking for the download…', (api, h) => api.downloadsList(h));
    const row = rows?.find((d) => d.modId === entry.modId && d.fileId === entry.fileId);
    if (!row) {
      if (rows) this.ws.editError.set(`${entry.name} is not in the downloads folder yet.`);
      return;
    }
    const before = await this.work('Reading the mods…', (api, h) => api.modNames(h));
    if (!before) return;
    const r = await this.installer.install([row.file]);
    // The dialogs can also install into a mod that was there.
    if (r) await this.settle(c, entry, r.name, before.includes(r.name));
  }

  /** The user names the mod they installed for an open one. */
  async assign(c: CollectionView, entry: CollectionEntry): Promise<void> {
    if (!(await this.enter(c.profile))) return;
    const names = await this.work('Reading the mods…', (api, h) => api.modNames(h));
    if (!names) return;
    const name = await this.dialogs.prompt({
      title: `Which mod is ${entry.name}?`,
      label: 'Name of the installed mod',
      ok: 'Use this mod',
      value: names.find((n) => n.toLowerCase() === entry.name.toLowerCase()) ?? '',
      validate: (v) => (names.includes(v) ? null : 'There is no mod with this name'),
    });
    if (name) await this.settle(c, entry, name, true);
  }

  async update(c: CollectionView): Promise<void> {
    // Checked in its profile: the comparison looks at the mods as they are there.
    if (!(await this.enter(c.profile))) return;
    const found = await this.work('Looking for a new revision…', (api, h) => api.collectionChanges(h, c.slug));
    if (!found) return;
    if (found.revision === c.revision) {
      this.message.set(`${c.name} is up to date (revision ${c.revision}).`);
      return;
    }
    const { CollectionUpdateDialog } = await import('./collection-update-dialog/collection-update-dialog');
    const declined = await this.dialogs.open<string[], UpdateData>(CollectionUpdateDialog, { collection: c, found });
    if (!declined) return;
    const updated = await this.work('Updating…', async (api, h) => {
      await api.collectionUpdate(h, c.slug, found.revision, declined);
      return true;
    });
    if (updated) await this.install(c);
  }

  async remove(c: CollectionView): Promise<void> {
    const elsewhere = c.usedBy.length ? `\n\nThey are also enabled in: ${c.usedBy.join(', ')}. They will be gone there too.` : '';
    const own = c.own ? ` ${c.own} mod(s) you named yourself stay.` : '';
    const question = `Remove ${c.name} with its ${c.done - c.own} mods?\n\nThe mods go to the trash folder.${own} The profile “${c.profile}” stays.${elsewhere}`;
    if (!confirm(question)) return;
    await this.change('Removing the mods…', async (api, h) => {
      await api.collectionRemove(h, c.slug);
      this.ws.afterEdit(await api.refreshSession(h));
      this.message.set(`${c.name} is removed. You can remove the profile “${c.profile}” under Profiles.`);
    });
  }

  private async settle(c: CollectionView, entry: CollectionEntry, mod: string, own: boolean): Promise<void> {
    const settled = await this.work('Saving…', async (api, h) => {
      await api.collectionSettle(h, c.slug, entry.entry, mod, own);
      return true;
    });
    // Puts the mod in its place.
    if (settled) await this.install(c);
  }

  /** Opens the profile unless it is open; false if that did not work. */
  async enter(profile: string): Promise<boolean> {
    if (this.ws.session()?.profile !== profile) {
      await this.ws.openProfile(profile);
      await this.pages.go('collections');
    }
    return this.ws.session()?.profile === profile;
  }

  /** An action whose result is only seen in the list. */
  private async change(what: string, f: (api: Client<BackendApi>, handle: number) => Promise<void>): Promise<void> {
    await this.work(what, f);
  }

  /** Runs a backend call for the opened profile; errors go to the banner. */
  private async work<T>(what: string, f: (api: Client<BackendApi>, handle: number) => Promise<T>): Promise<T | undefined> {
    const h = this.ws.session()?.handle;
    if (h === undefined) return undefined;
    this.message.set('');
    this.busy.set(what);
    try {
      return await this.ws.edit(async () => f(await this.backend.ready, h));
    } finally {
      this.busy.set('');
      await this.refresh();
    }
  }
}
