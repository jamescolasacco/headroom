// People, named the same way everywhere (DESIGN.md "People"): someone signed in to Headroom is "username (email)"
// with their own glow, a picture drawn from their account (never uploaded, never red); a guest without an account is
// the name they typed, "Name (Guest)", with a plain circle. The account server checks usernames; these are its rules
// again, so a form can say what's wrong before anything is sent.

export const USERNAME_MIN = 3, USERNAME_MAX = 20;

/** One form only: lowercase. */
export const normalizeUsername = s => String(s ?? '').trim().toLowerCase();

/** What's wrong with a username's form, or '' (account-server/server.mjs usernameProblem, word for word). */
export function usernameProblem(name) {
  const n = normalizeUsername(name);
  if (n.length < USERNAME_MIN) return `Use at least ${USERNAME_MIN} characters.`;
  if (n.length > USERNAME_MAX) return `Use at most ${USERNAME_MAX} characters.`;
  if (!/^[a-z]/.test(n)) return 'Start with a letter.';
  if (/[^a-z0-9._]/.test(n)) return 'Use only letters a–z, digits, and _ or . between them.';
  if (/[._]{2}|[._]$/.test(n)) return 'Put _ and . only between letters or digits, one at a time.';
  return '';
}

/** A name a guest types: anything printable but @ and brackets, which would let it pass for "name (email)". */
export const typedNameProblem = name => (/[@()[\]{}<>]/.test(name) ? 'Leave out @ and brackets.' : '');

/** "robin (robin@example.com)", "Alex (Guest)"; an account from a server older than usernames: its email. */
export function personLabel(p) {
  if (!p) return '';
  if (p.label) return p.label;
  if (p.verified === false || (p.guest && !p.email)) return `${p.name} (Guest)`;
  return p.email && p.email !== p.name ? `${p.name} (${p.email})` : p.name || p.email || '';
}

/** This browser's own account, as a person (from its saved sign-in). */
export const accountPerson = a => (a ? { name: a.username || a.email, email: a.username ? a.email : null, avatar: a.avatar || null, verified: true } : null);

// ---------------------------------------------------------------------------------------------------- the glow
// FNV-1a of the account's seed feeds a small PRNG (mulberry32): two hues between 25° and 335° (no reds: red is stop),
// lit from the top like Headroom's screens, with the initial in white.
const fnv = s => {
  let h = 0x811c9dc5;
  for (const ch of new TextEncoder().encode(String(s))) { h ^= ch; h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
};
const rng = seed => () => {
  seed = (seed + 0x6D2B79F5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** The glow's colours for a seed: the top light's hue, the body's hue, where the light sits (percent across). */
export function glowColors(seed) {
  const r = rng(fnv(seed));
  const top = 25 + Math.floor(r() * 310);
  const body = 25 + ((top - 25 + 40 + Math.floor(r() * 60)) % 310);
  const x = 30 + Math.floor(r() * 40);
  return { top, body, x };
}

let glowIds = 0;
const NS = 'http://www.w3.org/2000/svg';
const PERSON = '<circle cx="12" cy="8.5" r="3.6"/><path d="M5.5 19.5a6.5 6.5 0 0 1 13 0"/>';

/**
 * A person's picture, `size` px: their glow and initial when signed in, a plain circle with a person outline for a
 * guest who typed a name. Decorative: the name beside it says who it is.
 */
export function avatar(person, size = 32) {
  const wrap = document.createElement('span');
  wrap.className = 'avatar';
  wrap.setAttribute('aria-hidden', 'true');
  wrap.style.width = wrap.style.height = `${size}px`;
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('viewBox', '0 0 40 40');
  if (person?.avatar && person.verified !== false) {
    const { top, body, x } = glowColors(person.avatar);
    const id = `glow-${++glowIds}`;
    const initial = (person.name || '?').trim().charAt(0).toUpperCase() || '?';
    s.innerHTML = `<defs><radialGradient id="${id}" cx="${x}%" cy="0%" r="120%"><stop offset="0" stop-color="hsl(${top} 90% 82%)"/>`
      + `<stop offset=".45" stop-color="hsl(${body} 70% 52%)"/><stop offset="1" stop-color="hsl(${body} 80% 18%)"/></radialGradient></defs>`
      + `<rect width="40" height="40" fill="url(#${id})"/><text x="20" y="26.5" text-anchor="middle">${initial.replace(/[<&>"]/g, '')}</text>`;
    wrap.classList.add('glow');
  } else {
    s.innerHTML = `<rect width="40" height="40"/><g transform="translate(8 8)">${PERSON}</g>`;
    wrap.classList.add('plain');
  }
  wrap.append(s);
  return wrap;
}

// ---------------------------------------------------------------------------------------------------- who's here
/**
 * Who joined and who left, from the computer's "people" messages (each lists everyone connected now). The first
 * list after connecting is only remembered (they were already here); after that each change is one sentence,
 * "robin (robin@example.com) joined from Chrome on Windows", "Alex (Guest) left". This viewer is never announced.
 */
export class JoinNotices {
  constructor() { this.known = null; }

  /** Connected again (a new session on the computer): the next list is the new baseline. */
  reset() { this.known = null; }

  /** Returns [{ text, person }] for what changed since the last list. */
  update(msg) {
    const people = (Array.isArray(msg?.people) ? msg.people : []).filter(p => p && p.id && p.id !== msg.you);
    const now = new Map(people.map(p => [p.id, p]));
    const before = this.known;
    this.known = now;
    if (!before) return [];
    const out = [];
    for (const [id, p] of now) {
      if (before.has(id)) continue;
      out.push({ text: `${personLabel(p)} joined${p.browser ? ` from ${p.browser}` : ''}`, person: p });
    }
    for (const [id, p] of before) if (!now.has(id)) out.push({ text: `${personLabel(p)} left`, person: p });
    return out;
  }
}
