// Nexus collections as the backend reports them to the UI.

export interface CollectionFile {
  info: { modId: number; fileId: number; modName: string; name: string; version: string };
  fileName: string;
  size: number;
  optional: boolean;
}

/** What a link to a collection leads to. */
export interface CollectionPreview {
  revision: {
    slug: string;
    name: string;
    summary: string;
    author: string;
    revision: number;
    size: number;
    adult: boolean;
    gameVersions: string[];
    /** Files from other places than Nexus. */
    external: string[];
    files: CollectionFile[];
  };
  /** Of its size, what is in the downloads folder already. */
  bytesHere: number;
  installed: { revision: number; profile: string } | null;
}

/** A mod of a collection that needs the user, or with something to know about it. */
export interface CollectionEntry {
  /** Its number, for `collectionSettle`. */
  entry: number;
  name: string;
  /** The installed mod ('' = none). */
  mod: string;
  progress: 'pending' | 'done' | 'open' | 'skipped';
  note: string;
  optional: boolean;
  source: 'nexus' | 'bundle' | 'direct' | 'browse' | 'manual';
  /** Nexus domain of its page: it can be another game's. */
  game: string;
  modId: number;
  fileId: number;
  url: string;
  instructions: string;
}

/** What could not be taken over as the curator has it. */
export interface CollectionReport {
  /** Order rules that contradict others: loads first, loads later. */
  droppedRules: [string, string][];
  unresolvedRules: number;
  /** Mods with the same files and no rule which one wins. */
  undecided: [string, string][];
  /** Plugins whose LOOT rule was left out, with the reason. */
  loot: [string, string][];
  other: string[];
}

export interface CollectionView {
  slug: string;
  name: string;
  author: string;
  game: string;
  revision: number;
  profile: string;
  finished: boolean;
  pending: number;
  done: number;
  open: number;
  skipped: number;
  entries: CollectionEntry[];
  hiddenFiles: number;
  /** Of the installed mods, those the user had before. */
  own: number;
  /** Why its files cannot be read (null = they can). It can only be removed then. */
  damaged: string | null;
  /** The curator's notes. */
  instructions: string;
  report: CollectionReport;
  /** Other profiles in which its mods are enabled. */
  usedBy: string[];
  live: {
    running: boolean;
    step: string;
    error: string | null;
    downloads: number;
    bytes: number;
    total: number;
    speed: number;
    /** Files that need a click on "Mod Manager Download" (free accounts). */
    clicks: { name: string; url: string }[];
  };
}

export type CollectionAction = 'install' | 'replace' | 'reinstall' | 'remove' | 'keep' | 'conflict';

export interface CollectionChange {
  key: string;
  action: CollectionAction;
  name: string;
  mod: string | null;
  from: string | null;
  to: string | null;
  optional: boolean;
  size: number | null;
}

/** What the newest revision changes (no changes: it is installed). */
export interface CollectionChanges {
  revision: number;
  changes: CollectionChange[];
}
