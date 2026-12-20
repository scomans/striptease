// Display text shared by the pages: byte sizes and separator titles.

/** A separator's name without the `_separator` suffix MO2 stores. */
export function separatorTitle(name: string): string {
  return name.replace(/_separator$/, '');
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[u]}`;
}
