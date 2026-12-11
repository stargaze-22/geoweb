interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Content-Disposition',
};

const ALLOWED_EXACT_HOSTS = new Set([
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

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  if (host === 'ngfiles.com' || host.endsWith('.ngfiles.com')) return true;
  return false;
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned) return 'newgrounds-song.mp3';
  return cleaned.toLowerCase().endsWith('.mp3') ? cleaned : `${cleaned}.mp3`;
}

function extractNewgroundsId(target: URL): string | null {
  const host = target.hostname.toLowerCase();
  if (host !== 'newgrounds.com' && host !== 'www.newgrounds.com') return null;
  const match = target.pathname.match(/\/audio\/(?:download|listen)\/(\d+)/i);
  return match ? match[1] : null;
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

async function fetchRobtopEndpoint(
  target: URL,
  method: string,
  contentType: string | null,
  bodyBytes: ArrayBuffer | null,
): Promise<Response> {
  const host = target.hostname.toLowerCase();
  const key = host.includes('boomlings.com') ? 'b' : 'r';
  const rel = target.pathname.replace(/^\//, '') + target.search;

  const candidates: Array<{url: string; useRobtopUa: boolean}> = [
    {url: target.href, useRobtopUa: true},
    {url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, useRobtopUa: false},
    {url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, useRobtopUa: false},
  ];

  let lastResponse: Response | null = null;
  let lastError: unknown = null;

  for (const candidate of candidates) {
    try {
      const headers = new Headers();
      if (candidate.useRobtopUa) {
        headers.set('User-Agent', '');
      }
      if (contentType) {
        headers.set('Content-Type', contentType);
      } else if (method === 'POST') {
        headers.set('Content-Type', 'application/x-www-form-urlencoded');
      }

      const res = await fetch(candidate.url, {
        method,
        headers,
        body: method !== 'GET' && method !== 'HEAD' ? bodyBytes : undefined,
        redirect: 'follow',
      });

      if (res.ok) {
        const text = await res.clone().text();
        if (!/error code:\s*1005/i.test(text) && !/^<!doctype html/i.test(text.trim())) {
          return res;
        }
        lastResponse = res;
        continue;
      }

      lastResponse = res;
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResponse) return lastResponse;
  throw lastError instanceof Error ? lastError : new Error('Upstream request failed');
}

async function resolveNewgroundsAudioUrl(songId: string): Promise<string | null> {
  const songInfoUrl = new URL('https://www.boomlings.com/database/getGJSongInfo.php');
  const body = new TextEncoder().encode(`songID=${encodeURIComponent(songId)}&secret=Wmfd2893gb7`).buffer;
  const res = await fetchRobtopEndpoint(songInfoUrl, 'POST', 'application/x-www-form-urlencoded', body);
  if (!res.ok) return null;
  const text = await res.text();
  return parseSongField10(text);
}

async function handleProxy(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {status: 204, headers: CORS_HEADERS});
  }

  if (!['GET', 'POST', 'HEAD'].includes(request.method)) {
    return new Response('Method Not Allowed', {status: 405, headers: CORS_HEADERS});
  }

  const reqUrl = new URL(request.url);
  const rawTarget = reqUrl.searchParams.get('url');
  if (!rawTarget) {
    return new Response('Missing url parameter', {status: 400, headers: CORS_HEADERS});
  }

  let target: URL;
  try {
    target = new URL(rawTarget);
  } catch {
    return new Response('Invalid url parameter', {status: 400, headers: CORS_HEADERS});
  }

  if (!/^https?:$/.test(target.protocol) || !isAllowedHost(target.hostname)) {
    return new Response('Host not allowed', {status: 403, headers: CORS_HEADERS});
  }

  const downloadMode = reqUrl.searchParams.get('download') === '1';
  const requestedFilename = reqUrl.searchParams.get('filename') || '';

  try {
    const ngSongId = extractNewgroundsId(target);
    if (ngSongId) {
      const resolvedUrl = await resolveNewgroundsAudioUrl(ngSongId);
      if (!resolvedUrl) {
        return new Response('Song could not be resolved from Newgrounds/GD', {
          status: 404,
          headers: CORS_HEADERS,
        });
      }
      target = new URL(resolvedUrl);
      if (!isAllowedHost(target.hostname)) {
        return new Response('Resolved host not allowed', {status: 403, headers: CORS_HEADERS});
      }
    }

    const host = target.hostname.toLowerCase();
    const bodyBytes =
      request.method !== 'GET' && request.method !== 'HEAD' ? await request.arrayBuffer() : null;

    let upstream: Response;
    if (/^(www\.)?(boomlings\.com|robtopgames\.org)$/.test(host)) {
      upstream = await fetchRobtopEndpoint(
        target,
        request.method,
        request.headers.get('Content-Type'),
        bodyBytes,
      );
    } else {
      const headers = new Headers();
      const range = request.headers.get('Range');
      if (range) headers.set('Range', range);
      const accept = request.headers.get('Accept');
      if (accept) headers.set('Accept', accept);

      upstream = await fetch(target.href, {
        method: request.method,
        headers,
        body: bodyBytes,
        redirect: 'follow',
      });

      if (!upstream.ok && (host === 'audio.ngfiles.com' || host === 'geometrydashfiles.b-cdn.net')) {
        const key = host === 'audio.ngfiles.com' ? 'n' : 'c';
        const rel = target.pathname.replace(/^\//, '') + target.search;
        const backup = await fetch(`https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, {
          method: request.method,
          headers,
          redirect: 'follow',
        });
        if (backup.ok) upstream = backup;
      }
    }

    const outHeaders = new Headers(CORS_HEADERS);
    const passHeaders = [
      'content-type',
      'content-length',
      'content-range',
      'accept-ranges',
      'cache-control',
      'etag',
      'last-modified',
    ];
    for (const h of passHeaders) {
      const val = upstream.headers.get(h);
      if (val) outHeaders.set(h, val);
    }

    if (!outHeaders.has('accept-ranges') && /\.mp3(\?|$)/i.test(target.href)) {
      outHeaders.set('accept-ranges', 'bytes');
    }

    if (downloadMode) {
      const fallbackName = target.pathname.split('/').pop() || 'newgrounds-song.mp3';
      const fileName = sanitizeFilename(requestedFilename || fallbackName);
      outHeaders.set('Content-Disposition', `attachment; filename="${fileName}"`);
    }

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Proxy request failed';
    return new Response(message, {status: 502, headers: CORS_HEADERS});
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/__proxy') {
      return handleProxy(request);
    }
    return env.ASSETS.fetch(request);
  },
};
