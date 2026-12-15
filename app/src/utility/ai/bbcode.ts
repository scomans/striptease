// Nexus mod descriptions are BBCode mixed with a little HTML (<br />, entities). The AI
// reads them for what the page says about compatibility, so the markup goes and the text
// and link targets stay: a link to another mod page tells which mod is meant.

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Plain text of a BBCode description, at most `max` characters. */
export function bbcodeToText(src: string, max: number): { text: string; truncated: boolean } {
  const text = src
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    })
    .replace(/\[img[^\]]*\][\s\S]*?\[\/img\]/gi, '')
    .replace(/\[youtube\][\s\S]*?\[\/youtube\]/gi, '')
    .replace(/\[url=([^\]]+)\]([\s\S]*?)\[\/url\]/gi, (_m, url: string, label: string) => {
      const target = url.replace(/^["']|["']$/g, '');
      return label.trim() && label.trim() !== target ? `${label} (${target})` : target;
    })
    .replace(/\[\*\]/g, '\n- ')
    .replace(/\[line\]/gi, '\n')
    .replace(/\[\/?[a-z]+(=[^\]]*)?\]/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}
