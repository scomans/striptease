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
