// Project files for AI CLIs in the instance folder (PLAN 4.6.8):
//   .mcp.json                       the striptease MCP server via the stdio bridge
//   .claude/CLAUDE.md               rules for the assistant
//   .claude/commands/*.md           ready-made tasks ("check after Skyrim update", …)
//
// Files the user edited are never overwritten: the hash of what we wrote last is kept
// in `.claude/.striptease-files.json`; a file whose content no longer matches it is
// left alone. In `.mcp.json` only our own `striptease` entry is replaced, other
// servers stay. The token is not in any of these files: the bridge reads it from the
// app's state file.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ProjectFilesResult } from '../../shared/backend-api';
import { writeAtomic } from '../paths';

const TRACK_FILE = join('.claude', '.striptease-files.json');

const CLAUDE_MD = `# S.T.R.I.P.T.E.A.S.E. instance

This folder is a Mod Organizer 2 instance for Skyrim, managed with S.T.R.I.P.T.E.A.S.E.
The \`striptease\` MCP server gives you its analysis (mods, file and record conflicts,
plugins, the SKSE report, LOOT messages, overwrite markers) and lets you propose changes.

## Rules

- Use the \`striptease\` MCP tools for facts. Run the deterministic checks first
  (\`instance_summary\`, \`skse_report\`, \`list_plugins\`, \`loot_messages\`,
  \`file_conflicts\`, \`plugin_details\`) and base your conclusions on their results; say
  clearly when something is a guess.
- **Change things only through change sets**: \`propose_change_set\`,
  \`propose_mod_order\` or \`propose_loot_rules\`, then \`apply_change_set\`. Give every
  change set and every item a short, concrete reason. The user approves in the app; a
  snapshot is taken first, so every applied change set can be undone there.
- Never edit, move or delete files in this folder yourself (mods, profiles,
  \`ModOrganizer.ini\`, \`plugins.txt\`, \`modlist.txt\`, \`.striptease/\`).
- Plugin order: prefer LOOT rules (\`propose_loot_rules\`, sorted by LOOT afterwards)
  over moving plugins by hand; LOOT keeps rules for later sorts. Check existing rules
  and the LOOT groups with \`loot_rules\`.
- Mod priority (which files win): \`propose_mod_order\` with \`winsOver\` / \`losesTo\`,
  based on \`file_conflicts\` and what the mods are for.
- \`instance_summary\` has the user's **setup goals** (style, focus, what to avoid) in
  \`setupGoals\`. Follow them in every suggestion (updates, installer options, order).
  When they are empty and a choice depends on taste, ask, and suggest writing them in
  the app's settings.
- When a decision depends on the user's preferences, ask with \`ask_user\` (it shows the
  question in the app) or in the terminal. If a change set is rejected, ask why before
  proposing something similar.
- Mod summaries (\`save_mod_summary\`) only describe what a mod is for. Save them from
  \`mod_details\` or \`nexus_mod_info\` facts, never from the mod's name alone. \`list_mods\`
  with the states \`NoSummary\` or \`SummaryStale\` finds the mods that need one.
- Categories and tags: \`list_categories\` first (existing categories, the tags in use), then
  a \`labelMods\` operation in a change set. It only adds; a category not in the list
  does not exist and cannot be used; reuse an existing tag instead of a near duplicate.
  \`list_mods\` with the states \`NoCategory\` or \`NoTags\` finds unlabelled mods.
- Do not start the game; the user does that. Modding tools (xEdit cleaning, Synthesis,
  BodySlide, DynDOLOD, …) only through \`run_tool\` (\`list_tools\` shows what is
  installed and how far each is automated); the user approves every run in the app and
  can revert it. Never start them from the shell. Reinstalling mods (FOMOD options)
  is done by the user in the app. For updates waiting for installer choices you can
  suggest the options (\`/pick-installer-options\`); the app preselects them.
- Mod updates from Nexus: \`nexus_updates\` (after \`check_updates\` when the last check
  is old) gives candidates, changelog, warning signs and risk. Propose updates as
  \`updateMod\` operations in a change set; they always wait for the user's approval.
  Never ask for, read or handle the user's Nexus API key; downloads go through the app.
- Broken ESL conversions: \`list_plugins\` with mode \`problems\`, then \`plugin_details\`
  (\`eslOutOfRange\`: ESL flag but records outside 0x800–0xFFF; \`staleMasterRefs\`: the patch
  overrides records its master no longer has, usually because the master was compacted
  after the patch was made: the patch needs an update or a rebuild).
- Pinned plugins: the user can keep plugins last (generated patches) or lock their index
  (\`.striptease/plugin-pins/<profile>.json\`). Every load-order write, LOOT sorting and
  change sets included, applies the pins afterwards, so a proposed move of a pinned plugin
  has no effect: leave those plugins where they are.
- Record conflicts: \`record_conflicts\` (which plugins really change the same records)
  and \`record_diff\` (what differs in one record) before judging a plugin conflict.
- Crashes and SKSE problems: \`skse_logs\`, \`read_log\`, \`crash_log_summary\`; freezes
  without a crash log: \`freeze_report\`; damaged meshes and textures, also the ones a
  crash log names: \`asset_check\`. A DLL at the top of a crash's call stack is a
  lead, not proof; say so.
- Large instances have thousands of mods: use filters and paging (\`list_mods\`,
  \`list_plugins\`) instead of listing everything.
- Answer in the user's language.
`;

const CHECK_AFTER_UPDATE = `---
description: Check which mods break after a Skyrim update
argument-hint: "[game version, default: the next update]"
---
Check this instance for a Skyrim update. Target version: $ARGUMENTS (if empty: the
next, still unknown update — use the target "next").

1. Call \`instance_summary\` for the game version, the SKSE build and the Address Library.
2. Call \`skse_report\` with the target. Separate:
   - plugins that are broken **already now** (wrong SKSE build, missing Address Library),
   - plugins that work now but **break on the target** (they list fixed game versions),
   - version-independent plugins (Address Library / signature scanning) — usually fine
     once the Address Library and SKSE for the new version are released.
3. Group the affected plugins by mod and say what the user should watch for
   (wait for an update, disable before updating, keep the game on the old version).
4. If SKSE itself does not match the game, say so first: nothing SKSE-based runs then.

Finish with a short list: "breaks now", "breaks after the update", "should survive".
`;

const CHECK_LOAD_ORDER = `---
description: Check plugins and load order for problems
---
Check the plugins of this instance.

1. \`instance_summary\` for an overview.
2. \`list_plugins\` with mode \`problems\`: missing or late masters, unreadable plugins.
3. \`loot_messages\` with minimum severity \`warning\`: LOOT warnings, errors, dirty plugins.
4. For the most important findings, \`plugin_details\` (record conflicts, LOOT entry).

Explain each problem in one or two sentences and suggest a fix (install the missing
master, move a plugin, clean with xEdit, …). Do not change anything yet; offer to
propose the fixes that can be made as a change set (\`/sort-plugins\`).
`;

const SORT_PLUGINS = `---
description: Sort plugins - LOOT rules with reasons for what LOOT does not know
---
Review the plugin load order of this instance and fix what LOOT gets wrong.

1. \`instance_summary\`, then \`loot_messages\` and \`list_plugins\` with mode \`problems\`
   and mode \`conflicts\`.
2. \`loot_rules\` for the existing rules and the LOOT groups.
3. For plugins whose position matters (patches, record conflicts with a clear intended
   winner, plugins LOOT has no metadata for), look at \`plugin_details\` and the mod
   (\`mod_details\`): what overrides what, masters, the mod's description and notes.
4. Propose LOOT rules with \`propose_loot_rules\` (sort=true), one concrete reason per
   rule ("patch for X must load after X and Y", "group Late Loaders because …"). Keep it
   to rules that matter; do not restate what LOOT already does.
5. Call \`apply_change_set\` and report the result. Ask with \`ask_user\` when the right
   winner depends on taste.

Extra instructions from the user (may be empty): $ARGUMENTS
`;

const SORT_MODS = `---
description: Sort mod priority - which mod's files should win
argument-hint: "[mod or separator to focus on]"
---
Review the mod priority (file conflicts) of this instance. Focus: $ARGUMENTS (if empty:
the mods with the most conflicts).

1. \`instance_summary\`; then \`list_mods\` (use the text filter for the focus) and
   \`file_conflicts\` / \`mod_details\` of the relevant mods.
2. Decide which mod should win each conflict: patches and fixes over what they patch,
   later, more specific replacers over general ones, the user's notes and tags first.
3. Propose the moves with \`propose_mod_order\` (winsOver / losesTo / intoSeparator), one
   reason per move. Do not move separators or reorder what has no conflicts.
4. Call \`apply_change_set\` and report the result. Ask with \`ask_user\` when it is a
   matter of taste.
`;

const PLACE_NEW_MODS = `---
description: Sort mods into the mod list and check what they replace or clash with
argument-hint: "<mod names, each in double quotes>"
---
The user asked you to sort these mods into the existing mod list (freshly installed, or
picked in the mod list): $ARGUMENTS

1. \`instance_summary\` for the setup goals; \`list_mods\` to see the separators and
   the order around where the mods sit now.
2. For each of these mods: \`mod_details\` (what it is, its plugins, notes, Nexus category)
   and \`file_conflicts\` (which installed mods share files with it).
3. Check whether a new mod **replaces** an installed one or is **incompatible** with one:
   - Its Nexus page: when it has a Nexus id, \`nexus_mod_info\` with \`description=true\`
     (\`refresh=true\` when \`cached\` is false). Look for what the author says about
     incompatible mods, mods it replaces, includes or makes obsolete ("do not use with",
     "replaces", "already included", "alternative to", "standalone version of"), and
     about required patches.
   - Look up every mod the page names among the installed mods: \`list_mods\` with
     \`nexusId\` for a linked Nexus mod page (the number after \`/mods/\`), otherwise
     \`search\` or \`list_mods\` with a text filter.
   - Hints in the data: another installed mod with the same Nexus id (an older copy;
     \`list_mods\` with the new mod's \`nexusId\`),
     a mod whose files the new one overwrites almost completely (compare the shared
     files in \`file_conflicts\` with that mod's \`files\` in \`list_mods\`), or plugins that
     change the same records (\`record_conflicts\`) where the page warns about it.
   Only report what these facts support; a shared file alone is a normal conflict, not
   an incompatibility. When nothing is found, say so in one line.
4. Decide where each mod belongs:
   - the separator that fits its kind (look at what the other mods under each
     separator are for; follow the user's existing scheme, do not invent a new one),
   - its priority from its conflicts: patches and fixes win over what they patch,
     more specific replacers over general ones, a mod's own patches right below it.
   A mod with no conflicts only needs the right separator.
5. For a mod that step 3 found replaced by a new one or not to be used together with
   it, plan to disable it. When it is unclear which of the two the user wants to keep,
   ask with \`ask_user\` before proposing anything. Never disable a mod outside the
   change set the user approves.
6. Propose everything as **one** change set with \`propose_change_set\`: a \`moveMods\`
   operation per move (\`intoSeparator\`, \`winsOver\`, \`losesTo\`) and an
   \`enableMods\` operation with \`enabled: false\` for the mods to disable, each with a
   short reason (for disabling, quote the source). Do not move other mods. When a mod
   already sits in the right place and nothing is to be disabled, propose nothing for it
   and say so.
7. Call \`apply_change_set\` (the user approves it in the app).
8. Report where each mod went and why, and the result of the check: each finding with its
   source (quote the page, or name the data), what is disabled, and missing patches or
   requirements (the user installs them). Ask with \`ask_user\` when the right place is
   a matter of taste.
`;

const REVIEW_INSTALL_OPTIONS = `---
description: Review installation options (FOMOD) after installing or removing mods
---
Some installed mods' FOMOD installers would now offer other options because of other
mods (for example a patch for a newly installed mod).

1. \`install_option_review\` lists them with option names and descriptions.
2. For each mod judge whether the change matters: is it a compatibility patch for a mod
   that is really installed and active (\`list_mods\`, \`search\`)? Is it just a
   recommendation without effect?
3. Give the user a short list: "reinstall with option …" (and why), "can be ignored".
   Reinstalling is done by the user in the app (Mods page, review banner).
`;

const PICK_INSTALLER_OPTIONS = `---
description: Suggest FOMOD installer options for updates that wait for them, or for one archive
argument-hint: "[change set id, mod name, or mod name with archive; empty for all]"
---
Updates that applied change sets could not install because their FOMOD installer needs
new choices. Suggest the best options for this setup. Scope: $ARGUMENTS (if empty: all).
When the scope names a mod with its archive (the user opened its installer to install or
reinstall it), suggest for that one only, even if it is not a pending update.

1. \`instance_summary\` for the setup goals, \`pending_installer_choices\` for the updates.
2. For each update (or the named archive): \`update_installer\` shows the steps, options
   with descriptions, their type for this profile (Required / Recommended / NotUsable
   come from the installed files), the default and what was chosen last time.
3. Decide per group. Prefer what was chosen last time unless something changed; take
   compatibility patches only for mods that are installed and active (\`search\`,
   \`list_mods\`); follow the setup goals for looks, gameplay and performance options.
   When the choice is pure taste and the goals do not settle it, ask with \`ask_user\`.
4. \`suggest_installer_choices\` with a reason per option and a short summary. On
   warnings (a step not shown, a group rule), fix the choices and call it again.
5. Report per mod what you chose. Nothing is installed: the user opens the installer in
   the app (Changes page, Apply tab, or where they started it), sees your choices
   preselected and installs.
`;

const UPDATE_MODS = `---
description: Plan mod updates from Nexus - assess risks, propose safe updates
argument-hint: "[mod name, or empty for all]"
---
Plan updates for this instance. Scope: $ARGUMENTS (if empty: every mod with an update).

1. \`nexus_updates\` lists mods with newer versions on Nexus (with \`mod\` for one mod).
   If the last check is older than a day, run \`check_updates\` first.
2. For each mod judge the update with the deterministic data: candidate file (prefer
   \`via: chain\` or high confidence; ask when several fit), the changelog, the hints
   (new savegame needed, new requirements, SKSE / game version), the risk and FOMOD.
   An update with \`skse.updateMayFix\` may fix a broken SKSE plugin: say so and give it
   priority. Check new requirements against the installed mods (\`search\`, \`list_mods\`).
3. Group them: "safe" (low risk, no warnings), "check first" (say what to check), and
   "wait" (needs a new game, missing requirements, breaks SKSE plugins).
4. Propose the safe ones (and those the user wants) as one change set of \`updateMod\`
   operations with a reason and your risk per mod, then \`apply_change_set\`. The app
   downloads the files and installs them; the old versions stay in the trash folder and
   the change set can be undone. FOMOD mods reuse their stored choices; when new options
   appear, the app asks the user.
5. Report what was updated, what was left and why. Never touch the API key.
`;

const EXPLAIN_MOD = `---
description: Explain a mod - what it does and how it fits in
argument-hint: "<mod name>"
---
Explain the mod "$ARGUMENTS" in this instance: \`mod_details\` (version, notes, conflicts,
plugins, SKSE plugins, dependencies), \`file_conflicts\`, and for its plugins
\`plugin_details\`. Say what it is for, what it depends on and what depends on it,
whether its conflicts look intended, and anything that looks wrong. Change nothing; if
something should change, propose a change set and ask for approval. At the end, if the
mod has no summary (\`mod_details\` shows \`summary\` empty), ask with \`ask_user\` whether to
save a short one with \`save_mod_summary\`.
`;

const SUMMARIZE_MODS = `---
description: Write short "what is this mod for" summaries for mods that have none
argument-hint: "[text filter]"
---
Write summaries for mods that have none (or an outdated one):

1. \`list_mods\` with states \`NoSummary\` and \`SummaryStale\`, text filter "$ARGUMENTS" (may be
   empty). Say how many there are and start with at most 20; ask before doing more.
2. For each mod: \`mod_details\` (Nexus data, notes and tags, plugins, SKSE plugins,
   dependencies). When a Nexus id is known and the details say too little, also
   \`nexus_mod_info\`.
3. Save one or two sentences with \`save_mod_summary\`: what the mod does, what it needs
   or replaces. Use plain words, no marketing. If the facts do not say what the mod is
   for, save "unclear" or skip it; never guess from the name.
4. Mods with a summary the user wrote are left alone. Report how many you wrote, skipped
   and why, then list the unclear ones.
`;

const CLEAN_PLUGINS = `---
description: Clean dirty plugins with xEdit (Quick Auto Clean), one by one
---
Find plugins LOOT reports as dirty (\`loot_messages\`, the \`dirty\` entries; \`list_plugins\`
with mode \`loot\`). Leave out the game's own masters unless LOOT's cleaning info names them
explicitly, and plugins whose cleaning info says not to clean them. Show the list with the
ITM/UDR counts LOOT expects and ask which to clean (\`ask_user\`).

Then clean them one at a time: \`run_tool\` with tool \`xedit\`, action \`quickAutoClean\`,
params \`{"plugin": "<name>"}\`. After each run report the summary (ITMs removed, references
undeleted, deleted navmeshes, errors). Deleted navmeshes cannot be fixed by xEdit: name
them as manual work. Stop and ask when a run fails. At the end, run \`loot_messages\` again
and list what is still dirty. Every run can be reverted in the app (Tools page).
`;

const ANALYZE_CRASH = `---
description: Look at the newest crash log and find likely causes
argument-hint: "[crash log name]"
---
Summarize the crash log $ARGUMENTS (default: the newest) with \`crash_log_summary\`. For the
modules at the top of the call stack name the mod (and check it with \`skse_report\`: is
the DLL compatible with the game version?); for the plugins mentioned near the crash, the
mods that provide them and their record conflicts (\`record_conflicts\`). Look at the SKSE
logs of the suspected mods (\`skse_logs\` with \`mod\`, \`read_log\` with grep "error").
Rank the likely causes, say how sure you are, and suggest the next step (update, disable,
reorder) as a change set only after asking.
`;

const ANALYZE_FREEZE = `---
description: The game hung without a crash log: find what it was doing last
---
Run \`freeze_report\`. If it names a crash log of the same session, it was a crash: continue
as for crashes (\`crash_log_summary\`). Otherwise look at the SKSE logs written last (their
last lines and errors; read more with \`read_log\`) and at Papyrus: many stack dumps or
overload warnings point at the scripts named most and their mods. When Papyrus was not
logging in that session, say how to turn it on (Skyrim.ini, [Papyrus] bEnableLogging=1,
bEnableTrace=1, bLoadDebugInformation=1) and to reproduce the freeze. Rank the suspects, say
how sure you are, and suggest the next step (update, disable, reorder) as a change set only
after asking.
`;

const LABEL_MODS = `---
description: Suggest categories and tags for mods that have none
argument-hint: '["mod name" ...] or [text filter]'
---
Suggest categories and tags for unlabelled mods. $ARGUMENTS names the mods in quotes, or is
a text filter, or is empty (then all unlabelled mods):

1. \`list_categories\` (the categories that exist, the tags in use) and \`instance_summary\`
   (the setup goals). Then the mods to label: the named ones (\`mod_details\` shows what they
   have), otherwise \`list_mods\` with states \`NoCategory\` and \`NoTags\` and the text filter.
   Say how many there are and take at most 20; ask before more.
2. For each mod: \`mod_details\` (notes, summary, plugins, SKSE plugins, dependencies) and
   \`nexus_mod_info\` when a Nexus id is known. Decide from those facts only.
3. Propose one change set with a \`labelMods\` operation (one item per mod, a reason that
   says what the mod is). Categories only from \`list_categories\`; if none fits, add no
   category and say so, never invent one. At most 5 tags, lower case, reuse existing tags.
   Skip mods the facts say nothing about and list them at the end. Mods that already have
   a category or tags keep them; \`labelMods\` only adds.
4. \`apply_change_set\` to ask for approval, then report what was labelled and what was
   skipped.
`;

const EXPLAIN_LOG = `---
description: Explain an SKSE plugin log - what the errors and warnings mean
argument-hint: "<log name>"
---
Explain the log "$ARGUMENTS". Find it with \`skse_logs\` (it names the mod the log belongs
to) and read it with \`read_log\`: first the lines containing "error", "warn" and "fail"
(\`grep\`), then the end of the log. Say which plugin wrote it, what each distinct problem
means in plain words, and whether it matters (harmless noise, a missing file or setting,
or a real fault). Check the mod with \`mod_details\` and \`skse_report\` (is the DLL
compatible with the game version?). Quote the decisive lines. If a log does not say what is
wrong, say so; do not guess. Change nothing; if something should change, propose a change
set and ask for approval.
`;

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function readTrack(dir: string): Record<string, string> {
  try {
    return JSON.parse(readFileSync(join(dir, TRACK_FILE), 'utf8')) as Record<string, string>;
  } catch {
    return {};
  }
}

/** The `.mcp.json` entry for the bridge. */
function mcpEntry(bridge: string, instanceDir: string) {
  return { type: 'stdio', command: bridge, args: [], env: { STRIPTEASE_INSTANCE: instanceDir } };
}

export function writeProjectFiles(instanceDir: string, bridge: string | null): ProjectFilesResult {
  if (!existsSync(join(instanceDir, 'ModOrganizer.ini'))) throw new Error(`not an MO2 instance: ${instanceDir}`);
  const result: ProjectFilesResult = { written: [], unchanged: [], skipped: [] };
  const track = readTrack(instanceDir);

  // .mcp.json: merge our entry, keep everything else.
  if (bridge) {
    const file = join(instanceDir, '.mcp.json');
    let config: { mcpServers?: Record<string, unknown> } = {};
    let readable = true;
    if (existsSync(file)) {
      try {
        config = JSON.parse(readFileSync(file, 'utf8')) as typeof config;
      } catch {
        readable = false;
      }
    }
    if (!readable) {
      result.skipped.push('.mcp.json');
    } else {
      const entry = mcpEntry(bridge, instanceDir);
      if (JSON.stringify(config.mcpServers?.['striptease']) === JSON.stringify(entry)) {
        result.unchanged.push('.mcp.json');
      } else {
        config.mcpServers = { ...config.mcpServers, striptease: entry };
        writeAtomic(file, JSON.stringify(config, null, 2) + '\n');
        result.written.push('.mcp.json');
      }
    }
  }

  const files: [string, string][] = [
    [join('.claude', 'CLAUDE.md'), CLAUDE_MD],
    [join('.claude', 'commands', 'check-after-update.md'), CHECK_AFTER_UPDATE],
    [join('.claude', 'commands', 'check-load-order.md'), CHECK_LOAD_ORDER],
    [join('.claude', 'commands', 'sort-plugins.md'), SORT_PLUGINS],
    [join('.claude', 'commands', 'sort-mods.md'), SORT_MODS],
    [join('.claude', 'commands', 'place-new-mods.md'), PLACE_NEW_MODS],
    [join('.claude', 'commands', 'review-install-options.md'), REVIEW_INSTALL_OPTIONS],
    [join('.claude', 'commands', 'explain-mod.md'), EXPLAIN_MOD],
    [join('.claude', 'commands', 'summarize-mods.md'), SUMMARIZE_MODS],
    [join('.claude', 'commands', 'update-mods.md'), UPDATE_MODS],
    [join('.claude', 'commands', 'pick-installer-options.md'), PICK_INSTALLER_OPTIONS],
    [join('.claude', 'commands', 'clean-plugins.md'), CLEAN_PLUGINS],
    [join('.claude', 'commands', 'analyze-crash.md'), ANALYZE_CRASH],
    [join('.claude', 'commands', 'analyze-freeze.md'), ANALYZE_FREEZE],
    [join('.claude', 'commands', 'explain-log.md'), EXPLAIN_LOG],
    [join('.claude', 'commands', 'label-mods.md'), LABEL_MODS],
  ];
  for (const [rel, content] of files) {
    const file = join(instanceDir, rel);
    const want = sha(content);
    if (existsSync(file)) {
      const have = sha(readFileSync(file, 'utf8'));
      if (have === want) {
        result.unchanged.push(rel);
        track[rel] = want;
        continue;
      }
      if (track[rel] !== have) {
        // Not what we wrote last time: the user changed it (or wrote it), keep it.
        result.skipped.push(rel);
        continue;
      }
    }
    writeAtomic(file, content);
    track[rel] = want;
    result.written.push(rel);
  }
  writeAtomic(join(instanceDir, TRACK_FILE), JSON.stringify(track, null, 2) + '\n');
  return result;
}

/** Command line that starts Claude Code with a project command. */
export function claudeCommand(cli: string, command?: string): string {
  const quote = (s: string) => (process.platform === 'win32' ? `& "${s}"` : `'${s.replaceAll("'", "'\\''")}'`);
  return command ? `${quote(cli)} "${command}"` : quote(cli);
}
