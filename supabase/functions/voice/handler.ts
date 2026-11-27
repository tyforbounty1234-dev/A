/**
 * HTTP layer of the voice function.
 *
 *   POST /voice             (Authorization: Bearer <user session>)
 *        body: VoiceRequest → VoicePlanResponse (directives + audio tickets)
 *   GET  /voice/audio?t=…   audio stream for one ticket; playable directly by
 *                           a media player (no headers needed), supports Range
 *                           for cached audio.
 *
 * Every audio response carries `X-AI-Generated: true`.
 */
import { VOICE_ERROR_STATUS, type VoiceErrorCode } from '../_shared/lexicore/domain/voice/contract.ts';
import { handleVoiceAudio, handleVoicePlan, type VoiceDeps } from '../_shared/lexicore/domain/voice/voiceCore.ts';

export const MAX_BODY_BYTES = 16 * 1024;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Expose-Headers': 'content-length, content-range, accept-ranges, x-ai-generated, x-voice-cache',
};

export interface VoiceHandlerEnv {
  authenticate(authorization: string): Promise<string | null>;
  /** Null when the voice layer is not configured (no TTS key / voice id / secret). */
  deps: VoiceDeps | null;
  /** Keeps the function alive for background work after the response (EdgeRuntime.waitUntil). */
  waitUntil?: (p: Promise<unknown>) => void;
  log?: (event: string, data: Record<string, unknown>) => void;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
}
const error = (code: VoiceErrorCode, message: string) => json(VOICE_ERROR_STATUS[code], { error: { code, message } });

function audioHeaders(contentType: string, cache: 'hit' | 'miss'): Record<string, string> {
  return {
    ...CORS,
    'Content-Type': contentType,
    'Cache-Control': 'private, max-age=3600',
    'X-AI-Generated': 'true',
    'X-Voice-Cache': cache,
    'Accept-Ranges': cache === 'hit' ? 'bytes' : 'none',
  };
}

/** Serves cached bytes, honouring a single "bytes=a-b" range (needed by iOS players). */
function serveBytes(bytes: Uint8Array<ArrayBuffer>, contentType: string, range: string | null): Response {
  const headers = audioHeaders(contentType, 'hit');
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && (m[1] || m[2])) {
    const size = bytes.length;
    let start = m[1] ? Number(m[1]) : size - Number(m[2]);
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(bytes, { status: 200, headers: { ...headers, 'Content-Length': String(bytes.length) } });
}

export function createVoiceHandler(env: VoiceHandlerEnv): (req: Request) => Promise<Response> {
  const log = env.log ?? ((event, data) => console.log(JSON.stringify({ event, ...data })));
  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const deps = env.deps ? { ...env.deps, log: env.deps.log ?? log } : null;

    if (req.method === 'GET' && url.pathname.endsWith('/audio')) {
      if (!deps) return error('not_configured', 'the voice is not configured on this server');
      const ticket = url.searchParams.get('t') ?? '';
      try {
        const r = await handleVoiceAudio(ticket, deps);
        if ('status' in r) return json(r.status, r.body);
        if (r.kind === 'cached') return serveBytes(r.bytes, r.contentType, req.headers.get('Range'));
        env.waitUntil?.(r.saved);
        return new Response(r.stream, { status: 200, headers: audioHeaders(r.contentType, 'miss') });
      } catch (e) {
        log('voice_error', { message: e instanceof Error ? e.message : String(e) });
        return error('server_error', 'something went wrong; try again later');
      }
    }

    if (req.method !== 'POST') return json(405, { error: { code: 'bad_request', message: 'use POST, or GET /audio' } });

    const authorization = req.headers.get('Authorization') ?? '';
    if (!/^Bearer\s+\S+$/i.test(authorization)) return error('unauthorized', 'sign in to use the voice');
    const declared = Number(req.headers.get('Content-Length') ?? '0');
    if (declared > MAX_BODY_BYTES) return json(413, { error: { code: 'bad_request', message: 'request too large' } });
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(413, { error: { code: 'bad_request', message: 'request too large' } });

    let userId: string | null;
    try {
      userId = await env.authenticate(authorization);
    } catch (e) {
      log('auth_error', { message: e instanceof Error ? e.message : String(e) });
      return error('server_error', 'could not verify the session');
    }
    if (!userId) return error('unauthorized', 'session expired; sign in again');

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return error('bad_request', 'body must be JSON');
    }
    if (!deps) return error('not_configured', 'the voice is not configured on this server');
    try {
      const r = await handleVoicePlan(body, userId, deps);
      return json(r.status, r.body);
    } catch (e) {
      log('voice_error', { message: e instanceof Error ? e.message : String(e) });
      return error('server_error', 'something went wrong; try again later');
    }
  };
}
