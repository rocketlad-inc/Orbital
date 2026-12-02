// ============================================================
// WHERE A ROOM RUNS. Every stub for a game room comes from here.
//
// D1 is in Eastern North America (ENAM). A Durable Object is created near
// whoever touches it first, and a tick awaits its database queries one
// after another (a quiet tick is about 130 of them), so a room in Sydney
// paid a round trip across the planet for each: on 2026-12-01 prod ticks
// averaged 5 s beside the database, 12-23 s in Europe, 24-45 s in
// Singapore and 109 s in Sydney, and a room is billed for all of it.
//
// The hint places the room beside the database instead. Cloudflare reads
// it only when the object is first created, so EVERY get must carry it
// (whichever call comes first decides), and rooms that already exist stay
// where they are.
// ============================================================

export const ROOM_LOCATION_HINT = 'enam';

export function roomStub(env, gameId) {
  return env.ROOM.get(env.ROOM.idFromName(gameId), { locationHint: ROOM_LOCATION_HINT });
}
