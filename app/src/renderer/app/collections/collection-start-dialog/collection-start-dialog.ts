// What a collection brings, before anything is installed: size, optional mods, what the app
// cannot do by itself, and the name of the new profile.
import { DIALOG_DATA, DialogRef } from '@angular/cdk/dialog';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import type { CollectionPreview } from '../../../../shared/collections';
import { validateModName } from '../../shell/dialogs';
import { formatSize } from '../../shell/format';

export interface StartData {
  preview: CollectionPreview;
  /** Names that are taken. */
  profiles: string[];
  premium: boolean;
}

export interface StartChoice {
  profile: string;
  /** File ids of the optional mods to leave out. */
  without: number[];
}

/** A free profile name from the collection's. */
function freeName(name: string, taken: string[]): string {
  const clean =
    name
      .replace(/[<>:"/\\|?*]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[. ]+$/, '')
      .trim() || 'Collection';
  const used = new Set(taken.map((t) => t.toLowerCase()));
  let free = clean;
  for (let n = 2; used.has(free.toLowerCase()); n++) free = `${clean} ${n}`;
  return free;
}

@Component({
  selector: 'st-collection-start-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './collection-start-dialog.html',
  styleUrl: './collection-start-dialog.css',
})
export class CollectionStartDialog {
  readonly ref = inject<DialogRef<StartChoice>>(DialogRef);
  readonly data = inject<StartData>(DIALOG_DATA);
  readonly size = formatSize;
  readonly revision = this.data.preview.revision;
  readonly optional = this.revision.files.filter((f) => f.optional);
  readonly required = this.revision.files.length - this.optional.length;
  readonly wanted = signal<ReadonlySet<number>>(new Set());
  readonly profile = signal(freeName(this.revision.name, this.data.profiles));

  readonly error = computed(() => {
    const name = this.profile().trim();
    if (!name) return 'The profile needs a name';
    if (this.data.profiles.some((p) => p.toLowerCase() === name.toLowerCase())) return 'There is a profile with this name';
    return validateModName(name);
  });
  readonly bytes = computed(() =>
    this.revision.files.filter((f) => !f.optional || this.wanted().has(f.info.fileId)).reduce((sum, f) => sum + f.size, 0),
  );

  want(id: number, on: boolean) {
    const next = new Set(this.wanted());
    if (on) next.add(id);
    else next.delete(id);
    this.wanted.set(next);
  }

  wantAll(on: boolean) {
    this.wanted.set(new Set(on ? this.optional.map((f) => f.info.fileId) : []));
  }

  ok() {
    if (this.error()) return;
    const without = this.optional.map((f) => f.info.fileId).filter((id) => !this.wanted().has(id));
    this.ref.close({ profile: this.profile().trim(), without });
  }
}
