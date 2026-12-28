// Types shared by the main process (tRPC router) and the renderer.

export interface InstanceListItem {
  path: string;
  addedAt: number;
  lastOpened?: number;
  /** The folder still contains ModOrganizer.ini. */
  valid: boolean;
}

export interface AppSettings {
  theme: string;
  /** Accent color (`#rrggbb`) that overrides the theme's; `null` keeps the theme's. */
  accent: string | null;
  lastInstance: string | null;
  /** Look for a newer app release at every start; `undefined`: not asked yet (the first start asks). */
  autoUpdates?: boolean;
  /** Where the detached terminal window was last. */
  terminalWindow?: { x: number; y: number; width: number; height: number; maximized: boolean };
  /** Interface preferences (PLAN Phase 8): columns, menus, shortcuts, tabs, small toggles. */
  ui?: UiPrefs;
}

/** Window name with which the renderer asks the main process for the detached terminal window. */
export const TERMINAL_WINDOW = 'striptease-terminal';

/** A mod list column: id, shown or not, width in px (`null`: the default). */
export interface ColumnPref {
  id: string;
  visible: boolean;
  width: number | null;
}

/** Layout of a context menu: entry ids in order, each placed at the top level, in a named submenu, or under "More". */
export interface MenuPref {
  order: string[];
  /** Entry id → submenu name (`''`: top level). Hidden entries go to the "More" submenu; nothing is removed. */
  placement: Record<string, string>;
}

export interface UiPrefs {
  /** Page tabs not shown in the header. */
  hiddenTabs?: string[];
  /** Hide the Updates tab while no update is known. */
  hideIdleUpdates?: boolean;
  /** Hide the Changes tab while nothing waits for approval. */
  hideIdleChanges?: boolean;
  /** Warn when the overwrite folder has files (Overview and before starting the game). */
  overwriteWarning?: boolean;
  /** Every task for the AI CLI gets a terminal tab (default); off: all go into one chat. */
  taskTabs?: boolean;
  /** Minutes until the idle tab of a task that changes the setup closes (default 10; 0: never). */
  closeTaskTabsAfter?: number;
  /** Desktop notification when the AI CLI waits for the approval of a change set (default off). */
  notifyReviews?: boolean;
  /** Desktop notification when the AI CLI asks a question (default off). */
  notifyQuestions?: boolean;
  /** Show these notifications also while the main window is in front (default off). */
  notifyInFront?: boolean;
  modColumns?: ColumnPref[];
  menus?: Record<string, MenuPref>;
  /** Action id → key combination (e.g. `Ctrl+Shift+G`; `''` = none). */
  shortcuts?: Record<string, string>;
}

export interface ThemeInfo {
  id: string;
  name: string;
  author?: string;
  version?: string;
  /** Base appearance, used for native widgets (`color-scheme`). */
  base: 'dark' | 'light';
  /** Version of the `--st-*` variable API the theme targets. */
  apiVersion: number;
}

/** Special start modes, selected by command-line flags. */
export type StartMode = 'normal' | 'selftest' | 'bench';

/** Progress of an app update download (`updates.download` subscription). */
export type UpdateEvent = { type: 'progress'; percent: number } | { type: 'downloaded' } | { type: 'error'; message: string };
