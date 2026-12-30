// The FOMOD wizard (PLAN Phase 5) with recorded choices (green: chosen last time) and the AI CLI's suggestions.
import { DialogRef, DIALOG_DATA } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';

import type { FomodEvaluation, FomodPluginType, FomodSuggestion, FomodView, GroupChoice } from '../../../../shared/backend-api';
import { Backend } from '../../shell/services';
import { Workspace } from '../../shell/workspace';
import { suggestionFor } from '../installer-suggestions';

export interface WizardData {
  view: FomodView;
  /** Reinstall of an existing mod: allow storing the choices without installing. */
  canSaveOnly: boolean;
  /** Choices the AI CLI suggested for this archive: preselected, with a reason per option (picked or not). */
  suggestion?: FomodSuggestion | null;
  /** Instance, mod name and archive the AI CLI can be asked to pick the options for. */
  ai?: { dir: string; mod: string; file: string };
}

export interface WizardResult {
  choices: GroupChoice[];
  saveOnly: boolean;
}

/** The "None" row of choose-one-or-none groups, in place of an option index. */
const NONE = -1;

const TYPE_HINT: Partial<Record<FomodPluginType, string>> = {
  Required: 'required',
  Recommended: 'recommended',
  NotUsable: 'not usable',
  CouldBeUsable: 'could be usable',
};

@Component({
  selector: 'st-fomod-wizard',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './fomod-wizard-dialog.html',
  styleUrl: './fomod-wizard-dialog.css',
})
export class FomodWizardDialog {
  readonly ref = inject<DialogRef<WizardResult>>(DialogRef);
  readonly data = inject<WizardData>(DIALOG_DATA);
  private readonly backend = inject(Backend);
  readonly ws = inject(Workspace);
  readonly view = this.data.view;
  readonly none = NONE;
  /** The AI CLI's choices for this archive, also when they arrive while open. */
  readonly suggestion = signal(this.data.suggestion ?? null);
  /** The suggestion was put into the boxes (not when it arrived after the user chose something). */
  readonly suggestionUsed = signal(false);
  /** The AI CLI was asked in the terminal and its choices have not arrived yet. */
  readonly asking = signal(false);
  /** Explicit choices by `step:group` (groups without one get the installer's defaults). */
  private readonly explicit = signal(new Map<string, number[]>());
  readonly evaluation = signal<FomodEvaluation | null>(null);
  readonly pos = signal(0);
  readonly hover = signal<{ step: number; group: number; plugin: number } | null>(null);
  readonly images = signal<Record<string, string | null>>({});
  /** Images being read from the archive (a solid one is unpacked for them). */
  readonly loadingImages = signal<ReadonlySet<string>>(new Set());
  /** What was chosen last time, by `step:group:option` (option `none`: nothing). */
  private readonly previous = new Set<string>();
  /** The user chose something here: a suggestion that arrives now must not replace it unasked. */
  private touched = false;
  private evalSeq = 0;

  readonly visibleSteps = computed(() => {
    const ev = this.evaluation();
    return this.view.steps.map((_, i) => i).filter((i) => ev?.steps[i]?.visible ?? i === 0);
  });
  readonly current = computed(() => {
    const steps = this.visibleSteps();
    const step = steps[Math.min(this.pos(), steps.length - 1)];
    return step === undefined ? null : { step };
  });
  /** Only changes when another step is shown (`current` is a new object after every evaluation). */
  private readonly shownStep = computed(() => this.current()?.step);
  /** The option described beside the list, and where it is. */
  readonly shown = computed(() => {
    const h = this.hover();
    const cur = this.current();
    if (h && cur && h.step === cur.step) return this.optionAt(h.step, h.group, h.plugin);
    if (!cur) return null;
    // First selected option of the step.
    const ev = this.evaluation()?.steps[cur.step];
    for (const [gi, g] of (ev?.groups ?? []).entries()) {
      const sel = g.selected[0];
      if (sel !== undefined) return this.optionAt(cur.step, gi, sel);
    }
    return null;
  });

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);

  constructor() {
    // The boxes always show the evaluated selection. The browser toggles a box on click;
    // a `[checked]` binding only writes when its value changes, so whenever the result
    // differs from what the click did (rules of the group, required options), the boxes
    // are set here after rendering. (Preventing the click instead let the browser undo
    // the box afterwards, and an option could look unselected while it was selected.)
    afterRenderEffect(() => {
      this.evaluation();
      this.current();
      for (const box of this.host.nativeElement.querySelectorAll<HTMLInputElement>('input[data-on]')) {
        const on = box.dataset['on'] === '1';
        if (box.checked !== on) box.checked = on;
      }
    });
    // Another step starts at its first group, and its entry in the step list is in view.
    afterRenderEffect(() => {
      this.shownStep();
      const host = this.host.nativeElement;
      host.querySelector('.groups')?.scrollTo({ top: 0 });
      host.querySelector('.step.on')?.scrollIntoView({ block: 'nearest' });
    });
    // Stored suggestions announce themselves through the AI state's change counter. The AI
    // CLI may also be working on this installer without having been asked from here.
    effect(() => {
      this.ws.ai();
      untracked(() => void this.loadSuggestion());
    });
    // Images of the step being shown: also when moving to another step (Next, Back, the
    // step list), not only after the selection was evaluated.
    effect(() => {
      this.current();
      untracked(() => void this.loadImages());
    });
    for (const [s, g, p, on] of this.view.previous?.marks ?? []) if (on) this.previous.add(`${s}:${g}:${p}`);
    for (const [s, g] of this.view.previous?.none ?? []) this.previous.add(`${s}:${g}:${NONE}`);
    // The AI CLI's choices come first, then last time's, then the installer's defaults.
    if (this.suggestion()) this.useSuggestion();
    else this.startFrom(this.view.previous?.hasChoices ? this.view.previous.choices : []);
  }

  /** Takes over choices the AI CLI stored for this archive since the last look. */
  private async loadSuggestion() {
    const c = this.data.ai;
    if (!c) return;
    const all = await (await this.backend.ready).fomodSuggestions(c.dir).catch((): Record<string, FomodSuggestion> => ({}));
    const sg = suggestionFor(all, c.mod, c.file);
    if (this.destroyRef.destroyed || !sg || sg.at <= (this.suggestion()?.at ?? 0)) return;
    const use = this.asking() || !this.touched;
    this.asking.set(false);
    this.suggestion.set(sg);
    this.suggestionUsed.set(false);
    if (use) this.useSuggestion();
  }

  /** Options the AI CLI picked (or `NONE`), whether or not it gave a reason or changed anything. */
  private readonly picked = computed(
    () =>
      new Set(
        (this.suggestion()?.choices ?? []).flatMap((c) => (c.plugins.length ? c.plugins : [NONE]).map((p) => `${c.step}:${c.group}:${p}`)),
      ),
  );

  private optionAt(step: number, group: number, plugin: number) {
    const option = this.view.steps[step]?.groups[group]?.plugins[plugin];
    return option ? { step, group, plugin, option } : null;
  }

  pickedByAgent(s: number, g: number, p: number): boolean {
    return this.picked().has(`${s}:${g}:${p}`);
  }

  /** Why the AI CLI picked an option or did not (empty: no reason given). */
  note(s: number, g: number, p: number): string {
    return this.suggestion()?.notes[`${s}:${g}:${p}`] ?? '';
  }

  /** Has the AI CLI pick the options in the terminal; they are preselected when stored. */
  askAgent() {
    const c = this.data.ai;
    if (!c) return;
    this.asking.set(true);
    void this.ws.pickInstallerOptions([c]);
  }

  useSuggestion() {
    this.suggestionUsed.set(true);
    this.touched = false;
    this.startFrom(this.suggestion()?.choices ?? []);
  }

  /** Replaces all choices (groups not named get the installer's defaults). */
  private startFrom(choices: GroupChoice[]) {
    this.explicit.set(new Map(choices.map((c) => [`${c.step}:${c.group}`, c.plugins])));
    void this.evaluate();
  }

  sourceLabel(s: string): string {
    return (
      {
        installer: 'an earlier installation',
        reconstructed: 'a reconstruction',
        fomodPlus: 'FOMOD Plus',
        mo2Improved: 'MO2 Improved',
        rememberChoices: 'Remember Installation Choices',
        manual: 'a manual mark',
        collection: 'a collection',
      }[s] ?? s
    );
  }

  pct(c: number): string {
    return `${Math.round(c * 100)} %`;
  }

  previousTitle(): string {
    const p = this.view.previous;
    if (!p) return '';
    return `Choices from ${this.sourceLabel(p.source)}${p.confidence !== null ? `, ${this.pct(p.confidence)} certain` : ''}`;
  }

  /** Was the option (or `none`) chosen last time? */
  chosenBefore(s: number, g: number, p: number): boolean {
    return this.previous.has(`${s}:${g}:${p}`);
  }

  single(kind: string): boolean {
    return kind === 'SelectExactlyOne' || kind === 'SelectAtMostOne';
  }

  kindHint(kind: string): string {
    return (
      {
        SelectExactlyOne: 'choose one',
        SelectAtMostOne: 'choose one',
        SelectAtLeastOne: 'choose at least one',
        SelectAll: 'all',
        SelectAny: 'any',
      }[kind] ?? ''
    );
  }

  typeHint(t: FomodPluginType): string {
    return TYPE_HINT[t] ?? '';
  }

  /** Selects an option, or nothing (`none`). */
  pick(step: number, group: number, plugin: number) {
    const g = this.view.steps[step]?.groups[group];
    const ge = this.evaluation()?.steps[step]?.groups[group];
    if (!g || !ge) return this.resync();
    const type = ge.types[plugin];
    if (type === 'NotUsable' || type === 'Required' || g.kind === 'SelectAll') return this.resync();
    const cur = ge.selected;
    // Already selected in a choose-one group: the click checked the box again; done.
    if (this.single(g.kind) && cur.includes(plugin)) return;
    let next: number[];
    if (plugin === NONE) next = [];
    else if (this.single(g.kind)) next = [plugin];
    else next = cur.includes(plugin) ? cur.filter((x) => x !== plugin) : [...cur, plugin].sort((a, b) => a - b);
    this.touched = true;
    const m = new Map(this.explicit());
    m.set(`${step}:${group}`, next);
    this.explicit.set(m);
    void this.evaluate();
  }

  /** Puts the boxes back to the evaluated selection after a click that changed nothing. */
  private resync() {
    setTimeout(() => this.evaluation.update((e) => e && { ...e }));
  }

  usePrevious() {
    this.touched = true;
    this.startFrom(this.view.previous?.choices ?? []);
  }

  useDefaults() {
    this.touched = true;
    this.startFrom([]);
  }

  private choices(): GroupChoice[] {
    return [...this.explicit()].map(([k, plugins]) => {
      const [step, group] = k.split(':').map(Number);
      return { step: step ?? 0, group: group ?? 0, plugins };
    });
  }

  private async evaluate() {
    const seq = ++this.evalSeq;
    const api = await this.backend.ready;
    const ev = await api.fomodEvaluate(this.view.id, this.choices());
    if (seq !== this.evalSeq) return;
    this.evaluation.set(ev);
    if (this.pos() >= this.visibleSteps().length) this.pos.set(Math.max(0, this.visibleSteps().length - 1));
    void this.loadImages();
  }

  /** Images of the current step (and the module image), in one archive pass. */
  private async loadImages() {
    const cur = this.current();
    const want = new Set<string>();
    if (this.view.image) want.add(this.view.image);
    if (cur) for (const g of this.view.steps[cur.step]?.groups ?? []) for (const p of g.plugins) if (p.image) want.add(p.image);
    const have = this.images();
    const missing = [...want].filter((p) => !(p in have));
    if (!missing.length) return;
    // Mark as requested so a second evaluation does not ask again.
    this.images.set({ ...have, ...Object.fromEntries(missing.map((p) => [p, null])) });
    this.loadingImages.update((s) => new Set([...s, ...missing]));
    try {
      const got = await (await this.backend.ready).fomodImages(this.view.id, missing);
      this.images.update((m) => ({ ...m, ...got }));
    } finally {
      this.loadingImages.update((s) => new Set([...s].filter((p) => !missing.includes(p))));
    }
  }

  /** Installs with last time's choices, whatever is selected here. */
  repeatPrevious() {
    this.ref.close({ choices: this.view.previous?.choices ?? [], saveOnly: false });
  }

  /** The current (normalized) selection of every visible group. */
  finish(saveOnly: boolean) {
    const ev = this.evaluation();
    if (!ev) return;
    const out: GroupChoice[] = [];
    ev.steps.forEach((s, si) => {
      if (!s.visible) return;
      s.groups.forEach((g, gi) => out.push({ step: si, group: gi, plugins: g.selected }));
    });
    this.ref.close({ choices: out, saveOnly });
  }
}
