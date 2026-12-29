// Agent-neutral catalogue of the tasks the app hands to an AI CLI (PLAN 4.6.8), and the
// rules text every agent reads. The adapters in `agents/` turn them into whatever the
// agent loads: slash commands, task files, a rules file.
//
// Other tasks are referenced as `{{task:<id>}}`; each adapter renders the reference.
// `$ARGUMENTS` stands for the arguments the user (or the app) passes with a task.
import type { AgentTaskInfo, TaskCall, TaskId } from '../../shared/backend-api';

export interface AgentTask {
  id: TaskId;
  /** A few words, for the task's terminal tab. */
  title: string;
  /** Proposes changes to the setup: such tasks run one after another. */
  changes?: boolean;
  /** One line: what the task does. */
  description: string;
  /** How to write the arguments, if the task takes any. */
  argumentHint?: string;
  /** The arguments are a list of names; adapters quote each of them. */
  argList?: boolean;
  /** The task text; `$ARGUMENTS` is the placeholder for the arguments. */
  body: string;
}

export const TASKS: readonly AgentTask[] = [
  {
    id: 'check-after-update',
    title: 'Check game update',
    description: 'Check which mods break after a Skyrim update',
    argumentHint: '[game version, default: the next update]',
    body: `Check this instance for a Skyrim update. Target version: $ARGUMENTS (if empty: the
next, still unknown update — use the target "next").

1. Call \`instance_summary\` for the game version, the SKSE build and the Address Library.
2. Call \`skse_report\` with the target. Separate:
   - plugins that are broken **already now** (wrong SKSE build, missing Address Library, built for
     the Address Library format before 1.7.99),
   - plugins that work now but **break on the target** (they list fixed game versions),
   - version-independent plugins the report does not call incompatible — usually fine
     once the Address Library and SKSE for the new version are released.
   - plugins with state \`Unknown\`: SKSE loads them, but the reason says why they may still
     fail when the game starts. Do not call them compatible or broken.
3. Group the affected plugins by mod and say what the user should watch for
   (wait for an update, disable before updating, keep the game on the old version).
4. If SKSE itself does not match the game, say so first: nothing SKSE-based runs then.

Finish with a short list: "breaks now", "breaks after the update", "should survive".
`,
  },
  {
    id: 'check-load-order',
    title: 'Check load order',
    description: 'Check plugins and load order for problems',
    body: `Check the plugins of this instance.

1. \`instance_summary\` for an overview.
2. \`list_plugins\` with mode \`problems\`: missing or late masters, unreadable plugins.
3. \`loot_messages\` with minimum severity \`warning\`: LOOT warnings, errors, dirty plugins.
4. For the most important findings, \`plugin_details\` (record conflicts, LOOT entry).

Explain each problem in one or two sentences and suggest a fix (install the missing
master, move a plugin, clean with xEdit, …). Do not change anything yet; offer to
propose the fixes that can be made as a change set (\`{{task:sort-plugins}}\`).
`,
  },
  {
    id: 'sort-plugins',
    title: 'Sort plugins',
    changes: true,
    description: 'Sort plugins - LOOT rules with reasons for what LOOT does not know',
    body: `Review the plugin load order of this instance and fix what LOOT gets wrong.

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
`,
  },
  {
    id: 'sort-mods',
    title: 'Sort mods',
    changes: true,
    description: "Sort mod priority - which mod's files should win",
    argumentHint: '[mod or separator to focus on]',
    body: `Review the mod priority (file conflicts) of this instance. Focus: $ARGUMENTS (if empty:
the mods with the most conflicts).

1. \`instance_summary\`; then \`list_mods\` (use the text filter for the focus) and
   \`file_conflicts\` / \`mod_details\` of the relevant mods.
2. Decide which mod should win each conflict: patches and fixes over what they patch,
   later, more specific replacers over general ones, the user's notes and tags first.
3. Propose the moves with \`propose_mod_order\` (winsOver / losesTo / intoSeparator), one
   reason per move. Do not move separators or reorder what has no conflicts.
4. Call \`apply_change_set\` and report the result. Ask with \`ask_user\` when it is a
   matter of taste.
`,
  },
  {
    id: 'place-new-mods',
    title: 'Sort in mods',
    changes: true,
    description: 'Sort mods into the mod list and check what they replace or clash with',
    argumentHint: '[mod names, each in double quotes; empty for the ones waiting in the app]',
    argList: true,
    body: `The user asked you to sort these mods into the existing mod list (freshly installed, or
picked in the mod list): $ARGUMENTS

If no mods are named here, call \`take_mods_to_place\` once: it returns the mods waiting in
the app and takes them off its list. Handle all of them in this run. A mod that is no
longer installed is left out.

1. \`instance_summary\` for the setup goals; \`list_separators\` for the user's
   scheme; \`list_mods\` for the order around where the mods sit now.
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
`,
  },
  {
    id: 'review-install-options',
    title: 'Review install options',
    description: 'Review installation options (FOMOD) after installing or removing mods',
    body: `Some installed mods' FOMOD installers would now offer other options because of other
mods (for example a patch for a newly installed mod).

1. \`install_option_review\` lists them with option names and descriptions.
2. For each mod judge whether the change matters: is it a compatibility patch for a mod
   that is really installed and active (\`list_mods\`, \`search\`)? Is it just a
   recommendation without effect? Where \`chosenInstead\` is set, the user's choice is
   recommended as well and only one option is possible: reinstalling does not clear the
   hint, so if the choice fits, tell the user to dismiss it.
3. Give the user a short list: "reinstall with option …" (and why), "can be ignored".
   Reinstalling is done by the user in the app (Mods page, review banner).
`,
  },
  {
    id: 'pick-installer-options',
    title: 'Installer options',
    description: 'Suggest FOMOD installer options for updates that wait for them, or for one archive',
    argumentHint: '[change set id, mod names, or mod names with archive; empty for all]',
    argList: true,
    body: `Updates that applied change sets could not install because their FOMOD installer needs
new choices. Suggest the best options for this setup. Scope: $ARGUMENTS (if empty: all).
When the scope names mods with their archives (the user is about to install or reinstall
them), suggest for exactly those, even if they are not pending updates. With several, they
get installed together: options of one may depend on another (a patch for a mod in the
scope is wanted although that mod is not installed yet; say so in the reason). Store each
as soon as it is decided.
If you suggested options for an archive before, the user wants them checked again: read the installer
and the setup anew instead of relying on the earlier answer, and store the result even if
it is the same.

1. \`instance_summary\` for the setup goals, \`pending_installer_choices\` for the updates.
2. For each update (or the named archive): \`update_installer\` shows the steps, options
   with descriptions, their type for this profile (Required / Recommended / NotUsable
   come from the installed files), the default and what was chosen last time.
   When nothing was recorded for an installed mod, run \`save_installer_choices\` first: it
   works out what the installed version was made with, for this and later updates.
3. Decide per group from the setup as it is now. Take options that fit it, above all
   Recommended ones, and compatibility patches exactly for the mods that are installed and
   active (\`search\`, \`list_mods\`). That an option was not chosen last time is no reason
   against it: the mod it is for may not have been active then. Pass over a Recommended
   option only for a reason that holds now (it conflicts, another option of the group fits
   better, a setup goal). Follow the setup goals for looks, gameplay and performance
   options. Last time's choice shows the user's taste: keep it where several options fit
   equally well. When the choice is pure taste and neither the goals nor last time's choice
   settle it, ask with \`ask_user\`.
4. \`suggest_installer_choices\` for every installer you looked at, with every group
   (no options = none) and a short summary. The user wants to know for every option why
   you picked it or not: give the others in \`notChosen\`. One short sentence, also for
   obvious ones ("Lux is not installed"). Be specific where you pass over a Recommended
   option or the default: name the mod or goal that decided it; "not chosen last time"
   alone does not count. When you pick something the user did not choose last time, say what
   speaks for it now. Store them also when your choices equal last time's, the defaults or
   what is installed already: the app shows that you picked only when they are stored,
   otherwise it looks as if you did nothing. On warnings (a step not shown, a group rule)
   or options listed in \`withoutReason\`, complete the choices and call it again.
5. Report per mod what you chose. Nothing is installed: the user opens the installer in
   the app (Changes page, Apply tab, the downloads, or where they started it), sees your choices
   preselected and installs.
`,
  },
  {
    id: 'update-mods',
    title: 'Plan updates',
    changes: true,
    description: 'Plan mod updates from Nexus - assess risks, propose safe updates',
    argumentHint: '[mod name, or empty for all]',
    body: `Plan updates for this instance. Scope: $ARGUMENTS (if empty: every mod with an update).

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
`,
  },
  {
    id: 'explain-mod',
    title: 'Explain mod',
    description: 'Explain a mod - what it does and how it fits in',
    argumentHint: '<mod name>',
    body: `Explain the mod "$ARGUMENTS" in this instance: \`mod_details\` (version, notes, conflicts,
plugins, SKSE plugins, dependencies), \`file_conflicts\`, and for its plugins
\`plugin_details\`. Say what it is for, what it depends on and what depends on it,
whether its conflicts look intended, and anything that looks wrong. Change nothing; if
something should change, propose a change set and ask for approval. At the end, if the
mod has no summary (\`mod_details\` shows \`summary\` empty), ask with \`ask_user\` whether to
save a short one with \`save_mod_summary\`.
`,
  },
  {
    id: 'summarize-mods',
    title: 'Summarize mods',
    description: 'Write short "what is this mod for" summaries for mods that have none',
    argumentHint: '[text filter]',
    body: `Write summaries for mods that have none (or an outdated one):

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
`,
  },
  {
    id: 'clean-plugins',
    title: 'Clean plugins',
    changes: true,
    description: 'Clean dirty plugins with xEdit (Quick Auto Clean), one by one',
    body: `Find plugins LOOT reports as dirty (\`loot_messages\`, the \`dirty\` entries; \`list_plugins\`
with mode \`loot\`). Leave out the game's own masters unless LOOT's cleaning info names them
explicitly, and plugins whose cleaning info says not to clean them. Show the list with the
ITM/UDR counts LOOT expects and ask which to clean (\`ask_user\`).

Then clean them one at a time: \`run_tool\` with tool \`xedit\`, action \`quickAutoClean\`,
params \`{"plugin": "<name>"}\`. After each run report the summary (ITMs removed, references
undeleted, deleted navmeshes, errors). Deleted navmeshes cannot be fixed by xEdit: name
them as manual work. Stop and ask when a run fails. At the end, run \`loot_messages\` again
and list what is still dirty. Every run can be reverted in the app (Tools page).
`,
  },
  {
    id: 'analyze-crash',
    title: 'Analyze crash',
    description: 'Look at the newest crash log and find likely causes',
    argumentHint: '[crash log name]',
    body: `Summarize the crash log $ARGUMENTS (default: the newest) with \`crash_log_summary\`. For the
modules at the top of the call stack name the mod (and check it with \`skse_report\`: is
the DLL compatible with the game version?); for the plugins mentioned near the crash, the
mods that provide them and their record conflicts (\`record_conflicts\`). Look at the SKSE
logs of the suspected mods (\`skse_logs\` with \`mod\`, \`read_log\` with grep "error").
Rank the likely causes, say how sure you are, and suggest the next step (update, disable,
reorder) as a change set only after asking. When the game crashed while loading or in the
main menu, offer to check an applied fix with \`launch_game\`.
`,
  },
  {
    id: 'analyze-freeze',
    title: 'Analyze freeze',
    description: 'The game hung without a crash log: find what it was doing last',
    body: `Run \`freeze_report\`. If it names a crash log of the same session, it was a crash: continue
as for crashes (\`crash_log_summary\`). Otherwise look at the SKSE logs written last (their
last lines and errors; read more with \`read_log\`) and at Papyrus: many stack dumps or
overload warnings point at the scripts named most and their mods. When Papyrus was not
logging in that session, offer to turn it on (Skyrim.ini, [Papyrus] bEnableLogging=1,
bEnableTrace=1, bLoadDebugInformation=1; an \`editFile\` operation when the profile has its
own INI files, else say how) and ask to reproduce the freeze. Rank the suspects, say
how sure you are, and suggest the next step (update, disable, reorder) as a change set only
after asking.
`,
  },
  {
    id: 'label-mods',
    title: 'Label mods',
    changes: true,
    description: 'Suggest categories and tags for mods that have none',
    argumentHint: '["mod name" ...] or [text filter]',
    argList: true,
    body: `Suggest categories and tags for unlabelled mods. $ARGUMENTS names the mods in quotes, or is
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
`,
  },
  {
    id: 'explain-log',
    title: 'Explain log',
    description: 'Explain an SKSE plugin log - what the errors and warnings mean',
    argumentHint: '<log name>',
    body: `Explain the log "$ARGUMENTS". Find it with \`skse_logs\` (it names the mod the log belongs
to) and read it with \`read_log\`: first the lines containing "error", "warn" and "fail"
(\`grep\`), then the end of the log. Say which plugin wrote it, what each distinct problem
means in plain words, and whether it matters (harmless noise, a missing file or setting,
or a real fault). Check the mod with \`mod_details\` and \`skse_report\` (is the DLL
compatible with the game version?). Quote the decisive lines. If a log does not say what is
wrong, say so; do not guess. Change nothing; if something should change, propose a change
set and ask for approval.
`,
  },
  {
    id: 'suggest-overwrite-rules',
    title: 'Suggest overwrite rules',
    description: 'Suggest rules that sort the files in the overwrite folder',
    body: `Suggest overwrite rules for the files that programs left in the overwrite folder. A rule
applies to the files there now and to those the same program writes later.

1. \`overwrite_files\` shows the files no rule takes yet and the saved rules. Page through
   \`files\` when \`groups\` does not say enough.
2. Find out what wrote the files and where they belong: \`list_tool_runs\` (which tools ran),
   \`search\` for the file or plugin name (which mod it belongs to), \`list_mods\` for
   output mods the user has already ("BodySlide Output", "Nemesis Output", …).
3. Choose one action per kind of file:
   - \`move\`: output of a tool goes into its output mod; settings an SKSE plugin or MCM
     wrote go into one of the user's \`configMods\` (\`instance_summary\`), not into the mod
     itself, where an update would replace them. Prefer an installed mod as the target; name a new
     one only when none fits.
   - \`log\`: logs that the program writes again at every start.
   - \`discard\`: only caches and temporary files that are certainly made again. Never
     for settings, saves, plugins or anything you are unsure about.
4. Keep it to few rules: one pattern per kind of file, wide enough for the next run of the
   program and narrow enough to leave other programs' files alone. No catch-all like \`*\`.
   Specific patterns before general ones. Do not suggest a rule again that the user
   switched off.
5. Store them with \`suggest_overwrite_rules\`, a reason per rule. When it refuses a rule,
   correct it and call it again with all of them.
6. Report what you suggested and which files you left out and why. The user adds the rules
   on the Overwrite page; do not move or delete anything yourself.
`,
  },
];

/** The rules every agent reads before it works in an instance folder. */
export const RULES = `# S.T.R.I.P.T.E.A.S.E. instance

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
- Something to add or correct in a change set that is still pending: change it with
  \`revise_change_set\` (all operations, old and new). Never propose a second one for
  the same thing; the user would have to reject the first.
- A change set of yours that turned out wrong or is not needed any more, and is not applied
  yet: take it back with \`withdraw_change_set\` and a short reason.
- Never edit, move or delete files in this folder yourself (mods, profiles,
  \`ModOrganizer.ini\`, \`plugins.txt\`, \`modlist.txt\`, \`.striptease/\`).
- Settings in configuration files (INI, JSON, TOML, …): find them with
  \`list_config_files\`, read them with \`read_config_file\`, and change them with an
  \`editFile\` operation in a change set, together with the other operations of the same
  task. The user sees the diff and always approves it. Edit the copy the game loads. For a
  file that came with a mod, use \`saveTo\`: an update of the mod would overwrite edits in
  place. The user's own settings live in their \`configMods\` (\`instance_summary\`,
  \`list_config_files\`): save there, with several in the one that has this file or files
  like it, and ask when that is unclear. Without any, suggest a name for a new one.
  Change only settings you know the meaning of, from the comments in the file or the mod's
  documentation.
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
- Start the game only with \`launch_game\`, never from the shell, and only to reproduce a
  crash or to check a fix; \`game_status\` waits for the result. The user approves the start
  in the app. It shows crashes while loading and in the main menu; for anything later ask
  the user to play. Never close the game yourself: unsaved progress would be lost.
- Modding tools (xEdit cleaning, Synthesis,
  BodySlide, DynDOLOD, …) only through \`run_tool\` (\`list_tools\` shows what is
  installed and how far each is automated); the user approves every run in the app and
  can revert it. Never start them from the shell. Reinstalling mods (FOMOD options)
  is done by the user in the app. For updates waiting for installer choices you can
  suggest the options (\`{{task:pick-installer-options}}\`); the app preselects them.
  Options an installed mod was made with are not lost in the chat: record them with
  \`save_installer_choices\`, and the next update reuses them.
- Links to nexusmods.com: read them with \`nexus_mod_info\` (\`page\` = the link,
  \`description=true\` for the page text), also for mods that are not installed. Never
  fetch them from the web: the website answers 403. Comments, bug reports and articles
  are not available; ask the user to paste what matters from them.
- Mod updates from Nexus: \`nexus_updates\` (after \`check_updates\` when the last check
  is old) gives candidates, changelog, warning signs and risk. Propose updates as
  \`updateMod\` operations in a change set; they always wait for the user's approval.
  Never ask for, read or handle the user's Nexus API key; downloads go through the app.
- Installing from a file: when you built a plugin from source or have an archive on this
  computer, do not ask the user to install it. Pack it like the Data folder, with all files
  of the mod, and propose an \`installFile\` operation in a change set; the user approves it in
  the app and can undo it. Never copy files into the mods folder yourself. Say in the reason
  where the file comes from. Do not offer files from untrusted sources.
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
- The overwrite folder holds what programs wrote: \`overwrite_files\` lists it. Rules that sort
  such files are suggested with \`suggest_overwrite_rules\`; the user adds them in the app.
- Answer in the user's language.
`;

export function taskById(id: TaskId): AgentTask {
  const t = TASKS.find((x) => x.id === id);
  if (!t) throw new Error(`unknown task: ${id}`);
  return t;
}

/** What the app shows of a task and how it schedules it (`prompt`: see `AgentTaskInfo`). */
export function taskInfo(call: TaskCall, prompt: string): AgentTaskInfo {
  const { title, changes = false } = taskById(call.task);
  const [first, ...more] = call.args ?? [];
  return { prompt, title: first ? `${title}: ${first}${more.length ? ` +${more.length}` : ''}` : title, changes };
}

/** `text` with every `{{task:<id>}}` replaced by `ref(id)`. */
export function renderRefs(text: string, ref: (id: TaskId) => string): string {
  return text.replace(/\{\{task:([a-z-]+)\}\}/g, (_, id: string) => ref(taskById(id as TaskId).id));
}
