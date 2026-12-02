// A GAME ROOM MUST BE CREATED BESIDE THE DATABASE.
//
// Cloudflare reads a Durable Object's location hint only on the get that
// creates it, so a single bare env.ROOM.get anywhere can put a room on the
// far side of the world for the life of the game, where every one of its
// ~130 sequential tick queries crosses an ocean and the time is billed
// (worker/roomStub.js). Every stub comes from the helper.

import fs from 'fs';
import path from 'path';

const WORKER = path.resolve(__dirname, '../../..', 'worker');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.js$/.test(e.name) && !e.name.startsWith('_') ? [p] : [];
  });
}

describe('game rooms are placed beside the database', () => {
  it('no worker file gets a room stub except through roomStub.js', () => {
    const bare = sources(WORKER)
      .filter(f => path.basename(f) !== 'roomStub.js')
      .filter(f => /ROOM\s*\.\s*get\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(WORKER, f));
    expect(bare).toEqual([]);
  });

  it('the helper hints Eastern North America, where D1 is', () => {
    const src = fs.readFileSync(path.join(WORKER, 'roomStub.js'), 'utf8');
    expect(src).toMatch(/ROOM_LOCATION_HINT = 'enam'/);
    expect(src).toMatch(/\{ locationHint: ROOM_LOCATION_HINT \}/);
  });
});
