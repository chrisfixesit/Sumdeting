// Pure client helpers for cross-device progress. No browser globals at import
// time: storage and fetch are injected so everything is testable in Node.

const MASTERY_ANON = "mathmentor.mastery.v1";
const PREFS_ANON = "mathmentor.prefs.v1";
const SESSION_KEY = "mathmentor.session.v1";
const ACTIVE_PROFILE_KEY = "sumdeting.activeProfile";
const QUEUE_PREFIX = "sumdeting.queue.";
const BATCH = 100;

/** Build a POST helper: (path, body) -> { ok, status, data }. Never throws. */
export function createApi({ fetchImpl, sha256Hex, base = "/api/account" }) {
  return async (path, body = {}) => {
    try {
      const payload = JSON.stringify(body);
      const r = await fetchImpl(base + path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "x-amz-content-sha256": await sha256Hex(payload) },
        body: payload,
      });
      let data = null;
      try { data = await r.json(); } catch { /* empty or non-JSON body */ }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    }
  };
}

/**
 * Fire-and-forget POST that can outlive the page (pagehide). Synchronous: the
 * keepalive fetch has started when this returns. `sha` is the precomputed hex
 * SHA-256 of `payload` (hashing is async, too late during unload).
 */
export function sendKeepalive({ fetchImpl, path, payload, sha, base = "/api/account" }) {
  try {
    const p = fetchImpl(base + path, {
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
      headers: { "Content-Type": "application/json", "x-amz-content-sha256": sha },
      body: payload,
    });
    p?.catch?.(() => { /* best effort */ });
    return true;
  } catch {
    return false;
  }
}

/** Persistent per-profile event queue stored at sumdeting.queue.<pid>. */
export function createQueue(storage, pid) {
  const key = QUEUE_PREFIX + pid;
  const read = () => {
    try {
      const v = JSON.parse(storage.getItem(key));
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  };
  const write = (items) => {
    try {
      if (items.length) storage.setItem(key, JSON.stringify(items));
      else storage.removeItem(key);
    } catch { /* storage full or blocked: events stay in memory-less limbo, local state is unaffected */ }
  };
  return {
    push(event) { write([...read(), event]); },
    size() { return read().length; },
    /**
     * Send up to 100 events. 200 -> 'ok' (sent events removed); 401 -> 'signedOut'
     * (kept); 404/403 -> 'gone' (dropped); 0/429/5xx -> 'retry' (kept). A 400 means
     * the batch itself is bad: drop the sent batch, warn, and return 'retry' only
     * if items remain, else 'ok'. Practice keeps pushing while the request is in
     * flight, so removal re-reads the queue and drops only the sent ids.
     */
    async flush(api) {
      const items = read();
      if (!items.length) return "ok";
      const sent = items.slice(0, BATCH);
      const { ok, status } = await api("/progress/sync", { profileId: pid, events: sent });
      const dropSent = () => {
        const ids = new Set(sent.map((e) => e?.id));
        const rest = read().filter((e) => !ids.has(e?.id));
        write(rest);
        return rest;
      };
      if (ok) { dropSent(); return "ok"; }
      if (status === 401) return "signedOut";
      if (status === 404 || status === 403) { write([]); return "gone"; }
      if (status === 400) {
        console.warn("progress sync: dropping rejected batch of", sent.length);
        return dropSent().length ? "retry" : "ok";
      }
      return "retry";
    },
  };
}

const readJson = (storage, key) => {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
};

/** True if the signed-out mastery blob has any attempts, solves or a streak. */
export function hasAnonymousProgress(storage) {
  const m = readJson(storage, MASTERY_ANON);
  if (!m || typeof m !== "object") return false;
  if ((m.streak?.count ?? 0) > 0) return true;
  return Object.values(m.topics ?? {}).some((t) => (t?.attempted ?? 0) + (t?.solved ?? 0) > 0);
}

/** Read the signed-out mastery and prefs blobs (null when absent or corrupt). */
export function readAnonymous(storage) {
  return { mastery: readJson(storage, MASTERY_ANON), prefs: readJson(storage, PREFS_ANON) };
}

/**
 * The signed-out prefs to send with a merge into `profile`: only when they are
 * for the level the profile was set up with. Otherwise null, so a device last
 * used at another level cannot move the profile there (#81).
 */
export function prefsForProfile(prefs, profile) {
  return prefs && profile?.level && prefs.level === profile.level ? prefs : null;
}

/**
 * Remove a profile's queued prefs events that are for another level than `level`
 * (the profile's level was just changed, so sending them would undo that, #81).
 */
export function dropQueuedPrefs(storage, pid, level) {
  const key = QUEUE_PREFIX + pid;
  let items;
  try { items = JSON.parse(storage.getItem(key)); } catch { return; }
  if (!Array.isArray(items)) return;
  const rest = items.filter((e) => !(e?.type === "prefs" && e.level !== level));
  if (rest.length === items.length) return;
  try {
    if (rest.length) storage.setItem(key, JSON.stringify(rest));
    else storage.removeItem(key);
  } catch { /* storage blocked: the queue stays as it was */ }
}

/** Remove the signed-out mastery and prefs blobs. */
export function clearAnonymous(storage) {
  storage.removeItem(MASTERY_ANON);
  storage.removeItem(PREFS_ANON);
}

/** Remove all per-profile caches, the chat session and the active-profile marker. */
export function clearProfileCaches(storage) {
  const doomed = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && (k.startsWith("mathmentor.mastery.") || k.startsWith("mathmentor.prefs.") || k.startsWith(QUEUE_PREFIX))
      && k !== MASTERY_ANON && k !== PREFS_ANON) doomed.push(k);
  }
  for (const k of doomed) storage.removeItem(k);
  storage.removeItem(SESSION_KEY);
  storage.removeItem(ACTIVE_PROFILE_KEY);
}

const LABELS = { hard: "Finding it hard", confident: "Confident", getting_there: "Getting there" };
/** Human label for a topic status. */
export const statusLabel = (status) => LABELS[status] ?? "";

/** The UTC day ('YYYY-MM-DD') `offsetDays` before `now`. Progress events carry UTC days. */
export const isoDay = (offsetDays = 0, now = Date.now()) => new Date(now - offsetDays * 86400e3).toISOString().slice(0, 10);

/** "last practised today" / "yesterday" / "<date>", or "not practised yet" for anything that isn't a day. */
export function lastPractisedText(day, now = Date.now()) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "not practised yet";
  if (day === isoDay(0, now)) return "last practised today";
  if (day === isoDay(1, now)) return "last practised yesterday";
  const when = new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  });
  return `last practised ${when}`;
}

/** Two upper-case initials from first and last name. */
export const initials = (first, last) =>
  ((first ?? "").trim()[0] ?? "").toUpperCase() + ((last ?? "").trim()[0] ?? "").toUpperCase();

/** Read the token from a "#signin=<token>" hash, else null. */
export function parseSigninFragment(hash) {
  const m = /^#signin=([^&]+)$/.exec(hash ?? "");
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return null; }
}

/** Fresh id for /progress/merge. */
export const newMergeId = () => crypto.randomUUID();

/** Clamp a hint/turn count to an integer 0..99 (the server's limit). */
export const clampCount = (n) => Math.min(99, Math.max(0, Math.trunc(Number(n)) || 0));
