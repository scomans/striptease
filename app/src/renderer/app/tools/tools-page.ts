// Tools page (PLAN Phase 7), organized by task: run patchers, generate LOD, build bodies,
// animations, edit plugins, clean plugins, free plugin slots, pack archives, in one column
// with a menu on the left to jump between them. Each task says
// whether its tool is there (or where to get it), what will happen, and offers one clear
// action. Below: recent activity in plain words, each entry with Undo.
//
// Loaded on first use (see app.ts).
import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked } from '@angular/core';

import type {
  GameRegistry,
  LootPlugin,
  ToolArchive,
  ToolCandidates,
  ToolDef,
  ToolRun,
  ToolDotnet,
  ToolRunRequest,
  ToolResource,
  ToolsInfo,
} from '../../../shared/backend-api';
import { EndorseButton } from '../downloads/endorse';
import { Installer } from '../downloads/install-ui';
import { MenuAt } from '../shell/menu-at';
import { Backend, Trpc } from '../shell/services';
import { Workspace } from '../shell/workspace';

/** The gear menu of an installed tool. */
interface Gear {
  x: number;
  y: number;
  id: string;
  name: string;
  via: string | null;
  nexusId: number | null;
  /** The tool's download page (Nexus or its own site). */
  url: string | null;
  /** A Run page entry (not a program inside a mod). */
  executable: boolean;
  /** Installed into `<instance>/tools` (uninstalling moves the folder to the trash). */
  inTools: boolean;
  folder: string | null;
  binary: string;
  dotnet: ToolDotnet | null;
}

/** A tool a task uses, with its state in this instance. */
interface ToolState {
  def: ToolDef;
  installed: boolean;
  missingFile: boolean;
  /** Provided by another tool's program (xLODGen by SSEEdit). */
  via: string | null;
}

@Component({
  selector: 'st-tools-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet, EndorseButton, MenuAt],
  host: { '(scroll)': 'onScroll()' },
  template: `
    <div class="page">
      <nav class="jobs" aria-label="Jobs">
        @for (j of jobs(); track j.id) {
          <button type="button" class="job" [class.active]="active() === j.id" (click)="jump(j.id)">
            <span class="dot" [class]="j.state"></span>
            <span class="job-name">{{ j.title }}</span>
            @if (j.count) {
              <span class="count">{{ j.count }}</span>
            }
          </button>
        }
      </nav>
      <div class="main">
        <header>
          <div>
            <h1>Tools</h1>
            <p class="muted">
              Common modding jobs. Tools run inside the virtual Data folder; what they write lands in your mods and can be undone below.
            </p>
          </div>
          <button
            class="st-button"
            [disabled]="blocked()"
            (click)="installTool()"
            title="Install SSEEdit, DynDOLOD, Synthesis, … from the archive you downloaded"
          >
            Install a tool…
          </button>
          <button class="st-button ghost" (click)="reload()">Refresh</button>
        </header>
        @if (notice()) {
          <div class="st-banner ok">
            {{ notice() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="notice.set('')">Dismiss</button>
          </div>
        }

        @if (running(); as r) {
          <div class="running">
            <span class="spinner"></span>
            <div>
              <strong>{{ toolName(r.tool) }} is running.</strong>
              {{
                waitsForUser(r)
                  ? 'Work in its window and close it when you are done; the result is collected then.'
                  : 'This takes a moment.'
              }}
            </div>
          </div>
        }
        @if (error()) {
          <div class="st-banner">
            {{ error() }} <span class="st-spacer"></span><button class="st-button ghost" (click)="error.set('')">Dismiss</button>
          </div>
        }
        @if (readOnly()) {
          <div class="st-banner warn">The instance is open in another program (e.g. MO2). Tools can only run when it is closed there.</div>
        }
        @if (registry(); as reg) {
          @if (!reg.ok) {
            <div class="st-banner warn">
              <span>
                The registry has no valid <code>Installed Path</code> entry for the game, so xEdit, BodySlide and other tools may not find
                it{{ reg.prefix ? ' (Wine prefix)' : '' }}.
                <details>
                  <summary>Details</summary>
                  @for (e of reg.entries; track e.key) {
                    <div class="small mono">
                      {{ e.ok ? '✓' : '✗' }} {{ e.key }} → {{ e.current ?? 'missing' }}
                      @if (!e.ok) {
                        <span class="muted">(should be {{ e.expected }})</span>
                      }
                    </div>
                  }
                </details>
              </span>
              <span class="st-spacer"></span>
              <button
                class="st-button"
                [disabled]="busy()"
                [title]="
                  reg.prefix
                    ? 'Imports the entries with reg.exe in the Wine prefix'
                    : 'Opens regedit with administrator rights; it asks before importing'
                "
                (click)="fixRegistry()"
              >
                Add the entries
              </button>
            </div>
          }
        }

        <div class="grid">
          <!-- Synthesis -->
          <section class="card" id="job-synthesis">
            <div class="card-head">
              <h2>Run Synthesis patchers</h2>
              <ng-container *ngTemplateOutlet="status; context: { $implicit: tool('synthesis') }" />
            </div>
            <p class="muted">
              Builds the patch from your Synthesis pipeline without opening its window. Set up the patchers in Synthesis first.
            </p>
            @if (tool('synthesis')?.installed) {
              <div class="actions">
                <button
                  class="st-button primary"
                  [disabled]="blocked()"
                  (click)="start({ tool: 'synthesis', action: 'runPipeline', params: {} })"
                >
                  Run patchers
                </button>
                <button class="st-button" [disabled]="blocked()" (click)="start({ tool: 'synthesis', action: 'open', params: {} })">
                  Open Synthesis
                </button>
              </div>
            } @else {
              <ng-container *ngTemplateOutlet="missing; context: { $implicit: tool('synthesis') }" />
            }
          </section>

          <!-- LOD -->
          <section class="card" id="job-lod">
            <div class="card-head">
              <h2>Generate LOD</h2>
            </div>
            <p class="muted">
              Distant terrain, objects and trees. Each step opens its tool: choose the options there, start it, close it when it is done.
              The output becomes its own mod at the top of your list.
            </p>
            <ol class="steps">
              @for (step of lodSteps; track step.id) {
                <li>
                  <div class="label">
                    <span class="item-name">{{ step.label }}</span>
                    <span class="muted small sub">{{
                      tool(step.id)?.via
                        ? 'Runs SSEEdit in its LODGen mode. The xLODGen beta has the newest terrain features: install it from the gear menu'
                        : step.hint
                    }}</span>
                  </div>
                  @if (tool(step.id)?.installed) {
                    @if (step.id === 'dyndolod') {
                      <st-endorse [modId]="nexusId('dyndolod')" name="DynDOLOD" />
                    }
                    <button class="st-button" [disabled]="blocked()" (click)="start({ tool: step.id, action: 'generate', params: {} })">
                      Start
                    </button>
                    <ng-container *ngTemplateOutlet="gearBtn; context: { $implicit: step.id }" />
                  } @else {
                    <ng-container *ngTemplateOutlet="getIt; context: { $implicit: tool(step.id) }" />
                  }
                </li>
              }
            </ol>
            @if (resources().length) {
              <h3>Needed next to the tools</h3>
              <ul class="items">
                @for (r of resources(); track r.def.modId) {
                  <li>
                    <div class="label">
                      <span class="item-name">{{ r.def.name }}{{ r.def.required ? '' : ' (recommended)' }}</span>
                      <span class="muted small sub">{{ fetching()[r.def.modId] || (r.mod ? 'Installed as ' + r.mod : r.def.hint) }}</span>
                    </div>
                    @if (r.mod) {
                      <st-endorse [modId]="r.def.modId" [name]="r.def.name" />
                      <span class="pill ready">installed</span>
                    } @else if (fetching()[r.def.modId]) {
                      <span class="spinner"></span>
                    } @else {
                      <button
                        class="st-button"
                        [disabled]="readOnly()"
                        (click)="fetchResource(r)"
                        title="Downloads the newest main file from Nexus and installs it as a mod"
                      >
                        Download and install
                      </button>
                    }
                  </li>
                }
              </ul>
            }
          </section>

          <!-- BodySlide -->
          <section class="card" id="job-bodies">
            <div class="card-head">
              <h2>Build bodies and outfits</h2>
              <ng-container *ngTemplateOutlet="status; context: { $implicit: tool('bodyslide') }" />
            </div>
            <p class="muted">Builds the meshes of a BodySlide group with a preset, without opening BodySlide.</p>
            @if (tool('bodyslide')?.installed) {
              <div class="fields">
                <label
                  >Groups
                  <input class="st-input" placeholder="e.g. CBBE, 3BA" [value]="groups()" (input)="groups.set($any($event.target).value)"
                /></label>
                <label
                  >Preset
                  <input class="st-input" placeholder="e.g. CBBE Curvy" [value]="preset()" (input)="preset.set($any($event.target).value)"
                /></label>
              </div>
              <div class="actions">
                <button class="st-button primary" [disabled]="blocked() || !groups().trim() || !preset().trim()" (click)="buildBodies()">
                  Build
                </button>
                <button class="st-button" [disabled]="blocked()" (click)="start({ tool: 'bodyslide', action: 'open', params: {} })">
                  Open BodySlide
                </button>
                @if (tool('outfitstudio')?.installed) {
                  <button class="st-button" [disabled]="blocked()" (click)="start({ tool: 'outfitstudio', action: 'open', params: {} })">
                    Open Outfit Studio
                  </button>
                }
              </div>
            } @else {
              <ng-container *ngTemplateOutlet="missing; context: { $implicit: tool('bodyslide') }" />
            }
          </section>

          <!-- Animations, Bashed Patch -->
          <section class="card" id="job-animations">
            <div class="card-head">
              <h2>Animations and Bashed Patch</h2>
            </div>
            <p class="muted">
              Run the animation generator after installing animation or behavior mods, Wrye Bash for a Bashed Patch. Open starts the window:
              run it there, close it when it is done. Pandora's Generate runs on its own with the mods chosen in its last run.
            </p>
            <ul class="items">
              @for (id of generatorTools; track id) {
                <li>
                  <div class="label">
                    <span class="item-name">{{ tool(id)?.def?.name }}</span>
                    <span class="muted small sub">{{ tool(id)?.def?.purpose }}</span>
                  </div>
                  @if (tool(id)?.installed) {
                    @if (id === 'pandora') {
                      <button
                        class="st-button"
                        [disabled]="blocked()"
                        title="Runs Pandora with the mods chosen in its last run and closes it when done"
                        (click)="start({ tool: id, action: 'generate', params: {} })"
                      >
                        Generate
                      </button>
                    }
                    <button class="st-button" [disabled]="blocked()" (click)="start({ tool: id, action: 'open', params: {} })">Open</button>
                    <ng-container *ngTemplateOutlet="gearBtn; context: { $implicit: id }" />
                  } @else {
                    <ng-container *ngTemplateOutlet="getIt; context: { $implicit: tool(id) }" />
                  }
                </li>
              }
            </ul>
          </section>

          <!-- Editing -->
          <section class="card" id="job-edit">
            <div class="card-head">
              <h2>Edit plugins</h2>
            </div>
            <p class="muted">
              To open specific plugins, use <em>Open in xEdit</em> in a plugin's details or a mod's right-click menu: it can also load every
              plugin that conflicts with them.
            </p>
            <ul class="items">
              @for (id of editTools; track id) {
                <li>
                  <div class="label">
                    <span class="item-name">{{ tool(id)?.def?.name }}</span>
                    <span class="muted small sub">{{ tool(id)?.def?.purpose }}</span>
                  </div>
                  @if (tool(id)?.installed) {
                    @if (id === 'pandora') {
                      <button
                        class="st-button"
                        [disabled]="blocked()"
                        title="Runs Pandora with the mods chosen in its last run and closes it when done"
                        (click)="start({ tool: id, action: 'generate', params: {} })"
                      >
                        Generate
                      </button>
                    }
                    <button class="st-button" [disabled]="blocked()" (click)="start({ tool: id, action: 'open', params: {} })">Open</button>
                    <ng-container *ngTemplateOutlet="gearBtn; context: { $implicit: id }" />
                  } @else {
                    <ng-container *ngTemplateOutlet="getIt; context: { $implicit: tool(id) }" />
                  }
                </li>
              }
            </ul>
          </section>

          <!-- Clean plugins -->
          <section class="card" id="job-clean">
            <div class="card-head">
              <h2>Clean dirty plugins</h2>
              <ng-container *ngTemplateOutlet="status; context: { $implicit: tool('xedit') }" />
            </div>
            <p class="muted">
              Removes leftovers from mod authors (identical-to-master records, deleted references) with xEdit's Quick Auto Clean. Runs on
              its own.
            </p>
            @if (dirty().length) {
              <ul class="items scroll">
                @for (d of dirty(); track d.name) {
                  <li>
                    <div class="label">
                      <span class="item-name">{{ d.name }}</span>
                      <span class="muted small sub">{{ dirtyText(d) }}</span>
                    </div>
                    @if (navmeshes(d)) {
                      <span class="warn small" title="xEdit cannot fix deleted navmeshes; look for a patch on Nexus">needs a patch</span>
                    }
                    <button class="st-button ghost" title="Leave this plugin as it is and hide it here" (click)="ignoreDirty(d.name, true)">
                      Ignore
                    </button>
                    @if (tool('xedit')?.installed) {
                      <button class="st-button" [disabled]="blocked()" (click)="clean([d.name])">Clean</button>
                    }
                  </li>
                }
              </ul>
              @if (tool('xedit')?.installed && dirty().length > 1) {
                <div class="actions">
                  <button class="st-button primary" [disabled]="blocked()" (click)="clean(dirtyNames())">
                    Clean all {{ dirty().length }}
                  </button>
                  @if (queue(); as q) {
                    <span class="muted small">{{ q.done }} of {{ q.total }} done</span>
                  }
                </div>
              }
            } @else {
              <p class="ok">LOOT reports no dirty plugins{{ ignored().length ? ' apart from the ignored ones' : '' }}.</p>
            }
            @if (ignored().length) {
              <details class="ignored">
                <summary class="muted small">{{ ignored().length }} ignored</summary>
                <ul class="items">
                  @for (name of ignored(); track name) {
                    <li>
                      <div class="label">
                        <span class="item-name">{{ name }}</span>
                      </div>
                      <button class="st-button ghost" (click)="ignoreDirty(name, false)">Show again</button>
                    </li>
                  }
                </ul>
              </details>
            }
            @if (!tool('xedit')?.installed) {
              <ng-container *ngTemplateOutlet="missing; context: { $implicit: tool('xedit') }" />
            }
          </section>

          <!-- ESL -->
          <section class="card" id="job-esl">
            <div class="card-head">
              <h2>Free plugin slots</h2>
              <span class="pill builtin">built in</span>
            </div>
            <p class="muted">
              Small plugins can load as light plugins (ESL) and stop counting against the limit of 254. Nothing is renumbered, so saves and
              patches keep working.
            </p>
            @if (!candidates()?.analyzed) {
              <p class="muted">Needs an analysis of the profile first.</p>
            } @else if (candidates()?.esl?.length) {
              <ul class="items scroll">
                @for (c of candidates()!.esl; track c.plugin) {
                  <li>
                    <div class="label">
                      <span class="item-name">{{ c.plugin }}</span>
                      <span class="muted small sub">{{ c.mod }}</span>
                    </div>
                    <button class="st-button" [disabled]="blocked()" (click)="flagEsl([c.plugin])">Make light</button>
                  </li>
                }
              </ul>
              @if (candidates()!.esl.length > 1) {
                <div class="actions">
                  <button class="st-button primary" [disabled]="blocked()" (click)="flagEsl(eslNames())">
                    Make all {{ candidates()!.esl.length }} light
                  </button>
                  @if (queue(); as q) {
                    <span class="muted small">{{ q.done }} of {{ q.total }} done</span>
                  }
                </div>
              }
            } @else {
              <p class="ok">No plugin needs it.</p>
            }
          </section>

          <!-- BSA -->
          <section class="card" id="job-bsa">
            <div class="card-head">
              <h2>Pack loose files into archives</h2>
              <span class="pill builtin">built in</span>
            </div>
            <p class="muted">
              Mods with many loose files load faster from a BSA. Only mods whose files do not override other mods are listed, so nothing
              changes in game.
            </p>
            @if (candidates()?.bsa?.length) {
              <ul class="items scroll">
                @for (c of candidates()!.bsa; track c.mod) {
                  <li>
                    <div class="label">
                      <span class="item-name">{{ c.mod }}</span>
                      <span class="muted small sub"
                        >{{ c.files }} {{ c.files === 1 ? 'file' : 'files' }}{{ c.textures ? ', ' + c.textures + ' textures' : '' }}</span
                      >
                    </div>
                    <button class="st-button" [disabled]="blocked()" (click)="pack(c.mod)">Pack</button>
                  </li>
                }
              </ul>
            } @else {
              <p class="ok">No mod to pack.</p>
            }
          </section>
        </div>

        <section class="activity" id="job-activity">
          <h2>Recent activity</h2>
          @for (r of runs(); track r.id) {
            <div class="entry" [class.undone]="r.status === 'reverted'">
              <span class="dot" [class]="r.status"></span>
              <div class="entry-text">
                <div>{{ describe(r) }}</div>
                <div class="muted small">{{ ago(r.startedAt) }}{{ r.by === 'ai' ? ' · started by ' + ws.agentName() : '' }}</div>
              </div>
              @if (r.status === 'finished') {
                <button class="st-button primary" [disabled]="busy() || readOnly()" (click)="apply(r)">Apply</button>
              }
              @if (r.status === 'applied') {
                <button class="st-button" [disabled]="busy() || readOnly()" (click)="revert(r)">Undo</button>
              }
              @if (r.files.length || r.logs.length) {
                <button class="st-button ghost" (click)="toggle(r.id)">{{ expanded().has(r.id) ? 'Hide' : 'Details' }}</button>
              }
            </div>
            @if (expanded().has(r.id)) {
              <div class="details">
                @for (f of r.files.slice(0, 200); track f.path) {
                  <div class="file">
                    <span [class]="'change ' + f.change">{{ changeWord(f.change) }}</span>
                    <span class="mono">{{ f.path }}</span>
                    @if (f.destination ?? f.origin; as where) {
                      <span class="muted">→ {{ where }}</span>
                    }
                  </div>
                }
                @if (r.files.length > 200) {
                  <div class="muted small">… and {{ r.files.length - 200 }} more</div>
                }
                @for (l of r.logs; track l.path) {
                  <details>
                    <summary class="small">{{ l.name }}</summary>
                    <pre>{{ l.tail.join('\\n') }}</pre>
                  </details>
                }
              </div>
            }
          } @empty {
            <p class="muted">Nothing yet.</p>
          }
        </section>
      </div>
    </div>

    @if (gear(); as g) {
      <div class="menu-backdrop" (mousedown)="gear.set(null)" (contextmenu)="$event.preventDefault(); gear.set(null)"></div>
      <div class="menu" role="menu" [stMenuAt]="g">
        <div class="menu-head muted">{{ g.name }}</div>
        @if (g.via) {
          <div class="menu-head muted">Provided by SSEEdit (LODGen mode)</div>
          @if (g.url) {
            <button role="menuitem" (click)="gearAction(g, 'source')">Download {{ g.name }} ({{ siteOf(g.url) }})</button>
          }
          <button role="menuitem" [disabled]="blocked()" (click)="gearAction(g, 'archive')">Install {{ g.name }} from file…</button>
        }
        @if (g.nexusId) {
          <button role="menuitem" [disabled]="blocked()" (click)="gearAction(g, 'nexus')">Update from Nexus</button>
        }
        @if (g.executable) {
          <button role="menuitem" [disabled]="blocked()" (click)="gearAction(g, 'archive')">Update from file…</button>
        }
        @if (g.folder) {
          <button role="menuitem" (click)="gearAction(g, 'folder')">Open folder</button>
        }
        @if (g.url && !g.via) {
          <button role="menuitem" (click)="gearAction(g, 'source')">Open download page ({{ siteOf(g.url) }})</button>
        }
        @if (g.dotnet?.prefix) {
          <hr />
          <div class="menu-head muted">.NET in the Wine prefix</div>
          @for (n of g.dotnet!.needs; track n.framework) {
            <button role="menuitem" [disabled]="n.installed || blocked()" (click)="gearAction(g, 'dotnet', n.framework, n.major)">
              {{ n.installed ? '✓ .NET ' + n.major + ' is installed' : 'Install .NET ' + n.major + ' (needed)' }}
            </button>
          }
          @for (m of otherDotnet(g.dotnet!); track m) {
            <button role="menuitem" [disabled]="blocked()" (click)="gearAction(g, 'dotnet', 'Microsoft.WindowsDesktop.App', m)">
              Install .NET {{ m }} Desktop Runtime
            </button>
          }
        }
        @if (g.executable) {
          <hr />
          <button role="menuitem" class="danger" [disabled]="blocked()" (click)="gearAction(g, 'uninstall')">
            {{ g.inTools ? 'Uninstall…' : 'Remove from the Run page…' }}
          </button>
        }
      </div>
    }

    <ng-template #status let-t>
      @if (t) {
        @if (t.installed) {
          <span class="head-right">
            <st-endorse [modId]="nexusId(t.def.id)" [name]="t.def.name" />
            <span class="pill ready">ready</span>
            <ng-container *ngTemplateOutlet="gearBtn; context: { $implicit: t.def.id }" />
          </span>
        } @else {
          <span class="pill missing">not installed</span>
        }
      }
    </ng-template>

    <ng-template #missing let-t>
      @if (t) {
        <div class="missing-box">
          <span
            >{{ t.def.name }} {{ t.missingFile ? 'is set up, but its program file is missing.' : 'was not found in this instance.' }}</span
          >
          @if (fetching()[nexusId(t.def.id) ?? -1]; as f) {
            <span class="fetching"><span class="spinner"></span> {{ f }}</span>
          }
          <div class="actions">
            @if (nexusId(t.def.id); as mid) {
              <button
                class="st-button primary"
                [disabled]="blocked() || !!fetching()[mid]"
                title="Downloads the newest main file from Nexus and installs it"
                (click)="fetchTool(t.def.name, mid)"
              >
                Download from Nexus
              </button>
            } @else if (t.def.url) {
              <button class="st-button" (click)="open(t.def.url)">Get {{ t.def.name }}</button>
            }
            <button class="st-button" [disabled]="blocked()" (click)="installTool()">Install the download…</button>
            <button class="st-button ghost" (click)="ws.page.set('executables')">Add the program…</button>
          </div>
        </div>
      }
    </ng-template>

    <ng-template #gearBtn let-id>
      <button type="button" class="st-button ghost gear" title="Update, uninstall, .NET runtime…" (click)="openGear($event, id)">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M19.4 13a7.5 7.5 0 0 0 0-2l2.1-1.6-2-3.5-2.5 1a7.4 7.4 0 0 0-1.7-1L15 3.3h-4l-.3 2.6a7.4 7.4 0 0 0-1.7 1l-2.5-1-2 3.5L6.6 11a7.5 7.5 0 0 0 0 2l-2.1 1.6 2 3.5 2.5-1c.5.4 1.1.8 1.7 1l.3 2.6h4l.3-2.6c.6-.2 1.2-.6 1.7-1l2.5 1 2-3.5zM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7z"
            transform="translate(-1 0)"
          />
        </svg>
      </button>
    </ng-template>

    <ng-template #getIt let-t>
      @if (nexusId(t?.def?.id); as mid) {
        <span class="get-it">
          @if (fetching()[mid]; as f) {
            <span class="spinner" [title]="f"></span>
            <span class="muted small fetch-text">{{ f }}</span>
          } @else {
            <button
              class="st-button"
              [disabled]="blocked()"
              title="Downloads the newest main file from Nexus and installs it"
              (click)="fetchTool(t.def.name, mid)"
            >
              Download from Nexus
            </button>
          }
          <button class="st-button ghost" [disabled]="blocked()" title="Install the archive you downloaded" (click)="installTool()">
            Install…
          </button>
        </span>
      } @else if (t?.def?.url) {
        <span class="get-it">
          <button class="st-button ghost" title="Opens the download page" (click)="open(t.def.url)">Get it</button>
          <button class="st-button ghost" [disabled]="blocked()" title="Install the archive you downloaded" (click)="installTool()">
            Install…
          </button>
        </span>
      } @else {
        <span class="muted small">not installed</span>
      }
    </ng-template>
  `,
  styles: `
    :host {
      display: block;
      height: 100%;
      overflow: auto;
    }
    .page {
      max-width: 1080px;
      margin: 0 auto;
      padding: var(--st-space-4);
      display: grid;
      grid-template-columns: 220px minmax(0, 1fr);
      align-items: start;
      gap: var(--st-space-4);
    }
    .main {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
      min-width: 0;
    }
    .jobs {
      position: sticky;
      top: var(--st-space-4);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .job {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 6px 10px;
      border: 0;
      border-radius: var(--st-radius);
      background: none;
      color: var(--st-color-fg-muted);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .job:hover {
      background: color-mix(in srgb, var(--st-color-fg) 6%, transparent);
      color: var(--st-color-fg);
    }
    .job.active {
      background: color-mix(in srgb, var(--st-color-accent) 16%, transparent);
      color: var(--st-color-fg);
    }
    .job-name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dot {
      flex: none;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      visibility: hidden;
    }
    .dot.ready,
    .dot.builtin,
    .dot.missing {
      visibility: visible;
    }
    .dot.ready {
      background: var(--st-color-success);
    }
    .dot.builtin {
      background: var(--st-color-accent);
    }
    .dot.missing {
      background: color-mix(in srgb, var(--st-color-fg-muted) 50%, transparent);
    }
    .count {
      flex: none;
      min-width: 18px;
      padding: 0 6px;
      border-radius: 9px;
      font-size: var(--st-font-size-small);
      text-align: center;
      background: color-mix(in srgb, var(--st-color-fg) 10%, transparent);
    }
    .card,
    .activity {
      scroll-margin-top: var(--st-space-4);
    }
    header {
      display: flex;
      align-items: flex-start;
      gap: var(--st-space-3);
    }
    header > div {
      flex: 1;
    }
    h1 {
      margin: 0 0 4px;
      font-size: 1.4em;
    }
    h2 {
      margin: 0;
      font-size: 1.05em;
    }
    p {
      margin: 0;
    }
    .running {
      display: flex;
      align-items: center;
      gap: var(--st-space-3);
      padding: var(--st-space-3);
      border-radius: var(--st-radius-large);
      background: color-mix(in srgb, var(--st-color-accent) 16%, transparent);
    }
    .spinner {
      flex: none;
      width: 16px;
      height: 16px;
      border: 2px solid var(--st-color-accent);
      border-right-color: transparent;
      border-radius: 50%;
      animation: spin 0.9s linear infinite;
    }
    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }
    .st-banner.ok {
      background: color-mix(in srgb, var(--st-color-success) 16%, transparent);
    }
    h3 {
      margin: var(--st-space-2) 0 0;
      font-size: 0.95em;
    }
    .gear {
      padding: 2px 6px;
      line-height: 0;
    }
    .ignored summary {
      cursor: pointer;
      margin-top: var(--st-space-2);
    }
    .menu-backdrop {
      position: fixed;
      inset: 0;
      z-index: 999;
    }
    .menu {
      position: fixed;
      z-index: 1000;
      display: flex;
      flex-direction: column;
      min-width: 240px;
      padding: 4px;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius-large);
      background: var(--st-color-surface);
      box-shadow: 0 6px 24px rgb(0 0 0 / 35%);
    }
    .menu button {
      all: unset;
      padding: 4px var(--st-space-2);
      border-radius: var(--st-radius);
      cursor: pointer;
    }
    .menu button:hover:not(:disabled) {
      background: var(--st-color-selection);
    }
    .menu button:disabled {
      color: var(--st-color-fg-disabled);
      cursor: default;
    }
    .menu button.danger {
      color: var(--st-color-danger, #e5534b);
    }
    .menu hr {
      width: 100%;
      margin: 3px 0;
      border: none;
      border-top: 1px solid var(--st-color-border);
    }
    .menu-head {
      padding: 3px var(--st-space-2);
      font-size: var(--st-font-size-small);
    }
    .head-right {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .fetching {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .fetch-text {
      max-width: 260px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .get-it {
      align-items: center;
      display: flex;
      gap: 4px;
    }
    .st-banner.warn {
      background: color-mix(in srgb, var(--st-color-warning) 18%, transparent);
    }
    .grid {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-3);
    }
    .card {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-3);
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius-large);
      background: var(--st-color-surface);
    }
    .card-head {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
    }
    .card-head h2 {
      flex: 1;
    }
    .pill {
      padding: 1px 8px;
      border-radius: 10px;
      font-size: var(--st-font-size-small);
      white-space: nowrap;
    }
    .pill.ready {
      background: color-mix(in srgb, var(--st-color-success) 20%, transparent);
      color: var(--st-color-success);
    }
    .pill.missing {
      background: var(--st-color-surface-2);
      color: var(--st-color-fg-muted);
    }
    .pill.builtin {
      background: color-mix(in srgb, var(--st-color-info) 20%, transparent);
      color: var(--st-color-info);
    }
    .items,
    .steps {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .steps {
      counter-reset: step;
    }
    .items li,
    .steps li {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: 3px 0;
      border-bottom: 1px solid color-mix(in srgb, var(--st-color-border) 50%, transparent);
    }
    .label {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .label > * {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .steps li::before {
      counter-increment: step;
      content: counter(step);
      flex: none;
      width: 20px;
      height: 20px;
      border-radius: 50%;
      display: grid;
      place-items: center;
      font-size: var(--st-font-size-small);
      background: var(--st-color-surface-2);
    }
    .items.scroll {
      max-height: 260px;
      overflow: auto;
      padding-right: var(--st-space-2);
    }
    .item-name {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--st-space-2);
      margin-top: auto;
      padding-top: 4px;
    }
    .fields {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--st-space-2);
    }
    .fields input {
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
    }
    .fields label {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: var(--st-font-size-small);
      color: var(--st-color-fg-muted);
    }
    .missing-box {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      padding: var(--st-space-2);
      border-radius: var(--st-radius);
      background: var(--st-color-surface-2);
    }
    .ok {
      color: var(--st-color-success);
    }
    .warn {
      color: var(--st-color-warning);
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .activity {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .activity h2 {
      margin-bottom: var(--st-space-2);
    }
    .entry {
      display: flex;
      align-items: center;
      gap: var(--st-space-2);
      padding: var(--st-space-2);
      border-radius: var(--st-radius);
    }
    .entry:hover {
      background: var(--st-color-row-hover);
    }
    .entry.undone .entry-text {
      opacity: 0.6;
    }
    .entry-text {
      flex: 1;
      min-width: 0;
    }
    .dot {
      flex: none;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--st-color-fg-muted);
    }
    .dot.applied {
      background: var(--st-color-success);
    }
    .dot.failed {
      background: var(--st-color-danger);
    }
    .dot.running,
    .dot.finished {
      background: var(--st-color-warning);
    }
    .details {
      margin: 0 0 var(--st-space-2) 26px;
      padding: var(--st-space-2);
      border-left: 2px solid var(--st-color-border);
      font-size: var(--st-font-size-small);
    }
    .file {
      display: flex;
      gap: var(--st-space-2);
    }
    .change {
      width: 60px;
      flex: none;
    }
    .change.new {
      color: var(--st-color-success);
    }
    .change.deleted {
      color: var(--st-color-danger);
    }
    pre {
      white-space: pre-wrap;
      max-height: 240px;
      overflow: auto;
      margin: 4px 0;
    }
  `,
})
export class ToolsPage {
  readonly ws = inject(Workspace);
  private readonly backend = inject(Backend);
  private readonly trpc = inject(Trpc).client;
  private readonly installer = inject(Installer);
  readonly info = signal<ToolsInfo | null>(null);
  readonly runs = signal<ToolRun[]>([]);
  readonly candidates = signal<ToolCandidates | null>(null);
  readonly loot = signal<LootPlugin[]>([]);
  readonly expanded = signal<ReadonlySet<string>>(new Set());
  readonly queue = signal<{ done: number; total: number } | null>(null);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly groups = signal('');
  readonly preset = signal('');
  readonly notice = signal('');
  readonly registry = signal<GameRegistry | null>(null);
  /** Resource downloads in progress: mod id → status text. */
  readonly fetching = signal<Record<number, string>>({});
  readonly resources = computed(() => this.info()?.resources ?? []);
  readonly readOnly = computed(() => this.ws.writeStatus()?.readOnly ?? false);
  readonly running = computed(() => this.runs().find((r) => r.status === 'running') ?? null);
  /** Something is going on: no second start. */
  readonly blocked = computed(() => this.busy() || this.readOnly() || !!this.running() || !!this.queue());
  /** Dirty plugins the user chose not to clean. */
  readonly ignored = signal<string[]>([]);
  readonly dirty = computed(() => {
    const skip = new Set(this.ignored().map((n) => n.toLowerCase()));
    return this.loot().filter((p) => p.dirty.length && !p.verifiedClean && !skip.has(p.name.toLowerCase()));
  });
  readonly gear = signal<Gear | null>(null);
  readonly dirtyNames = computed(() => this.dirty().map((p) => p.name));
  readonly eslNames = computed(() => (this.candidates()?.esl ?? []).map((c) => c.plugin));
  private readonly tools = computed(() => {
    const info = this.info();
    const m = new Map<string, ToolState>();
    for (const def of info?.catalog ?? []) {
      const found = info!.installed.filter((i) => i.id === def.id);
      m.set(def.id, {
        def,
        installed: found.some((i) => i.exists),
        missingFile: found.length > 0 && !found.some((i) => i.exists),
        via: found.find((i) => i.exists)?.via ?? null,
      });
    }
    return m;
  });
  readonly lodSteps = [
    { id: 'texgen', label: 'TexGen', hint: 'Textures for object LOD; run it before DynDOLOD' },
    { id: 'dyndolod', label: 'DynDOLOD', hint: 'Object and tree LOD' },
    { id: 'xlodgen', label: 'xLODGen', hint: 'Terrain LOD (optional, any order)' },
  ];
  readonly generatorTools = ['pandora', 'nemesis', 'wryebash'];
  readonly editTools = ['xedit', 'zedit', 'smash'];
  /** The job menu: one entry per card, with the tool state and how much there is to do. */
  readonly jobs = computed(() => {
    const st = (...ids: string[]) => (ids.some((id) => this.tool(id)?.installed) ? 'ready' : 'missing');
    const c = this.candidates();
    return [
      { id: 'synthesis', title: 'Synthesis patchers', state: st('synthesis'), count: 0 },
      { id: 'lod', title: 'Generate LOD', state: st('texgen', 'dyndolod', 'xlodgen'), count: 0 },
      { id: 'bodies', title: 'Bodies and outfits', state: st('bodyslide', 'outfitstudio'), count: 0 },
      { id: 'animations', title: 'Animations, Bashed Patch', state: st(...this.generatorTools), count: 0 },
      { id: 'edit', title: 'Edit plugins', state: st(...this.editTools), count: 0 },
      { id: 'clean', title: 'Clean dirty plugins', state: st('xedit'), count: this.dirty().length },
      { id: 'esl', title: 'Free plugin slots', state: 'builtin', count: c?.esl.length ?? 0 },
      { id: 'bsa', title: 'Pack into archives', state: 'builtin', count: c?.bsa.length ?? 0 },
      { id: 'activity', title: 'Recent activity', state: '', count: 0 },
    ];
  });
  readonly active = signal('synthesis');
  private readonly host = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
  private jumping = false;
  private pollTimer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => {
      const s = this.ws.session();
      this.ws.editSeq();
      this.ws.toolSeq();
      this.ws.ai();
      if (s) untracked(() => void this.reload());
    });
    inject(DestroyRef).onDestroy(() => clearTimeout(this.pollTimer));
  }

  jump(id: string) {
    this.active.set(id);
    this.jumping = true;
    this.host.querySelector(`#job-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => (this.jumping = false), 600);
  }

  /** Highlights the card at the top of the view while scrolling. */
  onScroll() {
    if (this.jumping) return;
    const h = this.host;
    if (h.scrollTop + h.clientHeight >= h.scrollHeight - 4) {
      this.active.set('activity');
      return;
    }
    const top = h.getBoundingClientRect().top + 80;
    let current = 'edit';
    for (const j of this.jobs()) {
      const el = h.querySelector(`#job-${j.id}`);
      if (el && el.getBoundingClientRect().top <= top) current = j.id;
    }
    this.active.set(current);
  }

  tool(id: string): ToolState | undefined {
    return this.tools().get(id);
  }

  toolName(id: string): string {
    return this.tool(id)?.def.name ?? id;
  }

  async reload() {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    try {
      const [info, runs, candidates, loot] = await Promise.all([
        b.toolsInfo(s.handle),
        b.toolRuns(s.instanceDir, 30),
        b.toolCandidates(s.handle),
        b.lootReport(s.handle),
      ]);
      this.info.set(info);
      this.ignored.set(await b.toolIgnoredDirty(s.handle));
      try {
        this.registry.set(await b.gameRegistry(s.handle));
      } catch {
        this.registry.set(null); // game install or prefix unknown: nothing to check
      }
      this.runs.set(runs);
      this.candidates.set(candidates);
      this.loot.set(loot.ok ? loot.report.plugins : []);
      clearTimeout(this.pollTimer);
      if (runs.some((r) => r.status === 'running')) this.pollTimer = setTimeout(() => void this.reload(), 2000);
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  /** Starts an action; errors go to the banner. */
  async start(req: ToolRunRequest): Promise<ToolRun | undefined> {
    this.error.set('');
    this.busy.set(true);
    try {
      const run = await this.ws.runTool(req);
      if (!run) this.error.set(this.ws.editError());
      await this.reload();
      return run;
    } finally {
      this.busy.set(false);
    }
  }

  /** Waits until a started run is no longer running. */
  private async settle(id: string): Promise<ToolRun | undefined> {
    const s = this.ws.session();
    if (!s) return undefined;
    const b = await this.backend.ready;
    for (;;) {
      const r = (await b.toolRuns(s.instanceDir, 30)).find((x) => x.id === id);
      if (!r || r.status !== 'running') return r;
      await new Promise((ok) => setTimeout(ok, 1000));
    }
  }

  /** Runs one action per item, one after the other (one tool at a time per instance). */
  private async each(items: string[], req: (item: string) => ToolRunRequest) {
    this.queue.set({ done: 0, total: items.length });
    try {
      for (const [i, item] of items.entries()) {
        this.queue.set({ done: i, total: items.length });
        const run = await this.start(req(item));
        if (!run) break;
        const end = run.status === 'running' ? await this.settle(run.id) : run;
        if (end?.status === 'failed') {
          this.error.set(`${item}: ${end.error ?? 'failed'}`);
          break;
        }
      }
    } finally {
      this.queue.set(null);
      await this.reload();
    }
  }

  async clean(plugins: string[]) {
    const what = plugins.length === 1 ? plugins[0] : `${plugins.length} plugins`;
    if (!confirm(`Clean ${what} with xEdit?\n\nEach plugin is backed up first; every cleaning can be undone.`)) return;
    await this.each(plugins, (plugin) => ({ tool: 'xedit', action: 'quickAutoClean', params: { plugin } }));
  }

  async flagEsl(plugins: string[]) {
    await this.each(plugins, (plugin) => ({ tool: 'eslflag', action: 'flag', params: { plugin } }));
  }

  async pack(mod: string) {
    if (!confirm(`Pack the loose files of ${mod} into archives?\n\nThe loose files are kept in the backup; this can be undone.`)) return;
    await this.start({ tool: 'autobsa', action: 'pack', params: { mod } });
  }

  async buildBodies() {
    await this.start({ tool: 'bodyslide', action: 'batchBuild', params: { groups: this.groups().trim(), preset: this.preset().trim() } });
  }

  private async act(f: (dir: string, profile: string) => Promise<ToolRun>) {
    const s = this.ws.session();
    if (!s) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await f(s.instanceDir, s.profile);
      this.ws.afterEdit();
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  async apply(r: ToolRun) {
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunApply(dir, profile, r.id));
  }

  async revert(r: ToolRun) {
    if (!confirm(`Undo: ${this.describe(r)}?`)) return;
    const b = await this.backend.ready;
    await this.act((dir, profile) => b.toolRunRevert(dir, profile, r.id));
  }

  toggle(id: string) {
    const next = new Set(this.expanded());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.expanded.set(next);
  }

  /** Installs a tool from the archive the user downloaded (tools folder + Run page). */
  async installTool() {
    const file = await this.trpc.pickFile.mutate({
      title: 'Downloaded tool archive',
      filters: [{ name: 'Archives', extensions: ['zip', '7z', 'rar'] }],
    });
    if (file) await this.installToolFile(file);
  }

  async installToolFile(file: string) {
    const s = this.ws.session();
    if (!s) return;
    const b = await this.backend.ready;
    this.error.set('');
    this.notice.set('');
    let plan: ToolArchive;
    try {
      plan = await b.toolArchiveInspect(s.handle, file);
    } catch (e) {
      this.error.set((e as Error).message);
      return;
    }
    const names = plan.programs.map((p) => p.name).join(', ');
    if (plan.asMod) {
      if (!confirm(`${names} is installed as a mod (its program lives in the Data folder). Continue?`)) return;
      await this.installer.install([file]);
      return;
    }
    const verb = plan.exists ? 'Update' : 'Install';
    const kept = plan.exists ? '\nFiles the tool wrote into that folder (settings, logs) are kept.' : '';
    if (!confirm(`${verb} ${names} in\n${plan.target}?\n\nIts programs are added to the Run page.${kept}`)) return;
    this.busy.set(true);
    try {
      const r = await b.toolArchiveInstall(s.handle, file);
      // The download now counts as installed (check mark in the downloads list).
      this.installer.downloadsSeq.update((n) => n + 1);
      const list = await b.listExecutables(s.instanceDir, s.profile);
      const norm = (p: string) => p.toLowerCase().replaceAll('\\', '/');
      const have = new Set(list.map((e) => norm(e.binary)));
      const titles = new Set(list.map((e) => e.title.toLowerCase()));
      const added: string[] = [];
      for (const p of r.programs) {
        if (have.has(norm(p.binary))) continue;
        const base = p.name.split(' / ')[0]!;
        let title = base;
        for (let n = 2; titles.has(title.toLowerCase()); n++) title = `${base} ${n}`;
        titles.add(title.toLowerCase());
        list.push({
          title,
          binary: p.binary,
          arguments: p.arguments,
          workingDirectory: null,
          steamAppId: '',
          hide: false,
          toolbar: false,
          outputMod: null,
          cpuAffinity: '',
        });
        added.push(title);
      }
      if (added.length) {
        await b.saveExecutables(s.instanceDir, s.profile, list);
        this.ws.executablesSeq.update((n) => n + 1);
      }
      this.notice.set(
        `${names} ${plan.exists ? 'updated' : 'installed'} in ${r.folder}.` + (added.length ? ` Added to Run: ${added.join(', ')}.` : ''),
      );
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  /** Nexus mod id of a tool that can be downloaded from Nexus. */
  nexusId(tool: string | undefined): number | null {
    return this.info()?.nexusTools.find((t) => t.tool === tool)?.modId ?? null;
  }

  /** Downloads a tool's resource mod from Nexus and installs it as a mod. */
  fetchResource(r: ToolResource) {
    return this.fromNexus(r.def.modId, r.def.name, (file) => this.installer.install([file]));
  }

  /** Downloads a tool from Nexus and installs it into the tools folder. */
  fetchTool(name: string, modId: number) {
    return this.fromNexus(modId, name, (file) => this.installToolFile(file));
  }

  /** Queues a Nexus download, follows it (NXM click without Premium) and hands the file on. */
  private async fromNexus(id: number, name: string, then: (file: string) => Promise<unknown>) {
    const s = this.ws.session();
    if (!s) return;
    const r = { def: { name } };
    const say = (text: string) => this.fetching.update((m) => ({ ...m, [id]: text }));
    const b = await this.backend.ready;
    this.error.set('');
    say('Looking up the newest file on Nexus…');
    try {
      const qid = await b.toolNexusDownload(s.handle, id);
      let opened = false;
      for (;;) {
        await new Promise((res) => setTimeout(res, 1000));
        const q = (await b.downloadQueue()).items.find((i) => i.id === qid);
        if (!q) throw new Error(`The download of ${r.def.name} was removed from the queue.`);
        if (q.status === 'waitingForNxm') {
          say('Click "Mod Manager Download" on the Nexus page (needed without Premium).');
          if (!opened) this.open(q.pageUrl);
          opened = true;
        } else if (q.status === 'queued' || q.status === 'downloading') {
          say(q.total ? `Downloading… ${Math.floor((q.bytes / q.total) * 100)} %` : 'Downloading…');
        } else if (q.status === 'done') {
          say('Installing…');
          await then(`${q.dir}/${q.fileName}`);
          break;
        } else {
          throw new Error(q.error ?? `The download of ${r.def.name} is ${q.status}.`);
        }
      }
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.fetching.update((m) => {
        const next = { ...m };
        delete next[id];
        return next;
      });
      await this.reload();
    }
  }

  async ignoreDirty(plugin: string, ignore: boolean) {
    const s = this.ws.session();
    if (!s) return;
    try {
      this.ignored.set(await (await this.backend.ready).toolIgnoreDirty(s.handle, plugin, ignore));
    } catch (e) {
      this.error.set((e as Error).message);
    }
  }

  async openGear(ev: MouseEvent, id: string) {
    const s = this.ws.session();
    const t = this.tool(id);
    if (!s || !t?.installed) return;
    const b = await this.backend.ready;
    const inst = this.info()?.installed.find((i) => i.id === id && i.exists);
    const norm = (p: string) => p.replaceAll('\\', '/');
    const bin = norm(inst?.binary ?? '');
    const toolsDir = norm(this.info()?.toolsDir ?? '');
    const inTools = !!toolsDir && bin.toLowerCase().startsWith(toolsDir.toLowerCase() + '/');
    const executable = inst?.source.kind === 'executable' && !inst.via;
    const folder = !executable
      ? null
      : inTools
        ? `${toolsDir}/${bin.slice(toolsDir.length + 1).split('/')[0]}`
        : bin.slice(0, bin.lastIndexOf('/')) || null;
    let dotnet: ToolDotnet | null = null;
    try {
      dotnet = await b.toolDotnet(s.handle, id);
    } catch {
      dotnet = null;
    }
    this.gear.set({
      x: ev.clientX,
      y: ev.clientY,
      id,
      name: t.def.name,
      via: inst?.via ?? null,
      nexusId: inst?.via ? null : this.nexusId(id),
      url: t.def.url || null,
      executable,
      inTools,
      folder,
      binary: bin,
      dotnet,
    });
  }

  gearAction(g: Gear, action: 'nexus' | 'archive' | 'folder' | 'source' | 'dotnet' | 'uninstall', framework = '', major = 0) {
    this.gear.set(null);
    if (action === 'source' && g.url) this.open(g.url);
    if (action === 'nexus' && g.nexusId) void this.fetchTool(g.name, g.nexusId);
    else if (action === 'archive') void this.installTool();
    else if (action === 'folder' && g.folder) this.openFolder(g.folder);
    else if (action === 'dotnet') void this.installDotnet(framework, major);
    else if (action === 'uninstall') void this.uninstall(g);
  }

  /** `www.nexusmods.com` → `nexusmods.com`. */
  siteOf(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return url;
    }
  }

  /** .NET Desktop runtimes offered besides the ones a tool asks for. */
  otherDotnet(d: ToolDotnet): number[] {
    const needed = new Set(d.needs.map((n) => n.major));
    const have = new Set((d.installed['Microsoft.WindowsDesktop.App'] ?? []).map((v) => Number(v.split('.')[0])));
    return [8, 9, 10].filter((m) => !needed.has(m) && !have.has(m));
  }

  async installDotnet(framework: string, major: number) {
    const s = this.ws.session();
    if (!s) return;
    const what = framework === 'Microsoft.AspNetCore.App' ? 'ASP.NET Core runtime' : 'Desktop Runtime';
    if (
      !confirm(
        `Install the .NET ${major} ${what} into the game's Wine prefix?\n\nThe installer (about 60 MB) comes from Microsoft (builds.dotnet.microsoft.com) and is checked against Microsoft's checksum.`,
      )
    )
      return;
    this.error.set('');
    this.busy.set(true);
    this.notice.set(`Installing .NET ${major}… this takes a minute.`);
    try {
      await (await this.backend.ready).installDotnet(s.instanceDir, framework, major);
      this.notice.set(`.NET ${major} ${what} installed in the Wine prefix.`);
    } catch (e) {
      this.notice.set('');
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  async fixRegistry() {
    const s = this.ws.session();
    if (!s) return;
    this.error.set('');
    this.busy.set(true);
    try {
      const reg = await (await this.backend.ready).fixGameRegistry(s.instanceDir, s.handle);
      this.registry.set(reg);
      if (reg.ok) this.notice.set('Registry entries added: tools find the game now.');
      else this.error.set('The registry entries are still missing (the import was cancelled or failed).');
    } catch (e) {
      this.error.set((e as Error).message);
    } finally {
      this.busy.set(false);
    }
  }

  async uninstall(g: Gear) {
    const s = this.ws.session();
    if (!s || !g.folder) return;
    const text = g.inTools
      ? `Uninstall ${g.name}?\n\nThe folder ${g.folder} goes to the trash and its programs are removed from the Run page.`
      : `Remove ${g.name} from the Run page?\n\nIts files in ${g.folder} stay where they are.`;
    if (!confirm(text)) return;
    const b = await this.backend.ready;
    this.error.set('');
    this.busy.set(true);
    try {
      const norm = (p: string) => p.replaceAll('\\', '/').toLowerCase();
      const prefix = norm(g.folder) + '/';
      const list = await b.listExecutables(s.instanceDir, s.profile);
      const keep = list.filter((e) => (g.inTools ? !norm(e.binary).startsWith(prefix) : norm(e.binary) !== norm(g.binary)));
      if (keep.length !== list.length) {
        await b.saveExecutables(s.instanceDir, s.profile, keep);
        this.ws.executablesSeq.update((n) => n + 1);
      }
      if (g.inTools) await b.toolFolderTrash(s.handle, g.folder);
      this.notice.set(g.inTools ? `${g.name} uninstalled (folder moved to the trash).` : `${g.name} removed from the Run page.`);
    } catch (e) {
      this.error.set((e as Error).message);
      void this.ws.pollWriteStatus();
    } finally {
      this.busy.set(false);
      await this.reload();
    }
  }

  openFolder(folder: string) {
    void this.trpc.openFolder.mutate(folder).catch((e: unknown) => this.error.set((e as Error).message));
  }

  open(url: string) {
    void this.trpc.openExternal.mutate(url);
  }

  /** The program waits for the user (a window to work in), as opposed to running alone. */
  waitsForUser(r: ToolRun): boolean {
    const action = this.tool(r.tool)?.def.actions.find((a) => a.id === r.action);
    return action?.automation === 'assisted' || action?.automation === 'gui';
  }

  dirtyText(p: LootPlugin): string {
    const d = p.dirty[0]!;
    const parts = [];
    if (d.itm) parts.push(`${d.itm} identical records`);
    if (d.deletedReferences) parts.push(`${d.deletedReferences} deleted references`);
    if (d.deletedNavmeshes) parts.push(`${d.deletedNavmeshes} deleted navmeshes`);
    return parts.join(', ');
  }

  navmeshes(p: LootPlugin): boolean {
    return p.dirty.some((d) => d.deletedNavmeshes > 0);
  }

  changeWord(c: string): string {
    return c === 'new' ? 'added' : c === 'modified' ? 'changed' : 'deleted';
  }

  /** One sentence about a run. */
  describe(r: ToolRun): string {
    const name = this.toolName(r.tool);
    const plugin = typeof r.params['plugin'] === 'string' ? (r.params['plugin'] as string) : '';
    const undone = r.status === 'reverted' ? ' (undone)' : '';
    if (r.status === 'running') return `${name} is running…`;
    if (r.status === 'failed') return `${r.title} failed: ${r.error ?? 'unknown error'}`;
    if (r.tool === 'xedit' && r.action === 'quickAutoClean') {
      const s = (r.summary ?? {}) as { itmRemoved?: number; udrFixed?: number; deletedNavmeshes?: number; saved?: boolean };
      if (!s.saved) return `${plugin} was already clean${undone}`;
      const parts = [];
      if (s.itmRemoved) parts.push(`${s.itmRemoved} identical records removed`);
      if (s.udrFixed) parts.push(`${s.udrFixed} deleted references fixed`);
      const nav = s.deletedNavmeshes ? `; ${s.deletedNavmeshes} deleted navmeshes still need a patch` : '';
      return `Cleaned ${plugin}${parts.length ? ': ' + parts.join(', ') : ''}${nav}${undone}`;
    }
    if (r.tool === 'eslflag') return `${plugin} now loads as a light plugin${undone}`;
    if (r.tool === 'autobsa') {
      const n = r.files.filter((f) => f.change === 'deleted').length;
      return `Packed ${n} loose files of ${String(r.params['mod'] ?? '')} into archives${undone}`;
    }
    const added = r.files.filter((f) => f.change === 'new').length;
    const changed = r.files.filter((f) => f.change === 'modified').length;
    if (!added && !changed) return `${r.title}: no files changed${undone}`;
    const where = r.outputMod ?? 'Overwrite';
    const parts = [];
    if (added) parts.push(`${added} files added to ${where}`);
    if (changed) parts.push(`${changed} files changed in their mods`);
    if (r.status === 'finished') return `${r.title}: ${parts.join(', ')}, not applied yet`;
    return `${r.title}: ${parts.join(', ')}${undone}`;
  }

  ago(ms: number): string {
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  }
}
