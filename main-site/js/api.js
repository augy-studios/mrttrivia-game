// The game API. Every rule, and every answer, lives on the server; this only
// carries requests.

const KEY_STORAGE = "mrttrivia.clientKey";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

// A random id tying this browser's requests to its own games. Not an
// identity: it grants nothing and is never shown.
function makeKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let memoryKey = null;

export function clientKey() {
  try {
    let key = localStorage.getItem(KEY_STORAGE);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(key ?? "")) {
      key = makeKey();
      localStorage.setItem(KEY_STORAGE, key);
    }
    return key;
  } catch {
    // Storage blocked: games still work for this page view.
    memoryKey ??= makeKey();
    return memoryKey;
  }
}

async function call(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, "offline", "Questions need a connection.");
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    // An HTML error page from the platform, not the API.
  }
  if (!response.ok) {
    throw new ApiError(response.status, data?.error ?? "server", data?.message);
  }
  return data;
}

export const api = {
  newRun: () => call("POST", "/api/run/new", { client_key: clientKey() }),
  // Ranked online matches: the host opens one (the reply has race_id), a guest
  // takes its own run in it, and asks for the host's questions by race id.
  newMatchRun: () => call("POST", "/api/run/new", { client_key: clientKey(), race: true }),
  joinMatchRun: (raceId) => call("POST", "/api/run/new", { client_key: clientKey(), race_id: raceId }),
  nextQuestion: (runId, raceId) =>
    call("POST", "/api/question/new", { run_id: runId, client_key: clientKey(), ...(raceId ? { race_id: raceId } : {}) }),
  answer: (questionId, index) =>
    call("POST", "/api/question/answer", { question_id: questionId, index, client_key: clientKey() }),
  // A miss: the clock ran out. Same reply as an answer.
  skip: (questionId) => call("POST", "/api/question/answer", { question_id: questionId, skip: true, client_key: clientKey() }),
  checkName: (name) => call("POST", "/api/leaderboard/name", { name }),
  submit: (runId, name) => call("POST", "/api/leaderboard/submit", { run_id: runId, name }),
  leaderboard: (board) => call("GET", `/api/leaderboard?board=${encodeURIComponent(board)}`),
};
