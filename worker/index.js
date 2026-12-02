import {
  hashPassword,
  verifyPassword,
  createSession,
  lookupSession,
  deleteSession,
  newUserId,
  sessionCookie,
  clearedCookie,
  readSessionCookie,
  constantTimeEqual,
  getOrCreateAgentUser,
  isValidAgentHandle,
} from './auth.js';
import { validateParts, DEFAULT_LOADOUTS, LENIENT } from './shipDesigns.js';
import { verifyGoogleIdToken } from './google.js';
import { stampSignupSource } from './attribution.js';
import { isAdminSession } from './admins.js';
import { MIGRATIONS } from './_migrations_bundle.js';
import { matchBackfillSweep } from './analytics.js';
import { GIT_SHA, BUILT_AT } from './_version.js';
import { maybeRunDailyDigest } from './digest.js';
import * as mail from './email.js';
import { normalizeLocale, tr, pickLocale, localeFromAcceptLanguage } from './i18n.js';

export { Room } from './room.js';
// The battle replay GIF renderer (worker/recapGif.js): one Durable Object
// that queues closed battles and draws each in Cloudflare Browser Rendering.
export { RecapGif } from './recapGif.js';

// Tracks which migrations have been applied so /api/__init can be re-run
// safely to apply just the new ones. D1 manages this internally when
// wrangler is used; this is the same idea, in worker code, for the
// win32/arm64 case where wrangler can't run locally.
async function ensureMigrationsTable(db) {
  await db
    .prepare('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
    .run();
}

async function handleInit(req, env) {
  await ensureMigrationsTable(env.DB);

  // Backfill: if the users table exists but _migrations is empty, this DB
  // was initialized before tracking was added. Mark every existing migration
  // up to the latest known schema as applied so we don't try to re-run them.
  const trackedCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM _migrations').first();
  if ((trackedCount?.c ?? 0) === 0) {
    try {
      await env.DB.prepare('SELECT 1 FROM users LIMIT 1').first();
      // users exists -> backfill the migrations that must have produced it
      const knownPriorMigrations = [
        '0001_init.sql',
        '0002_rooms.sql',
        '0003_game_state.sql',
        '0004_senate_effects.sql',
        '0005_empire_identity_and_starter_fleet.sql',
      ];
      const now = Date.now();
      for (const name of knownPriorMigrations) {
        await env.DB
          .prepare('INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?)')
          .bind(name, now)
          .run();
      }
    } catch (_) {
      // users doesn't exist yet — fresh DB, nothing to backfill
    }
  }

  const applied = await env.DB.prepare('SELECT name FROM _migrations').all();
  const done = new Set((applied.results ?? []).map(r => r.name));

  const newlyApplied = [];
  // Some errors are recoverable — D1 throws "duplicate column name"
  // when an ADD COLUMN already ran on a prior partial application,
  // "already exists" for CREATE TABLE IF NOT EXISTS edge cases, etc.
  // Treating these as success lets a re-run finish the migration
  // instead of permanently bricking the loop. NOT_FATAL_RE matches
  // those + similar repeatable-statement failures.
  const NOT_FATAL_RE = /duplicate column|already exists|no such column.*to drop/i;
  for (const m of MIGRATIONS) {
    if (done.has(m.name)) continue;
    // CLAIM IT BEFORE RUNNING IT (2026-10-19). Every fresh isolate runs
    // this loop, and after a deploy several start at once: each read
    // _migrations, saw the new one missing, and ran it. Harmless for
    // CREATE/ALTER (the second one fails "already exists"), ruinous for a
    // data migration: 0172 halved live megastructure prices FIVE times
    // (2500 -> 79) before any isolate stamped it. Now only the isolate
    // whose INSERT lands applies it; the others skip it. A fatal error
    // releases the claim so a later isolate retries.
    const claim = await env.DB
      .prepare('INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?)')
      .bind(m.name, Date.now())
      .run();
    if ((claim.meta?.changes ?? 0) === 0) continue;
    const stmts = m.sql
      .split(/;\s*(?:\r?\n|$)/)
      .map(s => s.replace(/^\s*--.*$/gm, '').trim())
      .filter(s => s.length > 0);
    for (const stmt of stmts) {
      try {
        await env.DB.prepare(stmt).run();
      } catch (e) {
        const msg = String(e?.message || e);
        if (NOT_FATAL_RE.test(msg)) {
          // Already-applied artifact — log and continue. The whole
          // migration still gets stamped as applied below so we don't
          // retry it next isolate.
          console.warn(`migration ${m.name} stmt skipped (already applied):`, msg);
          continue;
        }
        await env.DB.prepare('DELETE FROM _migrations WHERE name = ?').bind(m.name).run()
          .catch(() => { /* the next isolate will see it claimed; logged below */ });
        return json({
          ok: false,
          migration: m.name,
          statement: stmt.slice(0, 200),
          error: msg,
          newlyApplied,
        }, { status: 500 });
      }
    }
    newlyApplied.push(m.name);
  }
  return json({ ok: true, newlyApplied, alreadyApplied: [...done] });
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Most players a game can seat. 10 since 2026-10-06; worker/lobby.js and
// the lobby pickers (MultiplayerLobby.tsx, LobbyView.tsx) say the same.
// sim/tenPlayers.mjs proves a full game seeds ten distinct capitals,
// colours, emblems and names.
const MAX_SEATS = 10;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;

/** Player actions waiting for their outcome: _dispatch registers the
 *  action, fetch() logs it once the handler has answered. Keyed by the
 *  Request object, so it cannot leak between requests. */
const PENDING_ACTIONS = new WeakMap();

/** Write the analytics row for one player action, with how it went.
 *  The error code is read from a CLONE of the response, so the body the
 *  player receives is untouched; only JSON error bodies are read. */
function logActionOutcome(env, pending, res) {
  const status = res?.status ?? 500;
  const latencyMs = Date.now() - pending.t0;
  const isJson = (res?.headers?.get('content-type') ?? '').includes('application/json');
  const copy = status >= 400 && isJson ? res.clone() : null;
  return (async () => {
    let errCode = null;
    let errMessage = null;
    if (copy) {
      try {
        const e = (await copy.json())?.error;
        errCode = e?.code ?? null;
        errMessage = e?.message ?? null; // masked before it is stored
      } catch { /* not JSON after all */ }
    }
    await analytics.logEvent(env, { ...pending, status, errCode, errMessage, latencyMs });
  })();
}

function json(data, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(data), { ...init, headers });
}
function err(status, code, message) {
  return json({ error: { code, message } }, { status });
}
async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

function newRoomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 8-char shareable code; alphabet excludes lookalikes (0/O, 1/I) so it's
// readable when typed by hand.
function newInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

// ---------- auth ----------

function validateSignup(body) {
  if (!body || typeof body !== 'object') return 'invalid body';
  const { email, password, display_name } = body;
  if (typeof email !== 'string' || !EMAIL_RE.test(email)) return 'invalid email';
  // Reserved: agent accounts live on agents.orbital.local and are minted
  // only by the keyed /api/agent/session route. Without this a signup
  // could SQUAT the address an agent handle resolves to, and the next
  // agent session for that handle would hand back an account a stranger
  // controls. It needs the agent key to be reachable at all, so this is
  // defence in depth rather than the only lock — but the domain is
  // non-routable and no human has a reason to want it.
  if (/@agents\.orbital\.local$/i.test(email.trim())) return 'invalid email';
  if (typeof password !== 'string' || password.length < 8) return 'password must be at least 8 characters';
  if (password.length > 200) return 'password too long';
  if (display_name != null && (typeof display_name !== 'string' || display_name.length > 40)) return 'invalid display_name';
  return null;
}

async function handleSignup(req, env) {
  const body = await readJson(req);
  const problem = validateSignup(body);
  if (problem) return err(400, 'bad_request', problem);

  const email = body.email.trim().toLowerCase();
  const displayName = (body.display_name?.trim() || email.split('@')[0]).slice(0, 40);
  const passwordHash = await hashPassword(body.password);
  const locale = normalizeLocale(body.locale);
  const id = newUserId();
  const now = Date.now();

  try {
    await env.DB
      .prepare('INSERT INTO users (id, email, display_name, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, email, displayName, passwordHash, now, now)
      .run();
  } catch (e) {
    if (String(e?.message || e).includes('UNIQUE')) return err(409, 'email_taken', 'email already registered');
    throw e;
  }
  await stampSignupSource(env.DB, id, body.attribution);
  if (locale) await env.DB.prepare('UPDATE users SET locale = ? WHERE id = ?').bind(locale, id).run();

  // Seed the standard-issue "Default" templates. Migration 0039 does the
  // same for accounts that already existed; this covers new signups.
  // Best-effort: a template-seeding failure must never block signup.
  try {
    const seeds = [];
    for (const [cls, parts] of Object.entries(DEFAULT_LOADOUTS)) {
      if (!parts || parts.length === 0) continue; // colony has no slots
      seeds.push(
        env.DB.prepare(
          `INSERT INTO user_ship_templates
            (id, user_id, name, ship_class, parts_json, icon_variant, created_at_ms)
           VALUES (?, ?, 'Default', ?, ?, NULL, ?)`,
        ).bind(`tpl_def_${id}_${cls}`, id, cls, JSON.stringify(parts), now),
      );
    }
    if (seeds.length > 0) await env.DB.batch(seeds);
  } catch (e) {
    console.warn('default template seeding failed for new user', id, e);
  }

  const { token, expiresAt } = await createSession(env.DB, id, req.headers.get('user-agent'));
  // Signed up from a Play for Free trial: the trial game moves in.
  await trial.claimShadow(env, req, id);
  // Never throws; a mail outage must not fail a signup.
  await mail.sendWelcome(env, { id, email, display_name: displayName, locale });
  return json(
    { user: { id, email, display_name: displayName, ...(await noteVisit(env, id)) } },
    { status: 201, headers: { 'set-cookie': sessionCookie(token, expiresAt) } },
  );
}

// ============================================================
// Password reset.
//
// FORGOT always answers {ok:true}: whether an address has an account is
// nobody's business but its owner's. The token is 32 random bytes; only
// its SHA-256 is stored. One hour, one use, and using it signs the
// account out everywhere (a reset is what you do when you think someone
// else has your password). At most 3 requests per account per 15 min.
// ============================================================

const RESET_TTL_MS = 60 * 60 * 1000;

async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function handleForgotPassword(req, env) {
  const body = await readJson(req);
  const ok = json({ ok: true });
  const addr = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!EMAIL_RE.test(addr) || /@agents\.orbital\.local$/i.test(addr)) return ok;
  const user = await env.DB
    .prepare('SELECT id, email, display_name, locale FROM users WHERE email = ?')
    .bind(addr).first();
  if (!user) return ok;
  const now = Date.now();
  const recent = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM password_resets WHERE user_id = ? AND created_ms > ?')
    .bind(user.id, now - 15 * 60 * 1000).first();
  if ((recent?.n ?? 0) >= 3) return ok;
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  await env.DB
    .prepare('INSERT INTO password_resets (token_hash, user_id, created_ms, expires_ms) VALUES (?, ?, ?, ?)')
    .bind(tokenHash, user.id, now, now + RESET_TTL_MS).run();
  // No saved language yet: write in the one the page was showing.
  await mail.sendPasswordReset(
    env, { ...user, locale: user.locale ?? normalizeLocale(body.locale) },
    `https://orbital-empire.com/reset-password?token=${token}`, tokenHash,
  );
  return ok;
}

async function handleResetPassword(req, env) {
  const body = await readJson(req);
  const token = typeof body?.token === 'string' ? body.token : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  if (password.length < 8) return err(400, 'bad_request', 'password must be at least 8 characters');
  if (password.length > 200) return err(400, 'bad_request', 'password too long');
  const expired = err(400, 'invalid_token', 'This reset link has expired or was already used. Ask for a new one.');
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return expired;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  // Spend the token in the same statement that checks it, so two tabs
  // racing the same link cannot both set a password.
  const spent = await env.DB
    .prepare('UPDATE password_resets SET used_ms = ? WHERE token_hash = ? AND used_ms IS NULL AND expires_ms > ?')
    .bind(now, tokenHash, now).run();
  if ((spent.meta?.changes ?? 0) !== 1) return expired;
  const row = await env.DB
    .prepare(`SELECT u.id, u.email, u.display_name FROM password_resets p
                JOIN users u ON u.id = p.user_id WHERE p.token_hash = ?`)
    .bind(tokenHash).first();
  if (!row) return expired;
  const passwordHash = await hashPassword(password);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ?, last_login_at = ? WHERE id = ?').bind(passwordHash, now, row.id),
    // Every other outstanding link for this account dies with this one.
    env.DB.prepare('UPDATE password_resets SET used_ms = ? WHERE user_id = ? AND used_ms IS NULL').bind(now, row.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.id),
  ]);
  const { token: sess, expiresAt } = await createSession(env.DB, row.id, req.headers.get('user-agent'));
  return json(
    { user: { id: row.id, email: row.email, display_name: row.display_name } },
    { headers: { 'set-cookie': sessionCookie(sess, expiresAt) } },
  );
}

// ============================================================
// Email preferences and the one-click unsubscribe.
// ============================================================

async function handleUnsubscribe(req, env, url) {
  const t = url.searchParams.get('t') ?? '';
  const parsed = await mail.readUnsubscribeToken(env, t);
  if (parsed) await mail.setEmailPref(env, parsed.userId, parsed.category, false);
  // RFC 8058 one-click: the mail client POSTs and wants a bare 200.
  if (req.method === 'POST') return new Response(parsed ? 'ok' : 'invalid', { status: parsed ? 200 : 400 });
  // Signed out, from an email: the account's saved language if the link is
  // valid, else the browser's.
  let L = localeFromAcceptLanguage(req.headers.get('accept-language'));
  if (parsed) {
    try {
      const u = await env.DB.prepare('SELECT locale FROM users WHERE id = ?').bind(parsed.userId).first();
      L = pickLocale(u?.locale, L);
    } catch { /* the browser's language will do */ }
  }
  L = pickLocale(L);
  const title = tr(L, parsed ? 'page.unsub.titleOk' : 'page.unsub.titleBad');
  const msg = parsed
    ? tr(L, parsed.category === 'herald' ? 'page.unsub.msgHerald' : 'page.unsub.msgGames')
    : tr(L, 'page.unsub.msgBad');
  const page = `<!doctype html><html lang="${L}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${mail.esc(title)} · Orbital</title></head>
<body style="margin:0;background:#05080d;color:#dbe6f0;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<main style="max-width:520px;margin:12vh auto;padding:0 20px">
<div style="color:#ffb84d;letter-spacing:.3em;font-weight:700;font-size:14px;margin-bottom:22px">ORBITAL</div>
<h1 style="font-size:24px;margin:0 0 12px">${mail.esc(title)}</h1>
<p style="line-height:1.6;color:#b8c8d6">${mail.esc(msg)}</p>
<p style="margin-top:26px"><a href="/?settings=email" style="color:#4ecdc4">${mail.esc(tr(L, 'page.unsub.settings'))}</a> · <a href="/" style="color:#4ecdc4">${mail.esc(tr(L, 'page.unsub.back'))}</a></p>
</main></body></html>`;
  return new Response(page, { status: parsed ? 200 : 400, headers: { 'content-type': 'text/html; charset=utf-8' } });
}

async function handleGetEmailPrefs(_req, env, session) {
  const prefs = await mail.getEmailPrefs(env, session.user_id);
  return json({ ...prefs, sending: mail.emailConfigured(env), categories: mail.EMAIL_CATEGORIES });
}

async function handlePatchEmailPrefs(req, env, session) {
  const body = await readJson(req);
  for (const k of Object.keys(mail.EMAIL_CATEGORIES)) {
    if (typeof body?.[k] === 'boolean') await mail.setEmailPref(env, session.user_id, k, body[k]);
  }
  return handleGetEmailPrefs(req, env, session);
}

async function handleLogin(req, env) {
  const body = await readJson(req);
  if (!body || typeof body.email !== 'string' || typeof body.password !== 'string') {
    return err(400, 'bad_request', 'email and password required');
  }
  const email = body.email.trim().toLowerCase();
  const row = await env.DB
    .prepare('SELECT id, email, display_name, password_hash FROM users WHERE email = ?')
    .bind(email)
    .first();

  const stored = row?.password_hash ?? 'pbkdf2$210000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const ok = await verifyPassword(body.password, stored);
  if (!row || !ok) return err(401, 'invalid_credentials', 'invalid email or password');

  await env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(Date.now(), row.id).run();
  const { token, expiresAt } = await createSession(env.DB, row.id, req.headers.get('user-agent'));
  // Signed in from a Play for Free trial: the trial game moves in.
  await trial.claimShadow(env, req, row.id, 'login');
  return json(
    { user: { id: row.id, email: row.email, display_name: row.display_name, ...(await noteVisit(env, row.id)) } },
    { headers: { 'set-cookie': sessionCookie(token, expiresAt) } },
  );
}

// POST /api/agent/session — mint a session for one of Lorne's agents.
//
// Authenticated by a shared secret (env.AGENT_KEY) in the X-Agent-Key
// header, NOT a password. It provisions/returns a labelled agent user
// and hands back a normal session — token in the body (for headless
// Bearer use) and as a Set-Cookie (for a browser context). From that
// point the agent is an ordinary authenticated user.
//
// SECURITY POSTURE:
//   * No AGENT_KEY configured -> 404, not 401. The endpoint doesn't
//     merely reject; it does not appear to exist. Any environment that
//     hasn't had the secret deliberately set has no agent access at all.
//   * The key is compared in constant time (constantTimeEqual) to deny
//     a timing oracle.
//   * Agent accounts are normal player-tier users — NOT admins. Piloting
//     games and running sims is player-level; admin analytics stays gated
//     on the email allow-list, which these accounts are not on.
//   * Rotating the secret revokes all FUTURE minting instantly; deleting
//     the agent sessions revokes existing ones. Both are one command.
async function handleAgentSession(req, env) {
  // Feature is OFF unless the operator set the secret. 404 keeps it
  // indistinguishable from an unmapped route to anyone probing.
  if (!env.AGENT_KEY) return err(404, 'not_found', 'not found');

  const presented = req.headers.get('x-agent-key');
  if (!presented || !(await constantTimeEqual(presented, env.AGENT_KEY))) {
    // A wrong (or absent) key gets the SAME 404 as a missing secret —
    // never confirm "the endpoint exists, your key was just wrong".
    return err(404, 'not_found', 'not found');
  }

  const body = await readJson(req);
  const handle = (body && typeof body.handle === 'string' ? body.handle : '').trim().toLowerCase();
  if (!isValidAgentHandle(handle)) {
    return err(400, 'bad_request', 'handle must be a slug: [a-z0-9][a-z0-9_-]{0,30}');
  }

  const user = await getOrCreateAgentUser(env.DB, handle);
  await env.DB.prepare('UPDATE users SET last_login_at = ? WHERE id = ?')
    .bind(Date.now(), user.id).run();
  const { token, expiresAt } = await createSession(env.DB, user.id, 'agent');
  return json(
    {
      user: { id: user.id, email: user.email, display_name: user.display_name },
      // Returned in the body precisely because an agent has no cookie
      // jar: send it back as `Authorization: Bearer <token>`.
      token,
      expires_at: expiresAt,
    },
    { status: 201, headers: { 'set-cookie': sessionCookie(token, expiresAt) } },
  );
}

async function handleGoogleAuth(req, env) {
  const body = await readJson(req);
  if (!body || typeof body.id_token !== 'string') {
    return err(400, 'bad_request', 'id_token required');
  }

  let payload;
  try {
    payload = await verifyGoogleIdToken(body.id_token, env.GOOGLE_CLIENT_ID);
  } catch (e) {
    const code = e?.code ?? 'verify_failed';
    if (code === 'server_misconfigured') {
      return err(500, code, 'server is missing GOOGLE_CLIENT_ID');
    }
    return err(401, code, 'google id token rejected');
  }

  const googleSub = String(payload.sub);
  const email = String(payload.email).trim().toLowerCase();
  // Prefer the user-supplied display name (signup-style "call sign"),
  // fall back to Google's name, then to the email local-part.
  const displayName = (
    (typeof body.display_name === 'string' && body.display_name.trim()) ||
    (typeof payload.name === 'string' && payload.name.trim()) ||
    email.split('@')[0]
  ).slice(0, 40);

  const now = Date.now();

  // Three cases, in order:
  //   1. We already know this google_sub → log them in.
  //   2. We know this email (from password signup) → attach google_sub.
  //   3. New user → create row with google_sub, no password.
  let userId, userEmail, userDisplayName;

  const bySub = await env.DB
    .prepare('SELECT id, email, display_name FROM users WHERE google_sub = ?')
    .bind(googleSub)
    .first();

  if (bySub) {
    userId = bySub.id;
    userEmail = bySub.email;
    userDisplayName = bySub.display_name;
    await env.DB
      .prepare('UPDATE users SET last_login_at = ? WHERE id = ?')
      .bind(now, userId)
      .run();
  } else {
    const byEmail = await env.DB
      .prepare('SELECT id, email, display_name FROM users WHERE email = ?')
      .bind(email)
      .first();
    if (byEmail) {
      // Link this Google account to the existing email-based user.
      userId = byEmail.id;
      userEmail = byEmail.email;
      userDisplayName = byEmail.display_name;
      await env.DB
        .prepare('UPDATE users SET google_sub = ?, last_login_at = ? WHERE id = ?')
        .bind(googleSub, now, userId)
        .run();
    } else {
      // Brand-new user — provision row. password_hash is '' (empty)
      // rather than NULL: the column stays NOT NULL (see migration
      // 0027 for why we avoid relaxing it), and verifyPassword rejects
      // '' so this account can never be logged into via the password
      // form — Google is its only entry point unless it later sets a
      // password.
      userId = newUserId();
      userEmail = email;
      userDisplayName = displayName;
      try {
        await env.DB
          .prepare(
            'INSERT INTO users (id, email, display_name, password_hash, google_sub, created_at, last_login_at) ' +
            "VALUES (?, ?, ?, '', ?, ?, ?)",
          )
          .bind(userId, userEmail, userDisplayName, googleSub, now, now)
          .run();
        await stampSignupSource(env.DB, userId, body.attribution);
        const gLocale = normalizeLocale(body.locale);
        if (gLocale) await env.DB.prepare('UPDATE users SET locale = ? WHERE id = ?').bind(gLocale, userId).run();
        await mail.sendWelcome(env, { id: userId, email: userEmail, display_name: userDisplayName, locale: gLocale });
      } catch (e) {
        // Race: another request created the same email between the lookup
        // and the insert. Re-fetch and attach.
        if (String(e?.message || e).includes('UNIQUE')) {
          const reFetch = await env.DB
            .prepare('SELECT id, email, display_name FROM users WHERE email = ?')
            .bind(email)
            .first();
          if (!reFetch) throw e;
          userId = reFetch.id;
          userEmail = reFetch.email;
          userDisplayName = reFetch.display_name;
          await env.DB
            .prepare('UPDATE users SET google_sub = ?, last_login_at = ? WHERE id = ?')
            .bind(googleSub, now, userId)
            .run();
        } else {
          throw e;
        }
      }
    }
  }

  const { token, expiresAt } = await createSession(env.DB, userId, req.headers.get('user-agent'));
  // Signed in with Google from a Play for Free trial: the trial moves in.
  await trial.claimShadow(env, req, userId, 'google');
  return json(
    { user: { id: userId, email: userEmail, display_name: userDisplayName, ...(await noteVisit(env, userId)) } },
    { headers: { 'set-cookie': sessionCookie(token, expiresAt) } },
  );
}

async function handleLogout(req, env) {
  const token = readSessionCookie(req);
  await deleteSession(env.DB, token);
  return new Response(null, { status: 204, headers: { 'set-cookie': clearedCookie() } });
}

// ============================================================
// Visits, and the one-time invite to the feedback Discord (migration 0149).
//
// A visit is opening Orbital more than 30 minutes after the account was
// last seen. Counted on every path that hands the client its user (me,
// login, signup, Google), because a password login returns the user
// directly and never calls /me. The invite goes out on the SECOND visit
// and is shown until answered, then never again. Agent accounts (the
// harness behind every marketing shot) are never invited.
// ============================================================

const VISIT_GAP_MS = 30 * 60 * 1000;
// Lives in links.js now (the game-feed panel shows it too); re-exported
// here so nothing that imported it from index.js breaks.
export { FEEDBACK_DISCORD_URL } from './links.js';
import { FEEDBACK_DISCORD_URL } from './links.js';

async function noteVisit(env, userId) {
  try {
    const now = Date.now();
    await env.DB
      .prepare(
        `UPDATE users
            SET visit_count = visit_count + CASE WHEN last_visit_ms IS NULL OR last_visit_ms < ?1 THEN 1 ELSE 0 END,
                last_visit_ms = ?2
          WHERE id = ?3`,
      )
      .bind(now - VISIT_GAP_MS, now, userId)
      .run();
    const row = await env.DB
      .prepare(
        `SELECT u.email, u.locale, u.visit_count, u.discord_prompt_ms, u.commission_ask_ms,
                COALESCE(s.minutes, 0) AS minutes,
                EXISTS (SELECT 1 FROM user_entitlements e WHERE e.user_id = u.id) AS owned
           FROM users u LEFT JOIN analytics_user_seen s ON s.user_id = u.id
          WHERE u.id = ?`,
      )
      .bind(userId).first();
    const agent = /@agents\.orbital\.local$/i.test(row?.email ?? '');
    const invite = !!row
      && row.visit_count >= 2
      && row.discord_prompt_ms == null
      && !agent;
    // The one-time Commission thank-you card (0153): only for someone who
    // has clearly chosen to keep playing (20+ hours), never on the same
    // visit as the Discord invite, never to a holder, and ONCE: the
    // request that hands it out records the showing (0174), so it never
    // comes back, answered or not.
    const commissionAsk = !!row
      && !invite
      && !agent
      && !row.owned
      && row.commission_ask_ms == null
      && row.minutes >= commissionAsk_.COMMISSION_ASK_MINUTES
      && await commissionAsk_.claimCommissionAsk(env, userId, now);
    return {
      invite_discord: invite ? FEEDBACK_DISCORD_URL : null,
      commission_ask: commissionAsk,
      // The language the player chose (null = follow the device). The
      // client applies it, so it follows them from browser to phone app.
      locale: normalizeLocale(row?.locale),
    };
  } catch (e) {
    // Bookkeeping only: a failure here must never block signing in.
    console.error('noteVisit failed', e);
    return { invite_discord: null, commission_ask: false, locale: null };
  }
}

// PUT /api/users/me/locale  { locale: 'en' | 'pt-BR' | null }
// The language for this account's emails, Discord messages and the app.
// null = no preference (follow the device).
async function handleSetLocale(req, env, session) {
  const body = await readJson(req);
  const raw = body?.locale;
  const locale = raw == null ? null : normalizeLocale(raw);
  if (raw != null && !locale) return err(400, 'bad_request', 'unsupported language');
  await env.DB.prepare('UPDATE users SET locale = ? WHERE id = ?').bind(locale, session.user_id).run();
  return json({ ok: true, locale });
}

// POST /api/users/me/commission-ask  { action: 'clicked' | 'dismissed' }
// The answer to the card (already recorded as shown when it was handed out).
async function handleCommissionAskAnswer(req, env, session) {
  const body = await readJson(req);
  await commissionAsk_.answerCommissionAsk(env, session.user_id, body?.action);
  return json({ ok: true });
}

// POST /api/users/me/discord-invite  { action: 'joined' | 'dismissed' }
async function handleDiscordInviteAnswer(req, env, session) {
  const body = await readJson(req);
  const action = body?.action === 'joined' ? 'joined' : 'dismissed';
  await env.DB
    .prepare('UPDATE users SET discord_prompt_ms = ?, discord_prompt_action = ? WHERE id = ? AND discord_prompt_ms IS NULL')
    .bind(Date.now(), action, session.user_id).run();
  return json({ ok: true });
}

async function handleMe(req, env) {
  const session = await currentSession(req, env);
  if (!session) return err(401, 'unauthenticated', 'not signed in');
  const shadow = Number(session.shadow) === 1;
  return json({ user: {
    id: session.user_id, email: shadow ? null : session.email, display_name: session.display_name,
    // An unsaved Play for Free account (trial.js): the client offers the
    // save sheet and keeps it out of the lobby.
    shadow,
    // Admin flag drives ONLY whether the client renders the Analytics
    // tab. Every /api/admin route re-checks the email server-side, so a
    // spoofed flag shows an empty tab, not data.
    is_admin: analytics.isAdminEmail(session.email),
    // Same trust model as is_admin: the client uses this to unlock
    // premium cosmetics in pickers, but every save path re-checks the
    // entitlement server-side — a spoofed flag shows options the server
    // will then refuse to persist.
    is_premium: await store.hasEntitlement(env, session.user_id),
    // Ship looks kept from before C-I joined the Commission (0166), as
    // 'class:letter'. UI only; every save path re-checks the grant.
    look_grants: await store.lookGrants(env, session.user_id).catch(() => []),
    // Earned emblems (0176), granted here the first time they are due.
    emblem_grants: await invites.emblemGrants(env, session.user_id),
    // Account-default colony and station skins (0154); null = the free look.
    ...(await env.DB.prepare('SELECT city_skin, station_skin FROM users WHERE id = ?')
      .bind(session.user_id).first().catch(() => null) ?? {}),
    // Visits (and the visit-2 Discord invite) start when it is saved.
    ...(shadow ? {} : await noteVisit(env, session.user_id)),
  } });
}

/** What an unsaved trial account may not do (POSTs). */
const SHADOW_BLOCKED = [
  /^\/api\/rooms$/,                       // host a game
  /^\/api\/rooms\/quick-join$/,
  /^\/api\/rooms\/join-by-code$/,
  /^\/api\/rooms\/[^/]+\/join$/,
  /^\/api\/solo$/,                        // another solo game
  /^\/api\/maps\/[^/]+\/host$/,
  /^\/api\/checkout\//,                  // buying onto an account that may be lost
];

async function currentSession(req, env) {
  // A session token normally rides in the orbital_session cookie. A
  // headless agent has no cookie jar, so ALSO accept the same token as
  // `Authorization: Bearer <token>`. This is not a second auth path —
  // it's the same opaque token through the same lookupSession, just a
  // different envelope. Browsers never send an Authorization header
  // here, so this is invisible to normal play.
  const cookieToken = readSessionCookie(req);
  if (cookieToken) return lookupSession(env.DB, cookieToken);
  const auth = req.headers.get('authorization');
  if (auth && auth.startsWith('Bearer ')) {
    return lookupSession(env.DB, auth.slice(7).trim());
  }
  return null;
}

// ---------- rooms ----------

function roomStub(env, roomId) {
  const id = env.ROOM.idFromName(roomId);
  return env.ROOM.get(id);
}

async function handleListRooms(_req, env) {
  const rows = await env.DB
    .prepare(
      `SELECT r.id, r.name, r.status, r.max_players, r.created_at, r.host_id, u.display_name AS host_name,
              (r.password_hash IS NOT NULL) AS has_password,
              (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS member_count
       FROM rooms r JOIN users u ON u.id = r.host_id
       WHERE r.status != 'closed'
         -- Solo games (worker/solo.js) are nobody else's to see or join.
         AND NOT EXISTS (SELECT 1 FROM games g WHERE g.id = r.id AND g.solo = 1)
       ORDER BY r.updated_at DESC
       LIMIT 50`,
    )
    .all();
  const rooms = (rows.results ?? []).map(r => ({ ...r, has_password: !!r.has_password }));
  return json({ rooms });
}

// Rooms the current user is a member of, with each room's current game
// status if one has started. Used by the post-auth mode picker to offer a
// "resume" shortcut and (when there's a single in-progress game) to
// auto-redirect users back into their active game.
// ============================================================
// Cross-game ship templates (migration 0038).
//
// game_ship_designs is per-GAME, so every new match started with an
// empty design library. These are per-USER: save a loadout once, load
// it into any game's designer. Server-side rather than localStorage so
// they follow the account across devices.
// ============================================================

const TEMPLATE_CAP = 40;

async function handleListShipTemplates(_req, env, session) {
  const rows = await env.DB
    .prepare(
      `SELECT id, name, ship_class, parts_json, icon_variant, created_at_ms
         FROM user_ship_templates
        WHERE user_id = ?
        ORDER BY ship_class ASC, created_at_ms DESC`,
    )
    .bind(session.user_id)
    .all();
  return json({ templates: rows.results ?? [] });
}

async function handleCreateShipTemplate(req, env, session) {
  const body = await readJson(req);
  if (!body || typeof body !== 'object') return err(400, 'bad_request', 'invalid body');

  const shipClass = body.ship_class;
  // validateParts owns the slot-count + per-class legality rules, so a
  // template can never encode a loadout the designer would reject.
  // An account template is a library across games, so it may hold the
  // Expanded Hardpoints slot; a game's own design save re-checks it
  // against that faction's tech.
  const v = validateParts(shipClass, body.parts ?? [], LENIENT);
  if (!v.ok) return err(400, 'bad_request', v.error);

  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 40) : '';
  if (!name) return err(400, 'bad_request', 'template name required');

  let iconVariant = null;
  if (body.icon_variant != null) {
    // Account-level templates carry icon picks across games, so the
    // entitlement gate applies here exactly as on the in-game paths.
    const badIcon = await store.validateIconVariant(env, session.user_id, body.icon_variant, shipClass);
    if (badIcon) return err(badIcon.code === 'premium_required' ? 403 : 400, badIcon.code, badIcon.message);
    iconVariant = body.icon_variant;
  }

  const count = await env.DB
    .prepare('SELECT COUNT(*) AS c FROM user_ship_templates WHERE user_id = ?')
    .bind(session.user_id)
    .first();
  if ((count?.c ?? 0) >= TEMPLATE_CAP) {
    return err(409, 'template_cap', `template library is full (${TEMPLATE_CAP}) — delete one first`);
  }

  const id = `tpl_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await env.DB
    .prepare(
      `INSERT INTO user_ship_templates
        (id, user_id, name, ship_class, parts_json, icon_variant, created_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, session.user_id, name, shipClass,
      v.parts.length > 0 ? JSON.stringify(v.parts) : null,
      iconVariant, Date.now(),
    )
    .run();

  return json({
    template: {
      id, name, ship_class: shipClass,
      parts_json: v.parts.length > 0 ? JSON.stringify(v.parts) : null,
      icon_variant: iconVariant,
    },
  }, { status: 201 });
}

/**
 * Designs this account built in its OTHER games.
 *
 * The account template library already follows you between games — but
 * saving to it is a separate, opt-in click, and almost nobody makes it:
 * across every live game there are 313 in-game designs against 17
 * player-made templates (the other 157 are the seeded "Default" set).
 * So a player who spent a whole match refining a loadout arrives in the
 * next one with an empty-looking builder.
 *
 * This reads the designs themselves. Nothing is copied and nothing is
 * written: the builder offers them as a source to LOAD, and saving is
 * the ordinary create-design path, which re-checks parts against the
 * tech you actually have in THIS game.
 *
 * Deduped by (class, name, parts) keeping the most recent, because the
 * same loadout rebuilt in four games is one template to a player.
 */
async function handlePastDesigns(req, env, session) {
  const url = new URL(req.url);
  const exclude = url.searchParams.get('exclude') ?? '';
  const rows = (await env.DB
    .prepare(
      `SELECT d.id, d.ship_class, d.name, d.parts_json, d.icon_variant,
              d.created_at_ms, d.game_id, r.name AS game_name
         FROM game_ship_designs d
         JOIN game_factions f ON f.id = d.faction_id
         LEFT JOIN rooms r ON r.id = d.game_id
        WHERE f.user_id = ? AND d.game_id != ?
        ORDER BY d.created_at_ms DESC
        LIMIT 200`,
    )
    .bind(session.user_id, exclude)
    .all()).results ?? [];

  const seen = new Set();
  const out = [];
  for (const d of rows) {
    const key = `${d.ship_class}|${(d.name ?? '').trim().toLowerCase()}|${d.parts_json ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: d.id,
      ship_class: d.ship_class,
      name: d.name,
      parts_json: d.parts_json,
      icon_variant: d.icon_variant,
      created_at_ms: d.created_at_ms,
      game_name: d.game_name ?? null,
    });
    if (out.length >= 60) break;
  }
  return json({ designs: out });
}

async function handleDeleteShipTemplate(_req, env, session, templateId) {
  // Ownership is enforced in the WHERE clause — a forged id belonging to
  // someone else changes zero rows rather than deleting their template.
  const res = await env.DB
    .prepare('DELETE FROM user_ship_templates WHERE id = ? AND user_id = ?')
    .bind(templateId, session.user_id)
    .run();
  if (!res.meta?.changes) return err(404, 'not_found', 'template not found');
  return json({ ok: true });
}

async function handleListMyRooms(_req, env, session) {
  // Defensive self-heal: re-insert missing room_members rows for any
  // active game where the user owns a faction. game_factions is the
  // canonical "this user belongs in this room" record — /state and
  // /joinable-bodies both auth off it, not room_members, so a missing
  // membership row is a UI-only orphan: the client polls /state fine
  // but the lobby's My Games filter (which DOES key off room_members)
  // shows nothing, and the player looks kicked.
  //
  // Player-reported repro: latecomer joined via late-join (writes
  // room_members + game_factions), played for a while, hard-reset, came
  // back — game_factions intact, room_members row gone. Root cause of
  // the deletion is still unknown (host-kick is the only DELETE I can
  // find and it's blocked after game start), but the recovery is
  // unambiguous: if the faction exists, the membership should exist.
  //
  // INSERT OR IGNORE is safe and idempotent; the inner SELECT filters to
  // rooms whose backing game exists and is active or in lobby, so we
  // don't resurrect membership for completed/abandoned matches.
  try {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at)
         SELECT g.id, gf.user_id, ?1
           FROM game_factions gf
           JOIN games g ON g.id = gf.game_id
          WHERE gf.user_id = ?2
            AND g.status IN ('active', 'lobby')`,
      )
      .bind(Date.now(), session.user_id)
      .run();
  } catch (e) {
    // Best-effort: if the self-heal fails, fall through to the existing
    // query. Worst case the player still sees the empty list — same as
    // before this commit, no regression.
    console.warn('handleListMyRooms: self-heal insert failed', e);
  }

  const rows = await env.DB
    .prepare(
      `SELECT r.id, r.name, r.status, r.max_players, r.host_id, u.display_name AS host_name,
              r.invite_code,
              (r.password_hash IS NOT NULL) AS has_password,
              (SELECT COUNT(*) FROM room_members m2 WHERE m2.room_id = r.id) AS member_count,
              g.id AS game_id, g.status AS game_status,
              -- Per-member archive flag (migration 0072). NULL = live in
              -- My Games; a timestamp files it under Past Games. Both
              -- lists come from this one query so the client can split
              -- them without a second round trip.
              rm.archived_at_ms
       FROM room_members rm
       JOIN rooms r ON r.id = rm.room_id
       JOIN users u ON u.id = r.host_id
       LEFT JOIN games g ON g.id = r.id
       WHERE rm.user_id = ?
         AND r.status != 'closed'
       ORDER BY r.updated_at DESC
       LIMIT 50`,
    )
    .bind(session.user_id)
    .all();
  const rooms = (rows.results ?? []).map(r => ({ ...r, has_password: !!r.has_password }));
  // The game Orbital opens on launch (migration 0148), if the player chose
  // one; App.tsx reads it here, at the same moment it checks membership.
  const me = await env.DB.prepare('SELECT autoload_room_id FROM users WHERE id = ?').bind(session.user_id).first();
  return json({ rooms, autoload_room_id: me?.autoload_room_id ?? null });
}

// PUT /api/users/me/autoload  { room_id: string | null }
// Switch Auto-load on for one of your games (turning it off everywhere
// else, since only one game can open on launch), or off with null.
async function handleSetAutoload(req, env, session) {
  const body = await readJson(req);
  const roomId = body?.room_id ?? null;
  if (roomId !== null) {
    if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) return err(400, 'bad_request', 'invalid room id');
    const member = await env.DB
      .prepare('SELECT 1 AS x FROM room_members WHERE room_id = ? AND user_id = ?')
      .bind(roomId, session.user_id).first();
    if (!member) return err(404, 'not_found', 'you are not in that game');
  }
  await env.DB.prepare('UPDATE users SET autoload_room_id = ? WHERE id = ?').bind(roomId, session.user_id).run();
  return json({ ok: true, autoload_room_id: roomId });
}

async function handleCreateRoom(req, env, session) {
  const body = await readJson(req);
  const rawName = typeof body?.name === 'string' ? body.name.trim() : '';
  if (!rawName) return err(400, 'bad_request', 'room name required');
  if (rawName.length > 60) return err(400, 'bad_request', 'name too long');

  const maxPlayers = Number.isInteger(body?.max_players) ? body.max_players : 4;
  if (maxPlayers < 2 || maxPlayers > MAX_SEATS) return err(400, 'bad_request', `max_players must be 2-${MAX_SEATS}`);

  // Optional room password — if set, joiners must provide it.
  let passwordHash = null;
  if (typeof body?.password === 'string' && body.password.length > 0) {
    if (body.password.length < 4) return err(400, 'bad_request', 'password must be at least 4 characters');
    if (body.password.length > 100) return err(400, 'bad_request', 'password too long');
    passwordHash = await hashPassword(body.password);
  }

  const room = await createRoom(env, session, { name: rawName, maxPlayers, passwordHash });
  return json({ room }, { status: 201 });
}

// POST /api/maps/:id/host {name?, max_players?, password?} — open a lobby
// on one of your custom maps (the Map Maker). The Commission's: hosting a
// game on your own map is what it buys; anyone may join one. The room
// takes a SNAPSHOT of the map, so editing it later never changes a game
// already set up, and it seats one player per start world.
async function handleHostMap(req, env, session, mapId) {
  if (!(await customMaps.mapMakerEnabled(env, session))) return err(404, 'not_found', 'not found');
  if (!(await customMaps.canHostMaps(env, session))) {
    return err(402, 'commission_required',
      "Hosting a game on your own map is part of the Commander's Commission. Anyone can join one.");
  }
  const row = await env.DB
    .prepare('SELECT * FROM custom_maps WHERE id = ? AND owner_user_id = ?')
    .bind(mapId, session.user_id).first();
  if (!row) return err(404, 'not_found', 'map not found');
  const cm = await import('../src/game/customMap.js');
  let map;
  try { map = cm.normalizeMap(JSON.parse(row.map_json)); } catch { return err(409, 'bad_map', 'that map could not be read'); }
  const blockers = cm.hostBlockers(map);
  if (blockers.length > 0) {
    return json({ error: { code: 'map_blocked', message: blockers.map(b => b.title).join('; '), blockers } }, { status: 409 });
  }
  const body = (await readJson(req)) ?? {};
  const starts = cm.startWorlds(map).worlds.length;
  const most = Math.min(MAX_SEATS, starts);
  const want = Number.isInteger(body.max_players) ? body.max_players : most;
  const maxPlayers = Math.max(2, Math.min(most, want));
  const rawName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : map.name;
  const name = rawName.slice(0, 60);
  let passwordHash = null;
  if (typeof body.password === 'string' && body.password.length > 0) {
    if (body.password.length < 4) return err(400, 'bad_request', 'password must be at least 4 characters');
    if (body.password.length > 100) return err(400, 'bad_request', 'password too long');
    passwordHash = await hashPassword(body.password);
  }
  // "Played ×N" counts games that START on the map (lobby.startGame), not
  // lobbies opened: host-and-delete in a loop no longer inflates it.
  const room = await createRoom(env, session, {
    name, maxPlayers, passwordHash, customMap: { id: row.id, json: JSON.stringify(map) },
  });
  return json({ room: { ...room, custom_map: { name: map.name, bodies: map.bodies.length } } }, { status: 201 });
}

/** A room row, its host as first member, and its DO. Shared by the Create
 *  Room form and Quick Join. */
async function createRoom(env, session, { name, maxPlayers, passwordHash = null, quickJoin = false, customMap = null }) {
  const id = newRoomId();
  const inviteCode = newInviteCode();
  const now = Date.now();

  await env.DB.batch([
    env.DB
      // A Map Maker room is born with its map in the same row: never an
      // instant as a plain Sol lobby (security review: two writes left a
      // window where Quick Join could seat a stranger, and a failed second
      // write left a Sol game behind a custom map's name).
      .prepare(customMap
        ? 'INSERT INTO rooms (id, name, host_id, status, max_players, created_at, updated_at, invite_code, password_hash, quick_join, custom_map_id, custom_map_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        : 'INSERT INTO rooms (id, name, host_id, status, max_players, created_at, updated_at, invite_code, password_hash, quick_join) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(...[id, name, session.user_id, 'lobby', maxPlayers, now, now, inviteCode, passwordHash, quickJoin ? 1 : 0,
        ...(customMap ? [customMap.id, customMap.json] : [])]),
    env.DB
      .prepare(`INSERT INTO room_members (room_id, user_id, joined_at, join_method) VALUES (?, ?, ?, ?)`)
      .bind(id, session.user_id, now, quickJoin ? 'quick' : 'host'),
  ]);
  // The host's name bank from their last game (worker/namePoolHistory.js).
  await carryNamePools(env, id, session.user_id);

  // Initialise the DO with metadata + host as the first member.
  await roomStub(env, id).fetch('https://room/init', {
    method: 'POST',
    body: JSON.stringify({
      meta: { id, name, hostId: session.user_id, status: 'lobby', maxPlayers, createdAt: now },
      members: { [session.user_id]: { userId: session.user_id, displayName: session.display_name } },
    }),
  });

  return {
    id,
    name,
    host_id: session.user_id,
    status: 'lobby',
    max_players: maxPlayers,
    invite_code: inviteCode,
    has_password: !!passwordHash,
  };
}

// ============================================================
// Quick Join.
//
// One button: seat me in the game closest to starting, or open one.
//
// Candidates are the JOINABLE lobbies (worker/matchmaking.js): public,
// not started, a free seat, touched in the last week, and able to start
// (a Quick Join room, or a host seen in the last 48 hours), minus any the
// caller already sits in. The one with the FEWEST seats left wins, most
// recently active first. A win-back email's button names the lobby the
// email showed (prefer_room); that one is tried first while it is still
// joinable, and the usual order takes over if it is not.
//
// The seat is taken with a conditional INSERT that re-counts inside the
// statement (takeSeat), so two players racing for the last seat cannot
// both get it: the loser falls through to the next candidate.
//
// Nothing found: a new room, the caller hosting, four open seats. Those
// rooms are marked quick_join and START THEMSELVES when the last seat
// fills (see admitMember), because nobody in a room of strangers is
// watching the lobby to press START.
// ============================================================

const QUICK_JOIN_SEATS = 5;                  // the host + four open seats
const QUICK_ROOM_NAMES = [
  'Ceres', 'Vesta', 'Pallas', 'Hygiea', 'Io', 'Europa', 'Ganymede', 'Callisto', 'Titan', 'Rhea',
  'Enceladus', 'Iapetus', 'Miranda', 'Oberon', 'Titania', 'Triton', 'Proteus', 'Charon', 'Eris', 'Phobos',
];

async function handleQuickJoin(req, env, session) {
  const now = Date.now();

  // Arrived from the win-back email's button: count the click once.
  let body = null;
  try { body = await req.json(); } catch { /* the lobby button sends none */ }
  if (body?.via === 'winback') {
    const { recordWinbackClick } = await import('./winback.js');
    await recordWinbackClick(env, session.user_id);
  }

  // Already sitting in a Quick Join room that has not started? Back you
  // go, rather than opening a second one on every click.
  const waiting = await env.DB
    .prepare(
      `SELECT r.id FROM room_members m JOIN rooms r ON r.id = m.room_id
        WHERE m.user_id = ? AND r.status = 'lobby' AND r.quick_join = 1
        ORDER BY r.updated_at DESC LIMIT 1`,
    )
    .bind(session.user_id).first();
  if (waiting) return json({ ok: true, room_id: waiting.id, joined: false, created: false, started: false });

  const { joinableLobbies, takeSeat } = await import('./matchmaking.js');
  const preferred = typeof body?.prefer_room === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(body.prefer_room)
    ? await joinableLobbies(env, now, { excludeUserId: session.user_id, roomId: body.prefer_room, limit: 1 })
    : [];
  const rest = await joinableLobbies(env, now, { excludeUserId: session.user_id });
  const candidates = [...preferred, ...rest.filter(r => !preferred.some(p => p.id === r.id))];

  for (const c of candidates) {
    if (await takeSeat(env, c.id, session.user_id, now)) {
      const started = await admitMember(env, c.id, session);
      return json({ ok: true, room_id: c.id, joined: true, created: false, started });
    }
  }

  const name = `Open game · ${QUICK_ROOM_NAMES[Math.floor(Math.random() * QUICK_ROOM_NAMES.length)]}`;
  const room = await createRoom(env, session, { name, maxPlayers: QUICK_JOIN_SEATS, quickJoin: true });
  return json({ ok: true, room_id: room.id, joined: false, created: true, started: false }, { status: 201 });
}

/**
 * Everything that follows a new room_members row: the name bank, the
 * room's activity stamp, telling the DO, and, for a Quick Join room
 * whose last seat this was, starting the game. Returns whether it
 * started.
 */
async function admitMember(env, roomId, session) {
  await carryNamePools(env, roomId, session.user_id);
  await env.DB.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').bind(Date.now(), roomId).run();

  // Tell the Room DO about the new member immediately so its `members`
  // map matches D1. Without this the DO only learns about a member when
  // they open a WebSocket via /connect, and a joiner who closes the
  // tab before connecting drifts forever (D1 count > DO count).
  // Best-effort: a failure here doesn't roll back the D1 insert because
  // the lobby snapshot path now reads members from D1 directly, so the
  // user still appears in the lobby UI even if this call dropped.
  try {
    const userRow = await env.DB
      .prepare('SELECT display_name FROM users WHERE id = ?')
      .bind(session.user_id)
      .first();
    await roomStub(env, roomId).fetch('https://room/member-add', {
      method: 'POST',
      body: JSON.stringify({
        userId: session.user_id,
        displayName: userRow?.display_name ?? 'player',
      }),
    });
  } catch (e) {
    console.warn('admitMember: DO member-add dispatch failed', e);
  }

  try {
    const r = await env.DB
      .prepare(
        `SELECT r.quick_join, r.max_players, r.status,
                (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS n
           FROM rooms r WHERE r.id = ?`,
      )
      .bind(roomId).first();
    if (r?.quick_join === 1 && r.status === 'lobby' && r.n >= r.max_players) {
      const res = await lobby.startGame(env, roomId);
      return !!res.ok;
    }
    // A host-run lobby that just filled: the host has to press START, so
    // tell them their players are waiting. Once per room; never throws.
    if (r && r.quick_join !== 1 && r.status === 'lobby' && r.n >= r.max_players) {
      await mail.sendLobbyFull(env, roomId);
    }
  } catch (e) {
    console.error('quick-join auto-start failed', e);
  }
  return false;
}

// POST /api/rooms/:roomId/archive  body: { archived: boolean }
//
// Files a game under Past Games, or restores it. PER-MEMBER (migration
// 0072): it only touches the caller's own room_members row, so archiving
// a match you're done with never removes it from anyone else's list.
//
// Deliberately NON-destructive and available on any membership, not just
// finished games — a player who has quietly abandoned a stalled match
// should be able to tidy it away too. Everything analytics reads (the
// game row, chronicle, tally, per-ship stats) is untouched, which is the
// whole difference between this and DELETE /api/rooms/:id.
async function handleArchiveRoom(req, env, session, roomId) {
  const body = await readJson(req);
  const archived = body?.archived !== false;   // default true
  const res = await env.DB
    .prepare(
      `UPDATE room_members SET archived_at_ms = ?
        WHERE room_id = ? AND user_id = ?`,
    )
    .bind(archived ? Date.now() : null, roomId, session.user_id)
    .run();
  // No membership row = not this player's game to file away.
  if ((res.meta?.changes ?? 0) === 0) {
    return err(404, 'not_found', 'you are not a member of that room');
  }
  return json({ ok: true, archived });
}

// DELETE /api/rooms/:roomId — only the host can delete a room. Cascades
// through FKs in D1 so room_members, games (and their dependents:
// game_factions, game_bodies, game_ships, game_settlements, treaties,
// senate_proposals, chronicle_entries, etc.) all go with it.
async function handleDeleteRoom(req, env, session, roomId) {
  if (!ROOM_ID_RE.test(roomId)) return err(400, 'bad_request', 'invalid room id');
  const room = await env.DB.prepare('SELECT id, host_id FROM rooms WHERE id = ?').bind(roomId).first();
  if (!room) return err(404, 'not_found', 'room not found');
  if (room.host_id !== session.user_id) return err(403, 'not_host', 'only the host can delete this room');

  await env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(roomId).run();
  // Best-effort: tell the Room DO to close any open sockets and forget itself.
  try {
    await roomStub(env, roomId).fetch('https://room/destroy', { method: 'POST' });
  } catch { /* DO eviction is fine */ }
  return json({ ok: true });
}

// opts.viaCode: the caller holds the room's invite code. Codes are shown
// only to the room's members and cannot feasibly be guessed (32^8), so a
// code is proof of an invitation and the password is not asked again
// (Oct 19 insight report, Invites idea 2: "one secret"). The browse door
// (POST /api/rooms/:id/join) still asks for it.
async function handleJoinRoom(req, env, session, roomId, opts = {}) {
  const method = opts.viaCode ? 'code' : 'browse';
  if (!ROOM_ID_RE.test(roomId)) return err(400, 'bad_request', 'invalid room id');
  const room = await env.DB
    .prepare('SELECT id, max_players, status, password_hash FROM rooms WHERE id = ?')
    .bind(roomId)
    .first();
  if (!room) return err(404, 'not_found', 'room not found');
  if (room.status === 'closed') return err(409, 'room_closed', 'room is closed');

  const already = await env.DB
    .prepare('SELECT 1 AS x FROM room_members WHERE room_id = ? AND user_id = ?')
    .bind(roomId, session.user_id)
    .first();

  // Returning-player check. game_factions.user_id is the canonical "this
  // user belongs here" record — /state and /joinable-bodies both auth off
  // it. So a row in game_factions with NO row in room_members is the
  // orphaned-membership bug (see handleListMyRooms's self-heal): the
  // player is supposed to be in the room, their membership row just
  // vanished. Recover them: skip the password gate and the capacity gate
  // (they're not consuming a new seat, they're reclaiming one) and let
  // the insert below put the row back. Without this, a latecomer hitting
  // JOIN BY CODE on a full room gets 403 room_full from the cap check,
  // even though the system already considers them a player.
  const returningPlayer = !already && !!(await env.DB
    .prepare('SELECT 1 AS x FROM game_factions WHERE game_id = ? AND user_id = ?')
    .bind(roomId, session.user_id)
    .first());

  // Password gate: only enforce for users brand-new to the room (not
  // already a member AND not a returning player). A returning player
  // already passed this gate when they originally joined.
  if (!already && !returningPlayer && room.password_hash && !opts.viaCode) {
    const body = await readJson(req);
    const supplied = typeof body?.password === 'string' ? body.password : '';
    if (!supplied) return err(401, 'password_required', 'room is password-protected');
    const ok = await verifyPassword(supplied, room.password_hash);
    if (!ok) return err(403, 'bad_password', 'incorrect password');
  }

  if (!already) {
    // Capacity gate: skip for returning players (they're not adding a new
    // seat, just patching one back into the books).
    if (!returningPlayer) {
      // The seat count is checked INSIDE the insert (as takeSeat does), so
      // two joiners racing for the last seat cannot both get it. On a
      // custom map an extra member was fatal: one more player than start
      // worlds and the game could not seed (security review).
      const ins = await env.DB
        .prepare(
          `INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at, join_method)
           SELECT ?1, ?2, ?3, ?4
            WHERE (SELECT COUNT(*) FROM room_members WHERE room_id = ?1)
                < (SELECT max_players FROM rooms WHERE id = ?1)`,
        )
        .bind(roomId, session.user_id, Date.now(), method)
        .run();
      if ((ins.meta?.changes ?? 0) !== 1) return err(403, 'room_full', 'room is full');
    } else {
      await env.DB
        .prepare('INSERT OR IGNORE INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)')
        .bind(roomId, session.user_id, Date.now())
        .run();
    }
    // A Quick Join room can be joined from Browse too, and fills (and
    // starts) the same way whichever door the last player came through.
    await admitMember(env, roomId, session);
  }

  return json({ ok: true, room_id: roomId });
}

// Join by invite code — frontend-facing convenience that resolves the
// 8-char code to a room id and then runs the same join logic.
async function handleJoinByCode(req, env, session) {
  const body = await readJson(req);
  const code = typeof body?.code === 'string' ? body.code.trim().toUpperCase() : '';
  if (!code) return err(400, 'bad_request', 'invite code required');
  if (!/^[A-Z2-9]{8}$/.test(code)) return err(400, 'bad_request', 'invalid invite code format');
  const room = await env.DB.prepare('SELECT id FROM rooms WHERE invite_code = ?').bind(code).first();
  if (!room) return err(404, 'not_found', 'no room with that code');
  // Reuse the same join handler — re-stringify the body so password (if any)
  // is preserved in the inner readJson.
  const inner = new Request(req.url, {
    method: 'POST',
    headers: req.headers,
    body: JSON.stringify({ password: body?.password }),
  });
  return handleJoinRoom(inner, env, session, room.id, { viaCode: true });
}

async function handleRoomSnapshot(_req, env, _session, roomId) {
  if (!ROOM_ID_RE.test(roomId)) return err(400, 'bad_request', 'invalid room id');
  if (await roomIsClosed(env, roomId)) return err(409, 'room_closed', 'room is closed');
  const res = await roomStub(env, roomId).fetch('https://room/snapshot');
  return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
}

/** A closed room (an idle lobby the cull closed, a Studio game) is not entered. */
async function roomIsClosed(env, roomId) {
  const r = await env.DB.prepare('SELECT status FROM rooms WHERE id = ?').bind(roomId).first();
  return r?.status === 'closed';
}

async function handleRoomConnect(req, env, session, roomId) {
  if (!ROOM_ID_RE.test(roomId)) return err(400, 'bad_request', 'invalid room id');
  if (req.headers.get('upgrade') !== 'websocket') return err(426, 'upgrade_required', 'websocket upgrade required');
  if (await roomIsClosed(env, roomId)) return err(409, 'room_closed', 'room is closed');

  const member = await env.DB
    .prepare('SELECT 1 AS x FROM room_members WHERE room_id = ? AND user_id = ?')
    .bind(roomId, session.user_id)
    .first();
  if (!member) return err(403, 'not_member', 'join the room before connecting');

  const url = new URL('https://room/connect');
  url.searchParams.set('uid', session.user_id);
  url.searchParams.set('name', session.display_name || '');
  return roomStub(env, roomId).fetch(url.toString(), { headers: req.headers });
}

// ---------- routing ----------
//
// Feature modules contribute routes. A module exports an object:
//   { routes: [ { method, pattern, auth: 'required'|'public', handle } ] }
// where pattern is a string (exact match) or a RegExp; handle receives
// (req, env, ctx) with ctx = { url, session, params }.
//
// Modules registered below. New social features (factions, lobby controls,
// messaging, senate) should be added as imports here.
import * as accounts from './accounts.js';
import * as lobby   from './lobby.js';
import * as factions from './factions.js';
import * as messages from './messages.js';
import * as senate  from './senate.js';
import * as trades  from './trades.js';
import * as market  from './market.js';
import * as wars    from './wars.js';
import * as tradeSummary from './tradeSummary.js';
import * as push from './push.js';
import * as tradeRoutesV2 from './tradeRoutesV2.js';
import * as state   from './state.js';
import * as actions from './actions.js';
import * as fleets from './fleets.js';
import * as discord from './discord.js';
import * as discordOauth from './discordOauth.js';
import * as configAdmin from './configAdmin.js';
import * as emailAdmin from './emailAdmin.js';
import * as emailLogin from './emailLogin.js';
import * as analytics from './analytics.js';
import * as adminDashboard from './adminDashboard.js';
import * as studio from './studio.js';
import * as store from './store.js';
import * as customMaps from './customMaps.js';
import * as skins from './skins.js';
import * as commissionAsk_ from './commissionAsk.js';
import * as invites from './invites.js';
import * as visits from './visits.js';
import * as economy from './economy.js';
import * as heraldStrip from './heraldStrip.js';
import * as battleCard from './battleCard.js';
import * as recapShare from './recapShare.js';
import * as filmShare from './filmShare.js';
import * as widget from './widget.js';
import * as wear from './wear.js';
import * as wearWorlds from './wearWorlds.js';
import * as planetSprite from './planetSprite.js';
import * as wearFace from './wearFace.js';
import * as wearStandings from './wearStandings.js';
import * as wearAlerts from './wearAlerts.js';
import * as notifyActions from './notifyActions.js';
import * as wearRequests from './wearRequests.js';
import * as wearFlag from './wearFlag.js';
import * as panel from './panel.js';
import * as wearOrders from './wearOrders.js';
import * as battleWidget from './battleWidget.js';
import * as devlog from './devlog.js';
import * as devlogPages from './devlogPages.js';
import * as gameFeed from './gameFeed.js';
import * as ending from './ending.js';
import * as profileAwards from './profileAwards.js';
import * as discoveryOffers from './discoveryOffers.js';
import * as missiles from './missiles.js';
import * as saga from './saga/index.js';
import * as solo from './solo.js';
import * as aiEmpire from './aiEmpire.js';
import * as trial from './trial.js';
import { carryNamePools } from './namePoolHistory.js';

const FEATURE_MODULES = [lobby, factions, messages, senate, trades, market, wars, tradeSummary, push, tradeRoutesV2, state, actions, fleets, discord, discordOauth, adminDashboard, studio, analytics, configAdmin, emailAdmin, emailLogin, store, skins, economy, devlog, widget, notifyActions, wearRequests, panel, gameFeed, customMaps, ending, discoveryOffers, invites, visits, profileAwards, missiles, saga, solo];

function matchPattern(pattern, pathname) {
  if (typeof pattern === 'string') {
    return pattern === pathname ? {} : null;
  }
  const m = pathname.match(pattern);
  if (!m) return null;
  // pct-decode named captures. The route patterns capture raw pathname
  // segments; without decoding, IDs containing `:` (game-namespaced
  // body/ship ids like `Reemucleoytj:s0_io_1`) arrive at handlers as
  // `Reemucleoytj%3As0_io_1` and fail the SHIP_ID_RE / BODY_ID_RE
  // checks (the % char isn't in those character classes). Decoding
  // here means each handler can ignore the encoding question.
  const groups = m.groups ?? { _match: m };
  if (m.groups) {
    const decoded = {};
    for (const [k, v] of Object.entries(m.groups)) {
      try { decoded[k] = typeof v === 'string' ? decodeURIComponent(v) : v; }
      catch { decoded[k] = v; }
    }
    return decoded;
  }
  return groups;
}

// The guard lives in missiles.js now: the watch's and the alert actions'
// orders (wearOrders.callGame) dispatch routes without this file, and
// must refuse salvos the same way.
const refuseMissileOrders = missiles.refuseMissileOrders;

async function dispatchFeatureRoute(req, env, url, session) {
  for (const mod of FEATURE_MODULES) {
    if (!mod || !Array.isArray(mod.routes)) continue;
    for (const r of mod.routes) {
      if (r.method !== req.method) continue;
      const params = matchPattern(r.pattern, url.pathname);
      if (params === null) continue;
      if (r.auth === 'required' && !session) {
        return err(401, 'unauthenticated', 'sign in required');
      }
      // A MISSILE SALVO TAKES NO ORDERS (missiles.js). It is a ship row so
      // it can fly and be seen, which also makes it look orderable to every
      // ship endpoint: a move, a stance, a fleet, a sale, a refit. One
      // guard here instead of one in each of them.
      if (req.method !== 'GET' && params.gameId) {
        const refused = await refuseMissileOrders(req, params);
        if (refused) return refused;
      }
      return r.handle(req, env, { url, session, params });
    }
  }
  return null;
}

// Auto-migration: each fresh Worker isolate runs handleInit() once on its
// first /api/* request and caches the resulting Promise. Solves the trap
// where the deploy pipeline ships new worker code (including new migration
// SQL bundled into _migrations_bundle.js) but D1's schema stays at the
// previous version until someone manually curls /api/__init. Without this,
// every endpoint that touches a freshly-added column 500s until init runs.
//
// handleInit is idempotent (only runs migrations not already in _migrations)
// so calling it eagerly costs ~1 query against _migrations per isolate.
let _initPromise = null;
function ensureMigrated(env) {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    try {
      // handleInit returns a 500 RESPONSE (not a throw) when a
      // migration statement fails — e.g. "duplicate column name"
      // from a partial prior application. The previous wrapper
      // didn't check the response shape, so a failed migration
      // silently latched as "init done" and every subsequent
      // request hit unmigrated columns and 500'd. Now we inspect
      // the response body; if ok=false, treat as failure, clear
      // the latch so the next request retries.
      const res = await handleInit(null, env);
      if (res && typeof res.json === 'function') {
        try {
          // Clone before reading so we don't drain the body on the
          // caller (handleInit isn't called for its return value
          // anywhere else, but defensive).
          const body = await res.clone().json();
          if (body && body.ok === false) {
            _initPromise = null;
            console.error('ensureMigrated: handleInit returned ok=false', body);
          }
        } catch { /* not JSON, treat as success */ }
      }
    } catch (e) {
      _initPromise = null;
      console.error('ensureMigrated failed', e);
    }
  })();
  return _initPromise;
}

export default {
  async fetch(req, env, execCtx) {
    const url = new URL(req.url);

    // Herald territory strip — a shareable public page (and the surface
    // the screenshotter loads). Matched BEFORE the /api gate so the URL
    // stays human-friendly; feature-module routes only run under /api/*.
    {
      // A shared battle recap: its picture, and the app's page wearing this
      // battle's link-preview tags (worker/recapShare.js). /recap/* is in
      // run_worker_first. Any failure serves the plain app page, which
      // renders the recap exactly as before.
      const rcm = url.pathname.match(recapShare.RECAP_CARD_RE);
      if (rcm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await recapShare.handleRecapCard(req, env, rcm[1]);
        } catch (e) {
          console.error('recap card failed', e);
          return new Response('card unavailable', { status: 500 });
        }
      }
      // The whole-match film's link: its card and its page, the same way
      // (worker/filmShare.js; /film/* is in run_worker_first).
      const fcm = url.pathname.match(filmShare.FILM_CARD_RE);
      if (fcm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await filmShare.handleFilmCard(req, env, fcm[1]);
        } catch (e) {
          console.error('film card failed', e);
          return new Response('card unavailable', { status: 500 });
        }
      }
      const fpm = url.pathname.match(filmShare.FILM_PAGE_RE);
      if (fpm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await filmShare.handleFilmPage(req, env, fpm[1]);
        } catch (e) {
          console.error('film page failed', e);
          return env.ASSETS.fetch(req);
        }
      }
      // A devlog post's own page and the sitemap that lists the posts
      // (worker/devlogPages.js; both in run_worker_first). Any failure
      // serves the plain app page / the static sitemap.
      if (req.method === 'GET' && /^\/devlog\/?$/.test(url.pathname)) {
        return Response.redirect(new URL('/changelog', req.url).toString(), 301);
      }
      const dpm = url.pathname.match(devlogPages.DEVLOG_PAGE_RE);
      if (dpm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await devlogPages.handleDevlogPage(req, env, dpm[1]);
        } catch (e) {
          console.error('devlog page failed', e);
          return env.ASSETS.fetch(req);
        }
      }
      if (url.pathname === '/llms.txt' && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await devlogPages.handleLlms(req, env);
        } catch (e) {
          console.error('llms.txt failed', e);
          return env.ASSETS.fetch(req);
        }
      }
      if (url.pathname === '/sitemap.xml' && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await devlogPages.handleSitemap(req, env);
        } catch (e) {
          console.error('sitemap failed', e);
          return env.ASSETS.fetch(req);
        }
      }
      const rpm = url.pathname.match(recapShare.RECAP_PAGE_RE);
      if (rpm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await recapShare.handleRecapPage(req, env, rpm[1]);
        } catch (e) {
          console.error('recap page failed', e);
          return env.ASSETS.fetch(req);
        }
      }

      const bm = url.pathname.match(battleCard.BATTLE_PNG_RE);
      if (bm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await battleCard.handleBattlePng(req, env, {
            params: { gameId: decodeURIComponent(bm[1]), bodyId: decodeURIComponent(bm[2]), tick: bm[3] },
          });
        } catch (e) {
          console.error('battle card failed', e);
          return new Response('card unavailable', { status: 500 });
        }
      }
      // The home-screen widget card. Ahead of the /api gate for the same
      // reason as the strip: it is fetched by native Android code with a
      // token in the path, not by a signed-in browser.
      const wm = url.pathname.match(widget.WIDGET_PNG_RE);
      if (wm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await widget.handleWidgetPng(req, env, { params: { token: wm[1] } });
        } catch (e) {
          console.error('widget png failed', e);
          return new Response('widget unavailable', { status: 500 });
        }
      }
      // The widget's own setup hop. It needs the SESSION, so unlike the
      // image routes it resolves one — this is a page a signed-in
      // browser navigates to, not something the widget fetches.
      const wpm = url.pathname.match(widget.WIDGET_PAIR_RE);
      if (wpm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await widget.handlePairClaim(req, env, { params: { code: wpm[1] } });
        } catch (e) {
          console.error('widget pair claim failed', e);
          return new Response('widget unavailable', { status: 500 });
        }
      }
      if (widget.WIDGET_CONNECT_RE.test(url.pathname) && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          // No session lookup: the page deliberately does not depend on
          // the cookie arriving with the navigation. See the handler.
          return await widget.handleWidgetConnect(req, env);
        } catch (e) {
          console.error('widget connect failed', e);
          return new Response('widget setup unavailable', { status: 500 });
        }
      }
      const wcm = url.pathname.match(widget.WIDGET_CARD_RE);
      if (wcm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await widget.handleWidgetPng(req, env, {
            params: { token: wcm[1] }, statusOnly: true,
          });
        } catch (e) {
          console.error('widget card png failed', e);
          return new Response('widget unavailable', { status: 500 });
        }
      }
      const wbm = url.pathname.match(battleWidget.WIDGET_BATTLE_RE);
      if (wbm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await battleWidget.handleBattlePng(req, env, { params: { token: wbm[1] } });
        } catch (e) {
          console.error('battle widget png failed', e);
          return new Response('widget unavailable', { status: 500 });
        }
      }
      // ---- Wear OS companion -------------------------------------
      //
      // Ahead of the /api gate with the rest of the widget family, and
      // for the same reason: these are fetched by native code holding a
      // token in the path, not by a signed-in browser. They differ from
      // the image routes in one way that matters -- the vote route
      // WRITES -- so the scope check lives inside the module rather than
      // here, where a future route added below could forget it.
      const wsm = url.pathname.match(wear.WEAR_STATE_RE);
      if (wsm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wear.handleWearState(req, env, { params: { token: wsm[1] } });
        } catch (e) {
          console.error('wear state failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      const wwm = url.pathname.match(wearWorlds.WEAR_WORLDS_RE);
      if (wwm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearWorlds.handleWearWorlds(req, env, { params: { token: wwm[1] } });
        } catch (e) {
          console.error('wear worlds failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      // The watch face's map, drawn here from the game's globes.
      const wfcm = url.pathname.match(wearFace.WEAR_FACE_RE);
      if (wfcm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearFace.handleWearFace(req, env, { params: { token: wfcm[1], px: wfcm[2] } });
        } catch (e) {
          console.error('wear face failed', e);
          return new Response('face unavailable', { status: 500 });
        }
      }
      // Orders from the watch ('wear_orders' tokens only; the scope check
      // lives in the module, as with the vote) and what its screens show.
      const wom = url.pathname.match(wearOrders.WEAR_ORDER_RE);
      if (wom && req.method === 'POST') {
        try {
          await ensureMigrated(env);
          return await wearOrders.handleWearOrder(req, env, { params: { token: wom[1] }, ctx: execCtx });
        } catch (e) {
          console.error('wear order failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      const wocm = url.pathname.match(wearOrders.WEAR_COMMAND_RE);
      if (wocm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearOrders.handleWearCommand(req, env, { params: { token: wocm[1] }, ctx: execCtx });
        } catch (e) {
          console.error('wear command failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      // Where a fleet could go, soonest first (the watch's SEND TO list).
      const wdsm = url.pathname.match(wearOrders.WEAR_DESTINATIONS_RE);
      if (wdsm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearOrders.handleWearDestinations(req, env, { params: { token: wdsm[1] } });
        } catch (e) {
          console.error('wear destinations failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      // The ship icon: public and immutable per key, no token, no DB.
      const wim = url.pathname.match(wearWorlds.WEAR_ICON_RE);
      if (wim && req.method === 'GET') {
        try {
          return await wearWorlds.handleWearIcon(req, env, { params: { key: wim[1], px: wim[2] } });
        } catch (e) {
          console.error('wear icon failed', e);
          return new Response('icon unavailable', { status: 500 });
        }
      }
      // The watch asking to be allowed to give orders. Token-authenticated
      // like the rest of /wear: the ask names the watch, the ANSWER is
      // given in the game behind the session cookie.
      const wrom = url.pathname.match(wearRequests.WEAR_REQUEST_ORDERS_RE);
      if (wrom && req.method === 'POST') {
        try {
          await ensureMigrated(env);
          return await wearRequests.handleWearRequestOrders(req, env, { params: { token: wrom[1] } });
        } catch (e) {
          console.error('wear order request failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      // The watch's own alerts: its feed, and the buttons on them.
      const walm = url.pathname.match(wearAlerts.WEAR_ALERTS_RE);
      if (walm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearAlerts.handleWearAlerts(req, env, { params: { token: walm[1] } });
        } catch (e) {
          console.error('wear alerts failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      const wacm = url.pathname.match(notifyActions.WEAR_ACT_RE);
      if (wacm && req.method === 'POST') {
        try {
          await ensureMigrated(env);
          return await notifyActions.handleWearAct(req, env, { params: { token: wacm[1] }, ctx: execCtx });
        } catch (e) {
          console.error('wear act failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      const wstm = url.pathname.match(wearStandings.WEAR_STANDINGS_RE);
      if (wstm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await wearStandings.handleWearStandings(req, env, { params: { token: wstm[1] }, ctx: execCtx });
        } catch (e) {
          console.error('wear standings failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      // The desktop pop-out. Session-free itself: the page asks for its
      // own token behind the cookie once it loads.
      if (panel.PANEL_RE.test(url.pathname) && req.method === 'GET') {
        return panel.handlePanel();
      }
      // An empire's emblem, public and immutable per id.
      const wfm = url.pathname.match(wearFlag.WEAR_FLAG_RE);
      if (wfm && req.method === 'GET') {
        try {
          return await wearFlag.handleWearFlag(req, env, { params: { id: wfm[1], px: wfm[2] } });
        } catch (e) {
          console.error('wear flag failed', e);
          return new Response('flag unavailable', { status: 500 });
        }
      }
      // A world's sprite: the game's own planet art, public and immutable
      // per key (the key names everything the art depends on).
      const wplm = url.pathname.match(/^\/wear\/planet\/([A-Za-z0-9_.%~-]{1,160})\/(\d{2,3})\.png$/);
      if (wplm && req.method === 'GET') {
        try {
          return await planetSprite.handleWearPlanet(req, env, { params: { key: wplm[1], px: wplm[2] } });
        } catch (e) {
          console.error('wear planet failed', e);
          return new Response('sprite unavailable', { status: 500 });
        }
      }
      const wvm = url.pathname.match(wear.WEAR_VOTE_RE);
      if (wvm && req.method === 'POST') {
        try {
          await ensureMigrated(env);
          return await wear.handleWearVote(req, env, { params: { token: wvm[1] } });
        } catch (e) {
          console.error('wear vote failed', e);
          return new Response('watch unavailable', { status: 500 });
        }
      }
      const wmm = url.pathname.match(widget.WIDGET_MAP_RE);
      if (wmm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await widget.handleWidgetMapPng(req, env, { params: { token: wmm[1] } });
        } catch (e) {
          console.error('widget map png failed', e);
          return new Response('widget unavailable', { status: 500 });
        }
      }
      const pm = url.pathname.match(heraldStrip.STRIP_PNG_RE);
      if (pm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await heraldStrip.handleStripPng(req, env, {
            params: { gameId: decodeURIComponent(pm[1]) },
          });
        } catch (e) {
          console.error('herald strip png failed', e);
          return new Response('strip unavailable', { status: 500 });
        }
      }
      const hm = url.pathname.match(heraldStrip.STRIP_RE);
      if (hm && req.method === 'GET') {
        try {
          await ensureMigrated(env);
          return await heraldStrip.handleStripPage(req, env, {
            params: { gameId: decodeURIComponent(hm[1]) },
          });
        } catch (e) {
          console.error('herald strip page failed', e);
          return new Response('strip unavailable', { status: 500 });
        }
      }
    }

    if (url.pathname.startsWith('/api/')) {
      // Skip the auto-init for /api/__init itself (avoid a recursive call)
      // and /api/_version (unauthenticated probe that shouldn't depend on D1).
      if (url.pathname !== '/api/__init' && url.pathname !== '/api/_version') {
        await ensureMigrated(env);
      }
      let res;
      try {
        res = await this._dispatch(req, env, url, execCtx);
      } catch (e) {
        res = json(
          { error: { code: 'worker_exception', message: String(e?.message || e), stack: String(e?.stack || '').slice(0, 1000) } },
          { status: 500 },
        );
      }
      const pending = PENDING_ACTIONS.get(req);
      if (pending) {
        PENDING_ACTIONS.delete(req);
        const ev = logActionOutcome(env, pending, res);
        if (execCtx?.waitUntil) execCtx.waitUntil(ev); else await ev;
      }
      return res;
    }

    return env.ASSETS.fetch(req);
  },

  /**
   * Cron-driven tick advancer. Cloudflare DO `setAlarm` is supposed to
   * wake hibernating DOs but in practice we've seen long-idle games
   * stall overnight when nobody's polling /state. This wakes every
   * minute, scans active games whose next_tick_at has passed, and
   * pokes each one's Room DO via /tick-now. The DO itself decides
   * whether to actually fire (it bails if next_tick_at hasn't passed),
   * so this is safe to run aggressively.
   *
   * Wired up via `triggers.crons` in wrangler.jsonc.
   */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        // Cron handler hits D1 directly, so it suffers the same
        // stale-schema risk as the request path. Apply migrations first.
        await ensureMigrated(env);
        // Match-snapshot backfill: one chunk of one game per minute
        // until the recorded past is fully synthesized. No-op once done.
        // (An earlier landing of this call went into the battle-card PNG
        // handler because the anchor was an indented substring that
        // matched inside a longer line -- a route nobody calls, so the
        // sweep never ran. Anchored on unique cron-only text now.)
        try { await matchBackfillSweep(env); }
        catch (e) { console.error('backfill sweep failed', e); }
        // Fold the newest analytics events into the dashboard rollups
        // (adminDashboard.js). Its own catch: a failed pass just leaves
        // the watermark where it was for the next minute to retry.
        try { await adminDashboard.rollupAnalytics(env); }
        catch (e) { console.error('analytics rollup failed', e); }
        // Slash commands register themselves globally when their list
        // changes (discord.ensureGlobalCommands). One D1 read otherwise.
        try { await discord.ensureGlobalCommands(env); }
        catch (e) { console.error('slash command registration failed', e); }
        const now = Date.now();
        // Active games that are due OR orphaned (NULL next_tick_at but
        // not turn-based — the latter happens when a game's tick state
        // got dropped, e.g. an old game that predates migration 0013).
        const due = await env.DB
          .prepare(
            `SELECT id FROM games
              WHERE status = 'active'
                AND (turn_based_enabled IS NULL OR turn_based_enabled = 0)
                AND COALESCE(paused, 0) = 0
                AND (next_tick_at IS NULL OR next_tick_at <= ?)`,
          )
          .bind(now)
          .all();
        const rows = due.results ?? [];
        // Fan out to each due game's DO. Don't await sequentially —
        // pokes are best-effort; one slow DO shouldn't block the rest.
        // Guarded (not early-return) so an empty due-list — the common
        // case, since games tick ~hourly so most cron minutes have no
        // due games — does NOT skip the digest call below. The old
        // `if (rows.length === 0) return;` returned from this whole
        // async fn, so the daily digest only had a chance to fire in the
        // rare minute a game happened to tick during the digest hour —
        // which is why it almost never auto-published.
        if (rows.length > 0) {
          await Promise.all(rows.map(async (r) => {
            try {
              const stub = env.ROOM.get(env.ROOM.idFromName(r.id));
              await stub.fetch('https://room/tick-now', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ force: false, gameId: r.id }),
              });
            } catch (e) {
              console.error(`cron tick poke failed for ${r.id}`, e);
            }
          }));
        }
      } catch (e) {
        console.error('scheduled tick advancer failed', e);
      }

      // Computer empires in solo games (aiEmpire.js) take this tick's
      // turn, after the pokes so they see the tick that just ran. Its own
      // catch: a bad turn never stops the cron's other work.
      try { await aiEmpire.runSoloTurns(env); }
      catch (e) { console.error('solo turns failed', e); }
      // Trials nobody is playing pause (trial.js); they wake on return.
      try { await trial.sweepIdleTrials(env); }
      catch (e) { console.error('trial idle sweep failed', e); }
      // Solo games nobody is playing pause too: every tick of theirs is billed.
      try { await trial.sweepIdleSolo(env); }
      catch (e) { console.error('solo idle sweep failed', e); }

      // Games and lobbies nobody has touched for 15 days end (worker/cull.js).
      // Hourly, claimed in D1, off on staging, behind a kill switch, and
      // sends no email. Its own catch, and outside the Herald block below:
      // a failure here never reaches the sweeps around it, nor theirs it.
      try {
        const { sweepIdle } = await import('./cull.js');
        await sweepIdle(env);
      } catch (e) { console.error('idle cull failed', e); }

      // Daily Discord digest — self-gating (fires only at
      // DIGEST_HOUR_UTC, max once per game per ~day). Runs after the
      // tick pokes so today's final events make today's paper. A
      // digest failure must never break the tick advancer, hence the
      // separate catch.
      try {
        await maybeRunDailyDigest(env);
        // Personal briefings. Separate from the Herald on purpose: one is
        // a newspaper for the channel, the other is mail for a person,
        // and they want different hours.
        // The Herald by email: one per player per day, all their games.
        // Self-gating on the hour and a per-day marker; never throws.
        try {
          await mail.maybeSendDailyHeraldEmails(env);
        } catch (e) {
          console.error('herald email cron failed', e);
        }
        // Full lobbies nobody has started: mail the host once (and start
        // any Quick Join room that somehow didn't start itself).
        try {
          await mail.sweepFullLobbies(env);
        } catch (e) {
          console.error('full-lobby sweep failed', e);
        }
        // Signed up, never sat down: one email, once an hour at most
        // (worker/winback.js). Self-gating; never throws.
        try {
          const winback = await import('./winback.js');
          await winback.maybeSendWinbackEmails(env);
        } catch (e) {
          console.error('winback cron failed', e);
        }
        try {
          const sitrep = await import('./situationReport.js');
          await sitrep.maybeSendDailySitreps(env);
        } catch (e) {
          console.error('sitrep cron failed', e);
        }
        // Idle nudges run on the CRON, not the tick loop: absence is
        // wall-clock, and a player who stopped playing isn't generating
        // ticks to hang a reminder off.
        try {
          const alerts = await import('./alerts.js');
          await alerts.runIdleNudges(env);
        } catch (e) {
          console.error('idle nudge cron failed', e);
        }
        // Answer anyone who @mentioned the bot since the last minute.
        // Polled rather than event-driven because a Worker cannot hold a
        // Discord gateway socket — see mentions.js. Its own catch: a
        // chat reply failing must never touch the digest or the ticks.
        try {
          const mentions = await import('./mentions.js');
          await mentions.pollMentions(env);
        } catch (e) {
          console.error('mention poll failed', e);
        }
      } catch (e) {
        console.error('daily digest failed', e);
      }
    })());
  },

  async _dispatch(req, env, url, execCtx) {
      // Version probe — unauthenticated. Returns the git SHA + build time
      // the worker bundle was produced from, so a smoke test can answer
      // "is my latest fix actually deployed?" without needing to inspect
      // bundled JS.
      if (req.method === 'GET' && url.pathname === '/api/_version') {
        // `env` lets the client tell staging from production without
        // sniffing the hostname — the banner reads this, and so does
        // any agent that wants to be sure which world it is driving.
        return json({ git_sha: GIT_SHA, built_at: BUILT_AT,
                      env: env.ORBITAL_ENV ?? 'production' });
      }
      // One-shot bootstrap (idempotent; no-op once tables exist).
      //
      // GATED. This runs DDL and, before the gate, answered any
      // anonymous caller with the FULL list of applied migration names —
      // a free map of the schema and its feature history
      // (0074_faction_emblems, 0080_terraforming, 0052_analytics…), plus
      // an unauthenticated way to make the database do work on demand.
      // It cannot inject schema (migrations ship inside the bundle), so
      // this is reconnaissance and load rather than takeover — but
      // neither is something a public launch should hand out.
      //
      // Two ways through, both deliberate:
      //   * X-Agent-Key matching AGENT_KEY — the deploy path uses this,
      //     so applying migrations stays a one-line curl.
      //   * an admin session — so it can be poked from a browser.
      // A FRESH database with no AGENT_KEY set still bootstraps, because
      // otherwise a brand-new deployment could never run its first
      // migration. That window closes the moment the secret is set.
      if (req.method === 'POST' && url.pathname === '/api/__init') {
        const key = req.headers.get('x-agent-key');
        let allowed = !env.AGENT_KEY;   // unconfigured => first-run bootstrap
        if (!allowed && key) allowed = await constantTimeEqual(key, env.AGENT_KEY);
        if (!allowed) {
          const s = await currentSession(req, env);
          allowed = isAdminSession(s);
        }
        if (!allowed) return err(404, 'not_found', 'not found');
        return handleInit(req, env);
      }
      // unauthenticated routes
      if (req.method === 'POST' && url.pathname === '/api/auth/signup') return handleSignup(req, env);
      if (req.method === 'POST' && url.pathname === '/api/auth/login') return handleLogin(req, env);
      if (req.method === 'POST' && url.pathname === '/api/auth/google') return handleGoogleAuth(req, env);
      if (req.method === 'POST' && url.pathname === '/api/auth/forgot') return handleForgotPassword(req, env);
      if (req.method === 'POST' && url.pathname === '/api/auth/reset') return handleResetPassword(req, env);
      // Unsubscribe links carry their own signature, and a mail client's
      // one-click POST has no cookie: above the session gate.
      if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/api/email/unsubscribe') {
        return handleUnsubscribe(req, env, url);
      }
      // Agent access: keyed session-minting for Lorne's automation. Sits
      // with the unauthenticated routes because it carries its own auth
      // (X-Agent-Key), and 404s entirely unless env.AGENT_KEY is set.
      if (req.method === 'POST' && url.pathname === '/api/agent/session') return handleAgentSession(req, env);
      if (req.method === 'POST' && url.pathname === '/api/auth/logout') return handleLogout(req, env);
      if (req.method === 'GET'  && url.pathname === '/api/auth/me') return handleMe(req, env);
      // Public client config: the frontend pulls this at startup to decide
      // whether to render the "Sign in with Google" button. Returns the
      // public Google client_id (safe to expose — it's already in the JWT
      // audience) or null if the server isn't configured for OAuth yet.
      if (req.method === 'GET' && url.pathname === '/api/auth/config') {
        return json({ google_client_id: env.GOOGLE_CLIENT_ID ?? null });
      }

      // Devlog, public read. MUST sit above the blanket session gate:
      // the changelog is a marketing page, and its whole audience is
      // people who are not signed in. The admin write routes go through
      // the normal feature dispatch below and check isAdminSession
      // themselves.
      // A shared battle recap. Public on purpose: the token IS the
      // permission, and the whole point of a share is that whoever you
      // sent it to does not have an account here. MUST sit above the
      // blanket session gate for exactly that reason — the devlog got
      // this carve-out for the same one.
      // The whole-match film behind a share token. Its own namespace, so
      // a battle token and a film token can never be mistaken for each
      // other -- see migrations/0113_match_shares.sql.
      if (req.method === 'GET' && url.pathname.startsWith('/api/film/')) {
        return analytics.handlePublicFilm(req, env, url);
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/recap/')) {
        return analytics.handlePublicRecap(req, env, url);
      }
      // The recap page, opened by the replay GIF renderer, handing back the
      // GIF it recorded. Checked against the job's one-time nonce.
      if (req.method === 'POST' && /^\/api\/recap\/[^/]+\/gif\/?$/.test(url.pathname)) {
        const { handleGifUpload } = await import('./recapGif.js');
        const token = decodeURIComponent(url.pathname.split('/')[3]);
        return handleGifUpload(req, env, token);
      }
      // The replay GIF renderer's operator view: a dry-run render that
      // posts nothing, and the last renders. Agent key only, and the same
      // 404 as an unmapped route for anyone without it.
      {
        const im = /^\/api\/internal\/recap-gif\/(dry-run|post|status)\/?$/.exec(url.pathname);
        if (im) {
          const presented = req.headers.get('x-agent-key');
          if (!env.AGENT_KEY || !presented || !(await constantTimeEqual(presented, env.AGENT_KEY))) {
            return err(404, 'not_found', 'not found');
          }
          const { handleRecapGifInternal } = await import('./recapGif.js');
          return handleRecapGifInternal(req, env, im[1]);
        }
      }
      // The idle-game sweep's operator view (worker/cull.js): what WOULD be
      // ended or closed, and what the sweep last did. Agent key only, and the
      // same 404 as an unmapped route for anyone without it.
      {
        const cm = /^\/api\/internal\/cull\/(dry-run|status)\/?$/.exec(url.pathname);
        if (cm) {
          const presented = req.headers.get('x-agent-key');
          if (req.method !== 'GET' || !env.AGENT_KEY || !presented || !(await constantTimeEqual(presented, env.AGENT_KEY))) {
            return err(404, 'not_found', 'not found');
          }
          const { handleCullInternal } = await import('./cull.js');
          return handleCullInternal(req, env, cm[1]);
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/devlog') {
        return devlog.routes
          .find(r => r.method === 'GET' && r.pattern === '/api/devlog')
          .handle(req, env, { url, session: null, params: {} });
      }

      // Discord interactions webhook — authenticated by an Ed25519 request
      // signature (verified inside handleInteractions), NOT a session cookie.
      // MUST be handled before the blanket session gate below, or Discord's
      // cookieless POST 401s before its signature can be checked.
      if (req.method === 'POST' && url.pathname === '/api/discord/interactions') {
        return discord.handleInteractions(req, env);
      }

      // Stripe webhook — same carve-out, same reason: Stripe's POST is
      // cookieless and authenticates by HMAC signature inside the handler.
      if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') {
        return store.handleStripeWebhook(req, env);
      }

      // The Android app's launch/crash report: sent before any page has
      // loaded, so there is never a session. Same carve-out as the
      // webhooks above; the handler hard-slices every field.
      if (req.method === 'POST' && url.pathname === '/api/app-report') {
        return dispatchFeatureRoute(req, env, url, null);
      }

      // Discord's return from "connect your server" (worker/gameFeed.js).
      // It proves itself with the single-use state minted for the host,
      // so it must not depend on the session cookie surviving Discord's
      // redirect chain.
      if (req.method === 'GET' && url.pathname === '/api/discord/feed/callback') {
        return dispatchFeatureRoute(req, env, url, null);
      }

      // An email's open pixel (worker/emailAdmin.js): fetched by a mail
      // client or its image proxy, never with our cookie. The token is
      // signed; the handler always answers with the picture.
      if (req.method === 'GET' && url.pathname.startsWith('/api/email/o/')) {
        return (await dispatchFeatureRoute(req, env, url, null)) ?? new Response(null, { status: 404 });
      }

      // An email's sign-in button (worker/emailLogin.js): the reader has
      // no session yet; that is the point. The token is the credential.
      if (url.pathname === '/api/email/go' && (req.method === 'GET' || req.method === 'POST')) {
        return dispatchFeatureRoute(req, env, url, null);
      }

      // An invite link opened (worker/invites.js): counted whether or not
      // the visitor is signed in yet, which is the point of counting it.
      if (req.method === 'POST' && url.pathname === '/api/invite/open') {
        return dispatchFeatureRoute(req, env, url, await currentSession(req, env).catch(() => null));
      }

      // A link or ad visit and its way through the sign-in screen
      // (worker/visits.js, 0180): counted before there is any account.
      if (req.method === 'POST' && url.pathname === '/api/visit') {
        return dispatchFeatureRoute(req, env, url, await currentSession(req, env).catch(() => null));
      }

      // Play for Free (worker/trial.js): no account yet, by definition.
      if (req.method === 'POST' && url.pathname === '/api/trial') {
        return trial.handleStart(req, env, await currentSession(req, env).catch(() => null));
      }

      // everything below requires a session
      const session = await currentSession(req, env);
      if (!session) return err(401, 'unauthenticated', 'sign in required');

      // An unsaved trial account plays its trial and nothing else
      // (trial.js): the client answers account_required with the save sheet.
      if (Number(session.shadow) === 1 && req.method !== 'GET'
          && SHADOW_BLOCKED.some(re => re.test(url.pathname))) {
        return err(403, 'account_required', 'save your empire to do this');
      }
      // The trial player closed the page: pause their trial now (trial.js).
      const tl = url.pathname.match(/^\/api\/games\/([^/]+)\/trial-leave$/);
      if (tl && req.method === 'POST') {
        if (Number(session.shadow) !== 1) return json({ paused: false });
        return json(await trial.leaveTrial(env, decodeURIComponent(tl[1]), session));
      }

      // --- analytics telemetry (fire-and-forget semantics) -----------
      // Feature usage: one row per mutating game action. Logged at this
      // choke point so every module's routes are covered without
      // per-handler instrumentation. GETs (polling) are deliberately
      // not logged — they'd swamp the table with /state noise.
      if (req.method !== 'GET' && url.pathname.startsWith('/api/games/')
          && !url.pathname.endsWith('/telemetry')) {
        // State-cache invalidation (0056): bump the game's version BEFORE
        // the handler runs. Awaited deliberately - the client refetches
        // ~100ms after the response, and that refetch must see the new
        // version or it would cache-hit its own pre-action state. A bump
        // for an action the handler then rejects is a harmless miss.
        // /perf reports mutate nothing and are excluded.
        if (!/\/perf(\/session)?$/.test(url.pathname)) {
          const gmv = url.pathname.match(/^\/api\/games\/([^/]+)\//);
          if (gmv) {
            try {
              await env.DB
                .prepare('UPDATE games SET state_version = state_version + 1 WHERE id = ?')
                .bind(decodeURIComponent(gmv[1]))
                .run();
            } catch (e) { console.error('state_version bump failed', e); }
          }
        }
        const kind = analytics.eventKindFromPath(req.method, url.pathname);
        if (kind) {
          const gm = url.pathname.match(/^\/api\/games\/([^/]+)\//);
          // Logged AFTER the handler, by fetch() below, so the row carries
          // the outcome: status, the handler's error code, latency. It was
          // logged here, before the handler, until 2026-10-01 - which made
          // "tried to build and could not afford it" indistinguishable from
          // a build. Still written in waitUntil, after the response is sent.
          PENDING_ACTIONS.set(req, {
            gameId: gm ? decodeURIComponent(gm[1]) : null,
            userId: session.user_id,
            kind,
            t0: Date.now(),
          });
        }
      }
      // Session liveness: the /state poll runs every ~1.5s, so touching
      // last_seen_at on each one would be pure write churn. Throttle to
      // once a minute — good enough for "minutes per session".
      if (req.method === 'GET' && /\/state$/.test(url.pathname)) {
        const now = Date.now();
        if (!session.last_seen_at || now - session.last_seen_at > 60_000) {
          try {
            // Both writes deferred off the poll's critical path - the
            // once-a-minute /state that drew these paid two D1 writes
            // before state assembly even started.
            const gm = url.pathname.match(/^\/api\/games\/([^/]+)\//);
            const touch = (async () => {
              await env.DB
                .prepare('UPDATE sessions SET last_seen_at = ? WHERE token = ?')
                .bind(now, session.token)
                .run();
              // Heartbeat: one event per active minute per player. This is
              // the time-in-game source — (last_seen − created_at) measures
              // COOKIE lifetime (days), not play time, so the dashboard
              // counts these rows instead. ~60 rows/hour of actual play.
              await analytics.logEvent(env, {
                gameId: gm ? decodeURIComponent(gm[1]) : null,
                userId: session.user_id,
                kind: 'heartbeat',
              });
              // A solo or trial player is here: keep their game awake (trial.js).
              if (gm) await trial.touchSolo(env, decodeURIComponent(gm[1]), session.user_id, now);
            })();
            if (execCtx?.waitUntil) execCtx.waitUntil(touch); else await touch;
          } catch (e) { console.error('last_seen touch failed', e); }
        }
      }

      if (req.method === 'GET'  && url.pathname === '/api/rooms') return handleListRooms(req, env);
      if (req.method === 'POST' && url.pathname === '/api/rooms') return handleCreateRoom(req, env, session);
      {
        const hm = req.method === 'POST' && url.pathname.match(/^\/api\/maps\/(map_[A-Za-z0-9]+)\/host$/);
        if (hm) return handleHostMap(req, env, session, hm[1]);
      }
      if (req.method === 'POST' && url.pathname === '/api/rooms/join-by-code') return handleJoinByCode(req, env, session);
      if (req.method === 'GET'  && url.pathname === '/api/users/me/rooms') return handleListMyRooms(req, env, session);
      if (req.method === 'PUT'  && url.pathname === '/api/users/me/autoload') return handleSetAutoload(req, env, session);
      if (req.method === 'PUT'  && url.pathname === '/api/users/me/locale') return handleSetLocale(req, env, session);
      if (req.method === 'POST' && url.pathname === '/api/users/me/discord-invite') return handleDiscordInviteAnswer(req, env, session);
      if (req.method === 'POST' && url.pathname === '/api/users/me/commission-ask') return handleCommissionAskAnswer(req, env, session);
      if (req.method === 'GET'  && url.pathname === '/api/users/me/email-prefs') return handleGetEmailPrefs(req, env, session);
      if (req.method === 'PATCH' && url.pathname === '/api/users/me/email-prefs') return handlePatchEmailPrefs(req, env, session);
      if (req.method === 'POST' && url.pathname === '/api/rooms/quick-join') return handleQuickJoin(req, env, session);

      // ---- account: rename, career profile, friends (migration 0073) ----
      // json/err/readJson are passed in rather than imported because they
      // are module-private helpers here; accounts.js stays free of any
      // dependency back on index.js.
      if (req.method === 'PATCH' && url.pathname === '/api/users/me') {
        return accounts.handleRenameUser(req, env, session, json, err, readJson);
      }
      if (req.method === 'GET' && url.pathname === '/api/users/me/profile') {
        return accounts.handleMyProfile(req, env, session, json);
      }
      if (req.method === 'GET' && url.pathname === '/api/users/search') {
        return accounts.handleSearchUsers(req, env, session, json, err);
      }
      if (url.pathname === '/api/users/me/friends') {
        if (req.method === 'GET')  return accounts.handleListFriends(req, env, session, json);
        if (req.method === 'POST') return accounts.handleAddFriend(req, env, session, json, err, readJson);
      }
      {
        const acc = url.pathname.match(/^\/api\/users\/me\/friends\/([^/]+)\/accept$/);
        if (acc && req.method === 'POST') {
          return accounts.handleAcceptFriend(req, env, session, acc[1], json, err);
        }
        const del = url.pathname.match(/^\/api\/users\/me\/friends\/([^/]+)$/);
        if (del && req.method === 'DELETE') {
          return accounts.handleRemoveFriend(req, env, session, del[1], json);
        }
      }
      if (req.method === 'GET'  && url.pathname === '/api/users/me/ship-templates') return handleListShipTemplates(req, env, session);
      if (req.method === 'GET'  && url.pathname === '/api/users/me/past-designs') return handlePastDesigns(req, env, session);
      if (req.method === 'POST' && url.pathname === '/api/users/me/ship-templates') return handleCreateShipTemplate(req, env, session);
      {
        const tplMatch = url.pathname.match(/^\/api\/users\/me\/ship-templates\/([^/]+)$/);
        if (req.method === 'DELETE' && tplMatch) return handleDeleteShipTemplate(req, env, session, tplMatch[1]);
      }

      const joinMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/join$/);
      if (joinMatch && req.method === 'POST') return handleJoinRoom(req, env, session, joinMatch[1]);

      const archiveMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/archive$/);
      if (archiveMatch && req.method === 'POST') {
        return handleArchiveRoom(req, env, session, archiveMatch[1]);
      }

      const snapMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
      if (snapMatch && req.method === 'GET') return handleRoomSnapshot(req, env, session, snapMatch[1]);
      if (snapMatch && req.method === 'DELETE') return handleDeleteRoom(req, env, session, snapMatch[1]);

      const wsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
      if (wsMatch) return handleRoomConnect(req, env, session, wsMatch[1]);

      // feature modules
      const featureResponse = await dispatchFeatureRoute(req, env, url, session);
      if (featureResponse) return featureResponse;

      return err(404, 'not_found', 'no such endpoint');
  },
};
