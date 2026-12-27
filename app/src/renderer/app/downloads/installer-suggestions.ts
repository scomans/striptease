// The installer choices the AI CLI stored for this instance's archives, kept up to date
// for the pages that list updates waiting for choices.
import { Injectable, effect, inject, signal, untracked } from '@angular/core';

import type { AppliedUpdate, FomodSuggestion } from '../../../shared/backend-api';
import { Backend } from '../shell/services';
import { Workspace } from '../shell/workspace';

/**
 * The choices for an archive among an instance's suggestions: made for this mod name, else
 * the latest for the same archive (the user may install it under another name).
 */
export function suggestionFor(all: Record<string, FomodSuggestion>, mod: string, file: string): FomodSuggestion | undefined {
  const own = all[mod];
  return own?.file === file ? own : latestFor(all, file);
}

function latestFor(all: Record<string, FomodSuggestion>, file: string): FomodSuggestion | undefined {
  return Object.values(all)
    .filter((s) => s.file === file)
    .sort((a, b) => b.at - a.at)[0];
}

@Injectable({ providedIn: 'root' })
export class InstallerSuggestions {
  private readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly byMod = signal<Record<string, FomodSuggestion>>({});

  constructor() {
    // New suggestions announce themselves through the AI state's change counter.
    effect(() => {
      this.ws.ai();
      const dir = this.ws.session()?.instanceDir;
      untracked(() => void this.load(dir));
    });
  }

  /** What the AI CLI picked for exactly this update's archive. */
  for(u: Pick<AppliedUpdate, 'mod' | 'file'>): FomodSuggestion | undefined {
    const s = this.byMod()[u.mod];
    return s && s.file === u.file ? s : undefined;
  }

  /** What the AI CLI picked for a download, whatever name it gets installed as. */
  forFile(file: string): FomodSuggestion | undefined {
    return latestFor(this.byMod(), file);
  }

  private async load(dir: string | undefined): Promise<void> {
    const all = dir ? await (await this.backend.ready).fomodSuggestions(dir).catch(() => ({})) : {};
    if (this.ws.session()?.instanceDir === dir) this.byMod.set(all);
  }
}
