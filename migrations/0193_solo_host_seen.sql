-- Solo games pause when their player has been gone an hour (worker/trial.js
-- sweepIdleSolo). Games made before that never recorded when their player
-- was there: fill it from the player's latest session, once. Idempotent
-- (only fills blanks).
UPDATE games
   SET host_seen_ms = COALESCE(
         (SELECT MAX(s.last_seen_at) FROM game_factions f
            JOIN sessions s ON s.user_id = f.user_id
           WHERE f.game_id = games.id),
         started_at, created_at)
 WHERE solo = 1 AND status = 'active' AND host_seen_ms IS NULL;
