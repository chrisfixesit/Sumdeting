import { applyEvents, mergeProgress } from "./progress.mjs";
import { LEVELS } from "./profiles.mjs";
import { httpError } from "./http.mjs";
import { ConditionFailed } from "./table.mjs";

const MAX_EVENTS = 100;
const MAX_TOPICS = 100;
const MAX_HIST = 50;
const MAX_MASTERY_BYTES = 32768;
const MAX_STR = 60;
const MAX_DAYS = 800;
const DAY_MS = 86400e3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const bad = () => httpError("bad_request");

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v, max) => typeof v === "string" && v.length <= max;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const isNameStr = (v) => isStr(v, MAX_STR) && v.length >= 1 && !RESERVED.has(v);
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isSmall = (v) => Number.isInteger(v) && v >= 0 && v <= 99;

function isDate(v) {
  if (typeof v !== "string" || !DATE_RE.test(v)) return false;
  const t = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === v;
}

/** Latest acceptable day: tomorrow in UTC, so devices ahead of UTC still sync. */
const latestDay = (now) => new Date(now + DAY_MS).toISOString().slice(0, 10);

/**
 * Bound what one profile can store: a batch that adds topics beyond 100 is
 * rejected; beyond 800 practice days, the oldest days are dropped.
 */
export function capProgress(prev, next) {
  const before = Object.keys(prev?.topics ?? {}).length;
  const after = Object.keys(next.topics).length;
  if (after > MAX_TOPICS && after > before) throw bad();
  const days = Object.keys(next.days);
  if (days.length > MAX_DAYS) {
    days.sort();
    for (const d of days.slice(0, days.length - MAX_DAYS)) delete next.days[d];
  }
  return next;
}

/**
 * One sync event, cleaned, or null when it is malformed (the caller skips it, so
 * one bad event never costs the rest of the batch). A date later than tomorrow
 * means the device clock is ahead: it is clamped to tomorrow rather than lost.
 */
function cleanEvent(ev, latest) {
  try {
    return cleanEventStrict(ev, latest);
  } catch {
    return null;
  }
}

const clampDay = (d, latest) => (d > latest ? latest : d);

function cleanEventStrict(ev, latest) {
  if (!isObject(ev) || !isStr(ev.id, 64) || ev.id.length < 1) throw bad();
  const { id, type } = ev;
  if (type === "outcome") {
    if (!isNameStr(ev.topic) || typeof ev.ok !== "boolean") throw bad();
    if (!isSmall(ev.hints) || !isSmall(ev.turns) || !isDate(ev.d)) throw bad();
    return { id, type, topic: ev.topic, ok: ev.ok, hints: ev.hints, turns: ev.turns, d: clampDay(ev.d, latest) };
  }
  if (type === "activity") {
    if (ev.topic !== null && !isNameStr(ev.topic)) throw bad();
    if (typeof ev.solved !== "boolean" || !isDate(ev.d)) throw bad();
    return { id, type, topic: ev.topic, solved: ev.solved, d: clampDay(ev.d, latest) };
  }
  if (type === "prefs") {
    if (!isStr(ev.level, MAX_STR) || !isStr(ev.topic, MAX_STR) || !isStr(ev.duration, MAX_STR)) throw bad();
    if (ev.level !== "" && !LEVELS.includes(ev.level)) throw bad();
    const out = { id, type, level: ev.level, topic: ev.topic, duration: ev.duration };
    if (ev.profileLevel !== undefined) {
      if (!LEVELS.includes(ev.profileLevel)) throw bad();
      out.profileLevel = ev.profileLevel;
    }
    return out;
  }
  throw bad();
}

function cleanHistEntry(h, latest) {
  if (!isObject(h) || !isDate(h.d) || h.d > latest || !isSmall(h.hints) || !isSmall(h.turns)) throw bad();
  if (!(h.ok === 0 || h.ok === 1 || typeof h.ok === "boolean")) throw bad();
  return { d: h.d, ok: h.ok ? 1 : 0, hints: h.hints, turns: h.turns };
}

function cleanMastery(m, latest) {
  if (m === null || m === undefined) return null;
  if (!isObject(m)) throw bad();
  let json;
  try {
    json = JSON.stringify(m);
  } catch {
    throw bad();
  }
  if (json.length >= MAX_MASTERY_BYTES || Buffer.byteLength(json) >= MAX_MASTERY_BYTES) throw bad();
  if (!isObject(m.topics) || !isObject(m.streak) || !isObject(m.days)) throw bad();
  const names = Object.keys(m.topics);
  if (names.length > MAX_TOPICS) throw bad();
  const topics = {};
  for (const name of names) {
    const t = m.topics[name];
    if (!isNameStr(name) || !isObject(t) || !isCount(t.attempted) || !isCount(t.solved)) throw bad();
    if (t.hist !== undefined && (!Array.isArray(t.hist) || t.hist.length > MAX_HIST)) throw bad();
    Object.defineProperty(topics, name, {
      value: { attempted: t.attempted, solved: t.solved, hist: (t.hist ?? []).map((h) => cleanHistEntry(h, latest)) },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (!isCount(m.streak.count)) throw bad();
  if (m.streak.last !== "" && (!isDate(m.streak.last) || m.streak.last > latest)) throw bad();
  const days = {};
  for (const [d, n] of Object.entries(m.days)) {
    if (!isDate(d) || d > latest || !isCount(n)) throw bad();
    Object.defineProperty(days, d, { value: n, enumerable: true, writable: true, configurable: true });
  }
  return { topics, streak: { count: m.streak.count, last: m.streak.last }, days };
}

function cleanPrefs(p) {
  if (p === null || p === undefined) return null;
  if (!isObject(p)) throw bad();
  if (!isStr(p.level, MAX_STR) || !isStr(p.topic, MAX_STR) || !isStr(p.duration, MAX_STR)) throw bad();
  if (p.level !== "" && !LEVELS.includes(p.level)) throw bad();
  return { level: p.level, topic: p.topic, duration: p.duration };
}

/** Drop events that would add a topic once the profile already has 100 (sync skips them). */
function withinTopicCap(prev, events) {
  const known = new Set(Object.keys(prev?.topics ?? {}));
  return events.filter((e) => {
    if (e.type === "prefs" || e.topic === null || known.has(e.topic)) return true;
    if (known.size >= MAX_TOPICS) return false;
    known.add(e.topic);
    return true;
  });
}

const publicProgress = ({ appliedEventIds, ...rest }) => rest; // eslint-disable-line no-unused-vars

// Access check order is deliberate: strangers always see 404 so existence never leaks.
async function authorise(ctx) {
  const { repo } = ctx.deps;
  const { profileId } = ctx.req.body;
  if (typeof profileId !== "string" || !profileId) throw bad();
  const kind = await repo.getAccess(ctx.account.id, profileId);
  if (!kind) throw httpError("not_found");
  if (kind !== "owner" && kind !== "guardian") throw httpError("forbidden");
  const found = await repo.getProfileWithVersion(profileId);
  if (!found) throw httpError("not_found");
  if (found.profile.consentStatus === "awaiting_parent") throw httpError("awaiting_parent");
  return { pid: profileId, kind, profileVersion: found.version, level: found.profile.level };
}

const MAX_WRITE_TRIES = 5;

/**
 * Write progress only while the access check still holds (issue #21). The write is
 * conditional, in one transaction, on the profile's META version and the caller's
 * access kind seen by authorise(). If either changed in between, authorise() runs
 * again: a deleted profile, withdrawn or reverted consent, or revoked access then
 * gets the same 404/403 a fresh request would, which the client's queue drops. A
 * harmless change (a rename) or a concurrent progress write just retries.
 */
async function writeProgress(ctx, fn) {
  for (let attempt = 0; attempt < MAX_WRITE_TRIES; attempt++) {
    const { pid, kind, profileVersion, level } = await authorise(ctx);
    try {
      return await ctx.deps.repo.updateProgress(pid, (p) => fn(p, { level }), { accountId: ctx.account.id, kind, profileVersion });
    } catch (err) {
      if (!(err instanceof ConditionFailed || err?.name === "ConditionFailed")) throw err;
    }
  }
  throw new Error("Progress update conflict: too many concurrent writes");
}

export function register(router) {
  router.route("POST", "/progress/get", async (ctx) => {
    const { pid } = await authorise(ctx);
    const { progress } = await ctx.deps.repo.getProgress(pid);
    return { progress: publicProgress(progress) };
  });

  router.route("POST", "/progress/sync", async (ctx) => {
    const { events } = ctx.req.body;
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS) throw bad();
    const latest = latestDay(ctx.deps.now());
    const clean = events.map((ev) => cleanEvent(ev, latest)).filter(Boolean);
    let applied = 0;
    const next = await writeProgress(ctx, (p, { level }) => {
      const kept = withinTopicCap(p, clean);
      applied = kept.length;
      return capProgress(p, applyEvents(p, kept, { level }));
    });
    // skipped = events refused (malformed, or over the topic cap). A replayed id that was already
    // applied is not refused, so it doesn't count: the server holds it either way.
    return { progress: publicProgress(next), skipped: events.length - applied };
  });

  router.route("POST", "/progress/merge", async (ctx) => {
    const { local } = ctx.req.body;
    if (!isObject(local)) throw bad();
    const { mergeId } = ctx.req.body;
    if (!isStr(mergeId, 64) || mergeId.length < 1) throw bad();
    const clean = { mastery: cleanMastery(local.mastery, latestDay(ctx.deps.now())), prefs: cleanPrefs(local.prefs) };
    const next = await writeProgress(ctx, (p, profile) => {
      if ((p.appliedEventIds ?? []).includes(mergeId)) return p;
      const merged = capProgress(p, mergeProgress(p, clean, profile));
      merged.appliedEventIds = [...merged.appliedEventIds, mergeId].slice(-200);
      return merged;
    });
    return { progress: publicProgress(next) };
  });
}
