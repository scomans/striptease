// Dashboard of the opened profile (PLAN 4.6.10): a summary strip, a "needs attention" list
// that turns the analysis into next steps, mod states with counts (click → filtered mod
// list), then the detail cards (plugins, SKSE, LOOT, overwrite, system, AI CLI).
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';

import { type MasterlistStatus, ModFlag, type SystemStatus, type Whiteout, flagCount } from '../../../../shared/backend-api';
import { Backend, Trpc } from '../../shell/services';
import { type Page, Pages } from '../../shell/pages';
import { Workspace } from '../../shell/workspace';

interface StateTile {
  flag: number;
  label: string;
  hint: string;
  tone: 'danger' | 'warning' | 'info' | 'muted';
}

/** One next step derived from the analysis; `run` opens the place where it is solved. */
interface Attention {
  tone: 'danger' | 'warning' | 'info';
  title: string;
  detail: string;
  action: string;
  run: () => void;
}

/** Slots of the load order: 254 full plugins, 4096 light ones (not in VR). */
const FULL_SLOTS = 254;
const LIGHT_SLOTS = 4096;
/** Game 1.6.1130 introduced header 1.71: light plugins may use object ids 0x000–0xFFF instead of 0x800–0xFFF. */
const ESL_WIDE_RANGE_FROM = [1, 6, 1130];

const TILES: StateTile[] = [
  { flag: ModFlag.SkseBroken, label: 'SKSE plugin broken', hint: 'Does not load on the installed game', tone: 'danger' },
  { flag: ModFlag.PluginProblem, label: 'Plugin problems', hint: 'Missing or late masters, unreadable', tone: 'danger' },
  { flag: ModFlag.Dirty, label: 'Dirty plugins', hint: 'LOOT recommends cleaning', tone: 'warning' },
  { flag: ModFlag.LootWarning, label: 'LOOT warnings', hint: 'Warnings or errors from the masterlist', tone: 'warning' },
  { flag: ModFlag.UpdateAvailable, label: 'Updates available', hint: 'Newer version on Nexus', tone: 'info' },
  { flag: ModFlag.Disabled, label: 'Disabled', hint: 'Installed but not active', tone: 'muted' },
  { flag: ModFlag.Unused, label: 'Unused', hint: 'Active, but no file wins', tone: 'muted' },
  { flag: ModFlag.HasNotes, label: 'With notes', hint: 'Notes in MO2 or here', tone: 'muted' },
  { flag: ModFlag.HasTags, label: 'With tags', hint: 'Tagged in the knowledge base', tone: 'muted' },
  { flag: ModFlag.NoSummary, label: 'No summary', hint: 'Ask the AI CLI: summarize-mods', tone: 'muted' },
  { flag: ModFlag.NoCategory, label: 'No category', hint: 'Ask the AI CLI: label-mods', tone: 'muted' },
];

const EXPLORE: { page: Page; label: string; hint: string }[] = [
  { page: 'mods', label: 'Mods', hint: 'Order, conflicts, install' },
  { page: 'plugins', label: 'Plugins', hint: 'Load order, LOOT, ESL' },
  { page: 'data', label: 'Data', hint: 'Virtual file tree' },
  { page: 'archives', label: 'Archives', hint: 'BSA / BA2 contents' },
  { page: 'saves', label: 'Saves', hint: 'Details, missing mods' },
  { page: 'world', label: 'World', hint: 'Heatmap of the map' },
  { page: 'logs', label: 'Logs', hint: 'Crash and SKSE logs' },
  { page: 'updates', label: 'Updates', hint: 'Nexus and GitHub' },
  { page: 'collections', label: 'Collections', hint: 'Mod lists from Nexus' },
  { page: 'tools', label: 'Tools', hint: 'Patchers, cleaners' },
  { page: 'changes', label: 'Changes', hint: 'Proposals and undo' },
];

@Component({
  selector: 'st-overview-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './overview-page.html',
  styleUrl: './overview-page.css',
})
export class OverviewPage {
  readonly ws = inject(Workspace);
  readonly pages = inject(Pages);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  readonly tiles = TILES;
  readonly explore = EXPLORE;
  readonly fullSlots = FULL_SLOTS;
  readonly lightSlots = LIGHT_SLOTS;

  readonly masterlist = signal<MasterlistStatus | null>(null);
  readonly whiteouts = signal<Whiteout[]>([]);
  readonly system = signal<SystemStatus | null>(null);
  readonly downloading = signal(false);
  readonly downloadError = signal('');
  readonly removing = signal(false);
  private readonly vr = computed(() => this.ws.analysis()?.skse.vr ?? /vr/i.test(this.ws.session()?.gameName ?? ''));

  /** Next steps from the analysis, most severe first. Empty when nothing needs a decision. */
  readonly attention = computed<Attention[]>(() => {
    const a = this.ws.analysis();
    if (!a) return [];
    const go = (page: Page) => () => void this.pages.go(page);
    const out: Attention[] = [];
    const broken = this.count(ModFlag.SkseBroken);
    if (broken || !a.skse.skseMatchesGame || !a.skse.addressLibraryPresent) {
      const why = !a.skse.skseMatchesGame
        ? 'SKSE does not match the installed game'
        : !a.skse.addressLibraryPresent
          ? 'Address Library is missing'
          : '';
      out.push({
        tone: 'danger',
        title: broken ? `${broken} SKSE plugin mod(s) will not load` : 'SKSE setup is incomplete',
        detail: why || 'They do not support the installed game version.',
        action: 'SKSE report',
        run: go('skse'),
      });
    }
    if (a.plugins.withProblems) {
      out.push({
        tone: 'danger',
        title: `${a.plugins.withProblems} plugin(s) with problems`,
        detail: 'Missing or late masters, unreadable files.',
        action: 'Show mods',
        run: () => this.pages.showMods(ModFlag.PluginProblem),
      });
    }
    if (a.skse.updatePending) {
      out.push({
        tone: 'warning',
        title: 'Skyrim update waiting in Steam',
        detail: 'Check the SKSE plugins before the game updates.',
        action: `Check with ${this.ws.agentName()}`,
        run: () => this.ws.runInTerminal({ task: 'check-after-update' }),
      });
    }
    if (a.loot.ok && (a.loot.errors || a.loot.dirty)) {
      out.push({
        tone: 'warning',
        title: `LOOT: ${a.loot.errors} error(s), ${a.loot.dirty} dirty plugin(s)`,
        detail: 'Cleaning recommendations and load order errors from the masterlist.',
        action: 'Show plugins',
        run: go('plugins'),
      });
    }
    const updates = this.count(ModFlag.UpdateAvailable);
    if (updates) {
      out.push({
        tone: 'info',
        title: `${updates} mod update(s) available`,
        detail: 'Newer versions on Nexus.',
        action: 'Updates',
        run: go('updates'),
      });
    }
    const open = this.ws.ai()?.open.length ?? 0;
    if (open) {
      out.push({
        tone: 'info',
        title: `${open} open proposal(s) from ${this.ws.agentName()}`,
        detail: 'Change sets waiting for your decision.',
        action: 'Changes',
        run: go('changes'),
      });
    }
    if (this.whiteouts().length) {
      out.push({
        tone: 'info',
        title: `${this.whiteouts().length} overlay deletion marker(s)`,
        detail: 'Hidden files in overwrite that MO2 does not know.',
        action: 'Overwrite',
        run: go('overwrite'),
      });
    }
    if (this.system()?.userns?.problem) {
      out.push({
        tone: 'danger',
        title: 'Overlay deployment is blocked',
        detail: 'User namespaces are not allowed on this system.',
        action: 'Show fix',
        run: () => document.getElementById('system-card')?.scrollIntoView({ behavior: 'smooth' }),
      });
    }
    if (this.masterlist() && !this.masterlist()?.present) {
      out.push({
        tone: 'info',
        title: 'LOOT masterlist not downloaded',
        detail: 'Without it LOOT has no messages or sorting rules.',
        action: 'Download',
        run: () => void this.updateMasterlist(),
      });
    }
    return out;
  });

  readonly health = computed(() => {
    const items = this.attention();
    if (items.some((i) => i.tone === 'danger')) return { tone: 'danger', text: 'Problems found' };
    if (items.some((i) => i.tone === 'warning')) return { tone: 'warning', text: 'Needs a look' };
    return { tone: 'ok', text: 'Healthy' };
  });

  constructor() {
    effect(() => {
      const a = this.ws.analysis();
      const s = this.ws.session();
      if (!s) return;
      untracked(() => void this.load(s.handle, a !== null));
    });
  }

  private async load(handle: number, analyzed: boolean) {
    const b = await this.backend.ready;
    const [masterlist, system, agents] = await Promise.all([b.masterlistStatus(this.vr()), b.systemStatus(), b.agents()]);
    this.masterlist.set(masterlist);
    this.system.set(system);
    this.ws.agents.set(agents);
    if (analyzed) this.whiteouts.set(await b.whiteouts(handle));
  }

  count(flag: number): number {
    return flagCount(this.ws.analysis()?.flagCounts ?? [], flag);
  }

  /** Records a light plugin may hold; depends on the installed game version. */
  readonly eslRange = computed(() => {
    const parts = (this.ws.analysis()?.skse.gameRuntime ?? '').split('.').map(Number);
    const known = parts.length >= 3 && parts.every((n) => Number.isFinite(n));
    const wide = known && this.atLeast(parts, ESL_WIDE_RANGE_FROM);
    if (!known) return { text: 'depends on game version', hint: 'The game version is unknown' };
    return wide
      ? { text: '4,096 records (0x000–0xFFF)', hint: 'Game 1.6.1130 and newer, plugin header 1.71' }
      : { text: '2,048 records (0x800–0xFFF)', hint: 'Games before 1.6.1130 only accept object ids from 0x800' };
  });

  private atLeast(version: number[], min: number[]): boolean {
    for (const [i, m] of min.entries()) {
      const v = version[i] ?? 0;
      if (v !== m) return v > m;
    }
    return true;
  }

  pct(n: number, max: number): number {
    return Math.min(100, (n / max) * 100);
  }

  slotTone(n: number, max: number): string {
    return n / max > 0.95 ? 'bad' : n / max > 0.8 ? 'warn' : 'ok';
  }

  age(ms: number | null): string {
    if (!ms) return '';
    const days = Math.floor((Date.now() - ms) / 86_400_000);
    return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
  }

  async updateMasterlist() {
    this.downloading.set(true);
    this.downloadError.set('');
    try {
      this.masterlist.set(await (await this.backend.ready).updateMasterlist(this.vr()));
      await this.ws.analyze(true);
    } catch (e) {
      this.downloadError.set((e as Error).message);
    } finally {
      this.downloading.set(false);
    }
  }

  async removeWhiteouts() {
    const s = this.ws.session();
    if (!s) return;
    const list = this.whiteouts();
    if (
      !confirm(
        `Remove ${list.length} deletion marker(s)? The hidden files reappear from their mods. Only do this while no game or tool runs.`,
      )
    )
      return;
    this.removing.set(true);
    try {
      const b = await this.backend.ready;
      await b.removeWhiteouts(
        s.handle,
        list.map((w) => w.path),
      );
      this.whiteouts.set(await b.whiteouts(s.handle));
    } finally {
      this.removing.set(false);
    }
  }

  openExternal(url: string) {
    void this.trpc.openExternal.mutate(url);
  }
}
