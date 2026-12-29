// The files of a mod as a tree: folders first, then files, both by name. Only the rows
// under open folders are listed.
import type { ModFile } from '../../../../../shared/backend-api';

export interface TreeRow {
  path: string;
  name: string;
  depth: number;
  /** The file; null for a folder. */
  file: ModFile | null;
  /** Files in the folder and its subfolders (1 for a file). */
  files: number;
  size: number;
  open: boolean;
  /** Hidden from the game, by its own name or by a folder it is in. */
  hidden: boolean;
  /** Hidden by its own name: only this can be undone on the row itself. */
  ownHidden: boolean;
}

interface Folder {
  path: string;
  name: string;
  folders: Map<string, Folder>;
  files: ModFile[];
  count: number;
  size: number;
}

const SUFFIX = /(?<=[^/])\.mohidden(?=\/|$)/gi;
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
const byName = (a: string, b: string) => collator.compare(a, b);

/** The path without hidden marks: a folder stays open when it is hidden or shown again. */
export const visiblePath = (path: string) => path.replace(SUFFIX, '');

const isHidden = (name: string) => visiblePath(name) !== name;

const folder = (path: string): Folder => ({ path, name: baseName(path), folders: new Map(), files: [], count: 0, size: 0 });

export function buildTree(files: ModFile[]): Folder {
  const root = folder('');
  for (const file of files) {
    let at = root;
    at.count++;
    at.size += file.size;
    for (let i = file.path.indexOf('/'); i >= 0; i = file.path.indexOf('/', i + 1)) {
      const path = file.path.slice(0, i);
      const name = baseName(path);
      let next = at.folders.get(name);
      if (!next) at.folders.set(name, (next = folder(path)));
      at = next;
      at.count++;
      at.size += file.size;
    }
    at.files.push(file);
  }
  return root;
}

export function treeRows(root: Folder, isOpen: (path: string) => boolean): TreeRow[] {
  const rows: TreeRow[] = [];
  const add = (at: Folder, depth: number, inHidden: boolean) => {
    for (const f of [...at.folders.values()].sort((a, b) => byName(a.name, b.name))) {
      const ownHidden = isHidden(f.name);
      const hidden = inHidden || ownHidden;
      const open = isOpen(f.path);
      rows.push({ path: f.path, name: f.name, depth, file: null, files: f.count, size: f.size, open, hidden, ownHidden });
      if (open) add(f, depth + 1, hidden);
    }
    const files = at.files.map((file) => ({ file, name: baseName(file.path) })).sort((a, b) => byName(a.name, b.name));
    for (const { file, name } of files) {
      const { path, size, hidden } = file;
      rows.push({ path, name, depth, file, files: 1, size, open: false, hidden, ownHidden: isHidden(name) });
    }
  };
  add(root, 0, false);
  return rows;
}
