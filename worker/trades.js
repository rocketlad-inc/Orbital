// Trades module — Civ/Stellaris-style player-to-player diplomacy.
//
// Endpoints (all auth: 'required'):
//   POST   /api/games/:gameId/trades                        — propose a new offer
//   GET    /api/games/:gameId/trades                        — list offers involving caller
//   POST   /api/games/:gameId/trades/:tradeId/accept        — accept (atomic resource + pact transfer)
//   POST   /api/games/:gameId/trades/:tradeId/decline       — decline
//   POST   /api/games/:gameId/trades/:tradeId/counter       — submit counter-offer
//   POST   /api/games/:gameId/trades/:tradeId/cancel        — proposer withdraws
//   GET    /api/games/:gameId/pacts                         — list active treaties for caller
//
// State machine:
//   open     →  accepted | declined | cancelled | countered
//   countered offers spawn a new 'open' row pointing at them via parent_offer_id
//
// Resource payload uses server faction columns: metal, fuel, gold, science.

import { getActiveSliders, getSliderResolver } from './senate.js';
import { tr } from './i18n.js';
import { resWord, pactName } from './alertText.js';
import { cannotAfford } from './tradeAfford.js';
import {
  factionTechLevels, gatingEnabled, hasFeature, lockedError,
} from './researchUnlocks.js';
import { roomStub } from './roomStub.js';

const GAME_ID_RE    = /^[A-Za-z0-9_-]{6,32}$/;
const TRADE_ID_RE   = /^[A-Za-z0-9_-]{6,64}$/;
// Faction IDs are formatted "${gameId}:f${slot}" (see seedGameWorld in
// factions.js), so the regex must permit a colon.
const FACTION_ID_RE = /^[A-Za-z0-9_:-]{1,64}$/;

const NOTE_MAX = 500;
// 'construction_pact' is deliberately NOT a peace treaty and NOT an
// alliance. It grants exactly one thing: the right to pour freight into
// each other's megastructure sites. Two factions can co-fund a gate and
// still shoot at each other over it, which is a more interesting board
// than one where every economic tie drags a ceasefire behind it.
//
// It also means the BENEFITS of a co-funded structure are not this
// treaty's business. A Deep Space Array shares its vision with allies
// (defense_pact / intel_share) and a Weapons Station holds fire on peace
// partners (nap / defense_pact) — both already true, neither granted
// here. So funding a partner's Array buys you nothing unless you also
// hold an alliance with them, and the day either treaty ends, so does
// what you were getting. Lorne's rule — you lose everything — falls out
// of the existing machinery rather than needing a rule of its own.
const PACT_KINDS = new Set(['nap', 'defense_pact', 'intel_share', 'construction_pact']);
const RESOURCE_KEYS = ['metal', 'fuel', 'gold', 'science'];

export function json(data, init = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  return new Response(JSON.stringify(data), { ...init, headers });
}
export function err(status, code, message) {
  return json({ error: { code, message } }, { status });
}
export async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function callerFaction(env, gameId, userId) {
  return env.DB
    .prepare('SELECT id, game_id, user_id, name, color, capital_body_id, metal, fuel, gold, science FROM game_factions WHERE game_id = ? AND user_id = ?')
    .bind(gameId, userId)
    .first();
}

export async function loadGame(env, gameId) {
  return env.DB
    .prepare('SELECT id, current_tick, status, tick_interval_ms FROM games WHERE id = ?')
    .bind(gameId)
    .first();
}

export async function loadFaction(env, gameId, factionId) {
  return env.DB
    // Never the Leviathan (kaiju.js): nobody trades with it.
    .prepare(`SELECT id, game_id, name, color, metal, fuel, gold, science FROM game_factions
               WHERE game_id = ? AND id = ? AND status <> 'monster'`)
    .bind(gameId, factionId)
    .first();
}

// Best-effort live notification through the Room DO.
export async function notifyRoom(env, gameId, payload) {
  try {
    const stub = roomStub(env, gameId);
    await stub.fetch('https://room/notify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // ignore — UI polling fallback covers this
  }
}

// Validate and normalize a payload of {offer, request} resources.
// Returns either { ok: true, offer, request } or { ok: false, error }.
export function normalizeResources(body) {
  const offer = { metal: 0, fuel: 0, gold: 0, science: 0 };
  const request = { metal: 0, fuel: 0, gold: 0, science: 0 };

  const o = body.offer || {};
  const r = body.request || {};
  if (typeof o !== 'object' || typeof r !== 'object') {
    return { ok: false, error: 'offer and request must be objects' };
  }
  // FUEL IS A DEAD RESOURCE. Every faction holds 0 and nothing produces
  // it, so a deal denominated in fuel can never be paid: a standing one
  // would park on its first pickup and starve the agreement to death,
  // and a one-off would sit unfillable forever. The composer already
  // omits it from the pickers; this closes the same door on the API,
  // which is the one an agent or a stale client would walk through.
  // Legacy rows still DISPLAY their fuel — reading history is fine, it
  // is writing new fuel debts that isn't.
  if (Number(o.fuel) > 0 || Number(r.fuel) > 0) {
    return { ok: false, error: 'fuel cannot be traded — nothing produces it' };
  }
  for (const k of RESOURCE_KEYS) {
    const ov = o[k];
    const rv = r[k];
    if (ov != null) {
      if (typeof ov !== 'number' || !Number.isFinite(ov) || ov < 0 || ov > 1e9 || !Number.isInteger(ov)) {
        return { ok: false, error: `offer.${k} must be a non-negative integer` };
      }
      offer[k] = ov;
    }
    if (rv != null) {
      if (typeof rv !== 'number' || !Number.isFinite(rv) || rv < 0 || rv > 1e9 || !Number.isInteger(rv)) {
        return { ok: false, error: `request.${k} must be a non-negative integer` };
      }
      request[k] = rv;
    }
  }
  return { ok: true, offer, request };
}

// Validate pact arrays. Returns { ok, offerPacts, requestPacts } or { ok: false, error }.
function normalizePacts(body) {
  const offerPactsRaw = body.offer_pacts;
  const requestPactsRaw = body.request_pacts;
  const offerPacts = [];
  const requestPacts = [];
  if (offerPactsRaw != null) {
    if (!Array.isArray(offerPactsRaw)) return { ok: false, error: 'offer_pacts must be an array' };
    for (const p of offerPactsRaw) {
      if (typeof p !== 'string' || !PACT_KINDS.has(p)) return { ok: false, error: `unknown pact: ${p}` };
      if (!offerPacts.includes(p)) offerPacts.push(p);
    }
  }
  if (requestPactsRaw != null) {
    if (!Array.isArray(requestPactsRaw)) return { ok: false, error: 'request_pacts must be an array' };
    for (const p of requestPactsRaw) {
      if (typeof p !== 'string' || !PACT_KINDS.has(p)) return { ok: false, error: `unknown pact: ${p}` };
      if (!requestPacts.includes(p)) requestPacts.push(p);
    }
  }
  return { ok: true, offerPacts, requestPacts };
}

export function tradeRowToJson(row) {
  let offerPacts = [];
  let requestPacts = [];
  try { offerPacts = JSON.parse(row.offer_pacts || '[]'); } catch {}
  try { requestPacts = JSON.parse(row.request_pacts || '[]'); } catch {}
  return {
    id: row.id,
    proposer_faction_id: row.proposer_faction_id,
    responder_faction_id: row.responder_faction_id,
    status: row.status,
    offer: {
      metal: row.offer_metal, fuel: row.offer_fuel,
      gold: row.offer_gold, science: row.offer_science,
    },
    request: {
      metal: row.request_metal, fuel: row.request_fuel,
      gold: row.request_gold, science: row.request_science,
    },
    offer_pacts: offerPacts,
    request_pacts: requestPacts,
    // Standing-route flag: the resource numbers above are PER-RUN rates,
    // not a one-shot shipment. Absent/0 on every legacy row.
    recurring: Number(row.recurring ?? 0) === 1,
    parent_offer_id: row.parent_offer_id,
    note: row.note,
    // Why it was declined, when the decliner said (a code: DECLINE_REASONS).
    decline_reason: row.decline_reason ?? null,
    created_at_tick: row.created_at_tick,
    created_at_ms: row.created_at_ms,
    resolved_at_ms: row.resolved_at_ms,
    resolved_by_faction_id: row.resolved_by_faction_id,
    // THE HULL THE PROPOSER PINNED TO THE DEAL. Accepting a standing
    // offer that carries one starts the lane there and then, on that
    // freighter, both directions — the responder commissions nothing.
    // The column existed and was acted on at acceptance, but was never
    // sent to the client, so the panel could not say so and the
    // responder had no way to tell this offer from one that would leave
    // them hunting for a freighter of their own.
    offered_ship_id: row.offered_ship_id ?? null,
    offered_ship_name: row.offered_ship_name ?? null,
    // The market post this offer came from: a deal struck by taking a
    // post, or a private counter sent in answer to one. Null otherwise.
    market_post_id: row.market_post_id ?? null,
  };
}

/** The freighter a proposer pins to a standing deal: theirs, alive, a
 *  freighter, and not already crewing a live route. Shared by private
 *  offers and market posts. Returns { shipId } or { error: Response }. */
export async function validateOfferedShip(env, gameId, ownerFactionId, rawShipId) {
  const shipId = String(rawShipId);
  const ship = await env.DB
    .prepare('SELECT id, owner_faction_id, ship_class, status FROM game_ships WHERE id = ? AND game_id = ?')
    .bind(shipId, gameId).first();
  if (!ship || ship.status !== 'active') {
    return { error: err(404, 'not_found', 'that freighter is not available') };
  }
  if (ship.owner_faction_id !== ownerFactionId) {
    return { error: err(403, 'not_owner', 'that is not your freighter') };
  }
  if (ship.ship_class !== 'freighter') {
    return { error: err(409, 'wrong_class', 'only a freighter can fly a trade lane') };
  }
  // One job per hull. Checked here so the offer can't be sent naming a
  // ship that will be unavailable by the time it is accepted — better
  // to refuse now than to strand the deal at the handshake.
  const busy = await env.DB
    .prepare(
      `SELECT r.name FROM game_trade_route_ships c
         JOIN game_trade_routes r ON r.id = c.route_id
        WHERE c.ship_id = ? AND r.cancelled_at_tick IS NULL LIMIT 1`,
    )
    .bind(shipId).first();
  if (busy) {
    return { error: err(409, 'ship_busy',
      `that freighter is already working${busy.name ? ` "${busy.name}"` : ' another route'}`) };
  }
  return { shipId };
}

// ---------- POST /api/games/:gameId/trades ----------

async function handlePropose(req, env, { session, params }) {
  const gameId = params.gameId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');

  const game = await loadGame(env, gameId);
  if (!game) return err(404, 'not_found', 'game not found');

  const proposer = await callerFaction(env, gameId, session.user_id);
  if (!proposer) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const body = await readJson(req);
  if (!body || typeof body !== 'object') return err(400, 'bad_request', 'invalid body');

  const responderId = body.responder_faction_id;
  if (typeof responderId !== 'string' || !FACTION_ID_RE.test(responderId)) {
    return err(400, 'bad_request', 'invalid responder_faction_id');
  }
  if (responderId === proposer.id) {
    return err(400, 'bad_request', 'cannot trade with yourself');
  }

  const responder = await loadFaction(env, gameId, responderId);
  if (!responder) return err(404, 'not_found', 'responder faction not found in this game');

  const res = normalizeResources(body);
  if (!res.ok) return err(400, 'bad_request', res.error);
  const pactCheck = normalizePacts(body);
  if (!pactCheck.ok) return err(400, 'bad_request', pactCheck.error);

  // Resource trading is ungated — swapping metal for fuel is basic
  // diplomacy and needs to work from tick one. Only the PROPOSER pays
  // the research cost (the responder is agreeing to something the
  // proposer authored, not authoring it themselves).
  //
  // NON-AGGRESSION IS FREE (Lorne). "Please stop shooting me" is the
  // most basic diplomatic act there is, and gating it meant two new
  // players at war had no way to agree to peace until one of them
  // reached Industry 4 — the research made the game MORE hostile than
  // the design intends. The pacts that confer an ADVANTAGE still cost
  // research: a defense pact drags a third party into your war, and
  // intel-sharing hands over map knowledge the Sensors track sells.
  const GATED_PACTS = new Set(['defense_pact', 'intel_share']);
  const gatedRequested =
    pactCheck.offerPacts.some(p => GATED_PACTS.has(p))
    || pactCheck.requestPacts.some(p => GATED_PACTS.has(p));
  if (gatedRequested && await gatingEnabled(env, gameId)) {
    const levels = await factionTechLevels(env, gameId, proposer.id);
    if (!hasFeature('pacts', levels, true)) {
      const e = lockedError('pacts');
      return err(403, e.code, e.message);
    }
  }

  // Reject empty offers (nothing on either side).
  const offerSum = RESOURCE_KEYS.reduce((s, k) => s + res.offer[k], 0) + pactCheck.offerPacts.length;
  const requestSum = RESOURCE_KEYS.reduce((s, k) => s + res.request[k], 0) + pactCheck.requestPacts.length;
  if (offerSum === 0 && requestSum === 0) {
    return err(400, 'bad_request', 'offer must include at least one resource or pact');
  }

  // Proposer must currently hold what they're offering. (Soft check — accept
  // will re-verify atomically.)
  for (const k of RESOURCE_KEYS) {
    if (cannotAfford(proposer[k], res.offer[k])) {
      return err(400, 'insufficient_resources', `you don't have ${res.offer[k]} ${k} to offer`);
    }
  }

  const note = typeof body.note === 'string' ? body.note.slice(0, NOTE_MAX) : null;

  // Standing agreement flag. The resource numbers on a recurring offer
  // are PER-RUN rates, so the hold-what-you-offer check above reads as
  // "can cover at least the first run" — later runs are enforced at
  // pickup time, where a shortfall ends the whole agreement (Lorne).
  // Pact riders are one-shot by nature (a treaty signs once); mixing
  // them with a recurring lane muddles what "cancel" would even mean,
  // so a recurring offer must be resources-only.
  const recurring = body.recurring === true || body.recurring === 1;
  // THE PROPOSER PINS THE FREIGHTER (Orbit Man, #general). A standing
  // deal used to be signed and then sit idle until BOTH sides came back
  // and commissioned a leg — a contract with no truck. Naming the hull
  // with the offer makes acceptance the whole transaction: the deal is
  // struck and the lane starts flying, both directions, on this ship.
  //
  // Optional on the wire so an older client can still propose the
  // two-step way, but the UI requires it.
  let offeredShipId = null;
  if (recurring && body.ship_id != null) {
    const v = await validateOfferedShip(env, gameId, proposer.id, body.ship_id);
    if (v.error) return v.error;
    offeredShipId = v.shipId;
  }
  if (recurring && (pactCheck.offerPacts.length + pactCheck.requestPacts.length) > 0) {
    return err(400, 'bad_request', 'a standing trade route cannot carry treaty riders');
  }

  // Optional parent_offer_id (counter-offer linkage). The /counter endpoint is
  // the supported path; we permit parent here too for clients that prefer it.
  let parentOfferId = null;
  if (body.parent_offer_id != null) {
    if (typeof body.parent_offer_id !== 'string' || !TRADE_ID_RE.test(body.parent_offer_id)) {
      return err(400, 'bad_request', 'invalid parent_offer_id');
    }
    parentOfferId = body.parent_offer_id;
  }

  // A COUNTER TO A MARKET POST is a private offer to its poster. The
  // link is a label ("in answer to your post"), not a lock: the post
  // stays on the board for anyone else while the two of you haggle.
  let marketPostId = null;
  if (body.market_post_id != null) {
    if (typeof body.market_post_id !== 'string' || !TRADE_ID_RE.test(body.market_post_id)) {
      return err(400, 'bad_request', 'invalid market_post_id');
    }
    const post = await env.DB
      .prepare('SELECT poster_faction_id FROM market_posts WHERE id = ? AND game_id = ?')
      .bind(body.market_post_id, gameId).first();
    if (!post || post.poster_faction_id !== responderId) {
      return err(400, 'bad_request', 'that market post does not belong to this faction');
    }
    marketPostId = body.market_post_id;
  }

  const id = newId();
  const nowMs = Date.now();
  const tick = game.current_tick ?? 0;

  await env.DB
    .prepare(
      `INSERT INTO trade_offers
       (id, game_id, proposer_faction_id, responder_faction_id, status,
        offer_metal, offer_fuel, offer_gold, offer_science,
        request_metal, request_fuel, request_gold, request_science,
        offer_pacts, request_pacts,
        parent_offer_id, note, recurring, offered_ship_id, market_post_id,
        created_at_tick, created_at_ms)
       VALUES (?, ?, ?, ?, 'open',
               ?, ?, ?, ?,
               ?, ?, ?, ?,
               ?, ?,
               ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id, gameId, proposer.id, responderId,
      res.offer.metal, res.offer.fuel, res.offer.gold, res.offer.science,
      res.request.metal, res.request.fuel, res.request.gold, res.request.science,
      JSON.stringify(pactCheck.offerPacts), JSON.stringify(pactCheck.requestPacts),
      parentOfferId, note, recurring ? 1 : 0, offeredShipId, marketPostId, tick, nowMs,
    )
    .run();

  notifyRoom(env, gameId, {
    kind: 'trade',
    event: 'proposed',
    trade_id: id,
    proposer_faction_id: proposer.id,
    proposer_faction_name: proposer.name,
    responder_faction_id: responderId,
  });

  // DM the responder with working buttons. Trade is the most
  // friction-heavy thing in the game — an offer sitting unseen for hours
  // is a deal that doesn't happen — and senate voting already proved a
  // Discord button can carry a real game action safely.
  try {
    const notify = await import('./notify.js');
    const uid = await notify.userIdForFaction(env, responderId);
    if (uid) {
      const roomName = (await env.DB
        .prepare('SELECT name FROM rooms WHERE id = ?').bind(gameId).first())?.name ?? gameId;
      const bits = (o, L) => {
        const out = [];
        if (o.metal) out.push(`**${Math.round(o.metal)}** ${resWord(L, 'metal')}`);
        if (o.fuel) out.push(`**${Math.round(o.fuel)}** ${resWord(L, 'fuel')}`);
        if (o.gold) out.push(`**${Math.round(o.gold)}** ${resWord(L, 'gold')}`);
        if (o.science) out.push(`**${Math.round(o.science)}** ${resWord(L, 'science')}`);
        return out.length ? out.join(' · ') : tr(L, 'alert.nothing');
      };
      // pactCheck holds the validated arrays the INSERT binds above.
      const pacts = (arr) => (Array.isArray(arr) && arr.length ? ` · ${arr.join(', ')}` : '');

      await notify.sendDm(env, {
        userId: uid,
        gameId,
        category: 'dm',
        dedupeKey: `trade:${id}`,
        // Yes or no from the lock screen. The routes below own every
        // rule about whether the deal can still be taken, so a stale
        // button gets the game's own refusal rather than a silent no-op.
        actions: (L) => [
          { id: 'accept', label: tr(L, 'alert.trade.pushAccept'), verb: { verb: 'trade_accept', game_id: gameId, trade_id: id } },
          { id: 'decline', label: tr(L, 'alert.trade.pushDecline'), verb: { verb: 'trade_decline', game_id: gameId, trade_id: id } },
        ],
        embed: (L) => ({
          title: tr(L, 'alert.trade.offerTitle', { name: proposer.name }),
          description: [
            tr(L, 'alert.trade.theyGive', { what: bits(res.offer, L), pacts: pacts(pactCheck.offerPacts) }),
            tr(L, 'alert.trade.theyWant', { what: bits(res.request, L), pacts: pacts(pactCheck.requestPacts) }),
            // Same point the panel now makes: whether saying yes costs
            // you a freighter. It's the difference between a deal that
            // flies on acceptance and one that sits until you crew it.
            recurring && offeredShipId
              ? tr(L, 'alert.trade.committed')
              : recurring
                ? tr(L, 'alert.trade.standing')
                : null,
            note ? `\n_"${String(note).slice(0, 200)}"_` : null,
          ].filter(Boolean).join('\n'),
          color: 0x4ecdc4,
          footer: { text: `Orbital · ${roomName} · T+${tick}` },
        }),
        components: (L) => [{
          type: 1,
          components: [
            { type: 2, style: 3, label: tr(L, 'alert.trade.accept'), custom_id: `orb:t:${gameId}:${id}:accept` },
            { type: 2, style: 4, label: tr(L, 'alert.trade.decline'), custom_id: `orb:t:${gameId}:${id}:decline` },
          ],
        }],
      });
    }
  } catch (e) {
    console.error('trade offer DM failed', e, { tradeId: id });
  }

  await answerIfComputer(env, gameId, proposer.id, responderId, id);

  const row = await env.DB
    .prepare('SELECT * FROM trade_offers WHERE id = ?')
    .bind(id)
    .first();

  return json({ trade: tradeRowToJson(row) }, { status: 201 });
}

/**
 * A person's offer to a computer empire is answered now, not on its next
 * turn (aiEmpire.js answerNow; playtest R2-B3/B4: a pact just proposed
 * read NEUTRAL until a tick, which a paused clock never brought). Only a
 * person's: two computer empires haggling would answer each other
 * inside one request. Never throws.
 */
async function answerIfComputer(env, gameId, proposerId, responderId, tradeId) {
  try {
    const rows = (await env.DB
      .prepare('SELECT id, ai_doctrine FROM game_factions WHERE game_id = ? AND id IN (?, ?)')
      .bind(gameId, proposerId, responderId).all()).results ?? [];
    const computer = (fid) => !!rows.find(r => r.id === fid)?.ai_doctrine;
    if (!computer(responderId) || computer(proposerId)) return;
    const { answerNow } = await import('./aiEmpire.js');
    await answerNow(env, gameId, responderId, tradeId);
  } catch (e) {
    console.error('answerIfComputer failed', e, { tradeId });
  }
}

// ---------- GET /api/games/:gameId/trades ----------

async function handleList(req, env, { url, session, params }) {
  const gameId = params.gameId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  let limit = parseInt(url.searchParams.get('limit') || '100', 10);
  if (!Number.isFinite(limit) || limit <= 0) limit = 100;
  if (limit > 500) limit = 500;

  const statusFilter = url.searchParams.get('status'); // optional: 'open' to get only active offers
  const where = ['game_id = ?', '(proposer_faction_id = ? OR responder_faction_id = ?)'];
  const bind = [gameId, caller.id, caller.id];
  if (statusFilter === 'open' || statusFilter === 'accepted' || statusFilter === 'declined' || statusFilter === 'cancelled' || statusFilter === 'countered') {
    where.push('status = ?');
    bind.push(statusFilter);
  }

  // The pinned freighter's NAME travels with the offer: "accept and
  // Sea Witch starts hauling" is a decision the responder can act on;
  // a ship id is not. Subquery rather than a join so an offer whose
  // hull has since died still lists (with a null name) instead of
  // vanishing from the panel.
  const sql = `SELECT *,
                      (SELECT name FROM game_ships WHERE id = trade_offers.offered_ship_id)
                        AS offered_ship_name
                 FROM trade_offers WHERE ${where.join(' AND ')}
                ORDER BY created_at_ms DESC LIMIT ?`;
  bind.push(limit);

  const rows = (await env.DB.prepare(sql).bind(...bind).all()).results ?? [];

  // Attach delivery legs to every accepted trade in the page, in one
  // query. An accepted trade is no longer "done" — it's done when its
  // freighters have landed, and the panel needs to show which stage
  // each leg is at (and prompt the caller to assign a ship to theirs).
  const deliveriesByTrade = new Map();
  const acceptedIds = rows.filter(r => r.status === 'accepted').map(r => r.id);
  if (acceptedIds.length > 0) {
    const ph = acceptedIds.map(() => '?').join(',');
    const dRows = (await env.DB
      .prepare(
        `SELECT id, trade_id, sender_faction_id, recipient_faction_id,
                ship_id, status, pickup_body_id, dest_body_id,
                metal, fuel, gold, science, loaded, tariff_pct
           FROM trade_deliveries
          WHERE game_id = ? AND trade_id IN (${ph})`,
      )
      .bind(gameId, ...acceptedIds)
      .all()).results ?? [];
    for (const d of dRows) {
      if (!deliveriesByTrade.has(d.trade_id)) deliveriesByTrade.set(d.trade_id, []);
      deliveriesByTrade.get(d.trade_id).push(d);
    }
  }

  // THE OFFER'S STATUS IS NOT THE DEAL'S FATE.
  //
  // trade_offers.status is frozen at 'accepted' the moment you shake
  // hands. What happens afterwards lives on the AGREEMENT, which can end
  // itself — starved, war, ship_lost, eliminated. The panel only had the
  // offer row, so a deal that collapsed without ever shipping rendered
  // identically to one that completed: SETTLED, ACCEPTED, "they send 100
  // credits". A player reported exactly that ("it says it's done? But I
  // have no money"). Ship the outcome alongside so the UI can tell the
  // two apart.
  const agreementByOffer = new Map();
  if (acceptedIds.length > 0) {
    const ph = acceptedIds.map(() => '?').join(',');
    const aRows = (await env.DB
      .prepare(
        `SELECT source_offer_id, status, ended_reason, ended_at_tick,
                ended_by_faction_id
           FROM trade_agreements
          WHERE game_id = ? AND source_offer_id IN (${ph})`,
      )
      .bind(gameId, ...acceptedIds)
      .all()).results ?? [];
    for (const a of aRows) agreementByOffer.set(a.source_offer_id, a);
  }

  // The tick fields were added to this payload without ever loading the
  // row they come from: `game` was not a binding in this function, so
  // every GET /trades threw ReferenceError and 500'd. The Trades panel
  // polls, so one missing SELECT meant a console full of 500s from the
  // moment a match started. Same shape as the late-join `capitalCityHp`
  // bug — a name that exists in a NEIGHBOURING function reads fine and
  // only fails at runtime.
  const game = await loadGame(env, gameId);

  return json({
    trades: rows.map(r => {
      const ag = agreementByOffer.get(r.id) ?? null;
      return {
        ...tradeRowToJson(r),
        deliveries: deliveriesByTrade.get(r.id) ?? [],
        // null for offers that never became an agreement (open, declined,
        // countered). Otherwise the deal's real state, which outlives the
        // handshake the offer row records.
        agreement_status: ag?.status ?? null,
        agreement_ended_reason: ag?.ended_reason ?? null,
        agreement_ended_at_tick: ag?.ended_at_tick ?? null,
        // Which side ran dry. Lets the panel say "you" instead of leaving
        // both parties blaming each other.
        agreement_ended_by_faction_id: ag?.ended_by_faction_id ?? null,
      };
    }),
    caller_faction_id: caller.id,
    // Optional-chained: a game row can legitimately be absent here (the
    // caller owns a faction, but the row is gone mid-teardown), and this
    // endpoint must not 500 over a display field.
    current_tick: game?.current_tick ?? 0,
    tick_interval_ms: game?.tick_interval_ms ?? null,
  });
}

// ---------- POST /api/games/:gameId/trades/:tradeId/accept ----------

export async function handleAccept(req, env, { session, params }) {
  const gameId = params.gameId;
  const tradeId = params.tradeId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const game = await loadGame(env, gameId);
  if (!game) return err(404, 'not_found', 'game not found');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const trade = await env.DB
    .prepare('SELECT * FROM trade_offers WHERE id = ? AND game_id = ?')
    .bind(tradeId, gameId)
    .first();
  if (!trade) return err(404, 'not_found', 'trade not found');
  if (trade.responder_faction_id !== caller.id) {
    return err(403, 'not_recipient', 'only the responder can accept this trade');
  }
  if (trade.status !== 'open') {
    return err(409, 'not_open', `trade is ${trade.status}`);
  }

  const proposer = await loadFaction(env, gameId, trade.proposer_faction_id);
  const responder = caller;
  if (!proposer) return err(409, 'proposer_missing', 'proposer faction is gone');

  // NOTE: no balance re-verification here anymore. Resources are no
  // longer moved at accept — they're debited when a freighter physically
  // LOADS them at the sender's collector (room.js delivery pass). A
  // faction can accept a deal it can't currently cover; the shipment
  // simply waits at the collector until the pool can fund it. The
  // Trades panel shows that state, so an under-funded promise is
  // visible to both sides rather than silently impossible.

  let offerPacts = [];
  let requestPacts = [];
  try { offerPacts = JSON.parse(trade.offer_pacts || '[]'); } catch {}
  try { requestPacts = JSON.parse(trade.request_pacts || '[]'); } catch {}

  const nowMs = Date.now();
  const tick = game.current_tick ?? 0;

  // Senate trade tariff. Slider value is a percentage (0–50); each side
  // pays the full amount it offered, but RECEIVES (1 - tariff) of the
  // counter-offer. The differential evaporates — there's no senate
  // treasury to bank it, the resources are simply skimmed off the
  // transaction. Defaults to 0% so an un-legislated game behaves as
  // before this slider was wired.
  // Resolved PER RECIPIENT, because the skim is receive-side: a tariff
  // law aimed at one faction taxes what that faction receives, and
  // leaves the other side of the same deal untouched. Falls back to a
  // flat 0% resolver on any senate error, exactly as before.
  let tariffFor = () => 0;
  try {
    const resolve = await getSliderResolver(env, gameId, tick);
    tariffFor = (factionId) => Math.max(0, Math.min(100,
      Number(resolve(factionId).trade_tariff_pct ?? 0)));
  } catch { /* leave at 0 */ }
  // (Applied as a receive-side skim at delivery time, from the snapshot
  // stored on each leg — see the delivery credit in room.js.)

  // Build atomic batch.
  const stmts = [];

  // 1+2. Resources are DELIVERED, not teleported. One trade_deliveries
  // row per giving side; the goods move only when a freighter hauls
  // them collector-to-collector (room.js pass 2d drives the lifecycle;
  // see migration 0041 for the state machine). Pacts, by contrast,
  // remain instant below — a treaty is a signature, not a shipment.
  //
  // tariff_pct is snapshotted NOW so a slider passed mid-flight can't
  // re-price a deal both sides already agreed to. The skim is applied
  // at the delivery credit.
  const legs = [
    { sender: proposer.id, recipient: responder.id, prefix: 'offer' },
    { sender: responder.id, recipient: proposer.id, prefix: 'request' },
  ];

  // RECURRING (standing agreement) vs ONE-SHOT (delivery).
  //
  // A recurring offer reinterprets the very same resource columns as a
  // PER-RUN rate instead of a single shipment, and strikes an agreement
  // whose legs are commissioned when each sender nominates a freighter.
  // Nothing ships until then — an agreement with no assigned ship is a
  // signed contract with no truck, which is exactly what it looks like
  // in the Trades panel.
  const isRecurring = Number(trade.recurring ?? 0) === 1;
  // Hoisted so the lane can be opened against it after the batch — the
  // agreement id has to exist before a route can point at it.
  const agreementId = newId();
  if (isRecurring) {
    const amountsFor = (prefix) => {
      const a = {};
      for (const k of RESOURCE_KEYS) {
        a[k] = Math.max(0, Math.floor(Number(trade[`${prefix}_${k}`] ?? 0)));
      }
      return a;
    };
    const aAmt = amountsFor('offer');     // proposer -> responder
    const bAmt = amountsFor('request');   // responder -> proposer
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO trade_agreements
             (id, game_id, faction_a_id, faction_b_id, source_offer_id,
              a_metal, a_fuel, a_gold, a_science,
              b_metal, b_fuel, b_gold, b_science,
              a_tariff_pct, b_tariff_pct,
              status, created_at_tick, created_at_ms)
           VALUES (?, ?, ?, ?, ?,
                   ?, ?, ?, ?,
                   ?, ?, ?, ?,
                   ?, ?,
                   'active', ?, ?)`,
        )
        .bind(
          agreementId, gameId, proposer.id, responder.id, tradeId,
          aAmt.metal, aAmt.fuel, aAmt.gold, aAmt.science,
          bAmt.metal, bAmt.fuel, bAmt.gold, bAmt.science,
          // Tariff is receive-side: A's rate is what A pays on what it
          // RECEIVES, i.e. on B's shipments.
          Math.round(tariffFor(proposer.id)), Math.round(tariffFor(responder.id)),
          tick, nowMs,
        ),
    );
  } else {
  for (const leg of legs) {
    const amounts = {};
    let total = 0;
    for (const k of RESOURCE_KEYS) {
      amounts[k] = Math.max(0, Math.floor(Number(trade[`${leg.prefix}_${k}`] ?? 0)));
      total += amounts[k];
    }
    if (total === 0) continue;   // pact-only or one-sided: no empty legs
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO trade_deliveries
             (id, game_id, trade_id, sender_faction_id, recipient_faction_id,
              ship_id, status, pickup_body_id, dest_body_id,
              metal, fuel, gold, science, loaded, tariff_pct, created_at_tick)
           VALUES (?, ?, ?, ?, ?, NULL, 'unassigned', NULL, NULL, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .bind(
          newId(), gameId, tradeId, leg.sender, leg.recipient,
          amounts.metal, amounts.fuel, amounts.gold, amounts.science,
          Math.round(tariffFor(leg.recipient)), tick,
        ),
    );
  }
  }

  // 3. Insert treaties for each pact, with both factions as signatories.
  const treatyIds = [];
  const allPacts = Array.from(new Set([...offerPacts, ...requestPacts]));
  for (const kind of allPacts) {
    const treatyId = newId();
    treatyIds.push({ id: treatyId, kind });
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO treaties (id, game_id, kind, status, proposed_at_tick, signed_at_tick, terms)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .bind(treatyId, gameId, kind, tick, tick, JSON.stringify({ source_trade_id: tradeId })),
    );
    for (const fid of [proposer.id, responder.id]) {
      stmts.push(
        env.DB
          .prepare(
            `INSERT INTO treaty_signatories (treaty_id, faction_id, signed_at_tick)
             VALUES (?, ?, ?)`,
          )
          .bind(treatyId, fid, tick),
      );
    }
  }

  // 4. Mark the trade accepted.
  stmts.push(
    env.DB
      .prepare(
        `UPDATE trade_offers
         SET status = 'accepted', resolved_at_ms = ?, resolved_by_faction_id = ?
         WHERE id = ? AND status = 'open'`,
      )
      .bind(nowMs, caller.id, tradeId),
  );

  // 5. Chronicle entry — the trade itself.
  const chronicleId = newId();
  stmts.push(
    env.DB
      .prepare(
        `INSERT INTO chronicle_entries
         (id, game_id, tick_number, kind, actor_faction_id, target_faction_id, payload, visibility, created_at_ms)
         VALUES (?, ?, ?, 'trade_accepted', ?, ?, ?, 'public', ?)`,
      )
      .bind(
        chronicleId, gameId, tick,
        proposer.id, responder.id,
        JSON.stringify({
          trade_id: tradeId,
          offer: {
            metal: trade.offer_metal, fuel: trade.offer_fuel,
            gold: trade.offer_gold, science: trade.offer_science,
          },
          request: {
            metal: trade.request_metal, fuel: trade.request_fuel,
            gold: trade.request_gold, science: trade.request_science,
          },
          pacts: allPacts,
        }),
        nowMs,
      ),
  );

  // 5b. One treaty_signed chronicle per pact created. Lets the in-game
  // log surface diplomatic shifts as discrete events (not just buried
  // in the trade_accepted payload), so playtesters see PACT SIGNED
  // entries the same way they see PACT BROKEN later.
  for (const t of treatyIds) {
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO chronicle_entries
           (id, game_id, tick_number, kind, actor_faction_id, target_faction_id, payload, visibility, created_at_ms)
           VALUES (?, ?, ?, 'treaty_signed', ?, ?, ?, 'public', ?)`,
        )
        .bind(
          newId(), gameId, tick,
          proposer.id, responder.id,
          JSON.stringify({ treaty_id: t.id, kind: t.kind, source_trade_id: tradeId }),
          nowMs,
        ),
    );
  }

  await env.DB.batch(stmts);

  // START THE RUN. When the proposer pinned a freighter, accepting is
  // the entire transaction: the agreement exists and the lane is flying
  // on that hull, both directions, before this response returns. No
  // second visit to the Trades panel by either player.
  //
  // Best-effort by design: if the hull became unavailable between offer
  // and acceptance (destroyed, or put on another route), the DEAL still
  // stands and falls back to the commission-a-leg-each path rather than
  // failing an acceptance both sides already agreed to.
  let startedRouteId = null;
  if (isRecurring && trade.offered_ship_id) {
    try {
      const ship = await env.DB
        .prepare('SELECT id, owner_faction_id, ship_class, status, parent_body_id FROM game_ships WHERE id = ? AND game_id = ?')
        .bind(trade.offered_ship_id, gameId).first();
      const stillFree = ship && !(await env.DB
        .prepare(`SELECT 1 AS x FROM game_trade_route_ships c
                    JOIN game_trade_routes r ON r.id = c.route_id AND r.cancelled_at_tick IS NULL
                   WHERE c.ship_id = ? LIMIT 1`)
        .bind(trade.offered_ship_id).first());
      if (ship && ship.status === 'active' && ship.ship_class === 'freighter'
          && ship.owner_faction_id === proposer.id && stillFree) {
        const ag = await env.DB
          .prepare('SELECT * FROM trade_agreements WHERE id = ?').bind(agreementId).first();
        if (ag) {
          const { openConsolidatedLane } = await import('./tradeRoutesV2.js');
          const opened = await openConsolidatedLane(env, gameId, ag, ship, proposer.id, tick);
          if (!opened.error) startedRouteId = opened.routeId;
        }
      }
    } catch (e) {
      console.error('accept: pinned-freighter lane failed to open', e, { tradeId });
    }
  }

  notifyRoom(env, gameId, {
    kind: 'trade',
    event: 'accepted',
    trade_id: tradeId,
    proposer_faction_id: proposer.id,
    responder_faction_id: responder.id,
  });

  // TELL THE PROPOSER. Offering a deal DMs the responder; having that
  // deal accepted told the proposer nothing at all — notifyRoom is a
  // live socket push, so it reaches a player who happens to be staring
  // at the game that second and nobody else. An offer is answered hours
  // later by definition, which makes that the one case it can't cover.
  // Reported as: "My trade route was accepted, but I got no
  // notification?"
  try {
    const notify = await import('./notify.js');
    const uid = await notify.userIdForFaction(env, proposer.id);
    if (uid) {
      const roomName = (await env.DB
        .prepare('SELECT name FROM rooms WHERE id = ?').bind(gameId).first())?.name ?? gameId;
      const bits = (o, L) => {
        const out = [];
        if (o.metal) out.push(`**${Math.round(o.metal)}** ${resWord(L, 'metal')}`);
        if (o.fuel) out.push(`**${Math.round(o.fuel)}** ${resWord(L, 'fuel')}`);
        if (o.gold) out.push(`**${Math.round(o.gold)}** ${resWord(L, 'gold')}`);
        if (o.science) out.push(`**${Math.round(o.science)}** ${resWord(L, 'science')}`);
        return out.length ? out.join(' · ') : tr(L, 'alert.nothing');
      };
      const giveBundle = {
        metal: trade.offer_metal, fuel: trade.offer_fuel,
        gold: trade.offer_gold, science: trade.offer_science,
      };
      const getBundle = {
        metal: trade.request_metal, fuel: trade.request_fuel,
        gold: trade.request_gold, science: trade.request_science,
      };
      // WHAT HAPPENS NEXT is the useful half. A standing deal that still
      // needs a hull commissioned looks identical to one already flying
      // until someone opens the panel and reads the fine print.
      const nextKey = !isRecurring
        ? 'alert.trade.next.goods'
        : startedRouteId
          ? 'alert.trade.next.flying'
          : 'alert.trade.next.commission';
      await notify.sendDm(env, {
        userId: uid,
        gameId,
        category: 'dm',
        dedupeKey: `trade-accepted:${tradeId}`,
        embed: (L) => ({
          title: tr(L, 'alert.trade.acceptedTitle', { name: responder.name }),
          description: [
            tr(L, 'alert.trade.youGive', { what: bits(giveBundle, L) }),
            tr(L, 'alert.trade.youGet', { what: bits(getBundle, L) }),
            treatyIds.length
              ? tr(L, 'alert.trade.signed', { kinds: treatyIds.map(t => pactName(L, t.kind)).join(', ') })
              : null,
            `\n${tr(L, nextKey)}`,
          ].filter(Boolean).join('\n'),
          color: 0x6bd39a,
          footer: { text: `Orbital · ${roomName} · T+${tick}` },
        }),
      });
    }
  } catch (e) {
    console.error('accept: proposer DM failed', e, { tradeId });
  }

  const updated = await env.DB
    .prepare('SELECT * FROM trade_offers WHERE id = ?')
    .bind(tradeId)
    .first();
  return json({ trade: tradeRowToJson(updated), treaties: treatyIds });
}

// ---------- POST /api/games/:gameId/trades/:tradeId/decline ----------
// body (optional): { reason } — one of DECLINE_REASONS, shown to the
// proposer (migration 0186). Computer empires always give one.

// Round 2 (R2-B10): no_trade (the Warlord trades with no one), one_off_only
// (no standing deals), no_freighter (none free to carry it), cannot_spare.
export const DECLINE_REASONS = new Set(['no_cargo', 'no_pacts', 'no_trust', 'unknown_terms',
  'no_trade', 'one_off_only', 'no_freighter', 'cannot_spare']);

export async function handleDecline(req, env, { session, params }) {
  const gameId = params.gameId;
  const tradeId = params.tradeId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const trade = await env.DB
    .prepare('SELECT id, status, proposer_faction_id, responder_faction_id FROM trade_offers WHERE id = ? AND game_id = ?')
    .bind(tradeId, gameId)
    .first();
  if (!trade) return err(404, 'not_found', 'trade not found');
  if (trade.responder_faction_id !== caller.id) {
    return err(403, 'not_recipient', 'only the responder can decline this trade');
  }
  if (trade.status !== 'open') return err(409, 'not_open', `trade is ${trade.status}`);

  const body = await readJson(req);
  const reason = DECLINE_REASONS.has(body?.reason) ? body.reason : null;
  await env.DB
    .prepare(`UPDATE trade_offers SET status = 'declined', resolved_at_ms = ?, resolved_by_faction_id = ?, decline_reason = ?
               WHERE id = ? AND status = 'open'`)
    .bind(Date.now(), caller.id, reason, tradeId)
    .run();

  notifyRoom(env, gameId, {
    kind: 'trade',
    event: 'declined',
    trade_id: tradeId,
    proposer_faction_id: trade.proposer_faction_id,
    responder_faction_id: trade.responder_faction_id,
    responder_faction_name: caller.name ?? null,
    reason,
  });

  return new Response(null, { status: 204 });
}

// ---------- POST /api/games/:gameId/trades/:tradeId/cancel ----------

async function handleCancel(req, env, { session, params }) {
  const gameId = params.gameId;
  const tradeId = params.tradeId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const trade = await env.DB
    .prepare('SELECT id, status, proposer_faction_id, responder_faction_id FROM trade_offers WHERE id = ? AND game_id = ?')
    .bind(tradeId, gameId)
    .first();
  if (!trade) return err(404, 'not_found', 'trade not found');
  if (trade.proposer_faction_id !== caller.id) {
    return err(403, 'not_proposer', 'only the proposer can cancel this trade');
  }
  if (trade.status !== 'open') return err(409, 'not_open', `trade is ${trade.status}`);

  await env.DB
    .prepare(`UPDATE trade_offers SET status = 'cancelled', resolved_at_ms = ?, resolved_by_faction_id = ? WHERE id = ? AND status = 'open'`)
    .bind(Date.now(), caller.id, tradeId)
    .run();

  notifyRoom(env, gameId, {
    kind: 'trade',
    event: 'cancelled',
    trade_id: tradeId,
    proposer_faction_id: trade.proposer_faction_id,
    responder_faction_id: trade.responder_faction_id,
  });

  return new Response(null, { status: 204 });
}

// ---------- POST /api/games/:gameId/trades/:tradeId/counter ----------

async function handleCounter(req, env, { session, params }) {
  const gameId = params.gameId;
  const tradeId = params.tradeId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const game = await loadGame(env, gameId);
  if (!game) return err(404, 'not_found', 'game not found');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const original = await env.DB
    .prepare('SELECT * FROM trade_offers WHERE id = ? AND game_id = ?')
    .bind(tradeId, gameId)
    .first();
  if (!original) return err(404, 'not_found', 'trade not found');
  if (original.responder_faction_id !== caller.id) {
    return err(403, 'not_recipient', 'only the responder can counter this trade');
  }
  if (original.status !== 'open') return err(409, 'not_open', `trade is ${original.status}`);

  const body = await readJson(req);
  if (!body || typeof body !== 'object') return err(400, 'bad_request', 'invalid body');

  const res = normalizeResources(body);
  if (!res.ok) return err(400, 'bad_request', res.error);
  const pactCheck = normalizePacts(body);
  if (!pactCheck.ok) return err(400, 'bad_request', pactCheck.error);

  // Roles flip on counter: the responder of the original becomes the proposer
  // of the counter.
  const newProposer = caller;
  const newResponderId = original.proposer_faction_id;
  const newResponder = await loadFaction(env, gameId, newResponderId);
  if (!newResponder) return err(409, 'opponent_missing', 'original proposer is gone');

  for (const k of RESOURCE_KEYS) {
    if (cannotAfford(newProposer[k], res.offer[k])) {
      return err(400, 'insufficient_resources', `you don't have ${res.offer[k]} ${k} to offer`);
    }
  }

  const note = typeof body.note === 'string' ? body.note.slice(0, NOTE_MAX) : null;
  const id = newId();
  const nowMs = Date.now();
  const tick = game.current_tick ?? 0;

  await env.DB.batch([
    env.DB
      .prepare(`UPDATE trade_offers SET status = 'countered', resolved_at_ms = ?, resolved_by_faction_id = ? WHERE id = ? AND status = 'open'`)
      .bind(nowMs, caller.id, tradeId),
    env.DB
      .prepare(
        `INSERT INTO trade_offers
         (id, game_id, proposer_faction_id, responder_faction_id, status,
          offer_metal, offer_fuel, offer_gold, offer_science,
          request_metal, request_fuel, request_gold, request_science,
          offer_pacts, request_pacts,
          parent_offer_id, note, recurring, created_at_tick, created_at_ms)
         VALUES (?, ?, ?, ?, 'open',
                 ?, ?, ?, ?,
                 ?, ?, ?, ?,
                 ?, ?,
                 ?, ?, ?, ?, ?)`,
      )
      .bind(
        id, gameId, newProposer.id, newResponderId,
        res.offer.metal, res.offer.fuel, res.offer.gold, res.offer.science,
        res.request.metal, res.request.fuel, res.request.gold, res.request.science,
        JSON.stringify(pactCheck.offerPacts), JSON.stringify(pactCheck.requestPacts),
        // A counter INHERITS the recurring flag — countering a standing
        // route haggles the rate, it does not silently convert the deal
        // to a one-shot (or vice versa). Changing the shape is a new
        // offer, not a counter.
        tradeId, note, Number(original.recurring ?? 0),
        tick, nowMs,
      ),
  ]);

  notifyRoom(env, gameId, {
    kind: 'trade',
    event: 'countered',
    trade_id: id,
    parent_trade_id: tradeId,
    proposer_faction_id: newProposer.id,
    responder_faction_id: newResponderId,
  });

  await answerIfComputer(env, gameId, newProposer.id, newResponderId, id);

  const row = await env.DB.prepare('SELECT * FROM trade_offers WHERE id = ?').bind(id).first();
  return json({ trade: tradeRowToJson(row) }, { status: 201 });
}

// ---------- POST /api/games/:gameId/treaties/:treatyId/break ----------
//
// Unilateral pact-break. Either signatory can fire this; the treaty
// flips from 'active' to 'broken' and a treaty_broken chronicle entry
// fires. The breaker is named in chronicle.actor_faction_id and on
// treaties.breaker_faction_id so downstream UIs can render
// "Lornian Empire BROKE the NAP with Sean."
//
// Hostility is implicit: once the pact is broken, the combat code
// (worker/room.js — t.status = 'active' check) starts allowing damage
// between the two factions on the very next combat tick. There is no
// separate 'declare war' action — break the peace and the war begins.
async function handleBreakTreaty(req, env, { session, params }) {
  const gameId = params.gameId;
  const treatyId = params.treatyId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (typeof treatyId !== 'string' || !treatyId) {
    return err(400, 'bad_request', 'invalid treaty id');
  }

  const game = await loadGame(env, gameId);
  if (!game) return err(404, 'not_found', 'game not found');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  // Verify the treaty exists, is active, and the caller is a signatory.
  const treaty = await env.DB
    .prepare(
      `SELECT t.id, t.kind, t.status
         FROM treaties t
         JOIN treaty_signatories ts ON ts.treaty_id = t.id
        WHERE t.id = ? AND t.game_id = ? AND ts.faction_id = ?`,
    )
    .bind(treatyId, gameId, caller.id)
    .first();
  if (!treaty) return err(404, 'not_found', 'treaty not found, or you are not a signatory');
  if (treaty.status !== 'active') {
    return err(409, 'not_active', `treaty is ${treaty.status}`);
  }

  // Pull the other signatories so the chronicle gets a target_faction_id.
  const others = (await env.DB
    .prepare(
      `SELECT faction_id FROM treaty_signatories
        WHERE treaty_id = ? AND faction_id != ?`,
    )
    .bind(treatyId, caller.id)
    .all()).results ?? [];
  const targetId = others[0]?.faction_id ?? null;

  const tick = game.current_tick ?? 0;
  const nowMs = Date.now();

  await env.DB.batch([
    env.DB
      .prepare(
        `UPDATE treaties
            SET status = 'broken',
                broken_at_tick = ?,
                breaker_faction_id = ?
          WHERE id = ? AND status = 'active'`,
      )
      .bind(tick, caller.id, treatyId),
    env.DB
      .prepare(
        `INSERT INTO chronicle_entries
         (id, game_id, tick_number, kind, actor_faction_id, target_faction_id, payload, visibility, created_at_ms)
         VALUES (?, ?, ?, 'treaty_broken', ?, ?, ?, 'public', ?)`,
      )
      .bind(
        newId(), gameId, tick,
        caller.id, targetId,
        JSON.stringify({ treaty_id: treatyId, kind: treaty.kind }),
        nowMs,
      ),
  ]);

  // Push a WS event so the other signatory sees the break immediately
  // (no waiting for the next /state poll).
  notifyRoom(env, gameId, {
    kind: 'treaty',
    event: 'broken',
    treaty_id: treatyId,
    treaty_kind: treaty.kind,
    breaker_faction_id: caller.id,
  });

  return json({ ok: true, treaty: { id: treatyId, status: 'broken' } });
}

// ---------- GET /api/games/:gameId/pacts ----------

async function handleListPacts(req, env, { session, params }) {
  const gameId = params.gameId;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  // Active treaties the caller is a signatory of.
  const rows = (await env.DB
    .prepare(
      `SELECT t.id, t.kind, t.status, t.signed_at_tick, t.expires_at_tick, t.broken_at_tick, t.terms,
              ts.faction_id AS my_faction
       FROM treaties t
       JOIN treaty_signatories ts ON ts.treaty_id = t.id
       WHERE t.game_id = ? AND ts.faction_id = ? AND t.status = 'active'
       ORDER BY t.signed_at_tick DESC`,
    )
    .bind(gameId, caller.id)
    .all()).results ?? [];

  // Also fetch the *other* signatories so each pact knows its counterparty.
  const pactIds = rows.map(r => r.id);
  const counterMap = new Map();
  if (pactIds.length) {
    const ph = pactIds.map(() => '?').join(',');
    const others = (await env.DB
      .prepare(`SELECT treaty_id, faction_id FROM treaty_signatories WHERE treaty_id IN (${ph})`)
      .bind(...pactIds)
      .all()).results ?? [];
    for (const r of others) {
      if (r.faction_id === caller.id) continue;
      const arr = counterMap.get(r.treaty_id) || [];
      arr.push(r.faction_id);
      counterMap.set(r.treaty_id, arr);
    }
  }

  const pacts = rows.map(r => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    signed_at_tick: r.signed_at_tick,
    expires_at_tick: r.expires_at_tick,
    counterparty_faction_ids: counterMap.get(r.id) || [],
  }));

  return json({ pacts, caller_faction_id: caller.id });
}

// ---------- routes ----------

// ---------- GET /api/games/:gameId/trades/:tradeId/delivery-options ----------
//
// Everything the "assign a freighter" UI needs, in one call: which of
// MY freighters are free to haul, and which of the counterparty's
// collector bodies can receive. Computed server-side so the client
// never has to guess at collector locations (capitals always qualify —
// every capital city seeds with a collector).

async function handleDeliveryOptions(req, env, { url, session, params }) {
  const { gameId, tradeId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const deliveryId = url.searchParams.get('delivery') || '';
  const delivery = await env.DB
    .prepare(
      `SELECT * FROM trade_deliveries
        WHERE id = ? AND game_id = ? AND trade_id = ?`,
    )
    .bind(deliveryId, gameId, tradeId)
    .first();
  if (!delivery) return err(404, 'not_found', 'delivery not found');
  if (delivery.sender_faction_id !== caller.id) {
    return err(403, 'not_sender', 'only the sending faction assigns this shipment');
  }

  // Recipient collector bodies — where this shipment may land.
  const targets = (await env.DB
    .prepare(
      `SELECT DISTINCT s.body_id, b.name AS body_name
         FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL AND s.destroyed_at_tick IS NULL
          AND b.destroyed_at_tick IS NULL`,
    )
    .bind(gameId, delivery.recipient_faction_id)
    .all()).results ?? [];

  // My idle freighters: active hull, not on a trade route, not already
  // hauling another shipment, nothing in flight. "Inactive" is the
  // requirement — a busy freighter can't be double-booked.
  const freighters = (await env.DB
    .prepare(
      `SELECT sh.id, sh.name, sh.parent_body_id
         FROM game_ships sh
        WHERE sh.game_id = ? AND sh.owner_faction_id = ?
          AND sh.ship_class = 'freighter' AND sh.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM game_trade_routes r
             WHERE r.ship_id = sh.id AND r.cancelled_at_tick IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM trade_deliveries d
             WHERE d.ship_id = sh.id AND d.resolved_at_tick IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM game_ship_nodes n
             WHERE n.ship_id = sh.id AND n.status IN ('committed','in_transit'))`,
    )
    .bind(gameId, caller.id)
    .all()).results ?? [];

  // Which of my bodies have collectors — so the picker can badge
  // freighters that can load instantly (already parked at one).
  const myCollectors = new Set(
    ((await env.DB
      .prepare(
        `SELECT DISTINCT s.body_id FROM game_settlements s
           JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
          WHERE s.game_id = ? AND s.owner_faction_id = ?
            AND b.terraformed_at_tick IS NOT NULL
            AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL`,
      )
      .bind(gameId, caller.id)
      .all()).results ?? []).map(r => r.body_id),
  );

  return json({
    delivery: {
      id: delivery.id,
      status: delivery.status,
      metal: delivery.metal, fuel: delivery.fuel,
      gold: delivery.gold, science: delivery.science,
    },
    targets,
    freighters: freighters.map(f => ({
      id: f.id, name: f.name, body_id: f.parent_body_id,
      at_collector: myCollectors.has(f.parent_body_id),
    })),
  });
}

// ---------- POST /api/games/:gameId/trades/:tradeId/deliveries/:deliveryId/assign ----------
//
// body: { ship_id, dest_body_id }
//
// Connects an idle freighter to a shipment and picks the receiving
// collector. No nodes are planned here — the room tick's delivery pass
// owns all movement: next tick it either loads on the spot (freighter
// already parked at one of the sender's collectors) or burns for the
// pickup collector first. Splitting authority that way means there is
// exactly one place that plans delivery legs.

export async function handleAssignDelivery(req, env, { session, params }) {
  const { gameId, tradeId, deliveryId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  if (!TRADE_ID_RE.test(tradeId)) return err(400, 'bad_request', 'invalid trade id');

  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const body = await readJson(req);
  if (!body || typeof body !== 'object') return err(400, 'bad_request', 'invalid body');
  const shipId = String(body.ship_id ?? '');
  const destBodyId = String(body.dest_body_id ?? '');
  if (!shipId) return err(400, 'bad_request', 'ship_id required');
  if (!destBodyId) return err(400, 'bad_request', 'dest_body_id required');

  const delivery = await env.DB
    .prepare(
      `SELECT * FROM trade_deliveries
        WHERE id = ? AND game_id = ? AND trade_id = ?`,
    )
    .bind(deliveryId, gameId, tradeId)
    .first();
  if (!delivery) return err(404, 'not_found', 'delivery not found');
  if (delivery.sender_faction_id !== caller.id) {
    return err(403, 'not_sender', 'only the sending faction assigns this shipment');
  }
  // Reassignment is allowed any time before the cargo is aboard —
  // including after a pre-load freighter loss resets the row to
  // 'unassigned'. Once loaded, the goods ride THAT hull; no swapping.
  if (delivery.loaded === 1 || !['unassigned', 'to_pickup'].includes(delivery.status)) {
    return err(409, 'not_assignable', `shipment is ${delivery.status}`);
  }

  const ship = await env.DB
    .prepare(
      `SELECT id, owner_faction_id, ship_class, status, parent_body_id
         FROM game_ships WHERE id = ? AND game_id = ?`,
    )
    .bind(shipId, gameId)
    .first();
  if (!ship) return err(404, 'not_found', 'ship not found');
  if (ship.owner_faction_id !== caller.id) return err(403, 'not_owner', 'not your ship');
  if (ship.ship_class !== 'freighter') return err(409, 'wrong_class', 'only freighters can haul trade shipments');
  if (ship.status !== 'active') return err(409, 'ship_dead', 'that freighter is gone');

  const busyRoute = await env.DB
    .prepare('SELECT 1 AS x FROM game_trade_routes WHERE ship_id = ? AND cancelled_at_tick IS NULL LIMIT 1')
    .bind(shipId).first();
  if (busyRoute) return err(409, 'on_route', 'that freighter is running a trade route — cancel the route first');
  const busyDelivery = await env.DB
    .prepare('SELECT 1 AS x FROM trade_deliveries WHERE ship_id = ? AND resolved_at_tick IS NULL AND id != ? LIMIT 1')
    .bind(shipId, deliveryId).first();
  if (busyDelivery) return err(409, 'on_delivery', 'that freighter is already hauling another shipment');
  const inFlight = await env.DB
    .prepare("SELECT 1 AS x FROM game_ship_nodes WHERE ship_id = ? AND status IN ('committed','in_transit') LIMIT 1")
    .bind(shipId).first();
  if (inFlight) return err(409, 'in_transit', 'that freighter is mid-burn — wait for it to arrive');

  // Destination must be a live collector of the RECIPIENT.
  const destOk = await env.DB
    .prepare(
      `SELECT 1 AS x FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.body_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL
          AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL LIMIT 1`,
    )
    .bind(gameId, destBodyId, delivery.recipient_faction_id)
    .first();
  if (!destOk) return err(409, 'no_dest_collector', 'the recipient has no terraformed world there');

  // Pickup: the freighter's current body if the sender has a collector
  // on it (instant load next tick), else the sender's capital — which
  // always has one (seeded + migration 0041 backfill). A faction that
  // somehow lost every collector including its capital can't ship.
  let pickupBodyId = null;
  const hereOk = await env.DB
    .prepare(
      `SELECT 1 AS x FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.body_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL
          AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL LIMIT 1`,
    )
    .bind(gameId, ship.parent_body_id, caller.id)
    .first();
  if (hereOk) {
    pickupBodyId = ship.parent_body_id;
  } else {
    const anyCollector = await env.DB
      .prepare(
        `SELECT s.body_id,
                CASE WHEN s.body_id = ? THEN 0 ELSE 1 END AS pref
           FROM game_settlements s
           JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
          WHERE s.game_id = ? AND s.owner_faction_id = ?
            AND b.terraformed_at_tick IS NOT NULL
            AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL
          ORDER BY pref LIMIT 1`,
      )
      .bind(caller.capital_body_id, gameId, caller.id)
      .first();
    if (!anyCollector) return err(409, 'no_pickup_collector', 'you have no terraformed world to load from');
    pickupBodyId = anyCollector.body_id;
  }

  await env.DB
    .prepare(
      `UPDATE trade_deliveries
          SET ship_id = ?, pickup_body_id = ?, dest_body_id = ?, status = 'to_pickup'
        WHERE id = ? AND loaded = 0`,
    )
    .bind(shipId, pickupBodyId, destBodyId, deliveryId)
    .run();

  return json({ ok: true, pickup_body_id: pickupBodyId, dest_body_id: destBodyId });
}

// ============================================================
// STANDING AGREEMENTS
//
// An agreement is the contract; a route is one leg of it actually being
// flown. The two are separate because the contract exists from the
// moment it is accepted, while a leg cannot exist until its owner names
// a freighter — game_trade_routes has required origin/dest bodies, and
// neither is knowable before a ship and a collector are chosen.
//
// So the flow is: accept (agreement appears, both sides see the terms)
// -> commission (each sender picks a freighter, once) -> it runs until
// something stops it.
// ============================================================

/** Shape an agreement for the client, from the caller's point of view.
 *  `mine`/`theirs` spare the UI from working out whether the caller is
 *  side A or side B on every single render. */
function agreementRowToJson(row, callerFactionId, legs) {
  const iAmA = row.faction_a_id === callerFactionId;
  const mineKey = iAmA ? 'a' : 'b';
  const theirsKey = iAmA ? 'b' : 'a';
  const pick = (k) => ({
    metal: row[`${k}_metal`], fuel: row[`${k}_fuel`],
    gold: row[`${k}_gold`], science: row[`${k}_science`],
  });
  return {
    id: row.id,
    game_id: row.game_id,
    partner_faction_id: iAmA ? row.faction_b_id : row.faction_a_id,
    i_send: pick(mineKey),
    i_receive: pick(theirsKey),
    // Receive-side skim, so the caller's rate applies to what they get.
    my_tariff_pct: iAmA ? row.a_tariff_pct : row.b_tariff_pct,
    status: row.status,
    ended_reason: row.ended_reason ?? null,
    ended_at_tick: row.ended_at_tick ?? null,
    created_at_tick: row.created_at_tick,
    source_offer_id: row.source_offer_id ?? null,
    legs: (legs ?? []).map(l => ({
      id: l.id,
      sender_faction_id: l.owner_faction_id,
      ship_id: l.ship_id,
      origin_body_id: l.origin_body_id,
      dest_body_id: l.dest_body_id,
      status: l.status,
      loops_completed: Number(l.loops_completed ?? 0),
      mine: l.owner_faction_id === callerFactionId,
      // A folded lane hauls for BOTH parties, so "mine" stops meaning
      // "the only route my goods travel on".
      consolidated: Number(l.consolidated ?? 0) === 1,
      stalled_since_tick: l.stalled_since_tick ?? null,
      carriers: (() => {
        try {
          const arr = JSON.parse(l.carriers_json || '[]');
          return arr.filter(c => c && c.ship_id).map(c => ({
            ship_id: c.ship_id,
            name: c.name ?? null,
            mine: c.owner === callerFactionId,
          }));
        } catch { return []; }
      })(),
    })),
  };
}

/** GET /trade-agreements/:agreementId/options — freighter + destination
 *  choices for commissioning the caller's leg. Same queries as the
 *  one-shot delivery-options endpoint, keyed off the agreement's partner
 *  instead of a delivery row's recipient. */
async function handleAgreementOptions(_req, env, { session, params }) {
  const { gameId, agreementId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const ag = await env.DB
    .prepare(`SELECT * FROM trade_agreements WHERE id = ? AND game_id = ?`)
    .bind(agreementId, gameId).first();
  if (!ag) return err(404, 'not_found', 'agreement not found');
  if (ag.faction_a_id !== caller.id && ag.faction_b_id !== caller.id) {
    return err(403, 'not_a_party', 'you are not party to that agreement');
  }
  const partnerId = ag.faction_a_id === caller.id ? ag.faction_b_id : ag.faction_a_id;

  const targets = (await env.DB
    .prepare(
      `SELECT DISTINCT s.body_id, b.name AS body_name
         FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL AND s.destroyed_at_tick IS NULL
          AND b.destroyed_at_tick IS NULL`,
    )
    .bind(gameId, partnerId)
    .all()).results ?? [];

  const freighters = (await env.DB
    .prepare(
      `SELECT sh.id, sh.name, sh.parent_body_id
         FROM game_ships sh
        WHERE sh.game_id = ? AND sh.owner_faction_id = ?
          AND sh.ship_class = 'freighter' AND sh.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM game_trade_routes r
             WHERE r.ship_id = sh.id AND r.cancelled_at_tick IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM trade_deliveries d
             WHERE d.ship_id = sh.id AND d.resolved_at_tick IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM game_ship_nodes n
             WHERE n.ship_id = sh.id AND n.status IN ('committed','in_transit'))`,
    )
    .bind(gameId, caller.id)
    .all()).results ?? [];

  const myCollectors = new Set(
    ((await env.DB
      .prepare(
        `SELECT DISTINCT s.body_id FROM game_settlements s
           JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
          WHERE s.game_id = ? AND s.owner_faction_id = ?
            AND b.terraformed_at_tick IS NOT NULL
            AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL`,
      )
      .bind(gameId, caller.id)
      .all()).results ?? []).map(r => r.body_id),
  );

  return json({
    targets,
    freighters: freighters.map(f => ({
      id: f.id, name: f.name, body_id: f.parent_body_id,
      at_collector: myCollectors.has(f.parent_body_id),
    })),
  });
}

async function handleListAgreements(req, env, { url, session, params }) {
  const { gameId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const includeEnded = url.searchParams.get('include_ended') === '1';
  const rows = (await env.DB
    .prepare(
      `SELECT * FROM trade_agreements
        WHERE game_id = ? AND (faction_a_id = ? OR faction_b_id = ?)
          ${includeEnded ? '' : "AND status = 'active'"}
        ORDER BY created_at_tick DESC`,
    )
    .bind(gameId, caller.id, caller.id)
    .all()).results ?? [];
  if (rows.length === 0) return json({ agreements: [] });

  // One query for every leg, then bucketed — N agreements must not mean
  // N round trips on a panel that polls.
  const legRows = (await env.DB
    .prepare(
      // consolidated + the crew, because the panel's whole model is
      // wrong without them: a folded lane serves BOTH directions on one
      // route, so a card reasoning in "my leg / their leg" reports the
      // partner as owing a freighter when their goods are already riding
      // yours. The crew names let it say which hulls fly it.
      `SELECT r.id, r.agreement_id, r.owner_faction_id, r.ship_id, r.origin_body_id,
              r.dest_body_id, r.status, r.loops_completed, r.consolidated,
              r.stalled_since_tick,
              (SELECT json_group_array(json_object(
                        'ship_id', c.ship_id,
                        'name', (SELECT name FROM game_ships WHERE id = c.ship_id),
                        'owner', (SELECT owner_faction_id FROM game_ships WHERE id = c.ship_id)))
                 FROM game_trade_route_ships c
                WHERE c.route_id = r.id AND c.role = 'carrier') AS carriers_json
         FROM game_trade_routes r
        WHERE r.game_id = ? AND r.agreement_id IS NOT NULL AND r.cancelled_at_tick IS NULL`,
    )
    .bind(gameId)
    .all()).results ?? [];
  const byAgreement = new Map();
  for (const l of legRows) {
    if (!byAgreement.has(l.agreement_id)) byAgreement.set(l.agreement_id, []);
    byAgreement.get(l.agreement_id).push(l);
  }

  return json({
    agreements: rows.map(r => agreementRowToJson(r, caller.id, byAgreement.get(r.id))),
  });
}

/**
 * Commission the caller's leg: pin a freighter and start the loop.
 *
 * Deliberately reuses the pickup/dest rules from handleAssignDelivery
 * rather than inventing new ones — same collector requirements, same
 * "is this freighter busy" checks. A player who has assigned a one-shot
 * shipment already knows this interaction.
 */
async function handleCommissionLeg(req, env, { session, params }) {
  const { gameId, agreementId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const body = await readJson(req);
  if (!body || typeof body !== 'object') return err(400, 'bad_request', 'invalid body');
  const shipId = String(body.ship_id ?? '');
  const destBodyId = String(body.dest_body_id ?? '');
  if (!shipId) return err(400, 'bad_request', 'ship_id required');
  if (!destBodyId) return err(400, 'bad_request', 'dest_body_id required');

  const ag = await env.DB
    .prepare(`SELECT * FROM trade_agreements WHERE id = ? AND game_id = ?`)
    .bind(agreementId, gameId).first();
  if (!ag) return err(404, 'not_found', 'agreement not found');
  if (ag.status !== 'active') return err(409, 'ended', 'that agreement has ended');
  const iAmA = ag.faction_a_id === caller.id;
  if (!iAmA && ag.faction_b_id !== caller.id) {
    return err(403, 'not_a_party', 'you are not party to that agreement');
  }
  const partnerId = iAmA ? ag.faction_b_id : ag.faction_a_id;

  // What the caller ships per run. A side that ships nothing has no leg
  // to commission — it only receives.
  const k = iAmA ? 'a' : 'b';
  const perRun = {
    metal: Number(ag[`${k}_metal`] ?? 0), fuel: Number(ag[`${k}_fuel`] ?? 0),
    gold: Number(ag[`${k}_gold`] ?? 0), science: Number(ag[`${k}_science`] ?? 0),
  };
  if (perRun.metal + perRun.fuel + perRun.gold + perRun.science <= 0) {
    return err(409, 'nothing_to_ship', 'your side of this agreement ships nothing');
  }

  const existing = await env.DB
    .prepare(
      `SELECT id FROM game_trade_routes
        WHERE agreement_id = ? AND owner_faction_id = ? AND cancelled_at_tick IS NULL`,
    )
    .bind(agreementId, caller.id).first();
  if (existing) return err(409, 'already_running', 'your leg is already running — cancel it to re-crew');

  // IS THE DEAL ALREADY FLYING AS ONE LANE? A folded lane is owned by
  // whichever side leads it, so the check above — which only looks for a
  // leg the CALLER owns — sails straight past it and opens a second,
  // one-way route beside the circuit that already does both directions.
  // Join the lane instead: the hull then collects and delivers at BOTH
  // ends, which is the entire point of having folded it.
  const folded = await env.DB
    .prepare(
      `SELECT id FROM game_trade_routes
        WHERE agreement_id = ? AND consolidated = 1 AND cancelled_at_tick IS NULL
        LIMIT 1`,
    )
    .bind(agreementId).first();

  const ship = await env.DB
    .prepare(
      `SELECT id, owner_faction_id, ship_class, status, parent_body_id
         FROM game_ships WHERE id = ? AND game_id = ?`,
    )
    .bind(shipId, gameId).first();
  if (!ship) return err(404, 'not_found', 'ship not found');
  if (ship.owner_faction_id !== caller.id) return err(403, 'not_owner', 'not your ship');
  if (ship.ship_class !== 'freighter') return err(409, 'wrong_class', 'only freighters can haul trade');
  if (ship.status !== 'active') return err(409, 'ship_dead', 'that freighter is gone');

  const busyRoute = await env.DB
    .prepare('SELECT 1 AS x FROM game_trade_routes WHERE ship_id = ? AND cancelled_at_tick IS NULL LIMIT 1')
    .bind(shipId).first();
  if (busyRoute) return err(409, 'on_route', 'that freighter is already running a route');
  const busyDelivery = await env.DB
    .prepare('SELECT 1 AS x FROM trade_deliveries WHERE ship_id = ? AND resolved_at_tick IS NULL LIMIT 1')
    .bind(shipId).first();
  if (busyDelivery) return err(409, 'on_delivery', 'that freighter is hauling a one-off shipment');
  const inFlight = await env.DB
    .prepare("SELECT 1 AS x FROM game_ship_nodes WHERE ship_id = ? AND status IN ('committed','in_transit') LIMIT 1")
    .bind(shipId).first();
  if (inFlight) return err(409, 'in_transit', 'that freighter is mid-burn — wait for it to arrive');

  // The lane already exists and already runs both directions — the hull
  // joins it rather than opening a rival leg. dest_body_id is ignored
  // here on purpose: the folded circuit's stops are already set, and
  // honouring a one-way destination would be re-splitting what the fold
  // just joined.
  if (folded) {
    const { joinConsolidatedLane } = await import('./tradeRoutesV2.js');
    const tickNow = Number((await env.DB
      .prepare('SELECT current_tick FROM games WHERE id = ?').bind(gameId).first())?.current_tick ?? 0);
    const joined = await joinConsolidatedLane(env, gameId, folded.id, ship.id, tickNow);
    if (joined.error) return joined.error;
    return json({
      ok: true, route_id: folded.id, joined_consolidated: true,
      dispatched: joined.dispatched ?? false,
    });
  }

  // Destination must be a live collector belonging to the PARTNER.
  const destOk = await env.DB
    .prepare(
      `SELECT 1 AS x FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.body_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL
          AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL LIMIT 1`,
    )
    .bind(gameId, destBodyId, partnerId).first();
  if (!destOk) return err(409, 'no_dest_collector', 'your partner has no terraformed world there');

  // Origin: prefer where the freighter already sits, else the capital.
  let originBodyId = null;
  const hereOk = await env.DB
    .prepare(
      `SELECT 1 AS x FROM game_settlements s
         JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
        WHERE s.game_id = ? AND s.body_id = ? AND s.owner_faction_id = ?
          AND b.terraformed_at_tick IS NOT NULL
          AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL LIMIT 1`,
    )
    .bind(gameId, ship.parent_body_id, caller.id).first();
  if (hereOk) {
    originBodyId = ship.parent_body_id;
  } else {
    const anyCollector = await env.DB
      .prepare(
        `SELECT s.body_id, CASE WHEN s.body_id = ? THEN 0 ELSE 1 END AS pref
           FROM game_settlements s
           JOIN game_bodies b ON b.id = s.body_id AND b.game_id = s.game_id
          WHERE s.game_id = ? AND s.owner_faction_id = ?
            AND b.terraformed_at_tick IS NOT NULL
            AND s.destroyed_at_tick IS NULL AND b.destroyed_at_tick IS NULL
          ORDER BY pref LIMIT 1`,
      )
      .bind(caller.capital_body_id, gameId, caller.id).first();
    if (!anyCollector) return err(409, 'no_pickup_collector', 'you have no terraformed world to load from');
    originBodyId = anyCollector.body_id;
  }

  // status 'returning' means "head to origin and load" — the same entry
  // state a fresh self-haul route uses, so the freighter starts by
  // going to collect rather than by pretending it is already loaded.
  const routeId = newId();
  await env.DB
    .prepare(
      `INSERT INTO game_trade_routes
         (id, game_id, owner_faction_id, ship_id, origin_body_id, dest_body_id,
          status, counterparty_faction_id, agreement_id, tariff_pct,
          per_run_metal, per_run_fuel, per_run_gold, per_run_science,
          created_at_tick)
       VALUES (?, ?, ?, ?, ?, ?, 'returning', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      routeId, gameId, caller.id, shipId, originBodyId, destBodyId,
      partnerId, agreementId,
      // The tariff on this leg is the RECIPIENT's rate — the partner
      // pays it on what they receive from us.
      Math.round(Number(iAmA ? ag.b_tariff_pct : ag.a_tariff_pct) || 0),
      perRun.metal, perRun.fuel, perRun.gold, perRun.science,
      (await loadGame(env, gameId))?.current_tick ?? 0,
    )
    .run();

  // TRADE V2 (0089): every route carries its itinerary + crew rows now,
  // agreement legs included — the Trade tab and the stall machinery
  // read them for every kind.
  const nowTick = (await loadGame(env, gameId))?.current_tick ?? 0;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO game_trade_route_stops (id, game_id, route_id, sequence, body_id, action)
       VALUES (?, ?, ?, 0, ?, 'pickup')`,
    ).bind(routeId + ':s0', gameId, routeId, originBodyId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO game_trade_route_stops (id, game_id, route_id, sequence, body_id, action)
       VALUES (?, ?, ?, 1, ?, 'dropoff')`,
    ).bind(routeId + ':s1', gameId, routeId, destBodyId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO game_trade_route_ships
         (id, game_id, route_id, ship_id, role, next_stop_seq, added_at_tick)
       VALUES (?, ?, ?, ?, 'carrier', 0, ?)`,
    ).bind(routeId + ':c0', gameId, routeId, shipId, nowTick),
  ]);

  return json({ ok: true, route_id: routeId, origin_body_id: originBodyId, dest_body_id: destBodyId });
}

/** Either party may call the whole deal off; both legs stop. */
async function handleCancelAgreement(_req, env, { session, params }) {
  const { gameId, agreementId } = params;
  if (!GAME_ID_RE.test(gameId)) return err(400, 'bad_request', 'invalid game id');
  const caller = await callerFaction(env, gameId, session.user_id);
  if (!caller) return err(403, 'not_a_faction', 'you do not own a faction in this game');

  const ag = await env.DB
    .prepare(`SELECT * FROM trade_agreements WHERE id = ? AND game_id = ?`)
    .bind(agreementId, gameId).first();
  if (!ag) return err(404, 'not_found', 'agreement not found');
  if (ag.faction_a_id !== caller.id && ag.faction_b_id !== caller.id) {
    return err(403, 'not_a_party', 'you are not party to that agreement');
  }
  if (ag.status !== 'active') return json({ ok: true, already_ended: true });

  const tick = (await loadGame(env, gameId))?.current_tick ?? 0;
  const { endAgreement } = await import('./tradeAgreements.js');
  await endAgreement(env, gameId, ag, 'cancelled', tick, { byFactionId: caller.id });
  return json({ ok: true });
}

export const routes = [
  {
    method: 'GET',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trade-agreements$/,
    auth: 'required',
    handle: handleListAgreements,
  },
  {
    method: 'GET',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trade-agreements\/(?<agreementId>[^/]+)\/options$/,
    auth: 'required',
    handle: handleAgreementOptions,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trade-agreements\/(?<agreementId>[^/]+)\/commission$/,
    auth: 'required',
    handle: handleCommissionLeg,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trade-agreements\/(?<agreementId>[^/]+)\/cancel$/,
    auth: 'required',
    handle: handleCancelAgreement,
  },
  {
    method: 'GET',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/delivery-options$/,
    auth: 'required',
    handle: handleDeliveryOptions,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/deliveries\/(?<deliveryId>[^/]+)\/assign$/,
    auth: 'required',
    handle: handleAssignDelivery,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades$/,
    auth: 'required',
    handle: handlePropose,
  },
  {
    method: 'GET',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades$/,
    auth: 'required',
    handle: handleList,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/accept$/,
    auth: 'required',
    handle: handleAccept,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/decline$/,
    auth: 'required',
    handle: handleDecline,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/cancel$/,
    auth: 'required',
    handle: handleCancel,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/trades\/(?<tradeId>[^/]+)\/counter$/,
    auth: 'required',
    handle: handleCounter,
  },
  {
    method: 'GET',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/pacts$/,
    auth: 'required',
    handle: handleListPacts,
  },
  {
    method: 'POST',
    pattern: /^\/api\/games\/(?<gameId>[^/]+)\/treaties\/(?<treatyId>[^/]+)\/break$/,
    auth: 'required',
    handle: handleBreakTreaty,
  },
];
