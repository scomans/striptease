// Tools page (PLAN Phase 7), organized by task: build patches, generate LOD, build bodies,
// animations, edit plugins, clean plugins, free plugin slots, pack archives. Like the Run
// page: the jobs on the left, the selected one on the right. Each says whether its tool is
// there (or where to get it), what will happen, and offers one clear action. The strip at
// the bottom belongs to all of them: recent activity in plain words, each entry with Undo.
//
// Loaded on first use (see app.ts).
import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';

import type {
  GameRegistry,
  LodBuildReport,
  LootPlugin,
  ToolArchive,
  ToolCandidates,
  ToolDef,
  ToolRun,
  ToolDotnet,
  ToolRunRequest,
  ToolResource,
  ToolsInfo,
} from '../../../../shared/backend-api';
import { EndorseButton } from '../../downloads/endorse/endorse';
import { Installer } from '../../downloads/installer';
import { MenuAt } from '../../shell/context-menu/menu-at';
import { Backend, Trpc } from '../../shell/services';
import { Pages } from '../../shell/pages';
import { Workspace } from '../../shell/workspace';

/** The gear menu of an installed tool. */
interface Gear {
  x: number;
  y: number;
  id: string;
  name: string;
  via: string | null;
  nexusId: number | null;
  /** The tool's download page (Nexus or its own site). */
  url: string | null;
  /** A Run page entry (not a program inside a mod). */
  executable: boolean;
  /** Installed into `<instance>/tools` (uninstalling moves the folder to the trash). */
  inTools: boolean;
  folder: string | null;
  binary: string;
  dotnet: ToolDotnet | null;
}

/** A tool a task uses, with its state in this instance. */
interface ToolState {
  def: ToolDef;
  installed: boolean;
  missingFile: boolean;
  /** Provided by another tool's program (xLODGen by SSEEdit). */
  via: string | null;
}

const PATCHERS = ['synthesis', 'wryebash'];
const GENERATORS = ['pandora', 'nemesis'];
const EDITORS = ['xedit', 'zedit', 'smash'];

type JobId = 'patches' | 'lod' | 'bodies' | 'animations' | 'edit' | 'clean' | 'esl' | 'bsa';

interface Job {
  id: JobId;
  title: string;
  hint: string;
  /** Any of these tools does the job (none: built in). */
  needs?: string[];
  /** The one tool of the job; its state shows next to the title. */
  tool?: string;
}

const JOBS: Job[] = [
  { id: 'patches', title: 'Patches', hint: 'Synthesis, Bashed Patch', needs: PATCHERS },
  { id: 'lod', title: 'Generate LOD', hint: 'Distant terrain, objects and trees', needs: ['lodlite', 'texgen', 'dyndolod', 'xlodgen'] },
  { id: 'bodies', title: 'Bodies and outfits', hint: 'Build BodySlide meshes', needs: ['bodyslide', 'outfitstudio'], tool: 'bodyslide' },
  { id: 'animations', title: 'Animations', hint: 'Pandora, Nemesis', needs: GENERATORS },
  { id: 'edit', title: 'Edit plugins', hint: 'xEdit, zEdit, Mator Smash', needs: EDITORS },
  { id: 'clean', title: 'Clean dirty plugins', hint: "xEdit's Quick Auto Clean", needs: ['xedit'], tool: 'xedit' },
  { id: 'esl', title: 'Free plugin slots', hint: 'Turn small plugins into light ones' },
  { id: 'bsa', title: 'Pack into archives', hint: 'Loose files load faster from a BSA' },
];

/** The job that was open last; the page is created anew on every visit. */
let lastJob: JobId = 'patches';

@Component({
  selector: 'st-tools-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet, EndorseButton, MenuAt],
  templateUrl: './tools-page.html',
  styleUrl: './tools-page.css',
})
export class ToolsPage {
  readonly ws = inject(Workspace);
  readonly pages = inject(Pages);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly installer = inject(Installer);
  readonly info = signal<ToolsInfo | null>(null);
  readonly runs = signal<ToolRun[]>([]);
  readonly candidates = signal<ToolCandidates | null>(null);
  readonly loot = signal<LootPlugin[]>([]);
  /** Show every recent run, not only the latest. */
  readonly allRuns = signal(false);
  readonly expanded = signal<ReadonlySet<string>>(new Set());
  readonly queue = signal<{ done: number; total: number } | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly groups = signal('');
  readonly preset = signal('');
  /** Options of a lodlite build. */
  readonly lodForce = signal(false);
  readonly lodMap = signal(false);
  readonly lodSkipSeasons = signal(false);
  readonly lodExclude = signal('');
  readonly notice = signal('');
  readonly registry = signal<GameRegistry | null>(null);
  /** Resource downloads in progress: mod id → status text. */
  readonly fetching = signal<Record<number, string>>({});
  readonly resources = computed(() => this.info()?.resources ?? []);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly running = computed(() => this.runs().find((r) => r.status === 'running') ?? null);
  /** Something is going on: no second start. */
  readonly blocked = computed(() => this.busy() || this.readOnly() || !!this.running() || !!this.queue());
  /** Dirty plugins the user chose not to clean. */
  readonly ignored = signal<string[]>([]);
  readonly dirty = computed(() => {
    const skip = new Set(this.ignored().map((n) => n.toLowerCase()));
    return this.loot().filter((p) => p.dirty.length && !p.verifiedClean && !skip.has(p.name.toLowerCase()));
  });
  readonly gear = signal<Gear | null>(null);
  readonly dirtyNames = computed(() => this.dirty().map((p) => p.name));
  readonly eslNames = computed(() => (this.candidates()?.esl ?? []).map((c) => c.plugin));
  private readonly tools = computed(() => {
    const info = this.info();
    const m = new Map<string, ToolState>();
    for (const def of info?.catalog ?? []) {
      const found = info!.installed.filter((i) => i.id === def.id);
      m.set(def.id, {
        def,
        installed: found.some((i) => i.exists),
        missingFile: found.length > 0 && !found.some((i) => i.exists),
        via: found.find((i) => i.exists)?.via ?? null,
      });
    }
    return m;
  });
  readonly lodSteps = [
    { id: 'texgen', label: 'TexGen', hint: 'Textures for object LOD; run it before DynDOLOD' },
    { id: 'dyndolod', label: 'DynDOLOD', hint: 'Object and tree LOD' },
    { id: 'xlodgen', label: 'xLODGen', hint: 'Terrain LOD (optional, any order)' },
  ];
  readonly patchTools = PATCHERS;
  readonly generatorTools = GENERATORS;
  readonly editTools = EDITORS;
  /** The list on the left: one entry per job, with what is missing and how much there is to do. */
  readonly jobs = computed(() => {
    const c = this.candidates();
    const counts: Partial<Record<JobId, number>> = { clean: this.dirty().length, esl: c?.esl.length, bsa: c?.bsa.length };
    return JOBS.map((j) => ({
      ...j,
      count: counts[j.id] ?? 0,
      missing: !!this.info() && !!j.needs && !j.needs.some((id) => this.tool(id)?.installed),
    }));
  });
  private readonly selected = signal<JobId>(lastJob);
  readonly current = computed(() => this.jobs().find((j) => j.id === this.selected())!);
  private pollTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      this.ws.toolSeq();
      this.ws.ai();
      if (s) untracked(() => void this.reload());
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(this.pollTimer));
  }

  select(id: JobId) {
    lastJob = id;
    this.selected.set(id);
  }

  tool(id: string): ToolState | undefined {
    return this.tools().get(id);
  }

  toolName(id: string): string {
    return this.tool(id)?.def.name ?? id;
  }

  async reload() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      const [info, runs, candidates, loot] = await Promise.all([
        b.toolsInfo(s.handle),
        b.toolRuns(s.instanceDir, 30),
        b.toolCandidates(s.handle),
        b.lootReport(s.handle),
      ]);
      this.info.set(info);
      this.ignored.set(await b.toolIgnoredDirty(s.handle));
      try {
        this.registry.set(await b.gameRegistry(s.handle));
      } catch {
        this.registry.set(null); // game install or prefix unknown: nothing to check
      }
      this.runs.set(runs);
      this.candidates.set(candidates);
      this.loot.set(loot.ok ? loot.report.plugins : []);
      clearTimeout(this.pollTimer);
      if (runs.some((r) => r.status === 'running')) this.pollTimer = setTimeout(() => void this.reload(), 2000);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Starts an action; errors go to the banner. */
  async start(req: ToolRunRequest): Promise<ToolRun | undefined> {
    this.error.set('');
    this.busy.set(true);
    try {
      const run = await this.ws.runTool(req);
      if (!run) this.error.set(this.ws.editError());
      await this.reload();
      return run;
    } finally {
      this.busy.set(false);
    }
  }

  /** Waits until a started run is no longer running. */
  private async settle(id: string): Promise<ToolRun | undefined> {
    const s = this.ws.session();
    if (!s) return undefined;
    const b = await this.backend.ready;
    for (;;) {
      const r = (await b.toolRuns(s.instanceDir, 30)).find((x) => x.id === id);
      if (!r || r.status !== 'running') return r;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }

  /** Runs one action per item, one after the other (one tool at a time per instance). */
  private async each(items: string[], req: (item: string) => ToolRunRequest) {
    this.queue.set({ done: 0, total: items.length });
    try {
      for (const [i, item] of items.entries()) {
        this.queue.set({ done: i, total: items.length });
        const run = await this.start(req(item));
        if (!run) break;
        const end = run.status === 'running' ? await this.settle(run.id) : run;
        if (end?.status === 'failed') {
          this.error.set(`${item}: ${end.error ?? 'failed'}`);
          break;
        }
      }
    } finally {
      this.queue.set(null);
      await this.reload();
    }
  }

  async clean(plugins: string[]) {
    const what = plugins.length === 1 ? plugins[0] : `${plugins.length} plugins`;
    if (!confirm(`Clean ${what} with xEdit?\n\nEach plugin is backed up first; every cleaning can be undone.`)) return;
    await this.each(plugins, (plugin) => ({ tool: 'xedit', action: 'quickAutoClean', params: { plugin } }));
  }

  async flagEsl(plugins: string[]) {
    await this.each(plugins, (plugin) => ({ tool: 'eslflag', action: 'flag', params: { plugin } }));
  }

  async pack(mod: string) {
    if (!confirm(`Pack the loose files of ${mod} into archives?\n\nThe loose files are kept in the backup; this can be undone.`)) return;
    await this.start({ tool: 'autobsa', action: 'pack', params: { mod } });
  }

  async buildBodies() {
    await this.start({ tool: 'bodyslide', action: 'batchBuild', params: { groups: this.groups().trim(), preset: this.preset().trim() } });
  }

  async updateLod() {
    const params: Record<string, unknown> = {};
    if (this.lodForce()) params['force'] = true;
    if (this.lodMap()) params['mapLod'] = true;
    if (this.lodSkipSeasons()) params['skipSeasons'] = true;
    if (this.lodExclude().trim()) params['excludeWorlds'] = this.lodExclude().trim();
    await this.start({ tool: 'lodlite', action: 'update', params });
  }

  /** How far a running tool is, if it says so. */
  progress(r: ToolRun): { text: string; done: number; total: number } | null {
    if (r.tool !== 'lodlite') return null;
    const s = r.summary as LodBuildReport | null;
    if (!s?.worlds) return { text: 'Looking for changes…', done: 0, total: 0 };
    const current = Math.min(s.built + s.upToDate, s.worlds);
    const text = s.built ? `Building ${s.current} (world ${current} of ${s.worlds}).` : `Checking world ${current} of ${s.worlds}.`;
    return { text, done: Math.max(current - 1, 0), total: s.worlds };
  }

  async cancel(r: ToolRun) {
    if (!confirm(`Stop ${this.toolName(r.tool)}?\n\nFinished worlds stay; the next run continues with the rest.`)) return;
    try {
      await (await this.backend.ready).toolRunCancel(r.id);
    } catch (e) {
      this.error.set((e as Error).message);
    }
    await this.reload();
  }

  /** Runs that wrote their output mod themselves have nothing to put back. */
  canUndo(r: ToolRun): boolean {
    return r.status === 'applied' && this.tool(r.tool)?.def.actions.find((a) => a.id === r.action)?.output !== 'outputMod';
  }

  private async act(f: (dir: string, profile: string) => Promise<ToolRun>) {
    const s = this.ws.session();
    if (!s) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await f(s.instanceDir, s.profile);
      this.ws.afterEdit();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  async apply(r: ToolRun) {
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunApply(dir, profile, r.id));
  }

  async revert(r: ToolRun) {
    if (!confirm(`Undo: ${this.describe(r)}?`)) return;
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunRevert(dir, profile, r.id));
  }

  /** Takes back the permission to start a run without asking. */
  async askAgain(id: string) {
    const s = this.ws.session();
    if (!s) return;
    await this.ws.aiAction(async () => (await this.backend.ready).allowedRunRemove(s.instanceDir, id));
  }

  toggle(id: string) {
    const next = new Set(this.expanded());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.expanded.set(next);
  }

  /** Installs a tool from the archive the user downloaded (tools folder + Run page). */
  async installTool() {
    const file = await this.trpc.pickFile.mutate({
      title: 'Downloaded tool archive',
      filters: [{ name: 'Archives', extensions: ['zip', '7z', 'rar'] }],
    });
    if (file) await this.installToolFile(file);
  }

  async installToolFile(file: string) {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    this.error.set('');
    this.notice.set('');
    let plan: ToolArchive;
    try {
      plan = await b.toolArchiveInspect(s.handle, file);
    } catch (e) {
      this.error.set((e as Error).message);
      return;
    }
    const names = plan.programs.map((p) => p.name).join(', ');
    if (plan.asMod) {
      if (!confirm(`${names} is installed as a mod (its program lives in the Data folder). Continue?`)) return;
      await this.installer.install([file]);
      return;
    }
    const verb = plan.exists ? 'Update' : 'Install';
    const kept = plan.exists ? '\nFiles the tool wrote into that folder (settings, logs) are kept.' : '';
    if (!confirm(`${verb} ${names} in\n${plan.target}?\n\nIts programs are added to the Run page.${kept}`)) return;
    this.busy.set(true);
    try {
      const r = await b.toolArchiveInstall(s.handle, file);
      // The download now counts as installed (check mark in the downloads list).
      this.installer.downloadsSeq.update((n) => n + 1);
      const list = await b.listExecutables(s.instanceDir, s.profile);
      const norm = (p: string) => p.toLowerCase().replaceAll('\\', '/');
      const have = new Set(list.map((e) => norm(e.binary)));
      const titles = new Set(list.map((e) => e.title.toLowerCase()));
      const added: string[] = [];
      for (const p of r.programs) {
        if (have.has(norm(p.binary))) continue;
        const base = p.name.split(' / ')[0]!;
        let title = base;
        for (let n = 2; titles.has(title.toLowerCase()); n++) title = `${base} ${n}`;
        titles.add(title.toLowerCase());
        list.push({
          title,
          binary: p.binary,
          arguments: p.arguments,
          workingDirectory: null,
          steamAppId: '',
          hide: false,
          toolbar: false,
          outputMod: null,
          cpuAffinity: '',
        });
        added.push(title);
      }
      if (added.length) {
        await b.saveExecutables(s.instanceDir, s.profile, list);
        this.ws.executablesSeq.update((n) => n + 1);
      }
      this.notice.set(
        `${names} ${plan.exists ? 'updated' : 'installed'} in ${r.folder}.` + (added.length ? ` Added to Run: ${added.join(', ')}.` : ''),
      );
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  /** Nexus mod id of a tool that can be downloaded from Nexus. */
  nexusId(tool: string | undefined): number | null {
    return this.info()?.nexusTools.find((t) => t.tool === tool)?.modId ?? null;
  }

  /** Downloads a tool's resource mod from Nexus and installs it as a mod. */
  fetchResource(r: ToolResource) {
    return this.fromNexus(r.def.modId, r.def.name, (file) => this.installer.install([file]));
  }

  /** Downloads a tool from Nexus and installs it into the tools folder. */
  fetchTool(name: string, modId: number) {
    return this.fromNexus(modId, name, (file) => this.installToolFile(file));
  }

  /** Queues a Nexus download, follows it (NXM click without Premium) and hands the file on. */
  private async fromNexus(id: number, name: string, then: (file: string) => Promise<unknown>) {
    const s = this.ws.session();
    if (!s) return;
    const r = { def: { name } };
    const say = (text: string) => this.fetching.update((m) => ({ ...m, [id]: text }));
    const b = await this.backend.ready;
    this.error.set('');
    say('Looking up the newest file on Nexus…');
    try {
      const qid = await b.toolNexusDownload(s.handle, id);
      let opened = false;
      for (;;) {
        await new Promise((res) => setTimeout(res, 1000));
        const q = (await b.downloadQueue()).items.find((i) => i.id === qid);
        if (!q) throw new Error(`The download of ${r.def.name} was removed from the queue.`);
        if (q.status === 'waitingForNxm') {
          say('Click "Mod Manager Download" on the Nexus page (needed without Premium).');
          if (!opened) this.open(q.pageUrl);
          opened = true;
        } else if (q.status === 'queued' || q.status === 'downloading') {
          say(q.total ? `Downloading… ${Math.floor((q.bytes / q.total) * 100)} %` : 'Downloading…');
        } else if (q.status === 'done') {
          say('Installing…');
          await then(`${q.dir}/${q.fileName}`);
          break;
        } else {
          throw new Error(q.error ?? `The download of ${r.def.name} is ${q.status}.`);
        }
      }
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.fetching.update((m) => {
        const next = { ...m };
        delete next[id];
        return next;
      });
      await this.reload();
    }
  }

  async ignoreDirty(plugin: string, ignore: boolean) {
    const s = this.ws.session();
    if (!s) return;
    try {
      this.ignored.set(await (await this.backend.ready).toolIgnoreDirty(s.handle, plugin, ignore));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async openGear(ev: MouseEvent, id: string) {
    const s = this.ws.session();
    const t = this.tool(id);
    if (!s || !t?.installed) return;
    const b = await this.backend.ready;
    const inst = this.info()?.installed.find((i) => i.id === id && i.exists);
    const norm = (p: string) => p.replaceAll('\\', '/');
    const bin = norm(inst?.binary ?? '');
    const toolsDir = norm(this.info()?.toolsDir ?? '');
    const inTools = !!toolsDir && bin.toLowerCase().startsWith(toolsDir.toLowerCase() + '/');
    const executable = inst?.source.kind === 'executable' && !inst.via;
    const folder = !executable
      ? null
      : inTools
        ? `${toolsDir}/${bin.slice(toolsDir.length + 1).split('/')[0]}`
        : bin.slice(0, bin.lastIndexOf('/')) || null;
    let dotnet: ToolDotnet | null = null;
    try {
      dotnet = await b.toolDotnet(s.handle, id);
    } catch {
      dotnet = null;
    }
    this.gear.set({
      x: ev.clientX,
      y: ev.clientY,
      id,
      name: t.def.name,
      via: inst?.via ?? null,
      nexusId: inst?.via ? null : this.nexusId(id),
      url: t.def.url || null,
      executable,
      inTools,
      folder,
      binary: bin,
      dotnet,
    });
  }

  gearAction(g: Gear, action: 'nexus' | 'archive' | 'folder' | 'source' | 'dotnet' | 'uninstall', framework = '', major = 0) {
    this.gear.set(null);
    if (action === 'source' && g.url) this.open(g.url);
    if (action === 'nexus' && g.nexusId) void this.fetchTool(g.name, g.nexusId);
    else if (action === 'archive') void this.installTool();
    else if (action === 'folder' && g.folder) this.openFolder(g.folder);
    else if (action === 'dotnet') void this.installDotnet(framework, major);
    else if (action === 'uninstall') void this.uninstall(g);
  }

  /** `www.nexusmods.com` → `nexusmods.com`. */
  siteOf(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url;
    }
  }

  /** .NET Desktop runtimes offered besides the ones a tool asks for. */
  otherDotnet(d: ToolDotnet): number[] {
    const needed = new Set(d.needs.map((n) => n.major));
    const have = new Set((d.installed['Microsoft.WindowsDesktop.App'] ?? []).map((v) => Number(v.split('.')[0])));
    return [8, 9, 10].filter((m) => !needed.has(m) && !have.has(m));
  }

  async installDotnet(framework: string, major: number) {
    const s = this.ws.session();
    if (!s) return;
    const what = framework === 'Microsoft.AspNetCore.App' ? 'ASP.NET Core runtime' : 'Desktop Runtime';
    if (
      !confirm(
        `Install the .NET ${major} ${what} into the game's Wine prefix?\n\nThe installer (about 60 MB) comes from Microsoft (builds.dotnet.microsoft.com) and is checked against Microsoft's checksum.`,
      )
    )
      return;
    this.error.set('');
    this.busy.set(true);
    this.notice.set(`Installing .NET ${major}… this takes a minute.`);
    try {
      await (await this.backend.ready).installDotnet(s.instanceDir, framework, major);
      this.notice.set(`.NET ${major} ${what} installed in the Wine prefix.`);
    } catch (e) {
      this.notice.set('');
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  async fixRegistry() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    this.busy.set(true);
    try {
      const reg = await (await this.backend.ready).fixGameRegistry(s.instanceDir, s.handle);
      this.registry.set(reg);
      if (reg.ok) this.notice.set('Registry entries added: tools find the game now.');
      else this.error.set('The registry entries are still missing (the import was cancelled or failed).');
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  async uninstall(g: Gear) {
    const s = this.ws.session();
    if (!s || !g.folder) return;
    const text = g.inTools
      ? `Uninstall ${g.name}?\n\nThe folder ${g.folder} goes to the trash and its programs are removed from the Run page.`
      : `Remove ${g.name} from the Run page?\n\nIts files in ${g.folder} stay where they are.`;
    if (!confirm(text)) return;
    const b = await this.backend.ready;
    this.error.set('');
    this.busy.set(true);
    try {
      const norm = (p: string) => p.replaceAll('\\', '/').toLowerCase();
      const prefix = norm(g.folder) + '/';
      const list = await b.listExecutables(s.instanceDir, s.profile);
      const keep = list.filter((e) => (g.inTools ? !norm(e.binary).startsWith(prefix) : norm(e.binary) !== norm(g.binary)));
      if (keep.length !== list.length) {
        await b.saveExecutables(s.instanceDir, s.profile, keep);
        this.ws.executablesSeq.update((n) => n + 1);
      }
      if (g.inTools) await b.toolFolderTrash(s.handle, g.folder);
      this.notice.set(g.inTools ? `${g.name} uninstalled (folder moved to the trash).` : `${g.name} removed from the Run page.`);
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  openFolder(folder: string) {
    void this.trpc.openFolder.mutate(folder).catch((e: unknown) => this.error.set((e as Error).message));
  }

  open(url: string) {
    void this.trpc.openExternal.mutate(url);
  }

  /** The program waits for the user (a window to work in), as opposed to running alone. */
  waitsForUser(r: ToolRun): boolean {
    const action = this.tool(r.tool)?.def.actions.find((a) => a.id === r.action);
    return action?.automation === 'assisted' || action?.automation === 'gui';
  }

  dirtyText(p: LootPlugin): string {
    const d = p.dirty[0]!;
    const parts = [];
    if (d.itm) parts.push(`${d.itm} identical records`);
    if (d.deletedReferences) parts.push(`${d.deletedReferences} deleted references`);
    if (d.deletedNavmeshes) parts.push(`${d.deletedNavmeshes} deleted navmeshes`);
    return parts.join(', ');
  }

  navmeshes(p: LootPlugin): boolean {
    return p.dirty.some((d) => d.deletedNavmeshes > 0);
  }

  changeWord(c: string): string {
    return c === 'new' ? 'added' : c === 'modified' ? 'changed' : 'deleted';
  }

  /** One sentence about a run. */
  describe(r: ToolRun): string {
    const name = this.toolName(r.tool);
    const plugin = typeof r.params['plugin'] === 'string' ? (r.params['plugin'] as string) : '';
    const undone = r.status === 'reverted' ? ' (undone)' : '';
    if (r.status === 'running') return `${name} is running…`;
    if (r.status === 'failed') return `${r.title} failed: ${r.error ?? 'unknown error'}`;
    if (r.tool === 'xedit' && r.action === 'quickAutoClean') {
      const s = (r.summary ?? {}) as { itmRemoved?: number; udrFixed?: number; deletedNavmeshes?: number; saved?: boolean };
      if (!s.saved) return `${plugin} was already clean${undone}`;
      const parts = [];
      if (s.itmRemoved) parts.push(`${s.itmRemoved} identical records removed`);
      if (s.udrFixed) parts.push(`${s.udrFixed} deleted references fixed`);
      const nav = s.deletedNavmeshes ? `; ${s.deletedNavmeshes} deleted navmeshes still need a patch` : '';
      return `Cleaned ${plugin}${parts.length ? ': ' + parts.join(', ') : ''}${nav}${undone}`;
    }
    if (r.tool === 'eslflag') return `${plugin} now loads as a light plugin${undone}`;
    if (r.tool === 'autobsa') {
      const n = r.files.filter((f) => f.change === 'deleted').length;
      return `Packed ${n} loose files of ${String(r.params['mod'] ?? '')} into archives${undone}`;
    }
    if (r.tool === 'lodlite') {
      const s = r.summary as LodBuildReport | null;
      if (!s?.built) return `LOD is up to date (${s?.upToDate ?? 0} worlds checked)`;
      const bad = s.failedModels.length ? `; no LOD for ${s.failedModels.length} tree models` : '';
      return `LOD built for ${s.built} of ${s.worlds} worlds${bad}`;
    }
    const added = r.files.filter((f) => f.change === 'new').length;
    const changed = r.files.filter((f) => f.change === 'modified').length;
    if (!added && !changed) return `${r.title}: no files changed${undone}`;
    const where = r.outputMod ?? 'Overwrite';
    const parts = [];
    if (added) parts.push(`${added} files added to ${where}`);
    if (changed) parts.push(`${changed} files changed in their mods`);
    if (r.status === 'finished') return `${r.title}: ${parts.join(', ')}, not applied yet`;
    return `${r.title}: ${parts.join(', ')}${undone}`;
  }

  ago(ms: number): string {
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  }
}
