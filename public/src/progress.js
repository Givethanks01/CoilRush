// Player profile, XP levels and daily missions. Local-first; online.js mirrors it to the cloud.
import { mulberry32, hashStr, dayKey } from './rng.js';

export const GUEST_KEY = 'coilrush.profile.v1';
let KEY = GUEST_KEY;   // which local slot the current player's progress lives in
export const keyFor = user => (user ? 'coilrush.profile.u.' + user.id : GUEST_KEY);
export function useKey(k) { KEY = k || GUEST_KEY; }
export const currentKey = () => KEY;
export const SETTINGS = ['sound', 'music', 'musicVol', 'sfxVol', 'controls', 'graphics'];

export const defaultProfile = () => ({
  xp: 0, games: 0, eaten: 0,
  best: { endless: 0, daily: 0, zen: 0, blitz: 0 },
  dailyDay: '', dailyBest: 0,
  skin: 'ember', sound: true, music: true, musicVol: 70, sfxVol: 80, controls: 'dpad', graphics: 'auto',
  levels: { unlocked: 1, best: {}, stars: {} },
  history: [], records: {}, milestones: {}, bestByDay: {}, ratingByDay: {}, goal: { day: '', runs: 0 }, timePlayed: 0,
  streak: 0, lastDay: '',
  mission: { day: '', progress: {}, done: {} },
  updatedAt: 0,
});

export function loadLocal(key = KEY) {
  const p = defaultProfile();
  try {
    const d = JSON.parse(localStorage.getItem(key) || 'null');
    if (d && typeof d === 'object') return sanitize({ ...p, ...d, best: { ...p.best, ...(d.best || {}) } });
  } catch (e) {}
  return p;
}
export function saveLocal(p, key = KEY) {
  p.updatedAt = Date.now();
  try { localStorage.setItem(key, JSON.stringify(p)); } catch (e) {}
}
export function fromRemote(remote) {
  const d = defaultProfile();
  return sanitize({ ...d, ...remote, best: { ...d.best, ...(remote.best || {}) } });
}
export function sanitize(p) {
  const num = v => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  p.xp = num(p.xp); p.games = num(p.games); p.eaten = num(p.eaten); p.dailyBest = num(p.dailyBest);
  for (const k of ['endless', 'daily', 'zen', 'blitz']) p.best[k] = num(p.best[k]);
  if (!['dpad', 'stick', 'turn'].includes(p.controls)) p.controls = 'dpad';
  if (!['auto', 'high', 'smooth'].includes(p.graphics)) p.graphics = 'auto';
  p.streak = num(p.streak);
  if (typeof p.music !== 'boolean') p.music = true;
  const vol = (v, d) => (Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v))) : d);
  p.musicVol = vol(p.musicVol, 70); p.sfxVol = vol(p.sfxVol, 80);
  if (!p.levels || typeof p.levels !== 'object') p.levels = { unlocked: 1, best: {}, stars: {} };
  p.levels.unlocked = Math.max(1, Math.min(15, num(p.levels.unlocked) || 1));
  p.levels.best = p.levels.best || {}; p.levels.stars = p.levels.stars || {};
  if (!Array.isArray(p.history)) p.history = [];
  for (const k of ['records', 'milestones', 'bestByDay', 'ratingByDay']) if (!p[k] || typeof p[k] !== 'object') p[k] = {};
  if (!p.goal || typeof p.goal !== 'object') p.goal = { day: '', runs: 0 };
  p.timePlayed = num(p.timePlayed);
  if (!p.mission || typeof p.mission !== 'object') p.mission = { day: '', progress: {}, done: {} };
  p.mission.progress = p.mission.progress || {}; p.mission.done = p.mission.done || {};
  return p;
}

export function levelInfo(xp) {
  let level = 1, need = 150, rest = xp;
  while (rest >= need) { rest -= need; level++; need = 150 + (level - 1) * 75; }
  return { level, into: rest, need };
}

// Daily streak: call once per finished run. Returns bonus XP for the first run of a new day.
export function touchStreak(p, today, yesterday) {
  if (p.lastDay === today) return 0;
  p.streak = p.lastDay === yesterday ? p.streak + 1 : 1;
  p.lastDay = today;
  return Math.min(50, 10 * p.streak);
}

// kind "run": best single-run value counts. kind "day": summed across today's runs.
const POOL = [
  { id: 'eat40',    text: 'Eat 40 berries today',               target: 40,  xp: 80,  kind: 'day', stat: 'berries' },
  { id: 'combo5',   text: 'Reach a ×5 combo',                   target: 5,   xp: 100, kind: 'run', stat: 'maxCombo' },
  { id: 'score400', text: 'Score 400 in one run',               target: 400, xp: 120, kind: 'run', stat: 'score' },
  { id: 'gold3',    text: 'Catch 3 golden plums in one run',    target: 3,   xp: 100, kind: 'run', stat: 'goldens' },
  { id: 'live90',   text: 'Survive 90 seconds in one run',      target: 90,  xp: 90,  kind: 'run', stat: 'seconds' },
  { id: 'power2',   text: 'Use 2 power-ups in one run',         target: 2,   xp: 80,  kind: 'run', stat: 'powers' },
  { id: 'daily1',   text: 'Finish a Daily Run',                 target: 1,   xp: 60,  kind: 'day', stat: 'dailyRuns' },
  { id: 'speed6',   text: 'Reach speed 6',                      target: 6,   xp: 110, kind: 'run', stat: 'maxLevel' },
  { id: 'runs5',    text: 'Play 5 runs today',                  target: 5,   xp: 70,  kind: 'day', stat: 'runs' },
  { id: 'ghost1',   text: 'Slip through your own tail as a ghost', target: 1, xp: 90, kind: 'run', stat: 'ghostPasses' },
  { id: 'fever1',   text: 'Trigger Fever (hit a ×8 combo)',     target: 1,   xp: 140, kind: 'run', stat: 'fevers' },
  { id: 'close5',   text: 'Pull off 5 close calls near rocks',  target: 5,   xp: 100, kind: 'run', stat: 'closeCalls' },
  { id: 'len25',    text: 'Grow to length 25',                  target: 25,  xp: 100, kind: 'run', stat: 'length' },
];

export function todaysMissions(day = dayKey()) {
  const r = mulberry32(hashStr('missions:' + day)), pool = [...POOL], out = [];
  while (out.length < 3) out.push(pool.splice(Math.floor(r() * pool.length), 1)[0]);
  return out;
}

export function ensureDay(p) {
  const day = dayKey();
  if (p.mission.day !== day) p.mission = { day, progress: {}, done: {} };
  return todaysMissions(day);
}

export function missionValue(p, m, run) {
  const stored = p.mission.progress[m.id] || 0, v = run ? run[m.stat] || 0 : 0;
  return Math.min(m.target, m.kind === 'day' ? stored + v : Math.max(stored, v));
}

// Mark missions finished by the live run. Returns the ones newly completed (XP already added).
export function checkLive(p, missions, run) {
  const fresh = [];
  for (const m of missions) {
    if (p.mission.done[m.id]) continue;
    if (missionValue(p, m, run) >= m.target) { p.mission.done[m.id] = true; p.xp += m.xp; fresh.push(m); }
  }
  return fresh;
}

// Fold a finished run into stored progress.
export function commitRun(p, missions, run) {
  for (const m of missions) p.mission.progress[m.id] = missionValue(p, m, run);
  return checkLive(p, missions, null);
}

// ---------- progress & mastery ----------
export const MILESTONES = [100, 200, 500, 700, 1000];
export const DAILY_GOAL = 3;
const counts = m => m === 'endless' || m === 'daily';   // Zen and Levels don't count toward score records

// Skill rating: the average of your best 5 of your last 20 Endless / Daily runs. It rises as you improve
// and doesn't drop from one bad run.
export function skillRating(history) {
  const top = history.filter(h => counts(h.mode)).slice(-20).map(h => h.score).sort((a, b) => b - a).slice(0, 5);
  return top.length ? Math.round(top.reduce((a, b) => a + b, 0) / top.length) : 0;
}
function trim(obj, keep) { const ks = Object.keys(obj).sort(); for (const k of ks.slice(0, Math.max(0, ks.length - keep))) delete obj[k]; }

// Fold a finished run into the player's journey. Returns what changed, for the results screen.
export function recordRun(p, run, day = dayKey()) {
  const out = { records: [], milestones: [], ratingBefore: skillRating(p.history), ratingAfter: 0, avgBefore: 0 };
  const prev = p.history.filter(h => counts(h.mode)).slice(-10);
  out.avgBefore = prev.length ? Math.round(prev.reduce((a, h) => a + h.score, 0) / prev.length) : 0;
  p.history.push({ at: Date.now(), mode: run.mode, score: run.score, length: run.length, combo: run.combo, seconds: run.seconds });
  if (p.history.length > 60) p.history.splice(0, p.history.length - 60);
  p.timePlayed += Math.round(run.seconds);
  if (p.goal.day !== day) p.goal = { day, runs: 0 };
  p.goal.runs++;
  out.goalRuns = p.goal.runs; out.goalJustDone = p.goal.runs === DAILY_GOAL;
  if (counts(run.mode)) {
    const r = p.records, beat = (k, v, label, better = (a, b) => a > b) => { if (v > 0 && (r[k] == null || better(v, r[k]))) { if (r[k] != null) out.records.push(label); r[k] = v; } };
    beat('score', run.score, 'Best score');
    beat('length', run.length, 'Longest snake');
    beat('combo', run.combo, 'Best combo');
    beat('seconds', Math.round(run.seconds), 'Longest run');
    for (const m of [500, 1000]) if (run.cross && run.cross[m] != null) beat('fast' + m, run.cross[m], `Fastest to ${m.toLocaleString('en-US')}`, (a, b) => a < b);
    for (const m of MILESTONES) if (run.score >= m && !p.milestones[m]) { p.milestones[m] = day; out.milestones.push(m); }
    p.bestByDay[day] = Math.max(p.bestByDay[day] || 0, run.score); trim(p.bestByDay, 30);
  }
  out.ratingAfter = skillRating(p.history);
  p.ratingByDay[day] = out.ratingAfter; trim(p.ratingByDay, 30);
  return out;
}
export function lastDays(n, day = dayKey()) {
  const out = [], d = new Date(day + 'T00:00:00Z');
  for (let i = n - 1; i >= 0; i--) out.push(new Date(d.getTime() - i * 864e5).toISOString().slice(0, 10));
  return out;
}
