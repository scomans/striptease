// Info tab: what the mod is for (summary, notes, tags, categories) and how it stands in the
// list (plugins, problems, conflicts, requirements).
import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';

import type { CategoryRow, LootPlugin, ModDetails } from '../../../../../shared/backend-api';
import { Backend } from '../../../shell/services';
import { Workspace } from '../../../shell/workspace';

type Tone = 'ok' | 'warn' | 'bad';
interface Finding {
  name: string;
  kind: string;
  tone: Tone;
  notes: { text: string; tone: Tone }[];
}

@Component({
  selector: 'st-mod-overview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './mod-overview.html',
  styleUrls: ['../tab.css', './mod-overview.css'],
})
export class ModOverview {
  private readonly backend = inject(Backend);
  private readonly ws = inject(Workspace);

  readonly handle = input.required<number>();
  readonly details = input.required<ModDetails>();
  readonly categories = input.required<CategoryRow[]>();
  readonly annotated = output<number>();
  readonly editCategories = output<number>();
  readonly showMod = output<string>();

  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly categoryNames = computed(() => {
    const names = new Map(this.categories().map((c) => [c.id, c.name]));
    return this.details().meta.categories.map((id) => names.get(id) ?? `#${id}`);
  });
  readonly partners = computed(() => {
    const d = this.details();
    return [
      { title: 'Overwrites', icon: 'win', mods: d.overwrites, none: 'Replaces no files of other mods.' },
      { title: 'Overwritten by', icon: 'lose', mods: d.overwrittenBy, none: 'No other mod replaces its files.' },
    ];
  });
  /** Plugins and SKSE plugins, those with problems first. */
  readonly findings = computed<Finding[] | null>(() => {
    const f = this.details().findings;
    if (!f) return null;
    const list = [
      ...f.plugins.map((p) => {
        const notes: Finding['notes'] = [
          ...p.missingMasters.map((m) => ({ text: `Master ${m} is missing`, tone: 'bad' as const })),
          ...p.lateMasters.map((m) => ({ text: `Master ${m} loads later`, tone: 'bad' as const })),
          ...(p.error ? [{ text: p.error, tone: 'bad' as const }] : []),
          ...lootNotes(p.loot),
        ];
        const kind = [p.master && 'ESM', p.light && 'ESL', !p.active && 'inactive'].filter(Boolean).join(' · ') || 'plugin';
        return { name: p.name, kind, tone: worst(notes), notes };
      }),
      ...f.dlls.map((d) => {
        const broken = ['Incompatible', 'MissingAddressLibrary', 'Error'].includes(d.state);
        const tone: Tone = broken ? 'bad' : d.state === 'Unknown' ? 'warn' : 'ok';
        return { name: d.name, kind: 'SKSE plugin', tone, notes: d.reason ? [{ text: d.reason, tone }] : [] };
      }),
    ];
    return list.sort((a, b) => TONES.indexOf(a.tone) - TONES.indexOf(b.tone));
  });

  async saveNotes(notes: string) {
    const { index } = this.details();
    await (await this.backend.ready).setModNotes(this.handle(), index, notes);
    this.annotated.emit(index);
  }

  async saveSummary(text: string) {
    const { index } = this.details();
    await (await this.backend.ready).setModSummary(this.handle(), index, text, 'user');
    this.annotated.emit(index);
  }

  async saveTags(text: string) {
    const { index } = this.details();
    const tags = text
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    await (await this.backend.ready).setModTags(this.handle(), index, tags);
    this.annotated.emit(index);
  }
}

const TONES: Tone[] = ['bad', 'warn', 'ok'];

function worst(notes: Finding['notes']): Tone {
  return TONES.find((t) => notes.some((n) => n.tone === t)) ?? 'ok';
}

function lootNotes(loot: LootPlugin | null): Finding['notes'] {
  if (!loot) return [];
  const notes: Finding['notes'] = loot.messages.map((m) => ({
    text: m.text,
    tone: m.severity === 'Error' ? 'bad' : m.severity === 'Warn' ? 'warn' : 'ok',
  }));
  if (loot.dirty.length) notes.push({ text: `Dirty, clean with ${loot.dirty[0]?.utility}`, tone: 'warn' });
  return notes;
}
