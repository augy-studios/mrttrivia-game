// Who may join a ranked online match, worked out from the runs already in it.
// Kept apart from the database calls in run/new.js and question/new.js so it
// can be tested alone.
//
// A match is the host's run plus up to MATCH_MAX_PLAYERS - 1 guests'. A guest's
// run is its own row, with its own client_key, so it is scored, submitted and
// checked like any other run; its questions are copies of the host's, in the
// host's order, so everyone answers the same ten.

import { HttpError } from "./http.js";

// The same cap as MAX_SIZE in api/match.js: the host and seven guests.
export const MATCH_MAX_PLAYERS = 8;

// A match is joined as it starts. Past this, the host's run is just an old
// game and a guest joining it would be handed questions long since played.
export const MATCH_FRESH_MS = 10 * 60 * 1000;

// `rows` are the match's runs, oldest first:
// { id, client_key, question_count, created_at, answered, score, finished }.
// Returns { existing } when this client already has a run in the match (a
// reload asking again gets the same one back, whatever the match's age: that
// is a seat it already holds, not a new join), or { question_count } for a new
// run copied from the host's.
export function planJoin(rows, key, now) {
  if (!rows.length) throw new HttpError(404, "no_match", "That match does not exist.");

  const mine = rows.find((row) => row.client_key === key);
  if (mine) return { existing: mine };

  const [host] = rows;
  if (now - Date.parse(host.created_at) > MATCH_FRESH_MS) {
    throw new HttpError(410, "match_over", "That match started too long ago to join.");
  }

  if (rows.length >= MATCH_MAX_PLAYERS) throw new HttpError(409, "match_full", "That match is full.");
  return { question_count: host.question_count };
}

// Whether `id` is among the first MATCH_MAX_PLAYERS rows. Two guests joining at
// the same moment can both pass planJoin; the one that did not make the cut
// takes its row back out.
export function holdsSeat(rows, id) {
  return rows.slice(0, MATCH_MAX_PLAYERS).some((row) => row.id === id);
}

// Where a run stands, for a player coming back to it after a reload: how many
// of its questions are answered, its score so far and whether it is over.
export function progressOf(row) {
  return { answered: row.answered ?? 0, run_score: row.score ?? 0, finished: row.finished === true };
}
