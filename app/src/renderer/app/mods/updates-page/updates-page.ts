// Mod updates from Nexus (PLAN Phase 6, 4.6.9): check, the deterministic assessment per
// mod (candidate file, changelog since the installed version, warning signs, risk, the
// link to the SKSE analysis), ignore / fix versions, and updating selected mods as one
// change set (downloads first, old folders to the trash, undoable). "Plan with <AI CLI>"
// hands the judgement to the AI CLI (/update-mods), which proposes a change set.
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';

import type {
  GithubCheckResult,
  ModUpdate,
  NexusIdCandidates,
  SkippedFile,
  UpdateCheckResult,
  UpdateRisk,
} from '../../../../shared/backend-api';
import { Installer } from '../../downloads/installer';
import { InstallerSuggestions } from '../../downloads/installer-suggestions';
import { ModUpdates, isAddition } from '../mod-updates';
import { SafeHtmlPipe } from '../../shell/safe-html';
import { Nexus } from '../../downloads/nexus-service';
import { Backend, Themes, Trpc } from '../../shell/services';
import { VirtualList } from '../../shell/virtual-list/virtual-list';
import { ApplyProgress } from '../../changes/apply-progress/apply-progress';
import { Dialogs } from '../../shell/dialogs';
import { Pages } from '../../shell/pages';
import { Workspace } from '../../shell/workspace';

const FILTER_KEY = 'striptease.updates.filter';

interface UpdateFilter {
  /** Assessment levels to show; empty: all. */
  risks: UpdateRisk[];
  /** Only updates with a file to install. */
  updatable: boolean;
  hideDisabled: boolean;
  showIgnored: boolean;
}

function loadFilter(): UpdateFilter {
  try {
    const v = JSON.parse(localStorage.getItem(FILTER_KEY) ?? '{}') as Partial<UpdateFilter>;
    return {
      risks: Array.isArray(v.risks) ? v.risks.filter((r) => r === 'low' || r === 'medium' || r === 'high') : [],
      updatable: !!v.updatable,
      hideDisabled: !!v.hideDisabled,
      showIgnored: !!v.showIgnored,
    };
  } catch {
    return { risks: [], updatable: false, hideDisabled: false, showIgnored: false };
  }
}

const RISK_TEXT: Record<UpdateRisk, string> = { low: 'low risk', medium: 'check first', high: 'risky' };

const STATE_TEXT: Record<NonNullable<ReturnType<ModUpdates['state']>>, string> = {
  waiting: 'This mod waits for its update.',
  running: 'This mod is being updated.',
  choices: 'Downloaded, but its installer has questions: use "Install with choices…" at the top. Dismiss the results to start over.',
  installing: 'This mod is being installed with your choices.',
  done: 'This mod was updated. The row is free again once you dismiss the results at the top.',
};

const WHY_TEXT: Record<SkippedFile['why'], string> = {
  installedUnknown: 'installed file unknown',
  otherLinked: 'author linked another file',
  otherKind: 'other file type, becomes its own mod',
  otherName: 'different name',
  notNewer: 'not newer',
  similarName: 'similar name, may be for something else',
  patch: 'patch for your version, becomes its own mod',
};

/** Nexus's file category for files the author archived. */
const ARCHIVED = 7;

/** The files that belong to the update itself: replacements and patches. */
function installable(m: ModUpdate): boolean {
  return m.candidates.length > 0 || m.skipped.some((s) => s.why === 'patch');
}

@Component({
  selector: 'st-updates-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [VirtualList, ApplyProgress, SafeHtmlPipe],
  templateUrl: './updates-page.html',
  styleUrl: './updates-page.css',
})
export class UpdatesPage {
  readonly ws = inject(Workspace);
  readonly nexus = inject(Nexus);
  readonly pages = inject(Pages);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly dialogs = inject(Dialogs);
  readonly installer = inject(Installer);
  readonly suggestions = inject(InstallerSuggestions);
  private readonly themes = inject(Themes);

  readonly all = signal<ModUpdate[]>([]);
  readonly loaded = signal(false);
  readonly riskLevels: UpdateRisk[] = ['low', 'medium', 'high'];
  readonly filter = signal<UpdateFilter>(loadFilter());
  readonly selected = signal<ReadonlySet<number>>(new Set());
  /** Chosen file per mod (list index → file id); default: the best candidate. */
  readonly choice = signal<ReadonlyMap<number, number>>(new Map());
  readonly open = signal(-1);
  readonly checking = signal(false);
  readonly progress = signal('');
  readonly lastCheck = signal<UpdateCheckResult | null>(null);
  /** Mods with a GitHub repository as their web page; without any there is nothing to check. */
  readonly githubMods = signal(0);
  readonly githubChecking = signal(false);
  readonly github = signal<GithubCheckResult | null>(null);
  readonly error = signal('');
  readonly updater = inject(ModUpdates);
  readonly busy = this.updater.busy;
  readonly results = this.updater.results;
  readonly run = this.updater.run;
  /**
   * A change set being applied that this page did not start here (the Changes page, the
   * AI, or a run started before the page was left): its progress, from the backend.
   */
  readonly elsewhere = computed(() => {
    const ai = this.ws.ai();
    const run = ai?.applying[0];
    const cs = run && ai.open.find((c) => c.id === run.id);
    if (!cs) return null;
    const files = (cs.preview?.updates ?? []).map((u) => ({ modId: u.modId, fileId: u.fileId, name: u.mod }));
    return { id: cs.id, title: `Applying #${cs.id}: ${cs.title}`, files };
  });
  readonly runFiles = computed(() => this.updater.running().map((j) => ({ modId: j.op.modId, fileId: j.op.fileId, name: j.name })));
  readonly resultSummary = computed(() => {
    const r = this.results();
    const ok = r.filter((u) => !u.skipped && !u.needsChoices).length;
    const choices = r.filter((u) => u.needsChoices).length;
    const skipped = r.filter((u) => u.skipped).length;
    return [`${ok} updated`, choices ? `${choices} need installer choices` : '', skipped ? `${skipped} not updated` : '']
      .filter(Boolean)
      .join(' · ');
  });

  /** Fixed row height for the virtual list: room for the file dropdown. */
  readonly rowHeight = computed(() => Math.max(30, this.themes.rowHeight() + 6));
  /** The mod whose details (changelog, installed file) are shown below the list. */
  readonly openMod = computed(() => this.all().find((m) => m.index === this.open()) ?? null);
  readonly readOnly = computed(() => !!this.ws.writeStatus()?.readOnly);
  /** Mods without a Nexus ID and those whose archive name gives one (PLAN Phase 9). */
  readonly ids = signal<NexusIdCandidates | null>(null);
  readonly mods = computed(() => {
    const f = this.filter();
    return this.all().filter(
      (m) =>
        (f.showIgnored || !m.ignored) &&
        (!f.hideDisabled || m.enabled) &&
        (!f.risks.length || f.risks.includes(m.risk)) &&
        (!f.updatable || installable(m)),
    );
  });
  /** Counts per filter chip (over the updates that are not ignored). */
  readonly counts = computed(() => {
    const live = this.all().filter((m) => !m.ignored);
    return {
      low: live.filter((m) => m.risk === 'low').length,
      medium: live.filter((m) => m.risk === 'medium').length,
      high: live.filter((m) => m.risk === 'high').length,
      updatable: live.filter(installable).length,
      disabled: live.filter((m) => !m.enabled).length,
      ignored: this.all().length - live.length,
    };
  });
  readonly filtered = computed(() => {
    const f = this.filter();
    return f.risks.length > 0 || f.updatable || f.hideDisabled || f.showIgnored;
  });
  readonly allSelected = computed(() => {
    const sel = this.selected();
    const pickable = this.mods().filter((m) => !this.blocked(m));
    return pickable.length > 0 && pickable.every((m) => sel.has(m.index));
  });
  readonly summary = computed(() => {
    const c = this.lastCheck();
    const n = this.all().filter((m) => !m.ignored).length;
    if (!c) return n ? `${n} update(s) known` : '';
    const parts = [`${c.updates} update(s)`, `${c.checked} of ${c.nexusMods} Nexus mods queried`];
    if (c.deferred) parts.push(`${c.deferred} left for later (rate limit)`);
    if (c.missing.length) parts.push(`${c.missing.length} no longer on Nexus`);
    if (c.errors.length) parts.push(`${c.errors.length} failed`);
    if (c.rateLimited) parts.push(`rate limit reached (resets ${c.rateLimited})`);
    return parts.join(' · ');
  });

  private readonly list = viewChild(VirtualList);
  /** Horizontal scroll of the list, mirrored by the header. */
  readonly scrollLeft = signal(0);

  constructor() {
    effect((onCleanup) => {
      const el = this.list()?.scrollElement;
      if (!el) return;
      const onScroll = () => {
        if (el.scrollLeft !== this.scrollLeft()) this.scrollLeft.set(el.scrollLeft);
      };
      el.addEventListener('scroll', onScroll, { passive: true });
      onCleanup(() => el.removeEventListener('scroll', onScroll));
    });
    this.nexus.start();
    void this.nexus.refresh();
    effect(() => {
      this.ws.session();
      this.ws.editSeq();
      this.updater.seq();
      untracked(() => void this.load());
    });
  }

  private handle(): number | undefined {
    return this.ws.session()?.handle;
  }

  async load() {
    const h = this.handle();
    if (h === undefined) return;
    try {
      const api = await this.backend.ready;
      const githubMods = await api.githubModCount(h);
      if (this.handle() !== h) return;
      this.githubMods.set(githubMods);
      const r = await api.nexusUpdates(h, false);
      if (this.handle() !== h) return;
      this.ids.set(await api.nexusIdCandidates(h));
      this.follow(r.mods);
      this.all.set(r.mods);
      this.error.set('');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.loaded.set(true);
    }
  }

  /** Moves what is kept by list index to where the mods are in the new list (installs shift it). */
  private follow(mods: ModUpdate[]) {
    const now = new Map(mods.map((m) => [m.name, m.index]));
    const moved = new Map(this.all().map((m) => [m.index, now.get(m.name)]));
    this.selected.update((s) => new Set([...s].map((i) => moved.get(i)).filter((i) => i !== undefined)));
    this.choice.update((c) => new Map([...c].flatMap(([i, f]) => (moved.get(i) === undefined ? [] : [[moved.get(i)!, f]]))));
    this.open.update((i) => moved.get(i) ?? -1);
  }

  async check(force: boolean) {
    const h = this.handle();
    if (h === undefined || this.checking()) return;
    const api = await this.backend.ready;
    this.checking.set(true);
    this.error.set('');
    const timer = setInterval(async () => {
      const p = await api.nexusCheckProgress();
      this.progress.set(p.total ? `${p.done}/${p.total}…` : '…');
    }, 400);
    try {
      this.lastCheck.set(await api.nexusCheckUpdates(h, force));
      await this.ws.refreshCounts();
      await this.load();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      clearInterval(timer);
      this.checking.set(false);
      this.progress.set('');
      void this.nexus.refresh();
    }
  }

  async checkGithub() {
    const h = this.handle();
    if (h === undefined || this.githubChecking()) return;
    this.githubChecking.set(true);
    this.error.set('');
    try {
      this.github.set(await (await this.backend.ready).githubCheckUpdates(h));
      await this.ws.refreshCounts();
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
    } finally {
      this.githubChecking.set(false);
    }
  }

  openRelease(url: string) {
    void this.trpc.openExternal.mutate(url).catch((e: Error) => this.error.set(e.message));
  }

  setFilter(patch: Partial<UpdateFilter>) {
    this.filter.update((f) => ({ ...f, ...patch }));
    localStorage.setItem(FILTER_KEY, JSON.stringify(this.filter()));
    this.dropHidden();
  }

  toggleRisk(r: UpdateRisk) {
    const risks = this.filter().risks;
    this.setFilter({ risks: risks.includes(r) ? risks.filter((x) => x !== r) : [...risks, r] });
  }

  resetFilter() {
    this.setFilter({ risks: [], updatable: false, hideDisabled: false, showIgnored: false });
  }

  /** Selected rows that a filter hides are deselected (the button updates what you see). */
  private dropHidden() {
    const shown = new Set(this.mods().map((m) => m.index));
    this.selected.update((s) => new Set([...s].filter((i) => shown.has(i))));
  }

  /** Why a row has no file to install ('' when it has one). */
  noFile(m: ModUpdate): string {
    if (this.chosen(m) !== null) return '';
    if (!m.filesKnown) return 'The file list of this mod is not loaded yet. Run "Check for updates" (or "Check all") to fetch it.';
    if (this.patches(m).length) return 'The author has a patch for your version. Pick it to install it as its own mod behind this one.';
    return (
      'No file on Nexus matches the installed one (no update link from the author, no file with the same name, no single main file). ' +
      (m.skipped.length ? 'Pick one of the other files in the list.' : 'Install it by hand from the Nexus page (↗).')
    );
  }

  /** Why a row cannot be selected for updating ('' when it can). */
  blocked(m: ModUpdate): string {
    const state = this.updater.state(m.name);
    if (state) return STATE_TEXT[state];
    if (this.addition(m)) return 'The chosen file does not replace this mod: install it with the button in the row.';
    return this.noFile(m);
  }

  /**
   * The author archived the installed file and nothing on the page looks like its successor
   * (often a patch): the page's version says nothing about it, the user has to look.
   */
  archived(m: ModUpdate): boolean {
    return m.installedFile?.categoryId === ARCHIVED && !m.candidates.length && !m.skipped.some((s) => s.why === 'similarName');
  }

  patches(m: ModUpdate): SkippedFile[] {
    return m.skipped.filter((s) => s.why === 'patch');
  }

  unmatched(m: ModUpdate): SkippedFile[] {
    return m.skipped.filter((s) => s.why !== 'patch');
  }

  /** The chosen file, if it becomes its own mod instead of replacing this one. */
  addition(m: ModUpdate): SkippedFile | null {
    const id = this.chosen(m);
    return m.skipped.find((s) => s.fileId === id && isAddition(s)) ?? null;
  }

  chosen(m: ModUpdate): number | null {
    const id = this.choice().get(m.index);
    // A choice from before a reload may name a file that is no longer listed.
    const listed = m.candidates.some((c) => c.file.fileId === id) || m.skipped.some((s) => s.fileId === id);
    return (listed ? id : m.candidates[0]?.file.fileId) ?? null;
  }

  choose(m: ModUpdate, fileId: string) {
    this.choice.update((c) => new Map(c).set(m.index, Number(fileId)));
    if (this.addition(m)) this.toggle(m.index, false);
  }

  toggle(index: number, on: boolean) {
    this.selected.update((s) => {
      const n = new Set(s);
      if (on) n.add(index);
      else n.delete(index);
      return n;
    });
  }

  selectAll(on: boolean) {
    this.selected.set(
      on
        ? new Set(
            this.mods()
              .filter((m) => !this.blocked(m))
              .map((m) => m.index),
          )
        : new Set(),
    );
  }

  riskText(r: UpdateRisk) {
    return RISK_TEXT[r];
  }

  why(w: SkippedFile['why']) {
    return WHY_TEXT[w];
  }

  via(v: string) {
    return v === 'chain' ? 'linked by the author' : v === 'nameMatch' ? 'same name' : 'only main file';
  }

  pct(c: number) {
    return `${Math.round(c * 100)}%`;
  }

  openPage(url: string) {
    void this.trpc.openExternal.mutate(url);
  }

  openSettings() {
    void import('../../instance/settings-dialog/settings-dialog').then(async (m) => {
      await this.dialogs.open(m.SettingsDialog);
      await this.nexus.refresh();
    });
  }

  async ignore(m: ModUpdate) {
    const h = this.handle();
    if (h === undefined) return;
    await this.ws.edit(async () => (await this.backend.ready).nexusIgnoreUpdate(h, [m.index], !m.ignored));
    await this.ws.refreshCounts();
    await this.load();
  }

  async fillIds() {
    const h = this.handle();
    const c = this.ids();
    if (h === undefined || !c) return;
    await this.ws.edit(async () =>
      (await this.backend.ready).nexusIdsFill(
        h,
        c.candidates.map((x) => x.index),
      ),
    );
    await this.ws.refreshCounts();
    await this.load();
  }

  async fixVersion(m: ModUpdate) {
    const h = this.handle();
    if (h === undefined) return;
    await this.ws.edit(async () => (await this.backend.ready).nexusFixVersions(h, [m.index]));
    await this.ws.refreshCounts();
    await this.load();
  }

  async saveVersion(m: ModUpdate, input: HTMLInputElement) {
    const h = this.handle();
    const version = input.value.trim();
    if (h === undefined || !version) {
      input.value = m.version;
      return;
    }
    const ok = await this.ws.edit(async () => {
      await (await this.backend.ready).setModVersion(h, m.index, version);
      return true;
    });
    if (!ok) {
      input.value = m.version;
      return;
    }
    await this.ws.refreshCounts();
    await this.load();
  }

  /** Updates the selected mods (see `ModUpdates`); the selection is free for the next ones. */
  async updateSelected() {
    const mods = this.all()
      .filter((m) => this.selected().has(m.index))
      .map((mod) => ({ mod, fileId: this.chosen(mod) }));
    this.selected.set(new Set());
    await this.updater.update(mods);
  }

  /** One click in a row: updates just this mod to the file chosen in its row, or adds that file. */
  async updateOne(m: ModUpdate) {
    this.toggle(m.index, false);
    const addition = this.addition(m);
    if (addition) await this.updater.installAddition(m, addition);
    else await this.updater.update([{ mod: m, fileId: this.chosen(m) }]);
  }

  unqueue(names: string[]) {
    void this.updater.unqueue(names);
  }

  clearQueue() {
    this.unqueue(this.updater.waiting().map((j) => j.name));
  }

  dismissRun() {
    this.updater.dismiss();
  }

  installByHand(r: Parameters<ModUpdates['installByHand']>[0]) {
    void this.updater.installByHand(r);
  }
}
