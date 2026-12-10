// Shows HTML from outside (Nexus changelogs) safely: parsed in an inert document (no
// scripts run, nothing loads), only plain formatting tags are kept, every attribute is
// dropped except http(s) link targets; anything else becomes its text. Angular's own
// sanitizer runs on top when the result is bound to [innerHTML], the CSP blocks remote
// content, and the main process opens links in the system browser.
import { Pipe, type PipeTransform } from '@angular/core';

const KEEP = new Set([
  'a',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'del',
  'ins',
  'sub',
  'sup',
  'small',
  'mark',
  'code',
  'pre',
  'kbd',
  'br',
  'hr',
  'p',
  'div',
  'span',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
/** Dropped together with their content. */
const DROP = new Set(['script', 'style', 'template', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript', 'title', 'head']);

let inert: Document | undefined;

export function cleanHtml(src: string): string {
  inert ??= document.implementation.createHTMLDocument('');
  const box = inert.createElement('div');
  box.innerHTML = src;
  const out = inert.createElement('div');
  copy(box, out, inert);
  return out.innerHTML;
}

function copy(from: Node, to: Node, doc: Document) {
  for (const n of Array.from(from.childNodes)) {
    if (n.nodeType === Node.TEXT_NODE) {
      to.appendChild(doc.createTextNode(n.textContent ?? ''));
    } else if (n.nodeType === Node.ELEMENT_NODE) {
      const el = n as Element;
      const tag = el.localName;
      if (DROP.has(tag)) continue;
      if (!KEEP.has(tag)) {
        // Unknown tag: keep its content.
        copy(el, to, doc);
        continue;
      }
      const clean = doc.createElement(tag);
      if (tag === 'a') {
        const href = el.getAttribute('href')?.trim() ?? '';
        if (/^https?:\/\//i.test(href)) {
          clean.setAttribute('href', href);
          clean.setAttribute('title', href);
        }
      }
      copy(el, clean, doc);
      to.appendChild(clean);
    }
  }
}

/** `[innerHTML]="text | stSafeHtml"`. */
@Pipe({ name: 'stSafeHtml' })
export class SafeHtmlPipe implements PipeTransform {
  transform(v: string | null | undefined): string {
    return v ? cleanHtml(v) : '';
  }
}
