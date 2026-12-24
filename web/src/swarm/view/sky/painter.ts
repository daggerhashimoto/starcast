// Draws light on one WebGL canvas, in three steps: the trails of far stars, the northern lights between
// the devices, and single shapes such as stars and beams. All of it only adds light, so the order
// never matters and each step is one call to the graphics chip.

import { lightsFragment, lightsVertex, shapeFragment, shapeVertex, trailFragment, trailVertex } from "./shaders";

/** Northern lights are kept as cells: this many along each line, for this many lines. */
export const CELLS = 256;
export const LINES = 40;
/** Two rows of cells per line. See `lightsFragment` for what is in them. */
export const cells = new Uint8Array(CELLS * LINES * 2 * 4);
export const NEAR = 32;

const LIGHT_FLOATS = 7;
const SHAPE_FLOATS = 16;
const STEPS = 28;

export const Shape = { glow: 0, star: 1, streak: 2, circle: 3, beam: 4, lens: 5, pole: 6 } as const;

/** The numbers of one row, seen from so close that each one is a column of its own. */
export interface CloseUp {
  line: number;
  columns: number;
  bad: number;
  from: number;
  heights: Float32Array;
  count: number;
}

export type Painter = NonNullable<ReturnType<typeof createPainter>>;

export function createPainter(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: "high-performance",
  });
  if (!gl) return null;

  function build(vertex: string, fragment: string, attributes: string[]) {
    const program = gl!.createProgram()!;
    for (const [kind, source] of [
      [gl!.VERTEX_SHADER, vertex],
      [gl!.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl!.createShader(kind)!;
      gl!.shaderSource(shader, source);
      gl!.compileShader(shader);
      if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS) && !gl!.isContextLost())
        throw new Error(gl!.getShaderInfoLog(shader) ?? "The sky could not be drawn");
      gl!.attachShader(program, shader);
    }
    attributes.forEach((name, i) => gl!.bindAttribLocation(program, i, name));
    gl!.linkProgram(program);
    const places = new Map<string, WebGLUniformLocation | null>();
    return {
      program,
      place(name: string) {
        if (!places.has(name)) places.set(name, gl!.getUniformLocation(program, name));
        return places.get(name)!;
      },
    };
  }

  function layout(buffer: WebGLBuffer, sizes: number[], perInstance: boolean, first = 0) {
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buffer);
    const stride = sizes.reduce((a, b) => a + b, 0) * 4;
    let offset = 0;
    sizes.forEach((size, i) => {
      gl!.enableVertexAttribArray(first + i);
      gl!.vertexAttribPointer(first + i, size, gl!.FLOAT, false, stride, offset);
      gl!.vertexAttribDivisor(first + i, perInstance ? 1 : 0);
      offset += size * 4;
    });
  }

  const trails = build(trailVertex, trailFragment, ["arc", "look"]);
  const lights = build(lightsVertex, lightsFragment, ["place", "at", "look"]);
  const shapes = build(shapeVertex, shapeFragment, ["corner", "box", "spin", "tint", "more"]);

  const trailBuffer = gl.createBuffer()!;
  const trailArray = gl.createVertexArray();
  gl.bindVertexArray(trailArray);
  layout(trailBuffer, [4, 2], true);
  let trailCount = 0;

  const lightBuffer = gl.createBuffer()!;
  const lightArray = gl.createVertexArray();
  gl.bindVertexArray(lightArray);
  layout(lightBuffer, [2, 2, 3], false);
  const lightData = new Float32Array(LINES * (STEPS * 2 + 4) * LIGHT_FLOATS);
  let lightSize = 0;
  /** How many rows of cells are in use. */
  let rows = 0;
  let isMoved = false;
  const spot = new Float32Array(4);

  const shapeArray = gl.createVertexArray();
  gl.bindVertexArray(shapeArray);
  layout(gl.createBuffer()!, [2], false);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const shapeBuffer = gl.createBuffer()!;
  layout(shapeBuffer, [4, 4, 4, 4], true, 1);
  let shapeData = new Float32Array(200 * SHAPE_FLOATS);
  let shapeSize = 0;

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, CELLS, LINES * 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, cells);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.clearColor(0.0118, 0.0216, 0.0216, 1);

  let width = 0;
  let height = 0;
  let scale = 1;

  return {
    begin(w: number, h: number, pixels: number) {
      width = w;
      height = h;
      scale = pixels;
      const across = Math.round(w * pixels);
      const down = Math.round(h * pixels);
      if (canvas.width !== across || canvas.height !== down) {
        canvas.width = across;
        canvas.height = down;
        gl.viewport(0, 0, across, down);
      }
      shapeSize = 0;
    },

    /**
     * Far stars that leave a trail around the middle. Each one: reach, angle, length, thickness, brightness,
     * and a tint from 0 to 1. With a tint above 1 it is golden.
     */
    setTrails(data: Float32Array) {
      trailCount = data.length / 6;
      gl.bindBuffer(gl.ARRAY_BUFFER, trailBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    },

    /** Northern lights stay where they are until this is called. Then they all have to be placed again. */
    moveLights() {
      lightSize = rows = 0;
      isMoved = true;
    },

    /**
     * Northern lights along a line, from `s0` to `s1`. `line` says which cells they are made of. `path`
     * gives a point on screen and the direction in which the light goes there: x, y, right, down.
     */
    lights(
      line: number,
      power: number,
      length: number,
      lift: number,
      s0: number,
      s1: number,
      path: (s: number, out: Float32Array) => void,
    ) {
      const corner = (s: number, h: number) => {
        lightData[lightSize] = spot[0] + spot[2] * h * lift;
        lightData[lightSize + 1] = spot[1] + spot[3] * h * lift;
        lightData[lightSize + 2] = s;
        lightData[lightSize + 3] = h;
        lightData[lightSize + 4] = line;
        lightData[lightSize + 5] = power;
        lightData[lightSize + 6] = length;
        lightSize += LIGHT_FLOATS;
      };
      rows = Math.max(rows, line * 2 + 2);
      for (let i = 0; i <= STEPS; i++) {
        const s = s0 + ((s1 - s0) * i) / STEPS;
        path(s, spot);
        // All lines are one long strip. Repeating the first and the last corner hides the jumps.
        if (i === 0) corner(s, -0.12);
        corner(s, -0.12);
        corner(s, 1);
        if (i === STEPS) corner(s, 1);
      }
    },

    /** `more` depends on the shape. See `shapeFragment`. */
    shape(
      kind: number,
      x: number,
      y: number,
      halfWidth: number,
      halfHeight: number,
      angle: number,
      tint: readonly number[],
      power: number,
      seed = 0,
      a = 0,
      b = 0,
      c = 0,
      d = 0,
    ) {
      if (power <= 0.002) return;
      if (shapeSize + SHAPE_FLOATS > shapeData.length) {
        const larger = new Float32Array(shapeData.length * 2);
        larger.set(shapeData);
        shapeData = larger;
      }
      const o = shapeSize;
      shapeData[o] = x;
      shapeData[o + 1] = y;
      shapeData[o + 2] = halfWidth;
      shapeData[o + 3] = halfHeight;
      shapeData[o + 4] = Math.cos(angle);
      shapeData[o + 5] = Math.sin(angle);
      shapeData[o + 6] = kind;
      shapeData[o + 7] = seed;
      shapeData[o + 8] = tint[0];
      shapeData[o + 9] = tint[1];
      shapeData[o + 10] = tint[2];
      shapeData[o + 11] = power;
      shapeData[o + 12] = a;
      shapeData[o + 13] = b;
      shapeData[o + 14] = c;
      shapeData[o + 15] = d;
      shapeSize += SHAPE_FLOATS;
    },

    end(
      time: number,
      lift: number,
      sky: { x: number; y: number; reach: number; spin: number; power: number; gold: number },
      close: CloseUp | null,
    ) {
      gl.clear(gl.COLOR_BUFFER_BIT);
      const page = (p: ReturnType<typeof build>) => {
        gl.useProgram(p.program);
        gl.uniform3f(p.place("page"), width, height, scale);
      };
      if (sky.power > 0.01) {
        page(trails);
        gl.bindVertexArray(trailArray);
        gl.uniform4f(trails.place("sky"), sky.x, sky.y, sky.reach, sky.spin);
        gl.uniform2f(trails.place("power"), sky.power, sky.gold);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 34, trailCount);
      }
      if (lightSize) {
        page(lights);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, CELLS, rows, gl.RGBA, gl.UNSIGNED_BYTE, cells);
        gl.bindVertexArray(lightArray);
        if (isMoved) {
          gl.bindBuffer(gl.ARRAY_BUFFER, lightBuffer);
          gl.bufferData(gl.ARRAY_BUFFER, lightData, gl.DYNAMIC_DRAW, 0, lightSize);
          isMoved = false;
        }
        gl.uniform2f(lights.place("clock"), time, lift);
        gl.uniform4f(
          lights.place("close"),
          close ? close.line : -1,
          close ? close.columns : 1,
          close ? close.bad : -1,
          close ? close.from : 0,
        );
        gl.uniform1f(lights.place("known"), close ? close.count : 0);
        if (close) gl.uniform1fv(lights.place("heights"), close.heights);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, lightSize / LIGHT_FLOATS);
      }
      if (shapeSize) {
        page(shapes);
        gl.bindVertexArray(shapeArray);
        gl.bindBuffer(gl.ARRAY_BUFFER, shapeBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, shapeData, gl.DYNAMIC_DRAW, 0, shapeSize);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, shapeSize / SHAPE_FLOATS);
      }
    },
  };
}
