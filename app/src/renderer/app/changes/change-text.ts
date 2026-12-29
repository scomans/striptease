// Text of change sets: operation summaries, list moves and times.
import type { ChangeOp, ListMove } from '../../../shared/backend-api';

/** Where a moved entry was and goes: its separator path, else (plugins) its number in the list. */
export function moveText(m: ListMove): string {
  const pos = `${m.from} → ${m.to}`;
  if (!m.fromPath || !m.toPath) return pos;
  const from = pathText(m.fromPath);
  const to = pathText(m.toPath);
  return from === to ? `${from} · ${pos}` : `${from} → ${to}`;
}

function pathText(path: string[]): string {
  return path.length ? path.join(' › ') : 'top level';
}

export function opSummary(op: ChangeOp): string {
  const names = (v: string[]) => (v.length <= 3 ? v.join(', ') : `${v.slice(0, 2).join(', ')}, … (${v.length})`);
  switch (op.op) {
    case 'enableMods':
      return `${op.enabled ? 'Enable' : 'Disable'} ${names(op.mods)}`;
    case 'moveMods':
      if (op.winsOver) return `Move ${names(op.mods)} to win over ${op.winsOver}`;
      if (op.losesTo) return `Move ${names(op.mods)} to lose to ${op.losesTo}`;
      return `Move ${names(op.mods)} into ${op.intoSeparator ?? '?'}`;
    case 'activatePlugins':
      return `${op.active ? 'Activate' : 'Deactivate'} ${names(op.plugins)}`;
    case 'movePlugins':
      return op.loadAfter ? `Load ${names(op.plugins)} after ${op.loadAfter}` : `Load ${names(op.plugins)} before ${op.loadBefore ?? '?'}`;
    case 'addLootRule': {
      const parts = [];
      if (op.loadAfter.length) parts.push(`after ${names(op.loadAfter)}`);
      if (op.group) parts.push(`group "${op.group}"`);
      return `LOOT rule: ${op.plugin} ${parts.join(', ')}`;
    }
    case 'removeLootRule':
      return `Remove LOOT rule of ${op.plugin}`;
    case 'lootSort':
      return 'Sort plugins with LOOT';
    case 'labelMods':
      return `Label ${names(op.items.map((i) => i.mod))}`;
    case 'editFile':
      return `${op.content === undefined ? 'Edit' : 'Create'} ${op.path}${op.mod ? ` of ${op.mod}` : ''}${op.saveTo ? ` in ${op.saveTo}` : ''}`;
    case 'updateMod':
      return `Update ${op.mod}${op.version ? ` to ${op.version}` : ''}${op.risk ? ` (risk ${op.risk})` : ''}`;
    case 'installFile':
      return `Install ${op.mod}${op.version ? ` ${op.version}` : ''} from ${op.file.split(/[\\/]/).pop()}`;
  }
}

/** Date and time to the minute (`whenFull` has the seconds, e.g. for a tooltip). */
export function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function whenFull(ms: number): string {
  return new Date(ms).toLocaleString();
}
