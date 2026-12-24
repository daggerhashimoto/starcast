// The small programs that run on the graphics chip. Every one of them returns light to add.

const head = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform vec3 page; // width and height in CSS pixels, and device pixels per CSS pixel
`;
const toClip = `
vec4 toClip(vec2 p) {
  return vec4(p.x / page.x * 2.0 - 1.0, 1.0 - p.y / page.y * 2.0, 0.0, 1.0);
}
`;
// Very dark colors have so few steps that a smooth glow shows bands. A little noise hides them.
const noise = `
float grain() {
  return (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0;
}
`;

export const trailVertex = `${head}${toClip}
uniform vec4 sky; // the middle, the reach of the ring and how far it has turned
in vec4 arc;      // reach, angle, length, thickness
in vec2 look;     // brightness, tint
out vec3 v;
out vec2 l;
void main() {
  float t = float(gl_VertexID / 2) / 16.0;
  float side = float(gl_VertexID % 2) * 2.0 - 1.0;
  float a = arc.y + arc.z * (t - 0.5) + sky.w * (0.6 + 0.4 / (0.4 + arc.x));
  float r = arc.x * sky.z + side * (arc.w + 1.0);
  v = vec3(t, side * (arc.w + 1.0), arc.w);
  l = look;
  gl_Position = toClip(sky.xy + vec2(cos(a), sin(a)) * r);
}`;

export const trailFragment = `${head}
uniform vec2 power; // of all others, and of the golden ones
in vec3 v;
in vec2 l;
out vec4 color;
void main() {
  float line = clamp(v.z + 0.5 - abs(v.y), 0.0, 1.0);
  // Like on a long exposure, a trail starts where the star was and ends where it is now.
  float along = smoothstep(0.0, 0.7, v.x) * smoothstep(1.0, 0.985, v.x);
  bool isGold = l.y > 1.0;
  vec3 tint = isGold ? vec3(1.0, 0.7, 0.42) : mix(vec3(0.75, 1.0, 0.92), vec3(0.45, 0.95, 0.78), l.y);
  color = vec4(tint * line * along * l.x * (isGold ? power.y : power.x), 1.0);
}`;

export const lightsVertex = `${head}${toClip}
in vec2 place;
in vec2 at;   // along the line, and above it
in vec3 look; // which line, power, length in pixels
out vec2 v;
out float power, size;
flat out float line;
void main() {
  v = at;
  line = look.x;
  power = look.y;
  size = look.z;
  gl_Position = toClip(place);
}`;

export const lightsFragment = `${head}${noise}
uniform sampler2D cells;
uniform vec2 clock;  // seconds, and how high the light reaches in pixels
uniform vec4 close;  // line, numbers in the row, the wrong one, the first known one
uniform float known; // how many are known
uniform float heights[32];
in vec2 v;
in float power, size;
flat in float line;
out vec4 color;

void main() {
  float s = v.x, h = max(v.y, 0.0), above = v.y * clock.y;
  float rows = float(textureSize(cells, 0).y);
  float ends = smoothstep(4.0, 34.0, s * size) * smoothstep(4.0, 34.0, (1.0 - s) * size);

  // First row of cells: a number, the numbers around it, those further around, and the light in them.
  // Second row: the light that is passing right now, and how wrong the number is.
  float sway = h * (0.022 * sin(clock.x * 0.8 + s * 9.0 + line) + 0.01 * sin(clock.x * 1.9 - s * 21.0));
  vec4 cell = texture(cells, vec2(s + sway, (line * 2.0 + 0.5) / rows));
  vec4 pass = texture(cells, vec2(s, (line * 2.0 + 1.5) / rows));

  // From far away the numbers melt into northern lights: bright rays, and a veil that reaches higher.
  float tall = 0.24 + 0.4 * cell.g + 0.36 * cell.b;
  float y = h / tall;
  float streak = 0.22 + 0.5 * cell.g + 1.3 * cell.r * cell.r;
  float body = (0.9 * exp(-y * 3.6) + 0.34 * exp(-y * 1.25)) * (1.0 - smoothstep(0.45, 1.05, y));
  float veil = (0.1 + 0.22 * cell.b) * exp(-h * 2.0) * (1.0 - smoothstep(0.4, 1.0, h));
  vec3 tint = mix(vec3(0.72, 1.0, 0.89), vec3(0.34, 0.92, 0.69), smoothstep(0.0, 0.2, y));
  tint = mix(tint, vec3(0.06, 0.46, 0.38), smoothstep(0.2, 1.0, y));
  float sky = cell.a * ends * step(0.0, v.y);
  vec3 far = (tint * body * streak * 0.95 + vec3(0.12, 0.62, 0.5) * veil) * sky;
  vec3 red = vec3(1.0, 0.24, 0.16);
  far += red * pass.g * exp(-h * 1.7) * step(0.0, v.y) * (1.0 - smoothstep(0.8, 1.0, h)) * ends;

  // From close by each number is a column of light, as tall as the number is large.
  float x = s * close.y, wide = fwidth(x);
  float single = line == close.x ? 1.0 - smoothstep(0.03, 0.35, wide) : 0.0;
  float i = floor(x), k = i - close.w;
  single *= step(0.0, k) * step(k, known - 1.0);
  vec3 light = far * (1.0 - single);
  if (single > 0.0) {
    float tallest = heights[int(k)];
    float side = abs(x - i - 0.5), bar = smoothstep(0.31 + wide, 0.31 - wide, side);
    float top = tallest * clock.y;
    float inside = smoothstep(0.5, -0.5, above - top) * smoothstep(-0.5, 0.5, above);
    float glow = exp(-max(above - top, 0.0) / 9.0) * exp(-max(side - 0.31, 0.0) * 14.0) * step(0.0, above);
    float tip = exp(-abs(above - top) / 1.6);
    vec3 hue = i == close.z ? red : vec3(0.36, 0.92, 0.71);
    light += single * hue * bar * inside * (0.13 + 0.62 * exp(-(top - above) / 46.0));
    light += single * mix(hue, vec3(1.0), 0.45) * bar * tip;
    light += single * hue * glow * 0.13;
  }

  // The line itself, and the light that runs along it.
  float d = abs(above);
  float thin = smoothstep(1.15, 0.35, d);
  float near = smoothstep(16.0, 24.0, s * size) * smoothstep(16.0, 24.0, (1.0 - s) * size);
  vec3 wire = mix(vec3(0.58, 0.88, 0.78), red, clamp(pass.b * 1.5, 0.0, 1.0));
  light += wire * thin * (0.26 + 0.25 * cell.a) * near;
  float under = smoothstep(-0.12, -0.02, v.y);
  light += vec3(0.86, 1.0, 0.95) * pass.r * (1.4 * smoothstep(2.0, 0.4, d) + 0.36 * exp(-d / 4.0) * under);
  color = vec4(light * power + grain() * step(0.002, power * cell.a), 1.0);
}`;

export const shapeVertex = `${head}${toClip}
in vec2 corner;
in vec4 box;  // the middle, and half its width and height
in vec4 spin; // cosine, sine, which shape, seed
in vec4 tint;
in vec4 more;
out vec2 p;
flat out vec2 halves, kind;
flat out vec4 t, m;
void main() {
  p = corner * box.zw;
  halves = box.zw;
  kind = spin.zw;
  t = tint;
  m = more;
  gl_Position = toClip(box.xy + vec2(p.x * spin.x - p.y * spin.y, p.x * spin.y + p.y * spin.x));
}`;

export const shapeFragment = `${head}${noise}
in vec2 p;
flat in vec2 halves, kind;
flat in vec4 t, m;
out vec4 color;
const float TURN = 6.2831853;

float chance(float n) {
  return fract(sin(n * 12.9898 + kind.y * 78.233) * 43758.5453);
}

// A star with one ray for every layer it runs.
// more: how many rays, how many are lit, the ray that works right now, how bright the others are
vec3 star() {
  float r = length(p), size = halves.x;
  float each = TURN / max(m.x, 1.0);
  float a = atan(p.x, -p.y) + (m.x > 1.0 ? 0.0 : 0.4);
  float i = mod(floor(a / each + 0.5), m.x);
  float off = a - floor(a / each + 0.5) * each;
  float reach = size * (0.62 + 0.38 * chance(i + 1.0)) * (m.x > 14.0 ? 0.8 + 0.2 * mod(i, 2.0) : 1.0);
  float along = r * cos(off), across = abs(r * sin(off));
  float thick = min(size * 0.115, size * 1.05 / max(m.x, 5.0) + 0.6);
  float lit = max(clamp(m.y - i, 0.0, 1.0), m.w);
  float busy = m.z < 0.0 ? 0.0 : exp(-pow(mod(m.z - i + m.x * 0.5, m.x) - m.x * 0.5, 2.0) * 0.9);
  float shard = smoothstep(0.6, -0.6, (across - thick * (1.0 - along / reach)) * page.z / 1.4);
  shard *= step(0.0, along) * lit;
  float dim = 0.55 + 0.45 * (1.0 - along / reach);
  vec3 hue = mix(t.rgb, vec3(1.0), 0.55 * busy + 0.35 * exp(-r / size * 5.0));
  vec3 light = hue * shard * dim * (0.85 + 0.9 * busy);
  float core = exp(-pow(r / (size * 0.12), 2.0));
  light += mix(t.rgb, vec3(1.0), 0.8) * core * 0.9;
  light += t.rgb * exp(-r / (size * 0.22)) * 0.24 * (1.0 - smoothstep(0.75, 1.0, r / size));
  return light;
}

// more: thickness, how much of the circle, number of dashes, how much of each dash
vec3 circle() {
  float r = length(p), d = abs(r - (halves.x - m.x * 0.5 - 1.5));
  float line = smoothstep(0.6, -0.6, (d - m.x * 0.5) * page.z);
  float a = fract(atan(p.x, -p.y) / TURN + 1.0);
  float shown = m.y >= 1.0 ? 1.0 : step(a, m.y);
  if (m.z > 0.0) shown *= smoothstep(0.0, 0.06, m.w * 0.5 - abs(fract(a * m.z) - 0.5));
  return t.rgb * line * shown;
}

// Light from a small lamp at the left end that gets wider to the right, with a bright thread in it.
vec3 beam() {
  float along = (p.x + halves.x) / (2.0 * halves.x);
  float off = abs(p.y) / mix(1.0, halves.y, along);
  float light = pow(max(1.0 - off, 0.0), 1.5) + 0.5 * exp(-p.y * p.y * 1.6);
  return t.rgb * light * (1.0 - 0.55 * along) * smoothstep(0.0, 0.1, along) * smoothstep(1.0, 0.88, along);
}

// Who only checks looks like the front of a telescope. A small one has no marks around it.
vec3 lens() {
  float r = length(p), size = halves.x - 2.0;
  float a = atan(p.y, p.x);
  float marks = smoothstep(14.0, 20.0, size);
  float rim = smoothstep(0.7, -0.7, (abs(r - size * mix(0.86, 0.72, marks)) - 0.9) * page.z);
  float ticks = marks * smoothstep(0.7, -0.7, (abs(r - size * 0.9) - size * 0.075) * page.z)
    * smoothstep(0.35, 0.2, abs(fract(a / TURN * 24.0) - 0.5));
  float glass = (1.0 - smoothstep(size * 0.3, size * 0.7, r)) * 0.16;
  float shine = exp(-pow((r - size * 0.5) / (size * 0.13), 2.0)) * pow(max(cos(a + 2.3), 0.0), 3.0);
  float lamp = exp(-pow(r / (size * 0.1), 2.0));
  return t.rgb * (rim + 0.55 * ticks + glass + 0.6 * shine + lamp);
}

// Stellar. It never moves, so its rays are always straight.
vec3 pole() {
  float r = length(p), size = halves.x;
  float up = exp(-abs(p.x) / (size * 0.013 + 0.35)) * pow(max(1.0 - abs(p.y) / size, 0.0), 1.6);
  float side = exp(-abs(p.y) / (size * 0.013 + 0.35)) * pow(max(1.0 - abs(p.x) / size, 0.0), 1.6);
  vec2 q = abs(vec2(p.x + p.y, p.x - p.y)) * 0.7071;
  float slant = exp(-min(q.x, q.y) / 0.7) * pow(max(1.0 - r / (size * 0.42), 0.0), 2.0);
  float core = exp(-pow(r / (size * 0.055), 2.0)) * 1.6 + exp(-r / (size * 0.12)) * 0.4;
  return t.rgb * (up + side + 0.5 * slant + core);
}

void main() {
  float which = kind.x;
  vec3 light;
  float far = length(p / halves);
  if (which < 0.5) {
    float g = max(1.0 - far, 0.0);
    light = t.rgb * g * g * g;
  } else if (which < 1.5) {
    light = star();
  } else if (which < 2.5) {
    // A streak: its tail is on the left, its head on the right.
    float along = (p.x + halves.x) / (2.0 * halves.x);
    float line = exp(-pow(p.y / (halves.y * 0.24), 2.0));
    float tip = exp(-length(vec2(p.x - halves.x + halves.y, p.y)) / (halves.y * 0.26));
    light = t.rgb * line * pow(along, 2.2) * smoothstep(1.0, 0.97, along) + mix(t.rgb, vec3(1.0), 0.5) * tip;
    light *= 1.0 - smoothstep(0.8, 1.0, abs(p.y) / halves.y);
  } else if (which < 3.5) {
    light = circle();
  } else if (which < 4.5) {
    light = beam();
  } else if (which < 5.5) {
    light = lens();
  } else {
    light = pole();
  }
  color = vec4(light * t.a + grain() * step(0.001, light.g * t.a), 1.0);
}`;
