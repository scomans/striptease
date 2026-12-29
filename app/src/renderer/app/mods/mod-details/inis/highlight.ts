// Colors for INI-like text, with the CSS Custom Highlight API: the text stays one plain
// text node, so typing in large files stays fast.
const PATTERNS: [name: string, pattern: RegExp][] = [
  ['st-ini-comment', /^[ \t]*[;#].*$/gm],
  ['st-ini-section', /^[ \t]*\[[^\]\n]*\]/gm],
  ['st-ini-key', /^[ \t]*[^\s;#[=\n][^=\n]*(?==)/gm],
];
/** Larger files are shown without colors. */
const MAX = 300_000;
const COLORED = /\.(ini|toml|cfg|txt)$/i;

export function clearHighlight(): void {
  for (const [name] of PATTERNS) CSS.highlights.delete(name);
}

/** Colors the text in `el`, which must have it as its only child. */
export function highlight(el: HTMLElement, path: string): void {
  clearHighlight();
  const node = el.firstChild;
  const text = node?.nodeValue ?? '';
  if (!node || text.length > MAX || !COLORED.test(path)) return;
  for (const [name, pattern] of PATTERNS) {
    const ranges = Array.from(text.matchAll(pattern), (m) => {
      const range = new Range();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      return range;
    });
    CSS.highlights.set(name, new Highlight(...ranges));
  }
}
