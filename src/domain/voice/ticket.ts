/**
 * Signed audio tickets. The plan step (authenticated POST) issues one ticket
 * per sentence; the audio step (GET, playable directly by a media player)
 * accepts only a valid, unexpired ticket. The ticket carries the validated
 * directive, so the audio step never re-trusts client input.
 * Uses Web Crypto (Deno, browsers, Node 20+). Server-side only.
 */
import { validateDirective, type VoiceDirective } from './contract';

export interface TicketPayload {
  /** Audio cache key. */
  k: string;
  /** User the generation is counted against. */
  u: string;
  d: VoiceDirective;
  prev?: string;
  next?: string;
  /** Expiry, seconds since epoch. */
  exp: number;
}

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(new ArrayBuffer(b.length));
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

async function key(secret: string) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signTicket(payload: TicketPayload, secret: string): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await key(secret), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

export async function verifyTicket(ticket: string, secret: string, nowSeconds: number): Promise<TicketPayload | null> {
  if (ticket.length > 4096) return null;
  const [body, sig, extra] = ticket.split('.');
  if (!body || !sig || extra !== undefined) return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await key(secret), fromB64url(sig), enc.encode(body));
  } catch {
    return null;
  }
  if (!ok) return null;
  let p: TicketPayload;
  try {
    p = JSON.parse(new TextDecoder().decode(fromB64url(body)));
  } catch {
    return null;
  }
  if (typeof p.exp !== 'number' || p.exp < nowSeconds) return null;
  if (typeof p.k !== 'string' || !/^[0-9a-f]{64}$/.test(p.k) || typeof p.u !== 'string') return null;
  if (!validateDirective(p.d).ok) return null;
  return p;
}
