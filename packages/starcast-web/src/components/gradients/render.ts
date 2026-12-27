import { seedOffset, srgbToOklab } from "./color.js";
import { presets, type Preset } from "./presets.js";
import * as shaders from "./shaders.js";

function oklab(hex: string) {
  const rgb = Number.parseInt(hex.slice(1), 16);
  return srgbToOklab([(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255]);
}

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

function attach(gl: WebGL2RenderingContext, program: WebGLProgram, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  gl.attachShader(program, shader);
  gl.deleteShader(shader);
}

// Only compile the chosen effect. Leave the matching WebP visible if the GPU declines it.
export function createScene(canvas: HTMLCanvasElement, name: Preset) {
  const gl = canvas.getContext("webgl2", {
    antialias: false, depth: false, powerPreference: "low-power", failIfMajorPerformanceCaveat: true,
  });
  if (!gl) return;
  if (isSoftware(gl)) {
    release(gl);
    return;
  }
  const program = gl.createProgram();
  if (!program) return release(gl);
  const p = presets[name];
  attach(gl, program, gl.VERTEX_SHADER, shaders.vertexShader);
  attach(gl, program, gl.FRAGMENT_SHADER, [shaders.fragmentPrelude, shaders[p.kind], shaders.fragmentPostlude].join("\n"));
  gl.bindAttribLocation(program, 0, "a_position");
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return release(gl);
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  if (!buffer) {
    gl.deleteProgram(program);
    return release(gl);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const uniform = (key: string) => gl.getUniformLocation(program, "u_" + key);
  gl.uniform3fv(uniform("colors"), p.colors.flatMap(oklab));
  gl.uniform1i(uniform("count"), p.colors.length);
  gl.uniform3f(uniform("bg"), ...oklab("#040606"));
  gl.uniform2f(uniform("seed"), ...seedOffset(p.seed));
  gl.uniform3f(uniform("dither"), 0, 3, 8);
  for (const key of ["grain", "scale", "warp", "blur"] as const) gl.uniform1f(uniform(key), p[key]);
  const loop = uniform("loop");
  const frame = uniform("frame");
  return {
    resize(width: number, height: number) {
      const ratio = Math.min(devicePixelRatio, width < 800 ? 1.6 : 1.15, Math.sqrt(1_600_000 / (width * height)));
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(uniform("full"), canvas.width, canvas.height);
      gl.uniform4f(uniform("tile"), 0, 0, canvas.width, canvas.height);
    },
    draw(time: number) {
      const angle = (time / p.seconds) * Math.PI * 2;
      const radius = 0.6 * p.speed;
      gl.uniform2f(loop, Math.cos(angle) * radius, Math.sin(angle) * radius);
      gl.uniform1f(frame, Math.floor(time * 60) % (60 * p.seconds));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    },
    destroy() {
      gl.deleteBuffer(buffer);
      gl.useProgram(null);
      gl.deleteProgram(program);
      release(gl);
    },
  };
}
