/** Serves the built web app from `app://starcast`. */

import { readFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { APP_HOST } from "../shared/origin.js";

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};
/** On top of the page's own policy, which lists the hosts. These cannot be set from inside a page. */
const HEADERS = {
  "content-security-policy": "frame-ancestors 'none'",
  "cross-origin-opener-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export function servePage(root: string): (request: Request) => Promise<Response> {
  return async (request) => {
    const { host, pathname } = new URL(request.url);
    if (host !== APP_HOST || request.method !== "GET") return new Response(null, { status: 404 });
    const file = fileFor(root, pathname);
    const type = file && TYPES[extname(file)];
    if (!type) return new Response(null, { status: 404 });
    try {
      return new Response(new Uint8Array(await readFile(file)), { headers: { ...HEADERS, "content-type": type } });
    } catch {
      return new Response(null, { status: 404 });
    }
  };
}

function fileFor(root: string, pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const file = resolve(join(root, path === "/" ? "index.html" : path));
  const inside = relative(resolve(root), file);
  return inside === "" || inside.startsWith("..") || resolve(inside) === inside || path.includes("\0") ? null : file;
}
