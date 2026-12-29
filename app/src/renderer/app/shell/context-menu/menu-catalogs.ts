// Entries of the configurable context menus (PLAN Phase 8 "Custom context menus"), for
// the layout editor in the settings. The pages build their menus with the same ids.
import type { MenuCatalog } from './context-menu';

/** Entries of the mod list's context menu, for the menu layout editor in the settings. */
export const MOD_MENU: MenuCatalog = {
  id: 'mods',
  label: 'Mod list',
  entries: [
    { id: 'enable', label: 'Enable', group: 'state' },
    { id: 'disable', label: 'Disable', group: 'state' },
    { id: 'info', label: 'Information…', group: 'info' },
    { id: 'folder', label: 'Open folder', group: 'info' },
    { id: 'categories', label: 'Categories…', group: 'info' },
    { id: 'configMod', label: 'Mark as config mod / remove mark', group: 'info' },
    { id: 'move', label: 'Move to…', group: 'move' },
    { id: 'claudePlace', label: 'Sort in with AI', group: 'move' },
    { id: 'claudeLabel', label: 'Label with AI', group: 'move' },
    { id: 'pin', label: 'Pin / Unpin', group: 'view' },
    { id: 'focus', label: 'Focus on selection', group: 'view' },
    { id: 'sepAbove', label: 'New separator above…', group: 'separators' },
    { id: 'sepAround', label: 'New separator around selection…', group: 'separators' },
    { id: 'group', label: 'New group from selection…', group: 'separators' },
    { id: 'groupToggle', label: 'Turn into mod group / separator', group: 'separators' },
    { id: 'indent', label: 'Indent (nest)', group: 'separators' },
    { id: 'outdent', label: 'Outdent', group: 'separators' },
    { id: 'rename', label: 'Rename…', group: 'separators' },
    { id: 'reinstall', label: 'Reinstall…', group: 'install' },
    { id: 'update', label: 'Update', group: 'install' },
    { id: 'redownload', label: 'Download again', group: 'install' },
    { id: 'nexus', label: 'Open on Nexus', group: 'install' },
    { id: 'reconstruct', label: 'Reconstruct FOMOD choices', group: 'install' },
    { id: 'fomodMark', label: 'Mark as FOMOD install / remove mark', group: 'install' },
    { id: 'xedit', label: 'Open plugins in xEdit', group: 'tools' },
    { id: 'xeditConflicts', label: '…with conflicting plugins', group: 'tools' },
    { id: 'bsa', label: 'Pack into BSA…', group: 'tools' },
    { id: 'remove', label: 'Remove…', group: 'remove' },
    { id: 'collapseAll', label: 'Collapse all', group: 'list' },
    { id: 'expandAll', label: 'Expand all', group: 'list' },
    { id: 'orderFrom', label: 'Order from profile', group: 'list' },
    { id: 'importLayout', label: 'Import separator layout…', group: 'list' },
    { id: 'ignored', label: 'Ignored conflicts…', group: 'list' },
    { id: 'reload', label: 'Reload from disk', group: 'list' },
  ],
};

/** Entries of the downloads panel's context menu. */
export const DOWNLOAD_MENU: MenuCatalog = {
  id: 'downloads',
  label: 'Downloads',
  entries: [
    { id: 'install', label: 'Install / reinstall', group: 'install' },
    { id: 'aiOptions', label: 'Pick installer options with AI', group: 'install' },
    { id: 'nexus', label: 'Open on Nexus', group: 'nexus' },
    { id: 'endorse', label: 'Endorse / withdraw endorsement', group: 'nexus' },
    { id: 'tags', label: 'Tags', group: 'tags' },
    { id: 'manageTags', label: 'Manage tags…', group: 'tags' },
    { id: 'hide', label: 'Hide / show again', group: 'remove' },
    { id: 'delete', label: 'Delete to trash…', group: 'remove' },
  ],
};

export const MENU_CATALOGS: MenuCatalog[] = [MOD_MENU, DOWNLOAD_MENU];
