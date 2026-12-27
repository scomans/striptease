// The files a change set edits, each with its line diff.
import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { DiffLine, PreviewFile } from '../../../../shared/backend-api';

/** Shows every changed line: it is what the user approves, so nothing is cut off. */
@Component({
  selector: 'st-file-edits',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './file-edits-view.html',
  styleUrl: './file-edits-view.css',
})
export class FileEditsView {
  readonly files = input.required<PreviewFile[]>();
  readonly sign: Record<DiffLine['kind'], string> = { same: ' ', removed: '−', added: '+', gap: '⋯' };

  /** Where the result goes, and what happens to the file it is based on. */
  target(f: PreviewFile): string {
    const place = f.mod === null ? 'profile' : f.newMod ? `new mod ${f.mod}` : f.mod;
    if (f.newFile) return `${place} · new file`;
    return f.copiedFrom ? `${place} · copy of the file in ${f.copiedFrom}, which stays as it is` : place;
  }
}
