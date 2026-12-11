import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {Readable} from 'stream';
import type {IncomingMessage, ServerResponse} from 'http';
import {defineConfig} from 'vite';

const PROXY_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Content-Disposition',
};

const PROXY_EXACT_HOSTS = new Set([
  'boomlings.com',
  'www.boomlings.com',
  'robtopgames.org',
  'www.robtopgames.org',
  'newgrounds.com',
  'www.newgrounds.com',
  'geometrydashcontent.b-cdn.net',
  'geometrydashfiles.b-cdn.net',
  'api.sngdu.com',
  'api.ixl.college',
]);

function isProxyHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PROXY_EXACT_HOSTS.has(host) || host === 'ngfiles.com' || host.endsWith('.ngfiles.com');
}

function sanitizeProxyFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned) return 'newgrounds-song.mp3';
  return cleaned.toLowerCase().endsWith('.mp3') ? cleaned : `${cleaned}.mp3`;
}

function parseSongField10(raw: string): string | null {
  const parts = raw.trim().split('~|~');
  for (let i = 0; i < parts.length - 1; i += 2) {
    if (parts[i] === '10' && parts[i + 1]) {
      try {
        const decoded = decodeURIComponent(parts[i + 1]);
        if (/^https?:\/\//i.test(decoded)) return decoded;
      } catch {
        if (/^https?:\/\//i.test(parts[i + 1])) return parts[i + 1];
      }
    }
  }
  return null;
}

async function fetchRobtopWithFallback(
  target: URL,
  method: string,
  contentType: string | undefined,
  body: Buffer | undefined,
): Promise<globalThis.Response> {
  const host = target.hostname.toLowerCase();
  const key = host.includes('boomlings.com') ? 'b' : 'r';
  const rel = target.pathname.replace(/^\//, '') + target.search;

  const candidates = [
    {url: target.href, emptyUa: true},
    {url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, emptyUa: false},
    {url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, emptyUa: false},
  ];

  let lastRes: globalThis.Response | null = null;
  for (const c of candidates) {
    try {
      const headers: Record<string, string> = {};
      if (c.emptyUa) headers['User-Agent'] = '';
      if (contentType) headers['Content-Type'] = contentType;
      else if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';

      const res = await fetch(c.url, {
        method,
        headers,
        body: method !== 'GET' && method !== 'HEAD' && body ? new Uint8Array(body) : undefined,
        redirect: 'follow',
      });
      if (res.ok) {
        const txt = await res.clone().text();
        if (!/error code:\s*1005/i.test(txt) && !/^<!doctype html/i.test(txt.trim())) {
          return res;
        }
      }
      lastRes = res;
    } catch {
      // try next mirror
    }
  }
  if (lastRes) return lastRes;
  throw new Error('Upstream RobTop request failed');
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'ng-music-proxy',
        configureServer(server) {
          server.middlewares.use('/__proxy', async (req: IncomingMessage, res: ServerResponse) => {
            const method = (req.method || 'GET').toUpperCase();
            if (method === 'OPTIONS') {
              res.writeHead(204, PROXY_CORS);
              res.end();
              return;
            }
            if (!['GET', 'POST', 'HEAD'].includes(method)) {
              res.writeHead(405, PROXY_CORS);
              res.end('Method Not Allowed');
              return;
            }

            try {
              const reqUrl = new URL(req.url || '/', 'http://localhost');
              const rawTarget = reqUrl.searchParams.get('url');
              if (!rawTarget) {
                res.writeHead(400, PROXY_CORS);
                res.end('Missing url parameter');
                return;
              }

              let target = new URL(rawTarget);
              if (!/^https?:$/.test(target.protocol) || !isProxyHostAllowed(target.hostname)) {
                res.writeHead(403, PROXY_CORS);
                res.end('Host not allowed');
                return;
              }

              const ngMatch =
                /^(www\.)?newgrounds\.com$/i.test(target.hostname) &&
                target.pathname.match(/\/audio\/(?:download|listen)\/(\d+)/i);
              if (ngMatch) {
                const songRes = await fetchRobtopWithFallback(
                  new URL('https://www.boomlings.com/database/getGJSongInfo.php'),
                  'POST',
                  'application/x-www-form-urlencoded',
                  Buffer.from(`songID=${encodeURIComponent(ngMatch[1])}&secret=Wmfd2893gb7`),
                );
                const resolved = songRes.ok ? parseSongField10(await songRes.text()) : null;
                if (!resolved) {
                  res.writeHead(404, PROXY_CORS);
                  res.end('Song could not be resolved');
                  return;
                }
                target = new URL(resolved);
                if (!isProxyHostAllowed(target.hostname)) {
                  res.writeHead(403, PROXY_CORS);
                  res.end('Resolved host not allowed');
                  return;
                }
              }

              const body = method !== 'GET' && method !== 'HEAD' ? await readIncomingBody(req) : undefined;
              const host = target.hostname.toLowerCase();
              let upstream: globalThis.Response;

              if (/^(www\.)?(boomlings\.com|robtopgames\.org)$/.test(host)) {
                const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
                upstream = await fetchRobtopWithFallback(target, method, ct, body);
              } else {
                const headers: Record<string, string> = {};
                if (typeof req.headers.range === 'string') headers.Range = req.headers.range;
                if (typeof req.headers.accept === 'string') headers.Accept = req.headers.accept;
                upstream = await fetch(target.href, {
                  method,
                  headers,
                  body: body ? new Uint8Array(body) : undefined,
                  redirect: 'follow',
                });
                if (!upstream.ok && (host === 'audio.ngfiles.com' || host === 'geometrydashfiles.b-cdn.net')) {
                  const key = host === 'audio.ngfiles.com' ? 'n' : 'c';
                  const rel = target.pathname.replace(/^\//, '') + target.search;
                  const backup = await fetch(`https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, {
                    method,
                    headers,
                    redirect: 'follow',
                  });
                  if (backup.ok) upstream = backup;
                }
              }

              const outHeaders: Record<string, string> = {...PROXY_CORS};
              for (const h of [
                'content-type',
                'content-length',
                'content-range',
                'accept-ranges',
                'cache-control',
                'etag',
                'last-modified',
              ]) {
                const v = upstream.headers.get(h);
                if (v) outHeaders[h] = v;
              }
              if (!outHeaders['accept-ranges'] && /\.mp3(\?|$)/i.test(target.href)) {
                outHeaders['accept-ranges'] = 'bytes';
              }
              if (reqUrl.searchParams.get('download') === '1') {
                const fallbackName = target.pathname.split('/').pop() || 'newgrounds-song.mp3';
                const requested = reqUrl.searchParams.get('filename') || '';
                outHeaders['Content-Disposition'] = `attachment; filename="${sanitizeProxyFilename(requested || fallbackName)}"`;
              }

              res.writeHead(upstream.status, outHeaders);
              if (method === 'HEAD' || !upstream.body) {
                res.end();
                return;
              }
              Readable.fromWeb(upstream.body as unknown as import('stream/web').ReadableStream).pipe(res);
            } catch (err) {
              res.writeHead(502, PROXY_CORS);
              res.end(err instanceof Error ? err.message : 'Proxy request failed');
            }
          });
        },
      },
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      // Ensures gdwasm.html is shipped as both dist/index.html and dist/gdwasm.html for Cloudflare Workers.
      {
        name: 'ship-gdwasm-html',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const gdwasmSrc = path.resolve(__dirname, 'gdwasm.html');
          if (fs.existsSync(distDir) && fs.existsSync(gdwasmSrc)) {
            fs.copyFileSync(gdwasmSrc, path.resolve(distDir, 'gdwasm.html'));
            fs.copyFileSync(gdwasmSrc, path.resolve(distDir, 'index.html'));
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
