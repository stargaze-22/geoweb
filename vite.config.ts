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
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Content-Type, Content-Disposition, X-Proxy-Source',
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
  'gdbrowser.com',
  'www.gdbrowser.com',
]);

function isProxyHostAllowed(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    PROXY_EXACT_HOSTS.has(host) ||
    host === 'ngfiles.com' ||
    host.endsWith('.ngfiles.com') ||
    (host.endsWith('.b-cdn.net') && host.includes('geometrydash'))
  );
}

function decodeStealthPayload(encoded: string): string | null {
  try {
    const padLen = (4 - (encoded.length % 4)) % 4;
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
    const raw = Buffer.from(base64, 'base64');
    for (let i = 0; i < raw.length; i++) raw[i] ^= 0x5a;
    const decoded = raw.toString('utf8');
    return /^https?:\/\//i.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

function sanitizeProxyFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned) return 'track.mp3';
  return cleaned.toLowerCase().endsWith('.mp3') ? cleaned : `${cleaned}.mp3`;
}

function extractSongIdFromUrl(target: URL): string | null {
  const host = target.hostname.toLowerCase();
  if (host === 'newgrounds.com' || host === 'www.newgrounds.com') {
    const match = target.pathname.match(/\/audio\/(?:download|listen)\/(\d+)/i);
    if (match) return match[1];
  }
  const mp3Match = target.pathname.match(/(?:^|\/)(\d+)(?:_[^/]*)?\.mp3$/i);
  return mp3Match ? mp3Match[1] : null;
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

function isLikelyHtmlBlock(contentType: string | null): boolean {
  if (!contentType) return false;
  const ct = contentType.toLowerCase();
  return ct.includes('text/html') || ct.includes('application/xhtml+xml');
}

async function fetchRobtopWithFallback(
  target: URL,
  method: string,
  contentType: string | undefined,
  body: Buffer | undefined,
): Promise<{res: globalThis.Response; source: string}> {
  const host = target.hostname.toLowerCase();
  const key = host.includes('boomlings.com') ? 'b' : 'r';
  const rel = target.pathname.replace(/^\//, '') + target.search;

  const candidates = [
    {url: target.href, emptyUa: true, source: 'robtop-direct'},
    {url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, emptyUa: false, source: 'sngdu'},
    {url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, emptyUa: false, source: 'ixl'},
  ];

  let lastRes: globalThis.Response | null = null;
  let lastSource = 'none';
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
        if (!/error code:\s*1005/i.test(txt) && !/^<!doctype html/i.test(txt.trim()) && !/<html/i.test(txt.slice(0, 200))) {
          return {res, source: c.source};
        }
      }
      lastRes = res;
      lastSource = c.source;
    } catch {
      // try next mirror
    }
  }
  if (lastRes) return {res: lastRes, source: lastSource};
  throw new Error('Upstream RobTop request failed');
}

async function resolveSongAudioUrl(songId: string): Promise<string | null> {
  try {
    const {res} = await fetchRobtopWithFallback(
      new URL('https://www.boomlings.com/database/getGJSongInfo.php'),
      'POST',
      'application/x-www-form-urlencoded',
      Buffer.from(`songID=${encodeURIComponent(songId)}&secret=Wmfd2893gb7`),
    );
    if (res.ok) {
      const url = parseSongField10(await res.text());
      if (url) return url;
    }
  } catch {
    // ignore
  }
  try {
    const r = await fetch(`https://gdbrowser.com/api/song/${encodeURIComponent(songId)}`, {redirect: 'follow'});
    if (r.ok) {
      const j = (await r.json()) as {url?: string};
      if (j && typeof j.url === 'string' && /^https?:\/\//i.test(j.url)) return j.url;
    }
  } catch {
    // ignore
  }
  return `https://geometrydashcontent.b-cdn.net/songs/${encodeURIComponent(songId)}.mp3`;
}

async function fetchAudioWithFailsafe(
  target: URL,
  method: string,
  rangeHeader: string | undefined,
  acceptHeader: string | undefined,
  body: Buffer | undefined,
): Promise<{res: globalThis.Response; finalTarget: URL; source: string}> {
  const headers: Record<string, string> = {};
  if (rangeHeader) headers.Range = rangeHeader;
  if (acceptHeader) headers.Accept = acceptHeader;

  const tried = new Set<string>();
  const candidates: Array<{url: string; label: string}> = [];
  const push = (u: string, label: string) => {
    if (!tried.has(u)) {
      tried.add(u);
      candidates.push({url: u, label});
    }
  };

  const addMirrors = (u: URL, prefix: string) => {
    push(u.href, `${prefix}-direct`);
    const h = u.hostname.toLowerCase();
    const rel = u.pathname.replace(/^\//, '') + u.search;
    if (h === 'audio.ngfiles.com' || h === 'geometrydashfiles.b-cdn.net') {
      const key = h === 'audio.ngfiles.com' ? 'n' : 'c';
      push(`https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, `${prefix}-sngdu`);
      push(`https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, `${prefix}-ixl`);
    }
  };

  addMirrors(target, 'primary');
  const songId = extractSongIdFromUrl(target);
  if (songId) {
    push(`https://geometrydashcontent.b-cdn.net/songs/${encodeURIComponent(songId)}.mp3`, 'gdcontent-cdn');
  }

  let lastRes: globalThis.Response | null = null;
  let lastTarget = target;
  let lastSource = 'primary';

  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
        redirect: 'follow',
      });
      if ((res.ok || res.status === 206) && !isLikelyHtmlBlock(res.headers.get('content-type'))) {
        return {res, finalTarget: new URL(c.url), source: c.label};
      }
      if (res.body) await res.body.cancel().catch(() => {});
      lastRes = res;
      lastTarget = new URL(c.url);
      lastSource = c.label;
    } catch {
      // try next
    }
  }

  if (songId) {
    const resolved = await resolveSongAudioUrl(songId);
    if (resolved) {
      try {
        const ru = new URL(resolved);
        if (isProxyHostAllowed(ru.hostname)) {
          const extra: Array<{url: string; label: string}> = [];
          if (!tried.has(ru.href)) extra.push({url: ru.href, label: 'resolved-direct'});
          const h = ru.hostname.toLowerCase();
          if (h === 'audio.ngfiles.com' || h === 'geometrydashfiles.b-cdn.net') {
            const key = h === 'audio.ngfiles.com' ? 'n' : 'c';
            const rel = ru.pathname.replace(/^\//, '') + ru.search;
            extra.push({url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, label: 'resolved-sngdu'});
            extra.push({url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, label: 'resolved-ixl'});
          }
          for (const c of extra) {
            try {
              const res = await fetch(c.url, {method, headers, redirect: 'follow'});
              if ((res.ok || res.status === 206) && !isLikelyHtmlBlock(res.headers.get('content-type'))) {
                return {res, finalTarget: ru, source: c.label};
              }
              if (res.body) await res.body.cancel().catch(() => {});
              lastRes = res;
            } catch {
              // continue
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }

  if (lastRes) return {res: lastRes, finalTarget: lastTarget, source: lastSource};
  throw new Error('All audio proxy mirrors failed');
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function handleNodeProxy(req: IncomingMessage, res: ServerResponse, rawOverride?: string) {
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
    const rawTarget = rawOverride || reqUrl.searchParams.get('url');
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
      const resolved = await resolveSongAudioUrl(ngMatch[1]);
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
    let source = 'direct';
    let finalTarget = target;

    if (/^(www\.)?(boomlings\.com|robtopgames\.org)$/.test(host)) {
      const ct = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
      const out = await fetchRobtopWithFallback(target, method, ct, body);
      upstream = out.res;
      source = out.source;
    } else {
      const out = await fetchAudioWithFailsafe(
        target,
        method,
        typeof req.headers.range === 'string' ? req.headers.range : undefined,
        typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
        body,
      );
      upstream = out.res;
      finalTarget = out.finalTarget;
      source = out.source;
    }

    const maxMb = Number(reqUrl.searchParams.get('maxMb') || '0') || 0;
    if (maxMb > 0) {
      const cl = Number(upstream.headers.get('content-length') || '0');
      if (cl > maxMb * 1024 * 1024) {
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        res.writeHead(413, PROXY_CORS);
        res.end(`Filtered: track exceeds ${maxMb} MB limit`);
        return;
      }
    }

    const outHeaders: Record<string, string> = {...PROXY_CORS, 'x-proxy-source': source};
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
    if (!outHeaders['accept-ranges'] && /\.mp3(\?|$)/i.test(finalTarget.href)) {
      outHeaders['accept-ranges'] = 'bytes';
    }
    if (reqUrl.searchParams.get('download') === '1' || reqUrl.searchParams.get('dl') === '1') {
      const fallbackName = finalTarget.pathname.split('/').pop() || 'track.mp3';
      const requested = reqUrl.searchParams.get('filename') || reqUrl.searchParams.get('fn') || '';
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
}

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'ng-music-proxy',
        configureServer(server) {
          server.middlewares.use('/__proxy', (req: IncomingMessage, res: ServerResponse) => {
            void handleNodeProxy(req, res);
          });
          server.middlewares.use('/assets/chunk/', (req: IncomingMessage, res: ServerResponse) => {
            const rawUrl = (req.url || '').split('?')[0].replace(/^\/+/, '');
            const decoded = decodeStealthPayload(rawUrl);
            if (!decoded) {
              res.writeHead(400, PROXY_CORS);
              res.end('Invalid chunk token');
              return;
            }
            void handleNodeProxy(req, res, decoded);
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
