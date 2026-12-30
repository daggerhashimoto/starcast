// Moves light through the glass ribbon in arc.png. The artwork stays the source: its own highlights
// slide along the ribbon, and pulses travel over them. Without a fast GPU the still picture remains.

export const PLATE = [1672, 941] as const;

/** Neither canvas needs more pixels than the original artwork, even on a full-width display. */
export function plateScale(canvas: HTMLCanvasElement) {
  return Math.min(devicePixelRatio || 1, 1.25, PLATE[0] / canvas.clientWidth, PLATE[1] / canvas.clientHeight);
}

/** The rim traced from the artwork, bottom left to top right: x, y, and the ribbon's width there. */
const rim = [
  715, 937, 56, 740, 914, 56, 766, 893, 56, 792, 872, 56, 818, 851, 55, 845, 831, 55, 872, 812, 55,
  900, 793, 56, 928, 775, 57, 956, 757, 58, 985, 740, 60, 1013, 723, 60, 1042, 707, 59, 1072, 691,
  58, 1101, 675, 56, 1130, 659, 54, 1160, 643, 52, 1189, 627, 50, 1219, 611, 48, 1248, 595, 47, 1277,
  578, 46, 1305, 561, 46, 1333, 543, 46, 1361, 524, 47, 1388, 504, 48, 1414, 484, 50, 1440, 463, 53,
  1465, 440, 54, 1489, 417, 53, 1511, 393, 52, 1533, 367, 50, 1553, 341, 46, 1573, 314, 41, 1591, 286,
  35, 1608, 257, 30, 1623, 227, 28, 1637, 197, 26, 1648, 165, 24, 1659, 134, 22, 1669, 102, 20,
];
const END = rim.length / 3 - 1;
const PULSES = 6;

const vertex = `#version 300 es
in vec2 corner;
out vec2 uv;
void main() {
  uv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
#define END ${END}.0
uniform sampler2D plate;
uniform vec3 rim[${END + 1}];
uniform vec3 pulses[${PULSES}]; // position on the rim, strength, tail length
uniform vec3 pointer;           // x, y on the plate, strength
uniform float time;
in vec2 uv;
out vec4 color;

vec3 at(float s) {
  float i = clamp(floor(s), 0.0, END - 1.0), f = clamp(s, 0.0, END) - i;
  int k = int(i);
  vec3 a = rim[max(k - 1, 0)], b = rim[k], c = rim[k + 1], d = rim[min(k + 2, int(END))];
  return b + 0.5 * f * (c - a + f * (2.0 * a - 5.0 * b + 4.0 * c - d + f * (3.0 * (b - c) + d - a)));
}
vec2 along(float s) {
  return at(min(s + 0.5, END)).xy - at(max(s - 0.5, 0.0)).xy;
}
// The artwork's color at a place in the ribbon: s along it, t across it.
vec3 glass(float s, float t) {
  s = clamp(s, 0.4, END - 0.4);
  vec3 p = at(s);
  vec2 v = normalize(along(s));
  return texture(plate, (p.xy + vec2(-v.y, v.x) * t * p.z) / vec2(${PLATE.join(".0,")}.0)).rgb;
}
float wave(float x) {
  return 0.5 + 0.5 * sin(x);
}

void main() {
  vec3 still = texture(plate, uv).rgb;
  vec2 p = uv * vec2(${PLATE.join(".0,")}.0);
  vec2 from = rim[0].xy, chord = rim[int(END)].xy - from;
  float s = clamp(dot(p - from, chord) / dot(chord, chord), 0.0, 1.0) * END;
  if (abs(dot(p - from, vec2(-chord.y, chord.x)) / length(chord)) > 330.0) {
    color = vec4(still, 1.0);
    return;
  }
  vec2 v;
  for (int i = 0; i < 4; i++) {
    v = along(s);
    s = clamp(s + dot(p - at(s).xy, v) / dot(v, v), 0.0, END);
  }
  vec3 here = at(s);
  v = normalize(along(s));
  float d = dot(p - here.xy, vec2(-v.y, v.x)), t = d / here.z;
  float inside = smoothstep(0.1, 0.24, t) * (1.0 - smoothstep(0.84, 0.97, t));
  float ends = smoothstep(0.0, 3.0, s) * smoothstep(END, END - 5.0, s);

  // Two copies of the highlights slide the same way. Each fades out before it has to jump back.
  float a = fract(time * 0.085), b = fract(a + 0.5), fade = abs(2.0 * a - 1.0);
  vec3 moving = mix(glass(s - a * 3.4 + 1.7, t), glass(s - b * 3.4 + 1.7, t), fade);
  moving *= 0.82 + 0.5 * wave(s * 0.71 - time * 0.62 + t * 2.2) * wave(s * 0.37 + time * 0.23);
  vec3 lit = mix(still, moving, inside * ends);
  float body = max(lit.g, lit.b);

  float light = 0.0;
  for (int i = 0; i < ${PULSES}; i++) {
    float x = s - pulses[i].x;
    light += pulses[i].y * (x > 0.0 ? exp(-x * x * 5.0) : exp(x / pulses[i].z));
  }
  light = min(light, 1.6) * ends;
  float near = exp(-dot(p - pointer.xy, p - pointer.xy) / 26000.0) * pointer.z;
  float band = smoothstep(-0.02, 0.1, t) * (1.0 - smoothstep(0.92, 1.05, t));
  lit += band * (light * (0.16 + body) * vec3(0.5, 1.0, 0.82) + near * body * vec3(0.3, 0.55, 0.45));
  lit += light * exp(-d * d / 5.0) * vec3(0.8, 1.0, 0.94);
  lit += light * exp(-abs(d) / 24.0) * (1.0 - band) * vec3(0.05, 0.2, 0.14);
  color = vec4(lit, 1.0);
}`;

interface Pulse {
  at: number;
  strength: number;
  tail: number;
  speed: number;
  born: number;
}

/**
 * True where the processor stands in for a GPU. Browsers admit that by name even when they ignore
 * `failIfMajorPerformanceCaveat`. The shader would take most of a core there.
 */
function isSoftware(gl: WebGL2RenderingContext): boolean {
  let name = String(gl.getParameter(gl.RENDERER));
  if (name === "WebKit WebGL") {
    // Only browsers that hide the name have a use for this. Firefox logs a complaint when asked.
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (info) name = String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL));
  }
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

function release(gl: WebGL2RenderingContext) {
  // Browsers warn about pages that leave contexts behind, and each new chat would leave one.
  gl.getExtension("WEBGL_lose_context")?.loseContext();
}

function build(canvas: HTMLCanvasElement, plate: HTMLImageElement) {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    failIfMajorPerformanceCaveat: true,
    powerPreference: "low-power",
  });
  if (!gl) return null;
  if (isSoftware(gl)) {
    release(gl);
    return null;
  }
  const program = gl.createProgram();
  for (const [kind, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader || !program) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.bindAttribLocation(program, 0, "corner");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    // The still picture is a complete replacement, so nobody has to hear about it.
    return null;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, plate);
  for (const [name, value] of [
    [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
    [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
    [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
  ] as const)
    gl.texParameteri(gl.TEXTURE_2D, name, value);
  const place = (name: string) => gl.getUniformLocation(program, name);
  gl.uniform3fv(place("rim"), rim);
  return { gl, time: place("time"), pulses: place("pulses"), pointer: place("pointer") };
}

export function ribbonLight(canvas: HTMLCanvasElement, plate: HTMLImageElement, edgeAt: (height: number) => number) {
  let scene: ReturnType<typeof build> | undefined;
  const pulses: Pulse[] = [];
  const pointer = { x: 0, y: 0, near: 0, target: 0 };
  const packed = new Float32Array(PULSES * 3);
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let visible = false, paused = false, frame = 0, last = 0, clock = 0, lastMove = 0;

  function ready() {
    return visible && !paused && !document.hidden && !reduce.matches && scene !== null &&
      plate.complete && plate.naturalWidth > 0;
  }

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    pulses.length = 0;
    pointer.target = pointer.near = 0;
    canvas.removeAttribute("data-lit");
  }

  // The plate and a CSS glint are the resting state. Only allocate a GPU surface on interaction.
  function wake() {
    if (frame) return;
    last = performance.now() - 34;
    frame = requestAnimationFrame(tick);
  }
  function pulse(strength: number) {
    if (!ready()) return;
    wake();
    const lastPulse = pulses.at(-1);
    // Fast typing feeds the light that has just set off.
    if (lastPulse && clock - lastPulse.born < 0.22) {
      lastPulse.strength = Math.min(1.1, lastPulse.strength + strength * 0.4);
      return;
    }
    if (pulses.length === PULSES) pulses.shift();
    pulses.push({ at: 1, strength, tail: 2.2 + strength * 2, speed: 13 + strength * 7, born: clock });
  }
  function lost(event: Event) {
    event.preventDefault();
    stop();
    canvas.hidden = true;
    scene = null;
  }
  function follow(event: PointerEvent) {
    if (event.pointerType === "touch" || !ready()) return;
    const box = plate.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (event.clientX - box.left) / box.width;
    const y = (event.clientY - box.top) / box.height;
    // Follow the entire curve, including the part below the composer. Leave the empty center idle.
    if (y < 0 || y > 1 || x > 1 || Math.abs(x - edgeAt(y)) > .16) return;
    pointer.x = x * PLATE[0];
    pointer.y = y * PLATE[1];
    pointer.target = 1;
    lastMove = performance.now();
    wake();
  }

  function tick(now: number) {
    if (!ready()) return stop();
    if (now - last >= 1000 / 30 - 1) {
      if (scene === undefined) {
        scene = build(canvas, plate);
        canvas.hidden = !scene;
      }
      if (!scene) return stop();
      if (now - lastMove > 350) pointer.target = 0;
      const seconds = Math.min(now - last, 100) / 1000;
      last = now;
      const { gl } = scene;
      const scale = plateScale(canvas);
      const width = Math.round(canvas.clientWidth * scale),
        height = Math.round(canvas.clientHeight * scale);
      if (!width || !height) return stop();
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
      clock += seconds;
      packed.fill(0);
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i]!;
        p.at += p.speed * seconds;
        if (p.at > END + 12) pulses.splice(i, 1);
      }
      pulses.forEach((p, i) => {
        const rise = Math.min(1, (clock - p.born) * 5);
        packed.set([p.at, p.strength * rise, p.tail], i * 3);
      });
      pointer.near += (pointer.target - pointer.near) * Math.min(1, seconds * 5);
      gl.uniform1f(scene.time, clock);
      gl.uniform3fv(scene.pulses, packed);
      gl.uniform3f(scene.pointer, pointer.x, pointer.y, pointer.near);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      if (pulses.length === 0 && !pointer.target && pointer.near < 0.01) return stop();
      canvas.toggleAttribute("data-lit", true);
    }
    frame = requestAnimationFrame(tick);
  }

  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry!.isIntersecting;
    if (!visible) stop();
  });
  visibility.observe(plate);
  reduce.addEventListener("change", stop);
  document.addEventListener("visibilitychange", stop);
  canvas.addEventListener("webglcontextlost", lost);
  window.addEventListener("pointermove", follow, { passive: true });
  return {
    pulse,
    pause(value: boolean) {
      paused = value;
      if (value) stop();
    },
    destroy() {
      stop();
      visibility.disconnect();
      reduce.removeEventListener("change", stop);
      document.removeEventListener("visibilitychange", stop);
      canvas.removeEventListener("webglcontextlost", lost);
      if (scene) release(scene.gl);
      scene = null;
      window.removeEventListener("pointermove", follow);
    },
  };
}

let current: ReturnType<typeof ribbonLight> | undefined;
export function showRibbon(light: ReturnType<typeof ribbonLight> | undefined) {
  current = light;
}
/** Sends light along the ribbon behind an empty chat. Does nothing elsewhere or with reduced motion. */
export function sendLight(strength: number) {
  current?.pulse(strength);
}
