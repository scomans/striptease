// Preview of one file (PLAN 4.10 "Texture, DDS and NIF preview, audio player"), used
// by the Data tab and the mod info dialog. The backend decodes everything (DDS → PNG of a
// fitting mip level, NIF → geometry, XWM/FUZ → WAV through ffmpeg); this component only
// shows it. Meshes are drawn with WebGL2: drag to turn, wheel to zoom.
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';

import type { FilePreview } from '../../../shared/native';
import { formatSize } from '../mods/mod-overlays';

interface NifSummary {
  header: string;
  bsVersion: number;
  blocks: number;
  blockTypes: [string, number][];
  textures: string[];
  shapes: { name: string; kind: string; vertices: number; triangles: number; drawn: boolean }[];
}

@Component({
  selector: 'st-file-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let p = preview();
    <div class="head">
      <strong class="name" [title]="p.source">{{ p.name }}</strong>
      <span class="muted">{{ size(p.size) }}</span>
      @if (p.width) {
        <span class="muted">· shown {{ p.width }}×{{ p.height }}</span>
      }
    </div>
    @if (p.note) {
      <p class="muted note">{{ p.note }}</p>
    }
    @switch (p.kind) {
      @case ('text') {
        <pre class="text">{{ p.text }}</pre>
        @if (p.truncated) {
          <p class="muted note">Only the first 2 MB are shown.</p>
        }
      }
      @case ('image') {
        @if (p.url) {
          <img class="pic" [src]="p.url" [alt]="p.name" />
        }
      }
      @case ('texture') {
        @if (p.url) {
          <div class="checker"><img class="pic" [src]="p.url" [alt]="p.name" /></div>
        }
        @if (textureInfo(); as t) {
          <p class="muted small">
            {{ t.width }}×{{ t.height }} · {{ t.format }} · {{ t.mipmaps }} mip level(s){{
              t.layers > 1 ? ' · ' + t.layers + ' layers' : ''
            }}
          </p>
        }
      }
      @case ('audio') {
        @if (p.url) {
          <audio controls [src]="p.url"></audio>
        }
      }
      @case ('mesh') {
        <canvas #canvas class="mesh" (pointerdown)="drag($event)" (wheel)="zoom($event)" title="Drag to turn, wheel to zoom"></canvas>
        @if (nif(); as n) {
          <div class="nif small">
            <div class="muted">{{ n.header }} · {{ n.blocks }} blocks · BS version {{ n.bsVersion }}</div>
            @if (n.shapes.length) {
              <h4>Shapes</h4>
              @for (s of n.shapes; track $index) {
                <div [class.muted]="!s.drawn">
                  {{ s.name || '(unnamed)' }}
                  <span class="muted">{{ s.kind }} · {{ s.vertices }} vertices · {{ s.triangles }} triangles</span>
                </div>
              }
            }
            @if (n.textures.length) {
              <h4>Textures</h4>
              @for (t of n.textures; track t) {
                <button class="link mono" title="Preview this texture" (click)="openPath.emit(texturePath(t))">{{ t }}</button>
              }
            }
          </div>
        }
      }
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--st-space-2);
      min-height: 0;
      overflow: auto;
    }
    .head {
      display: flex;
      align-items: baseline;
      gap: var(--st-space-2);
    }
    .name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .note,
    p {
      margin: 0;
    }
    .small {
      font-size: var(--st-font-size-small);
    }
    .text {
      margin: 0;
      padding: var(--st-space-2);
      overflow: auto;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-bg);
      font-family: var(--st-font-mono);
      font-size: var(--st-font-size-small);
      white-space: pre-wrap;
      word-break: break-word;
    }
    .pic {
      display: block;
      max-width: 100%;
      max-height: 60vh;
      object-fit: contain;
      image-rendering: auto;
    }
    .checker {
      align-self: flex-start;
      background: repeating-conic-gradient(#808080 0 25%, #a0a0a0 0 50%) 0 0 / 16px 16px;
    }
    .mesh {
      width: 100%;
      height: 320px;
      flex: none;
      border: 1px solid var(--st-color-border);
      border-radius: var(--st-radius);
      background: var(--st-color-bg);
      cursor: grab;
      touch-action: none;
    }
    .nif h4 {
      margin: var(--st-space-2) 0 2px;
      color: var(--st-color-fg-muted);
      font-size: var(--st-font-size-small);
      text-transform: uppercase;
    }
    .link {
      display: block;
      padding: 0;
      border: none;
      background: none;
      color: var(--st-color-accent);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    audio {
      width: 100%;
    }
  `,
})
export class FilePreviewView {
  readonly preview = input.required<FilePreview>();
  /** A texture path of a mesh was clicked (Data path, `/` separated). */
  readonly openPath = output<string>();
  private readonly canvas = viewChild<ElementRef<HTMLCanvasElement>>('canvas');
  private viewer: MeshViewer | null = null;

  readonly textureInfo = computed(() => {
    const p = this.preview();
    return p.kind === 'texture'
      ? (p.info as { width: number; height: number; format: string; mipmaps: number; layers: number } | null)
      : null;
  });
  readonly nif = computed(() => (this.preview().kind === 'mesh' ? (this.preview().info as NifSummary | null) : null));

  constructor() {
    afterRenderEffect(() => {
      const p = this.preview();
      const c = this.canvas()?.nativeElement;
      this.viewer?.dispose();
      this.viewer = null;
      if (c && p.kind === 'mesh' && p.positions && p.indices) {
        this.viewer = new MeshViewer(c, decode(p.positions, Float32Array), decode(p.indices, Uint32Array));
      }
    });
    inject(DestroyRef).onDestroy(() => this.viewer?.dispose());
  }

  size(n: number): string {
    return formatSize(n);
  }

  texturePath(t: string): string {
    const p = t.replace(/\\/g, '/').replace(/^\/+/, '');
    return p.toLowerCase().startsWith('textures/') ? p : `textures/${p}`;
  }

  drag(e: PointerEvent) {
    this.viewer?.drag(e);
  }

  zoom(e: WheelEvent) {
    e.preventDefault();
    this.viewer?.zoom(e.deltaY);
  }
}

function decode<T extends Float32Array | Uint32Array>(b64: string, Type: { new (buf: ArrayBuffer): T }): T {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Type(bytes.buffer);
}

const VS = `#version 300 es
in vec3 p; in vec3 n;
uniform mat4 mvp;
out vec3 vn;
void main() { vn = n; gl_Position = mvp * vec4(p, 1.0); }`;
const FS = `#version 300 es
precision mediump float;
in vec3 vn; out vec4 color;
void main() {
  vec3 n = normalize(vn);
  float l = 0.25 + 0.6 * abs(dot(n, normalize(vec3(0.4, -0.7, 0.6)))) + 0.15 * abs(dot(n, normalize(vec3(-0.5, 0.3, -0.2))));
  color = vec4(vec3(0.78, 0.8, 0.85) * l, 1.0);
}`;

/** Minimal orbit viewer: smooth normals, one draw call, redraw on interaction only. */
class MeshViewer {
  private readonly gl: WebGL2RenderingContext | null;
  private yaw = -0.6;
  private pitch = 0.35;
  private dist = 1;
  private readonly center: [number, number, number];
  private readonly radius: number;
  private readonly count: number;
  private readonly ro: ResizeObserver;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    pos: Float32Array,
    idx: Uint32Array,
  ) {
    this.gl = canvas.getContext('webgl2', { antialias: true });
    this.count = idx.length;
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3)
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, pos[i + k]!);
        max[k] = Math.max(max[k]!, pos[i + k]!);
      }
    this.center = [0, 1, 2].map((k) => (pos.length ? (min[k]! + max[k]!) / 2 : 0)) as [number, number, number];
    this.radius = pos.length ? Math.max(1e-3, Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!) / 2) : 1;
    this.dist = this.radius * 2.6;
    this.ro = new ResizeObserver(() => this.draw());
    this.ro.observe(canvas);
    const gl = this.gl;
    if (!gl || !idx.length) return;
    // Smooth normals from the faces.
    const normals = new Float32Array(pos.length);
    for (let t = 0; t < idx.length; t += 3) {
      const [a, b, c] = [idx[t]! * 3, idx[t + 1]! * 3, idx[t + 2]! * 3];
      const u = [pos[b]! - pos[a]!, pos[b + 1]! - pos[a + 1]!, pos[b + 2]! - pos[a + 2]!];
      const v = [pos[c]! - pos[a]!, pos[c + 1]! - pos[a + 1]!, pos[c + 2]! - pos[a + 2]!];
      const n = [u[1]! * v[2]! - u[2]! * v[1]!, u[2]! * v[0]! - u[0]! * v[2]!, u[0]! * v[1]! - u[1]! * v[0]!];
      for (const vi of [a, b, c]) for (let k = 0; k < 3; k++) normals[vi + k] = normals[vi + k]! + n[k]!;
    }
    const prog = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, VS],
      [gl.FRAGMENT_SHADER, FS],
    ] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    gl.useProgram(prog);
    const buf = (data: Float32Array, name: string) => {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
    };
    buf(pos, 'p');
    buf(normals, 'n');
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    this.mvpLoc = gl.getUniformLocation(prog, 'mvp');
    gl.enable(gl.DEPTH_TEST);
    this.draw();
  }

  private mvpLoc: WebGLUniformLocation | null = null;

  drag(e: PointerEvent) {
    const start = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch };
    const el = this.canvas;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => {
      this.yaw = start.yaw + (m.clientX - start.x) * 0.01;
      this.pitch = Math.max(-1.5, Math.min(1.5, start.pitch + (m.clientY - start.y) * 0.01));
      this.draw();
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  zoom(dy: number) {
    this.dist = Math.max(this.radius * 0.3, Math.min(this.radius * 20, this.dist * Math.exp(dy * 0.001)));
    this.draw();
  }

  draw() {
    const gl = this.gl;
    if (!gl || this.disposed) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(this.canvas.clientWidth * dpr));
    const h = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!this.count) return;
    // Skyrim is Z-up: orbit around the Z axis.
    const [cx, cy, cz] = this.center;
    const eye: [number, number, number] = [
      cx + this.dist * Math.cos(this.pitch) * Math.sin(this.yaw),
      cy - this.dist * Math.cos(this.pitch) * Math.cos(this.yaw),
      cz + this.dist * Math.sin(this.pitch),
    ];
    const view = lookAt(eye, this.center, [0, 0, 1]);
    const proj = perspective(0.8, w / h, this.dist * 0.01, this.dist + this.radius * 4);
    gl.uniformMatrix4fv(this.mvpLoc, false, mul(proj, view));
    gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
  }

  dispose() {
    this.disposed = true;
    this.ro.disconnect();
    this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Column-major 4×4 matrices, as WebGL expects them. */
function lookAt(eye: V3, at: V3, up: V3): Float32Array {
  const z = norm(sub(eye, at));
  const x = norm(cross(up, z));
  const y = cross(z, x);
  return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1]);
}

function perspective(fovy: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}

function mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + r]! * b[c * 4 + k]!;
      out[c * 4 + r] = s;
    }
  return out;
}
