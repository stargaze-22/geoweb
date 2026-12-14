interface Env {
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers':
    'Content-Length, Content-Range, Content-Type, Content-Disposition, X-Proxy-Source',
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
  'gdbrowser.com',
  'www.gdbrowser.com',
]);

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (ALLOWED_EXACT_HOSTS.has(host)) return true;
  if (host === 'ngfiles.com' || host.endsWith('.ngfiles.com')) return true;
  if (host.endsWith('.b-cdn.net') && host.includes('geometrydash')) return true;
  return false;
}

function decodeStealthPayload(encoded: string): string | null {
  try {
    const padLen = (4 - (encoded.length % 4)) % 4;
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(padLen);
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i) ^ 0x5a;
    }
    const decoded = new TextDecoder().decode(bytes);
    if (/^https?:\/\//i.test(decoded)) return decoded;
    return null;
  } catch {
    return null;
  }
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned) return 'track.mp3';
  return cleaned.toLowerCase().endsWith('.mp3') ? cleaned : `${cleaned}.mp3`;
}

function extractNewgroundsId(target: URL): string | null {
  const host = target.hostname.toLowerCase();
  if (host === 'newgrounds.com' || host === 'www.newgrounds.com') {
    const match = target.pathname.match(/\/audio\/(?:download|listen)\/(\d+)/i);
    if (match) return match[1];
  }
  const mp3Match = target.pathname.match(/(?:^|\/)(\d+)(?:_[^/]*)?\.mp3$/i);
  if (mp3Match) return mp3Match[1];
  return null;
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

async function fetchRobtopEndpoint(
  target: URL,
  method: string,
  contentType: string | null,
  bodyBytes: ArrayBuffer | null,
): Promise<{response: Response; source: string}> {
  const host = target.hostname.toLowerCase();
  const key = host.includes('boomlings.com') ? 'b' : 'r';
  const rel = target.pathname.replace(/^\//, '') + target.search;

  const candidates: Array<{url: string; useRobtopUa: boolean; label: string}> = [
    {url: target.href, useRobtopUa: true, label: 'robtop-direct'},
    {url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, useRobtopUa: false, label: 'sngdu'},
    {url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, useRobtopUa: false, label: 'ixl'},
  ];

  let lastResponse: Response | null = null;
  let lastLabel = 'none';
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
        if (!/error code:\s*1005/i.test(text) && !/^<!doctype html/i.test(text.trim()) && !/<html/i.test(text.slice(0, 200))) {
          return {response: res, source: candidate.label};
        }
        lastResponse = res;
        lastLabel = candidate.label;
        continue;
      }

      lastResponse = res;
      lastLabel = candidate.label;
    } catch (err) {
      lastError = err;
    }
  }

  if (lastResponse) return {response: lastResponse, source: lastLabel};
  throw lastError instanceof Error ? lastError : new Error('Upstream request failed');
}

async function resolveNewgroundsAudioUrl(songId: string): Promise<string | null> {
  const songInfoUrl = new URL('https://www.boomlings.com/database/getGJSongInfo.php');
  const body = new TextEncoder().encode(`songID=${encodeURIComponent(songId)}&secret=Wmfd2893gb7`).buffer;
  try {
    const {response} = await fetchRobtopEndpoint(songInfoUrl, 'POST', 'application/x-www-form-urlencoded', body);
    if (response.ok) {
      const text = await response.text();
      const resolved = parseSongField10(text);
      if (resolved) return resolved;
    }
  } catch {
    // Fall through to gdbrowser mirror
  }

  try {
    const gdbRes = await fetch(`https://gdbrowser.com/api/song/${encodeURIComponent(songId)}`, {
      redirect: 'follow',
    });
    if (gdbRes.ok) {
      const data = (await gdbRes.json()) as {url?: string};
      if (data && typeof data.url === 'string' && /^https?:\/\//i.test(data.url)) {
        return data.url;
      }
    }
  } catch {
    // Fall through
  }

  return `https://geometrydashcontent.b-cdn.net/songs/${encodeURIComponent(songId)}.mp3`;
}

async function fetchAudioFailsafe(
  target: URL,
  method: string,
  rangeHeader: string | null,
  acceptHeader: string | null,
  bodyBytes: ArrayBuffer | null,
): Promise<{response: Response; finalTarget: URL; source: string}> {
  const headers = new Headers();
  if (rangeHeader) headers.set('Range', rangeHeader);
  if (acceptHeader) headers.set('Accept', acceptHeader);

  const tried = new Set<string>();
  const candidates: Array<{url: string; label: string}> = [];

  const pushCandidate = (urlStr: string, label: string) => {
    if (!tried.has(urlStr)) {
      tried.add(urlStr);
      candidates.push({url: urlStr, label});
    }
  };

  const addUrlAndMirrors = (u: URL, prefix: string) => {
    pushCandidate(u.href, `${prefix}-direct`);
    const h = u.hostname.toLowerCase();
    const rel = u.pathname.replace(/^\//, '') + u.search;
    if (h === 'audio.ngfiles.com' || h === 'geometrydashfiles.b-cdn.net') {
      const key = h === 'audio.ngfiles.com' ? 'n' : 'c';
      pushCandidate(`https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, `${prefix}-sngdu`);
      pushCandidate(`https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, `${prefix}-ixl`);
    }
  };

  addUrlAndMirrors(target, 'primary');

  const songId = extractNewgroundsId(target);
  if (songId) {
    pushCandidate(
      `https://geometrydashcontent.b-cdn.net/songs/${encodeURIComponent(songId)}.mp3`,
      'gdcontent-cdn',
    );
  }

  let lastRes: Response | null = null;
  let lastTarget = target;
  let lastSource = 'primary';

  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        method,
        headers,
        body: method !== 'GET' && method !== 'HEAD' ? bodyBytes : undefined,
        redirect: 'follow',
      });
      const ct = res.headers.get('content-type');
      if ((res.ok || res.status === 206) && !isLikelyHtmlBlock(ct)) {
        return {response: res, finalTarget: new URL(c.url), source: c.label};
      }
      if (res.body) await res.body.cancel().catch(() => {});
      lastRes = res;
      lastTarget = new URL(c.url);
      lastSource = c.label;
    } catch {
      // try next candidate
    }
  }

  // Last resort: resolve canonical song URL via getGJSongInfo if we know songId
  if (songId) {
    const resolved = await resolveNewgroundsAudioUrl(songId);
    if (resolved) {
      try {
        const resolvedUrl = new URL(resolved);
        if (isAllowedHost(resolvedUrl.hostname)) {
          const fallbackList: Array<{url: string; label: string}> = [];
          if (!tried.has(resolvedUrl.href)) {
            fallbackList.push({url: resolvedUrl.href, label: 'resolved-direct'});
          }
          const h = resolvedUrl.hostname.toLowerCase();
          if (h === 'audio.ngfiles.com' || h === 'geometrydashfiles.b-cdn.net') {
            const key = h === 'audio.ngfiles.com' ? 'n' : 'c';
            const rel = resolvedUrl.pathname.replace(/^\//, '') + resolvedUrl.search;
            fallbackList.push({url: `https://api.sngdu.com/?${key}=${encodeURIComponent(rel)}`, label: 'resolved-sngdu'});
            fallbackList.push({url: `https://api.ixl.college/?${key}=${encodeURIComponent(rel)}`, label: 'resolved-ixl'});
          }
          for (const c of fallbackList) {
            try {
              const res = await fetch(c.url, {method, headers, redirect: 'follow'});
              const ct = res.headers.get('content-type');
              if ((res.ok || res.status === 206) && !isLikelyHtmlBlock(ct)) {
                return {response: res, finalTarget: resolvedUrl, source: c.label};
              }
              if (res.body) await res.body.cancel().catch(() => {});
              lastRes = res;
            } catch {
              // continue
            }
          }
        }
      } catch {
        // invalid resolved URL
      }
    }
  }

  if (lastRes) {
    return {response: lastRes, finalTarget: lastTarget, source: lastSource};
  }
  throw new Error('All audio proxy mirrors failed');
}

async function handleProxy(request: Request, rawTargetOverride?: string): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, {status: 204, headers: CORS_HEADERS});
  }

  if (!['GET', 'POST', 'HEAD'].includes(request.method)) {
    return new Response('Method Not Allowed', {status: 405, headers: CORS_HEADERS});
  }

  const reqUrl = new URL(request.url);
  const rawTarget = rawTargetOverride || reqUrl.searchParams.get('url');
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

  const downloadMode = reqUrl.searchParams.get('download') === '1' || reqUrl.searchParams.get('dl') === '1';
  const requestedFilename = reqUrl.searchParams.get('filename') || reqUrl.searchParams.get('fn') || '';
  const maxMb = Number(reqUrl.searchParams.get('maxMb') || '0') || 0;

  try {
    const ngListenOrDl =
      /^(www\.)?newgrounds\.com$/i.test(target.hostname) &&
      target.pathname.match(/\/audio\/(?:download|listen)\/(\d+)/i);
    if (ngListenOrDl) {
      const resolvedUrl = await resolveNewgroundsAudioUrl(ngListenOrDl[1]);
      if (!resolvedUrl) {
        return new Response('Song could not be resolved', {status: 404, headers: CORS_HEADERS});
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
    let proxySource = 'direct';
    let finalTarget = target;

    if (/^(www\.)?(boomlings\.com|robtopgames\.org)$/.test(host)) {
      const result = await fetchRobtopEndpoint(
        target,
        request.method,
        request.headers.get('Content-Type'),
        bodyBytes,
      );
      upstream = result.response;
      proxySource = result.source;
    } else {
      const result = await fetchAudioFailsafe(
        target,
        request.method,
        request.headers.get('Range'),
        request.headers.get('Accept'),
        bodyBytes,
      );
      upstream = result.response;
      finalTarget = result.finalTarget;
      proxySource = result.source;
    }

    if (maxMb > 0) {
      const cl = Number(upstream.headers.get('content-length') || '0');
      if (cl > maxMb * 1024 * 1024) {
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        return new Response(`Filtered: track exceeds ${maxMb} MB limit`, {
          status: 413,
          headers: CORS_HEADERS,
        });
      }
    }

    const outHeaders = new Headers(CORS_HEADERS);
    outHeaders.set('X-Proxy-Source', proxySource);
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

    if (!outHeaders.has('accept-ranges') && /\.mp3(\?|$)/i.test(finalTarget.href)) {
      outHeaders.set('accept-ranges', 'bytes');
    }

    if (downloadMode) {
      const fallbackName = finalTarget.pathname.split('/').pop() || 'track.mp3';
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
    if (url.pathname.startsWith('/assets/chunk/')) {
      const encoded = url.pathname.slice('/assets/chunk/'.length);
      const decoded = decodeStealthPayload(encoded);
      if (!decoded) {
        return new Response('Invalid chunk token', {status: 400, headers: CORS_HEADERS});
      }
      return handleProxy(request, decoded);
    }
    return env.ASSETS.fetch(request);
  },
};
