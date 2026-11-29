/**
 * WebGL backend.
 *
 * One full-screen quad, one fragment shader, nine analytic blobs blended as a
 * normalised average. Cost is essentially resolution-bound, which is why the
 * backing store is deliberately small (see `renderScale` in the engine) — the
 * CSS upscale hands us free bilinear smoothing and the dither in the shader
 * hides the 8-bit banding that low-resolution gradients normally show.
 */

import { BLOB_COUNT } from './field';
import { FRAGMENT_SHADER, VERTEX_SHADER } from './shaders';
import type { FluidBackend, FluidFrame, FluidRenderer } from './types';

/** Fallback colour for an out-of-range palette slot. */
const ZERO: [number, number, number] = [0, 0, 0];

/**
 * Vec4 slots the fragment stage needs: 9 (uBlob) + 9 (uColor) + uAmbient + uRes
 * + the scalars (aspect, seed, eps, vignette, phase, warp). WebGL1 only
 * *guarantees* 16, so devices below this must fall back to Canvas 2D rather than
 * fail to compile with an opaque log. Real hardware reports 224+, so this only
 * ever rejects the minimum-spec case.
 */
const MIN_UNIFORM_VECTORS = 28;

interface Uniforms {
  res: WebGLUniformLocation | null;
  aspect: WebGLUniformLocation | null;
  seed: WebGLUniformLocation | null;
  blob: WebGLUniformLocation | null;
  colors: WebGLUniformLocation | null;
  ambient: WebGLUniformLocation | null;
  eps: WebGLUniformLocation | null;
  vignette: WebGLUniformLocation | null;
  phase: WebGLUniformLocation | null;
  warp: WebGLUniformLocation | null;
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('createShader failed');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);

  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? 'unknown shader error';
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

function linkProgram(gl: WebGLRenderingContext): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);

  const program = gl.createProgram();
  if (!program) throw new Error('createProgram failed');

  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);

  // Shaders are owned by the program once linked.
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? 'unknown link error';
    gl.deleteProgram(program);
    throw new Error(`program link failed: ${log}`);
  }
  return program;
}

export class GlRenderer implements FluidRenderer {
  readonly kind: FluidBackend = 'webgl';

  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext;
  private program: WebGLProgram | null = null;
  private quad: WebGLBuffer | null = null;
  private uniforms: Uniforms | null = null;

  // Preallocated uniform payloads: per-frame uploads must not allocate.
  private readonly blobData = new Float32Array(BLOB_COUNT * 4);
  private readonly colorData = new Float32Array(BLOB_COUNT * 3);

  private lostFlag = false;
  private disposed = false;

  private readonly handleContextLost = (event: Event): void => {
    // Without preventDefault the context is never restored.
    event.preventDefault();
    this.lostFlag = true;
    this.program = null;
    this.quad = null;
    this.uniforms = null;
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed) return;
    try {
      this.build();
      this.lostFlag = false;
    } catch {
      this.lostFlag = true;
    }
  };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;

    const attributes: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
    };

    const gl =
      canvas.getContext('webgl', attributes) ??
      (canvas.getContext('experimental-webgl', attributes) as WebGLRenderingContext | null);

    if (!gl) throw new Error('WebGL is not available');
    this.gl = gl as WebGLRenderingContext;

    this.build();

    canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);
  }

  get lost(): boolean {
    return this.lostFlag;
  }

  private build(): void {
    const gl = this.gl;

    // Checked before linking: a shader that exceeds the budget fails to compile
    // with an opaque log, and the caller cannot tell it apart from a real bug.
    const budget = gl.getParameter(gl.MAX_FRAGMENT_UNIFORM_VECTORS) as number | null;
    if (typeof budget === 'number' && budget > 0 && budget < MIN_UNIFORM_VECTORS) {
      throw new Error(`fragment uniform budget too small (${budget} < ${MIN_UNIFORM_VECTORS})`);
    }

    const program = linkProgram(gl);

    const quad = gl.createBuffer();
    if (!quad) throw new Error('createBuffer failed');

    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    const attrib = gl.getAttribLocation(program, 'aPos');
    if (attrib < 0) throw new Error('attribute aPos missing');

    gl.enableVertexAttribArray(attrib);
    gl.vertexAttribPointer(attrib, 2, gl.FLOAT, false, 0, 0);

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    this.program = program;
    this.quad = quad;
    this.uniforms = {
      res: gl.getUniformLocation(program, 'uRes'),
      aspect: gl.getUniformLocation(program, 'uAspect'),
      seed: gl.getUniformLocation(program, 'uSeed'),
      blob: gl.getUniformLocation(program, 'uBlob[0]'),
      colors: gl.getUniformLocation(program, 'uColor[0]'),
      ambient: gl.getUniformLocation(program, 'uAmbient'),
      eps: gl.getUniformLocation(program, 'uEps'),
      vignette: gl.getUniformLocation(program, 'uVignette'),
      phase: gl.getUniformLocation(program, 'uPhase'),
      warp: gl.getUniformLocation(program, 'uWarp'),
    };
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    // Reassigning width/height reallocates the drawing buffer, so only do it on
    // an actual change (a resize drag fires dozens of times per second).
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }

  draw(frame: FluidFrame): void {
    const gl = this.gl;
    const uniforms = this.uniforms;
    const program = this.program;

    if (this.lostFlag || !program || !uniforms) return;

    const count = Math.min(frame.blobs.length, BLOB_COUNT);
    for (let i = 0; i < count; i++) {
      const blob = frame.blobs[i];
      if (!blob) continue;
      this.blobData[i * 4] = blob.x;
      this.blobData[i * 4 + 1] = blob.y;
      this.blobData[i * 4 + 2] = blob.radius;
      this.blobData[i * 4 + 3] = blob.weight;

      const color = frame.colors[blob.slot % frame.colors.length] ?? ZERO;
      this.colorData[i * 3] = color[0];
      this.colorData[i * 3 + 1] = color[1];
      this.colorData[i * 3 + 2] = color[2];
    }
    // Zero the tail: unused slots still feed the sum, and a stale weight from an
    // earlier frame/seed would leak an invisible blob into the field.
    for (let i = count; i < BLOB_COUNT; i++) {
      this.blobData[i * 4 + 3] = 0;
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(program);

    gl.uniform2f(uniforms.res, this.canvas.width, this.canvas.height);
    gl.uniform1f(uniforms.aspect, frame.aspect);
    gl.uniform1f(uniforms.seed, frame.seed);
    gl.uniform4fv(uniforms.blob, this.blobData);
    gl.uniform3fv(uniforms.colors, this.colorData);
    gl.uniform3f(uniforms.ambient, frame.background[0], frame.background[1], frame.background[2]);
    gl.uniform1f(uniforms.eps, frame.epsilon);
    gl.uniform1f(uniforms.vignette, frame.vignette);
    gl.uniform1f(uniforms.phase, frame.phase);
    gl.uniform1f(uniforms.warp, frame.warp);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);

    const gl = this.gl;
    if (this.program) gl.deleteProgram(this.program);
    if (this.quad) gl.deleteBuffer(this.quad);

    this.program = null;
    this.quad = null;
    this.uniforms = null;

    // Hand the GPU memory back immediately instead of waiting for GC.
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
