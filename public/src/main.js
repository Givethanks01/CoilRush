// App shell: state machine, game loop, input, HUD, panels. Wires engine + renderer + progress + online.
import { Game, autopilot, FX_DUR } from './game.js';
import { Renderer } from './render.js';
import { sfx, unlockAudio, setSound, setMusic, setMood, suspendAudio, setVolumes } from './audio.js';
import { LEVELS, starsFor } from './levels.js';
import * as P from './progress.js';
import { initOnline, avatarFor } from './online.js';
import { SKINS, POWER_INFO, MODES, VERSION } from './config.js';
import { makeShareCard } from './sharecard.js';
import { dayKey, hashStr, msUntilReset } from './rng.js';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// ---------- state ----------
// Progress lives in a separate local slot per signed-in account, so two people sharing a
// device never get each other's progress. Guests use the guest slot.
try { const a = JSON.parse(localStorage.getItem('coilrush.auth') || 'null'); if (a && a.user && a.user.id) P.useKey(P.keyFor(a.user)); } catch (e) {}
let profile = P.loadLocal();
let missions = P.ensureDay(profile);
setSound(profile.sound);
if (profile.music === undefined) profile.music = true;
setMusic(profile.music);
setVolumes(profile.musicVol / 100, profile.sfxVol / 100);
let online = null, onlineChecked = false;

const renderer = new Renderer($('board'));
let state = 'menu';          // menu | select | ready | playing | paused | dying | over
let curLevel = 1, selLevel = 1, levelResult = null;
let challenge = null;
let runCross = {}, runProgress = null;     // seconds into the run each milestone was crossed; journey result        // the challenge this run counts for: { id, target, opp, reach, doc }
let selMode = 'endless';
let game = null, mode = 'endless';
let demo = new Game('demo', (Math.random() * 2 ** 32) >>> 0);
let acc = 0, runTime = 0, readyT = 0, readyDur = 1050, dyingT = 0, overAt = 0, last = performance.now();
let runMissions = [];        // missions completed during this run
let xpBefore = 0, runStreakXp = 0;

// Coil Rush Plus is only active when the server has payments configured (Netlify + Stripe).
const FREE_LEVELS = 5;
const paywallOn = () => !!(online && online.payments && online.payments.enabled);
const isPlus = () => !!(online && online.isPlus);
const plusLocked = n => paywallOn() && !isPlus() && n > FREE_LEVELS;
const skin = () => {
  const s = SKINS.find(k => k.id === profile.skin);
  return s && !(s.plus && !isPlus()) ? s : SKINS[0];
};
const ranked = m => m === 'endless' || m === 'daily' || m === 'blitz';       // leaderboard
const missionMode = m => m !== 'zen';                       // missions count
const fmtTime = s => (s >= 60 ? `${Math.floor(s / 60)}m ${String(Math.floor(s % 60)).padStart(2, '0')}s` : `${Math.floor(s)}s`);
const haptic = ms => { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} };
const yesterdayKey = () => dayKey(new Date(Date.now() - 864e5));
const dailyBest = () => (profile.dailyDay === dayKey() ? profile.dailyBest : 0);

// ---------- flow ----------
function show(id, on) { $(id).hidden = !on; }
function setState(s) {
  const prevState = state;
  state = s;
  document.body.classList.toggle('in-run', s === 'playing' || s === 'ready' || s === 'paused');
  if (s !== 'menu') guardBack();
  if (s === 'over') overAt = performance.now();
  if (s === 'menu') renderMenuBanner();
  if (s === 'over' || s === 'menu' || s === 'paused' || s === 'select') setTimeout(releaseSocial, s === 'over' ? 1600 : 300);
  if (s === 'paused' && prevState === 'playing') sfx.pause();
  if (s === 'playing' && prevState === 'paused') sfx.resume();
  setMood(s === 'menu' || s === 'select' ? 'menu' : s === 'paused' ? 'paused' : s === 'over' || s === 'dying' ? 'over' : game && game.fever > 0 ? 'fever' : 'play', game ? game.level : 1);
  const pb = $('btnPlay');
  const pausing = s === 'playing' || s === 'ready';
  pb.dataset.mode = pausing ? 'pause' : 'play';
  pb.setAttribute('aria-label', pausing ? 'Pause' : s === 'paused' ? 'Resume' : s === 'over' ? 'Play again' : 'Play');
  if (s === 'paused' && game) $('pScore').textContent = game.score.toLocaleString();
  show('ovMenu', s === 'menu'); show('ovPause', s === 'paused'); show('ovOver', s === 'over'); show('ovLevels', s === 'select');
  show('count', s === 'ready');
  online?.setStatus(s === 'playing' || s === 'ready' || s === 'paused' ? 'playing' : 'menu', s === 'menu' ? null : mode);
}

function start(m, quick = false, level = curLevel, opts = {}) {
  unlockAudio();
  if (m === 'levels' && plusLocked(level)) { openPlus(`Level ${level} is part of Plus`); return; }
  mode = m; selMode = m;
  challenge = opts.challenge || null;
  const seed = opts.seed != null ? opts.seed : m === 'daily' ? hashStr('daily:' + dayKey()) : (Math.random() * 2 ** 32) >>> 0;
  if (m === 'levels') { curLevel = selLevel = level; game = new Game(m, seed, LEVELS[level - 1]); }
  else game = new Game(m, seed);
  renderer.setTheme(m); $('boardWrap').dataset.mode = m;
  levelResult = null; runCross = {}; runProgress = null;
  acc = 0; runTime = 0; readyT = 0; readyDur = quick ? 520 : 1050; runMissions = []; xpBefore = profile.xp;
  renderer.parts = []; renderer.floats = [];
  $('count').replaceChildren();
  setState('ready');
}

function runStats(final) {
  return {
    score: game.score, maxCombo: game.stats.maxCombo, goldens: game.stats.goldens, seconds: Math.floor(runTime),
    powers: game.stats.powers, maxLevel: game.stats.maxLevel, ghostPasses: game.stats.ghostPasses,
    length: game.snake.length, berries: game.stats.berries, fevers: game.stats.fevers, closeCalls: game.stats.closeCalls,
    runs: final ? 1 : 0, dailyRuns: final && mode === 'daily' ? 1 : 0,
  };
}

function liveMissions() {
  if (!missionMode(mode)) return;
  for (const m of P.checkLive(profile, missions, runStats(false))) missionDone(m);
}
function missionDone(m) {
  runMissions.push(m);
  sfx.mission();
  toast(`Mission complete · ${m.text} · +${m.xp} XP`, 'mint');
  renderMissions(); renderPlayer();
}

function endRun() {
  const s = runStats(true);
  if (missionMode(mode)) for (const m of P.commitRun(profile, missions, s)) { runMissions.push(m); }
  const scoreXp = Math.floor(game.score / (mode === 'zen' ? 10 : 4));
  profile.xp += scoreXp;
  const streakXp = P.touchStreak(profile, dayKey(), yesterdayKey());
  profile.xp += streakXp;
  runStreakXp = streakXp;
  profile.games++; profile.eaten += s.berries;
  let newBest = false;
  if (mode === 'daily') {
    if (profile.dailyDay !== dayKey()) { profile.dailyDay = dayKey(); profile.dailyBest = 0; }
    if (game.score > profile.dailyBest) { newBest = profile.dailyBest > 0 || game.score > 0; profile.dailyBest = game.score; }
  }
  if (mode === 'levels') {
    const L = LEVELS[curLevel - 1], lv = profile.levels, n = String(curLevel);
    const stars = starsFor(L, game.score, game.won), prevStars = lv.stars[n] || 0, prevBestL = lv.best[n] || 0;
    const firstClear = game.won && prevStars === 0;
    let bonus = 0;
    if (firstClear) bonus += 30 + curLevel * 10;
    if (stars > prevStars) { bonus += (stars - prevStars) * 15; lv.stars[n] = stars; }
    if (game.score > prevBestL) { lv.best[n] = game.score; newBest = prevBestL > 0; }
    const unlockedNext = game.won && curLevel < 15 && lv.unlocked <= curLevel;
    if (unlockedNext) lv.unlocked = curLevel + 1;
    profile.xp += bonus;
    levelResult = { stars, bonus, firstClear, unlockedNext, won: game.won };
  } else {
    const prevBest = profile.best[mode] || 0;
    if (game.score > prevBest) { profile.best[mode] = game.score; if (mode !== 'daily') newBest = prevBest > 0; }
  }
  runProgress = P.recordRun(profile, { mode, score: game.score, length: s.length, combo: s.maxCombo, seconds: runTime, cross: runCross });
  P.saveLocal(profile);
  online?.saveProfile(profile);
  const rankNow = P.levelInfo(profile.xp).level;
  if (ranked(mode)) {
    const res = online?.submit(mode, game.score, rankNow, profile.skin, Math.floor(runTime));
    online?.announce(mode, game.score);
    if (res && res.then) res.then(r => {
      if (r && r.place && r.place <= 10) toast(`You're #${r.place} on the ${mode === 'daily' ? "today's" : 'all-time'} board!`, 'gold');
      if (r && r.percentile != null && r.runsToday >= 5 && state === 'over') addProgressItem('🌍', `Better than <b>${r.percentile}%</b> of today's ${r.runsToday.toLocaleString()} runs`, r.percentile >= 75 ? 'gold' : '');
    });
  }
  if (challenge && online?.challenges) {
    const ch = challenge;
    online.challenges.result(ch.id, game.score, Math.round(runTime * 10) / 10, ch.reach)
      .then(doc => { ch.doc = doc; if (challenge === ch) $('rChallenge').textContent = challengeStanding(doc); refreshChallenges(); })
      .catch(e => { if (challenge === ch) $('rChallenge').textContent = e.message || 'Could not send your result.'; });
  }
  if (online?.activity) {
    const berries = s.berries;
    online.activity(berries, Math.round(runTime), profile.streak, profile.lastDay).then(r => {
      if (r.streak && online.auth && online.auth.user && r.streak !== profile.streak) {
        if (r.streak > profile.streak) toast(`🔥 Your streak is ${r.streak} days`, 'gold');
        profile.streak = r.streak; P.saveLocal(profile); renderPlayer(); renderMenuBanner();
      }
      if (r.community) {
        renderCommunity(r.community);
        if (berries > 0 && state === 'over') addProgressItem('🤝', `+${berries} berries to this week's community goal (${r.community.total.toLocaleString()} / ${r.community.goal.toLocaleString()})`, 'mint');
      }
    }).catch(() => {});
  }
  if (mode === 'levels' && online?.submitLevels) {
    const lv = profile.levels;
    online.submitLevels({
      stars: Object.values(lv.stars).reduce((a, b) => a + b, 0), cleared: Object.values(lv.stars).filter(v => v > 0).length,
      rank: rankNow, skin: profile.skin, level: curLevel, won: game.won, levelStars: levelResult.stars,
    });
  }
  fillResults(s, newBest, profile.xp - xpBefore);
  renderAll();
  setState('over');
}

const CAUSES = { wall: 'You hit the wall.', self: 'You bit your own tail.', rock: 'You crashed into a rock.', time: "Time's up! Golden plums add 3 seconds." };
function fillResults(s, newBest, xpGain) {
  const lvl = mode === 'levels' ? LEVELS[curLevel - 1] : null;
  $('rMode').textContent = challenge ? `Challenge · ${challenge.target.toLocaleString()} vs ${challenge.opp}`
    : lvl ? `Level ${curLevel} · ${lvl.name}` : MODES[mode].name + (mode === 'daily' ? ` · ${dayKey()}` : '');
  $('rChallenge').hidden = !challenge;
  if (challenge) $('rChallenge').textContent = 'Sending your result…';
  $('rScore').textContent = game.score.toLocaleString();
  $('rCause').textContent = challenge ? (challenge.reach != null ? `You hit ${challenge.target.toLocaleString()} in ${challenge.reach.toFixed(1)}s!` : `${game.score.toLocaleString()} of ${challenge.target.toLocaleString()}. ${CAUSES[game.cause] || ''}`)
    : lvl && game.won ? 'Level cleared!' : lvl ? `${CAUSES[game.cause] || ''} ${game.eaten} of ${lvl.target} berries eaten.` : CAUSES[game.cause] || '';
  const starsEl = $('rStars');
  starsEl.hidden = !lvl;
  if (lvl) [...starsEl.children].forEach((sp, i) => { sp.classList.toggle('on', i < levelResult.stars); });
  if (lvl && levelResult.stars) for (let i = 0; i < levelResult.stars; i++) setTimeout(() => sfx.star(i), 250 + i * 180);
  $('btnLevels').hidden = !lvl;
  $('btnAgain').firstChild.textContent = challenge ? 'Try again ' : lvl ? (game.won && curLevel < 15 ? (plusLocked(curLevel + 1) ? `Unlock level ${curLevel + 1} ` : 'Next level ') : 'Retry ') : 'Play again ';
  $('shareText').hidden = true; $('btnShare').hidden = mode === 'zen';
  $('rBest').hidden = !newBest;
  $('rLen').textContent = s.length; $('rCombo').textContent = '×' + s.maxCombo;
  $('rTime').textContent = fmtTime(s.seconds); $('rGold').textContent = s.goldens;
  const before = P.levelInfo(xpBefore), after = P.levelInfo(profile.xp);
  $('rXp').textContent = `+${xpGain} XP`;
  $('rLvl').textContent = after.level > before.level ? `Rank up! Rank ${after.level}` : `Rank ${after.level}`;
  const bar = $('rXpBar');
  bar.style.transition = 'none'; bar.style.width = (after.level > before.level ? 0 : (before.into / before.need) * 100) + '%';
  requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = ''; bar.style.width = (after.into / after.need) * 100 + '%'; }));
  const list = $('rMissions'); list.replaceChildren();
  for (const m of runMissions) { const li = el('li'); li.append(el('span', null, '✓ ' + m.text), el('b', null, `+${m.xp}`)); list.append(li); }
  if (levelResult && levelResult.bonus) { const li = el('li'); li.append(el('span', null, levelResult.firstClear ? `First clear of level ${curLevel}` : 'New stars'), el('b', null, `+${levelResult.bonus}`)); list.append(li); }
  if (levelResult && levelResult.unlockedNext) { const li = el('li'); li.append(el('span', null, `Level ${curLevel + 1} unlocked: ${LEVELS[curLevel].name}`), el('b', null, '→')); list.append(li); }
  if (levelResult && levelResult.won && curLevel === 15) { const li = el('li'); li.append(el('span', null, 'You beat all 15 levels!'), el('b', null, '★')); list.append(li); }
  if (runStreakXp) { const li = el('li'); li.append(el('span', null, `Day ${profile.streak} streak bonus`), el('b', null, `+${runStreakXp}`)); list.append(li); }
  const unlocked = SKINS.filter(k => k.unlock > before.level && k.unlock <= after.level);
  for (const k of unlocked) { const li = el('li'); li.append(el('span', null, `New skin unlocked: ${k.name}`), el('b', null, '★')); list.append(li); }
  $('rGuest').hidden = !(online?.auth && !online.auth.user && mode !== 'zen');
  renderRunProgress();
  $('coachText').textContent = '';
  $('btnCoach').hidden = false; $('btnCoach').disabled = false;
}

// ---------- after-run progress ("time well spent") ----------
function addProgressItem(icon, html, cls = '') {
  const li = el('li', cls), i = el('span', 'pi', icon), t = el('span'); t.innerHTML = html;   // html is built only from numbers and our own text
  li.append(i, t); $('rProgress').append(li);
}
function renderRunProgress() {
  $('rProgress').replaceChildren();
  const p = runProgress; if (!p) return;
  const counted = mode === 'endless' || mode === 'daily';
  if (p.milestones.length) addProgressItem('🎉', `Milestone unlocked: <b>${Math.max(...p.milestones).toLocaleString()} points</b> for the first time`, 'gold');
  if (p.records.length) addProgressItem('🏆', `New personal best: <b>${p.records.slice(0, 3).join(', ')}</b>`, 'gold');
  if (counted && p.ratingAfter > 0) {
    const d = p.ratingAfter - p.ratingBefore;
    addProgressItem('📈', `Skill rating <b>${p.ratingAfter.toLocaleString()}</b>` + (d > 0 && p.ratingBefore > 0 ? ` <span class="up">▲ +${d}</span>` : ''));
  }
  if (counted && !p.records.length && p.avgBefore > 0 && game.score > p.avgBefore * 1.1)
    addProgressItem('⬆️', `<b>${Math.round((game.score / p.avgBefore - 1) * 100)}%</b> above your recent average`);
  if (p.goalJustDone) addProgressItem('✅', `<b>Daily goal done!</b> Come back tomorrow to keep your 🔥 ${Math.max(1, profile.streak)}-day streak growing.`, 'mint');
  else if (p.goalRuns < P.DAILY_GOAL) addProgressItem('🎯', `Daily goal: <b>${p.goalRuns}/${P.DAILY_GOAL}</b> runs`);
  // Ask for reminders at the moment they matter: right after a run, while a streak is going.
  const box = $('rRemind'); box.hidden = true;
  let asked = false; try { asked = localStorage.getItem('coilrush.remindAsked') === dayKey(); } catch (e) {}
  if (online && online.push && !asked && profile.streak >= 1) {
    if (!myId() && online.auth) { box.hidden = false; $('rRemindText').textContent = `Create a FREE account to protect your ${profile.streak}-day streak and get a reminder before it ends.`; $('rRemindBtn').textContent = 'Create account'; }
    else if (myId() && notifState === 'off') { box.hidden = false; $('rRemindText').textContent = `Get a reminder before your ${profile.streak}-day streak ends?`; $('rRemindBtn').textContent = 'Remind me'; }
  }
}
$('rRemindBtn').onclick = () => {
  try { localStorage.setItem('coilrush.remindAsked', dayKey()); } catch (e) {}
  $('rRemind').hidden = true;
  if (!myId()) openRegister('A FREE account keeps your streak safe across devices.', false); else turnOnNotif();
};

// ---------- events from the engine ----------
function handle(events) {
  const sk = skin(), t = performance.now();
  for (const e of events) {
    switch (e.type) {
      case 'eat':
        sfx.eat(e.mult); renderer.gulp = 1; haptic(8);
        renderer.burst(e.x, e.y, '#ff7a8c', 10 + e.mult * 2);
        renderer.float(e.x, e.y, `+${e.pts}`, e.mult > 1 ? '#ffc94a' : '#ffffff');
        bumpCombo();
        break;
      case 'golden':
        sfx.golden(); renderer.gulp = 1;
        renderer.burst(e.x, e.y, '#ffc94a', 26, 1.4);
        renderer.float(e.x, e.y, e.bonusMs ? `+${e.pts} · +${e.bonusMs / 1000}s` : `+${e.pts}`, '#ffc94a');
        break;
      case 'shield':
        sfx.shield(); haptic([25, 30, 25]); renderer.shake = 0.35; renderer.flash = 0.2;
        renderer.burst(e.x, e.y, '#ffd36b', 24, 1.4); renderer.float(e.x, e.y, 'Shield saved you!', '#ffd36b');
        break;
      case 'timeup':
        sfx.clear(); haptic([30, 50, 30]); renderer.flash = 0;
        game.snake.forEach((c, i) => { if (i % 2 === 0) renderer.burst(c.x, c.y, i % 4 ? '#ffc94a' : '#ff8fb0', 5, 1.2); });
        toast(`Time! ${game.score.toLocaleString()} points in Blitz`, 'gold');
        dyingT = 0; state = 'dying';
        break;
      case 'goldenSpawn': sfx.goldenSpawn(); toast('A golden plum appeared. Grab it before it fades!', 'gold'); break;
      case 'powerSpawn': sfx.powerSpawn(); break;
      case 'fxEnd': sfx.fxEnd(); break;
      case 'rockLand': sfx.rockLand(); renderer.shake = Math.max(renderer.shake, 0.15); break;
      case 'power': {
        const info = POWER_INFO[e.kind];
        sfx.power(); renderer.burst(e.x, e.y, info.color, 22, 1.3); haptic(20);
        toast(`${info.name}: ${info.desc}`, 'mint');
        break;
      }
      case 'level': sfx.level(); toast(`Speed ${e.level}`); setMood(game.fever > 0 ? 'fever' : 'play', e.level); break;
      case 'fever':
        sfx.fever(); setMood('fever', game.level); haptic([20, 40, 20]); renderer.flash = 0.25;
        toast('FEVER! Double points while it lasts', 'gold');
        break;
      case 'feverEnd': sfx.feverEnd(); setMood('play', game.level); toast('Fever over. Build it again!'); break;
      case 'close':
        sfx.close(); renderer.float(e.x, e.y, 'Close call +5', '#7af0cf');
        break;
      case 'grace': sfx.grace(); haptic(15); renderer.shake = 0.25; break;
      case 'rock': sfx.rock(); break;
      case 'comboLost': sfx.lost(); break;
      case 'phase': sfx.phase(); renderer.burst(e.x, e.y, '#7af0cf', 4, 0.6); break;
      case 'portal':
        sfx.portal(); haptic(10);
        renderer.burst(e.x, e.y, '#c6a2ff', 10, 0.8); renderer.burst(e.tx, e.ty, '#6cb8ff', 10, 0.8);
        break;
      case 'clear':
        sfx.clear(); haptic([30, 50, 30]); renderer.flash = 0;
        game.snake.forEach((c, i) => { if (i % 2 === 0) renderer.burst(c.x, c.y, i % 4 ? '#ffc94a' : '#7af0cf', 6, 1.4); });
        toast(`Level ${curLevel} cleared!`, 'gold');
        dyingT = 0; state = 'dying';
        break;
      case 'die':
        sfx.die(); renderer.explode(game.snake, sk, t); haptic(90);
        dyingT = 0; state = 'dying';
        break;
    }
  }
}
function bumpCombo() { const c = $('hCombo'); c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump'); }

// ---------- loop ----------
// One bad frame must never stop the loop: catch, report, pause the run, keep drawing.
let frameErrors = 0;
function frame(now) {
  try { tick(now); frameErrors = 0; }
  catch (e) {
    reportError(e, 'frame');
    if (++frameErrors > 3 && state !== 'menu') { game = null; setState('menu'); renderBests(); toast('Something went wrong, so the run was ended. Your progress is saved.'); frameErrors = 0; }
    else if (state === 'playing') { setState('paused'); toast('Something went wrong. Press play to keep going.'); }
  }
  requestAnimationFrame(frame);
}
let frameAvg = 16, frameCount = 0;
function tick(now) {
  const dt = Math.min(100, now - last); last = now;
  if (state === 'playing' && profile.graphics === 'auto' && !renderer.lowFx && !document.hidden) {
    frameAvg = frameAvg * 0.95 + dt * 0.05;
    if (++frameCount > 120 && frameAvg > 24) {   // under ~40fps for a couple of seconds
      renderer.setLowFx(true); renderGfx();
      toast('Switched to Smooth graphics so the game runs better on this device.');
    }
  }
  let g = demo, alpha = 0;
  if (state === 'menu' || state === 'select') {
    acc += dt;
    while (acc >= demo.interval()) { acc -= demo.interval(); autopilot(demo); demo.step(); if (!demo.alive) { demo = new Game('demo', (Math.random() * 2 ** 32) >>> 0); acc = 0; } }
    alpha = acc / demo.interval();
  } else if (game) {
    g = game;
    if (state === 'ready') {
      const step = readyDur > 600 ? 350 : readyDur;
      const before = Math.ceil((readyDur - readyT) / step);
      readyT += dt;
      const n = Math.ceil((readyDur - readyT) / step);
      if (n !== before || !$('count').firstChild) {
        if (n > 0) { $('count').replaceChildren(el('span', null, readyDur > 600 ? String(n) : 'Go!')); sfx.tick(); }
      }
      if (readyT >= readyDur) { sfx.go(); acc = 0; setState('playing'); }
    } else if (state === 'playing') {
      runTime += dt / 1000; acc += dt;
      let iv = game.interval();
      while (acc >= iv && state === 'playing') { acc -= iv; handle(game.step()); iv = game.interval(); }
      if (state === 'playing') {
        let firstTime = 0;
        for (const m of P.MILESTONES) if (runCross[m] == null && game.score >= m) {
          runCross[m] = Math.round(runTime * 10) / 10;
          if ((mode === 'endless' || mode === 'daily') && !profile.milestones[m]) firstTime = m;
        }
        if (firstTime) { toast(`🎉 First time over ${firstTime.toLocaleString()} points!`, 'gold'); sfx.level(); haptic([20, 30, 20]); }
      }
      if (state === 'playing' && challenge && challenge.reach == null && game.score >= challenge.target) challengeHit();
      if (state === 'playing') liveMissions();
      alpha = state === 'playing' ? Math.min(1, acc / iv) : 1;
    } else if (state === 'dying') {
      dyingT += dt; alpha = 1;
      if (dyingT > (game.won ? 1300 : 950)) endRun();
    } else alpha = state === 'paused' ? Math.min(1, acc / game.interval()) : 1;
  }
  renderer.draw(g, alpha, skin(), now, dt, { hideSnake: game && g === game && !game.alive && !game.won });
  updateHud();
}

// ---------- crash reporting ----------
let reported = 0;
function reportError(e, where) {
  console.error(e);
  if (reported >= 5 || !online || online.kind !== 'netlify') return;
  reported++;
  fetch('/api/log', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    message: String(e && e.message || e), stack: String(e && e.stack || ''), where, state, mode,
  }) }).catch(() => {});
}
addEventListener('error', ev => reportError(ev.error || ev.message, 'window'));
addEventListener('unhandledrejection', ev => reportError(ev.reason, 'promise'));

// ---------- HUD ----------
const hudCache = {};
function setText(id, v) { if (hudCache[id] !== v) { hudCache[id] = v; $(id).textContent = v; } }
function updateHud() {
  const live = state !== 'menu' && state !== 'select' && game;
  setText('hScore', live ? game.score.toLocaleString() : '0');
  const lvMode = live && mode === 'levels', chMode = live && challenge;
  const bzMode = live && mode === 'blitz';
  setText('hSpeedLabel', chMode ? 'Target' : lvMode ? `Level ${curLevel}` : bzMode ? 'Time' : 'Speed');
  setText('hSpeed', chMode ? `${Math.min(game.score, challenge.target).toLocaleString()}/${challenge.target.toLocaleString()}` : lvMode ? `${game.eaten}/${game.target}` : bzMode ? `${Math.ceil(game.timeLeft / 1000)}s` : live ? String(game.level) : '1');
  $('hSpeed').classList.toggle('low', !!(bzMode && game.timeLeft <= 10000 && game.alive));
  const bm = live ? mode : selMode;
  setText('hBest', (bm === 'levels' ? profile.levels.best[String(live ? curLevel : selLevel)] || 0 : bm === 'daily' ? dailyBest() : profile.best[bm] || 0).toLocaleString());
  const mult = live ? game.mult : 1;
  setText('hMult', '×' + mult);
  const p = live ? Math.max(0, 1 - game.comboT / game.comboWin) : 0;
  $('hRing').style.setProperty('--p', p.toFixed(3));
  $('hCombo').dataset.hot = String(mult >= 3);
  // power-up chips
  const chips = live ? Object.entries(game.fx).filter(([, v]) => v > 0) : [];
  const key = chips.map(([k]) => k).join();
  const box = $('fxChips');
  if (box.dataset.key !== key) {
    box.dataset.key = key; box.replaceChildren();
    for (const [k] of chips) { const c = el('span', 'chip', POWER_INFO[k].name); c.dataset.k = k; c.style.setProperty('--c', POWER_INFO[k].color); box.append(c); }
  }
  for (const c of box.children) { const k = c.dataset.k; c.style.setProperty('--p', (game.fx[k] / FX_DUR[k]).toFixed(3)); }
}

// ---------- toasts ----------
// Notification island: one message at a time at the top of the screen (never over the board).
// News about other players ({ social: true }) waits until your run is over, so it can't distract you.
const islandQ = [], heldSocial = [];
let islandBusy = false, islandSkip = null;
const ISLAND_ICON = { gold: '🎉', mint: '✨', social: '👥', '': '🐍' };
function toast(text, kind = '', opts = {}) {
  if (opts.social && (state === 'playing' || state === 'ready' || state === 'dying')) {
    heldSocial.push({ text, kind }); if (heldSocial.length > 12) heldSocial.shift(); return;
  }
  islandQ.push({ text, kind: opts.social ? 'social' : kind, icon: opts.icon, ms: opts.ms || Math.min(4200, 2200 + text.length * 18) });
  if (islandQ.length > 4) islandQ.splice(0, islandQ.length - 4);     // never build a long backlog
  pumpIsland();
}
function pumpIsland() {
  if (islandBusy || !islandQ.length) return;
  islandBusy = true;
  const n = islandQ.shift(), box = $('toasts');
  const t = el('div', 'toast ' + n.kind), m = /^(\p{Extended_Pictographic}\uFE0F?)\s*(.*)$/su.exec(n.text);
  t.append(el('span', 'ti', n.icon || (m ? m[1] : ISLAND_ICON[n.kind] || '🐍')), el('span', 'tt', m ? m[2] : n.text));
  t.style.setProperty('--ms', n.ms + 'ms');
  box.replaceChildren(t);
  requestAnimationFrame(() => requestAnimationFrame(() => t.classList.add('in')));
  const done = () => { if (!t.isConnected || t.classList.contains('out')) return; t.classList.add('out'); setTimeout(() => { t.remove(); islandBusy = false; pumpIsland(); }, 300); };
  const timer = setTimeout(done, n.ms);
  t.onclick = () => { clearTimeout(timer); done(); };   // tap to dismiss
}
function releaseSocial() {
  if (!heldSocial.length) return;
  const items = heldSocial.splice(0);
  if (items.length <= 2) items.forEach(i => toast(i.text, i.kind, { social: true }));
  else { toast(items[items.length - 1].text, items[items.length - 1].kind, { social: true }); toast(`While you played: ${items.length - 1} more updates. See the bell and the Live tab.`, '', { social: true, icon: '🔔' }); }
}

// ---------- side panels ----------
function renderPlayer() {
  const li = P.levelInfo(profile.xp);
  const live = profile.lastDay === dayKey() || profile.lastDay === yesterdayKey();
  $('streak').hidden = !(live && profile.streak > 0);
  $('streakN').textContent = profile.streak;
  $('streak').title = `${profile.streak} day streak. Play every day to keep it.`;
  $('pLevel').textContent = 'Rank ' + li.level;
  $('pXp').style.width = (li.into / li.need) * 100 + '%';
  $('pXp').parentElement.title = `${li.into} / ${li.need} XP to rank ${li.level + 1}`;
}
function renderMissions() {
  const list = $('missionList'); list.replaceChildren();
  const run = (state === 'playing' || state === 'dying') && game && missionMode(mode) ? runStats(false) : null;
  for (const m of missions) {
    const done = !!profile.mission.done[m.id], v = done ? m.target : P.missionValue(profile, m, run);
    const li = el('li', done ? 'done' : '');
    const bar = el('div', 'bar'), track = el('span'), fill = el('i');
    fill.style.width = (v / m.target) * 100 + '%'; track.append(fill);
    bar.append(track, el('small', null, `${v} / ${m.target}`));
    li.append(el('span', 'check', done ? '✓' : ''), el('span', 'mtext', m.text), el('span', 'reward', `+${m.xp} XP`), bar);
    list.append(li);
  }
  $('sGames').textContent = profile.games.toLocaleString();
  $('sEaten').textContent = profile.eaten.toLocaleString();
  $('sBest').textContent = profile.best.endless.toLocaleString();
}
function renderReset() {
  const ms = msUntilReset(), h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4);
  $('resetIn').textContent = `Resets in ${h}h ${m}m`;
  if (profile.mission.day !== dayKey() && state !== 'playing') { missions = P.ensureDay(profile); renderMissions(); }
}
function renderSkins() {
  const lvl = P.levelInfo(profile.xp).level, grid = $('skinGrid'); grid.replaceChildren();
  const equipped = skin().id;
  for (const k of SKINS) {
    if (k.plus && !paywallOn()) continue;                  // Plus skins only exist where Plus can be bought
    const lockedPlus = k.plus && !isPlus();
    const b = el('button', 'skin' + (k.id === equipped ? ' on' : '') + (k.plus ? ' plus-skin' : ''));
    const sw = el('span', 'sw');
    sw.style.background = `linear-gradient(90deg, ${k.stops.join(', ')})`;
    const note = lockedPlus ? 'Plus exclusive' : lvl >= k.unlock ? (k.id === equipped ? 'Equipped' : 'Tap to equip') : `Unlocks at Rank ${k.unlock}`;
    b.append(sw, el('span', null, k.name), el('small', null, note));
    b.dataset.locked = String(lockedPlus);
    b.disabled = !k.plus && lvl < k.unlock;
    b.setAttribute('aria-pressed', String(k.id === equipped));
    b.onclick = () => {
      if (lockedPlus) { openPlus(`${k.name} is a Plus skin`); return; }
      profile.skin = k.id; P.saveLocal(profile); online?.saveProfile(profile); sfx.click(); renderSkins();
    };
    grid.append(b);
  }
  const next = SKINS.find(k => !k.plus && k.unlock > lvl);
  $('skinNext').textContent = next ? `Next: ${next.name} at Rank ${next.unlock}` : 'All skins unlocked';
}
function renderBests() {
  document.querySelectorAll('[data-best]').forEach(i => {
    const m = i.dataset.best;
    i.textContent = m === 'levels' ? `${Object.values(profile.levels.stars).filter(v => v > 0).length}/15`
      : (m === 'daily' ? dailyBest() : profile.best[m] || 0).toLocaleString();
  });
  document.querySelectorAll('.mode').forEach(b => b.classList.toggle('sel', b.dataset.mode === selMode));
  $('selName').textContent = MODES[selMode].name;
}
function renderAll() { renderPlayer(); renderMissions(); renderSkins(); renderBests(); renderBoard(); renderMenuBanner(); renderProgress(); }
function renderMenuBanner() {
  const b = $('menuBanner'), today = dayKey(), runsToday = profile.goal.day === today ? profile.goal.runs : 0;
  const streakAtRisk = profile.streak >= 1 && profile.lastDay === yesterdayKey() && runsToday === 0;
  b.hidden = false; b.classList.remove('done');
  if (streakAtRisk) b.replaceChildren(el('span', null, `🔥 Play one run today to keep your ${profile.streak}-day streak`));
  else if (runsToday >= P.DAILY_GOAL) { b.classList.add('done'); b.replaceChildren(el('span', null, '✅ Daily goal done. Every extra run builds your rating.')); }
  else { b.replaceChildren(el('span', null, `🎯 Daily goal: ${runsToday}/${P.DAILY_GOAL} runs`), el('small', null, profile.streak > 1 ? `🔥 ${profile.streak}-day streak` : 'Builds your streak')); }
}
const shortDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
function renderProgress() {
  const rating = P.skillRating(profile.history), days = P.lastDays(14);
  $('pgRating').textContent = rating ? rating.toLocaleString() : '–';
  // trend: compare with the rating from a week ago (or the earliest we have)
  const past = days.slice(0, 7).map(d => profile.ratingByDay[d]).filter(v => v != null);
  const delta = past.length ? rating - past[0] : 0;
  $('pgRatingDelta').textContent = !rating ? 'Play Endless or Daily Run to get a rating' : delta > 0 ? `▲ +${delta} in the last week` : 'Your best 5 of your last 20 runs';
  $('pgRatingDelta').className = delta > 0 ? 'up' : '';
  // sparkline of rating over 14 days (carry the last known value forward)
  let lastV = null; const pts = days.map(d => (lastV = profile.ratingByDay[d] ?? lastV));
  const vals = pts.filter(v => v != null), svg = $('pgSpark');
  if (vals.length > 1) {
    const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
    const xy = pts.map((v, i) => v == null ? null : [i * (160 / 13), 44 - ((v - lo) / span) * 38]).filter(Boolean);
    svg.innerHTML = `<polyline points="${xy.map(p => p.join(',')).join(' ')}" fill="none" stroke="#7af0cf" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
      + `<circle cx="${xy[xy.length - 1][0]}" cy="${xy[xy.length - 1][1]}" r="3.5" fill="#7af0cf"/>`;
  } else svg.innerHTML = '';
  // best score per day
  const best = days.map(d => profile.bestByDay[d] || 0), max = Math.max(...best, 1), maxI = best.indexOf(Math.max(...best));
  $('pgChart').replaceChildren(...days.map((d, i) => {
    const bar = el('div', 'bar' + (best[i] ? '' : ' empty') + (i === 13 ? ' today' : '')), fill = el('i');
    fill.style.height = Math.max(2, (best[i] / max) * 92) + '%';
    bar.title = `${shortDate(d)}: ${best[i] ? best[i].toLocaleString() + ' points' : 'no runs'}`;
    if (best[i] && (i === maxI || i === 13)) bar.append(el('span', null, best[i].toLocaleString()));
    bar.append(fill); return bar;
  }));
  const axis = el('div', 'pg-axis'); axis.append(el('span', null, shortDate(days[0])), el('span', null, 'Today'));
  $('pgChart').after(axis); document.querySelectorAll('.pg-axis').forEach((a, i, all) => { if (i < all.length - 1) a.remove(); });
  // milestone badges
  $('pgBadges').replaceChildren(...P.MILESTONES.map(m => {
    const got = profile.milestones[m], d = el('div', 'bd' + (got ? ' got' : ''));
    d.append(el('b', null, m.toLocaleString()), el('small', null, got ? shortDate(got) : 'Locked'));
    d.title = got ? `First reached ${m.toLocaleString()} points on ${shortDate(got)}` : `Reach ${m.toLocaleString()} points in Endless or Daily Run`;
    return d;
  }));
  const r = profile.records;
  const rec = [['Best score', r.score != null ? r.score.toLocaleString() : '–'], ['Longest snake', r.length ?? '–'], ['Best combo', r.combo ? '×' + r.combo : '–'],
    ['Longest run', r.seconds ? fmtTime(r.seconds) : '–'], ['Fastest to 500', r.fast500 != null ? r.fast500.toFixed(1) + 's' : '–'], ['Fastest to 1,000', r.fast1000 != null ? r.fast1000.toFixed(1) + 's' : '–']];
  $('pgRecords').replaceChildren(...rec.map(([k, v]) => { const d = el('div'); d.append(el('dt', null, k), el('dd', null, String(v))); return d; }));
  const mins = Math.round(profile.timePlayed / 60);
  const life = [['Runs', profile.games.toLocaleString()], ['Time played', mins >= 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins}m`], ['Berries', profile.eaten.toLocaleString()]];
  $('pgLifetime').replaceChildren(...life.map(([k, v]) => { const d = el('div'); d.append(el('dt', null, k), el('dd', null, v)); return d; }));
  $('pgSince').textContent = profile.games ? `${profile.games.toLocaleString()} runs so far` : '';
}
let cmMine = null;   // this player's share this week, from the last run's activity response
function renderCommunity(c) {
  if (!c) return;
  if (c.mine != null) cmMine = { week: c.week, value: c.mine };
  const mine = cmMine && cmMine.week === c.week ? cmMine.value : null;
  $('communityBox').hidden = false;
  $('cmNums').textContent = `${c.total.toLocaleString()} / ${c.goal.toLocaleString()} berries`;
  $('cmFill').style.width = Math.min(100, (c.total / c.goal) * 100) + '%';
  $('cmMine').textContent = mine != null ? `Your share this week: ${mine.toLocaleString()} berries. Every run counts.` : c.total >= c.goal ? 'Goal reached this week. Thank you, everyone!' : 'Every berry anyone eats this week counts.';
}

// leaderboard
const boards = { daily: { state: 'idle', rows: [] }, all: { state: 'idle', rows: [] }, blitz: { state: 'idle', rows: [] }, levels: { state: 'idle', rows: [] } };
let boardTab = 'daily', boardRender = 0;
async function renderBoard() {
  const token = ++boardRender;
  const list = $('leaderList'), note = $('leaderNote');
  let b = boards[boardTab];
  if (boardTab === 'friends') {
    const rows = online && online.auth && online.auth.user ? friendsBoardRows() : null;
    b = rows ? { state: 'ready', rows } : { state: 'loading', rows: [] };
  }
  if (!online || !online.hasBoard) {
    list.replaceChildren(el('li', 'empty', !onlineChecked
      ? 'Connecting to the leaderboard…'
      : window.claude ? 'The shared leaderboard needs you signed in to claude.ai. Your scores are still saved on this device.'
        : 'The leaderboard is offline right now. Your scores are still saved on this device.'));
    note.textContent = '';
    return;
  }
  if (b.state === 'loading' || b.state === 'idle') { list.replaceChildren(el('li', 'empty', 'Loading scores…')); return; }
  if (b.state === 'error') { list.replaceChildren(el('li', 'empty', 'Scores could not be loaded. Reload the page to try again.')); return; }
  if (!b.rows || !b.rows.length) {
    list.replaceChildren(el('li', 'empty', boardTab === 'daily' ? 'No Daily Run scores yet today. Finish one to take #1.' : boardTab === 'levels' ? 'Nobody has cleared a level yet. Be the first.' : boardTab === 'blitz' ? 'No Blitz scores yet. 60 seconds is all it takes to take #1.' : 'No Endless scores yet. Finish a run to take #1.'));
  } else {
    const ps = await online.profiles(b.rows.map(r => r.id));
    if (token !== boardRender) return;
    list.replaceChildren(...b.rows.map((r, i) => {
      const p = ps[r.id] || {}, me = r.id === online.uid;
      const li = el('li', me ? 'me' : '');
      const img = el('img'); img.alt = ''; if (p.avatarUrl || r.name) img.src = p.avatarUrl || avatarFor(r.name);
      const who = el('span', 'who', p.name || r.name || (me ? 'You' : 'Player'));
      if (r.club) who.append(el('span', 'club-tag', r.club));
      if (r.plus) who.append(el('span', 'plus-tag', 'PLUS'));
      if (boardTab === 'friends' && r.online) who.append(el('i', 'dot on'));
      if (me) who.append(el('small', null, 'you'));
      const pts = el('span', 'pts', boardTab === 'levels' ? `★ ${r.score}` : r.score.toLocaleString());
      if (boardTab === 'levels') pts.append(el('small', null, `${r.cleared}/15`));
      const rankCell = el('span', 'rank');
      if (i === 0) { li.classList.add('champ'); const c = el('span', 'crown-ic'); c.innerHTML = CROWN_SVG; c.title = '#1'; rankCell.append(c); rankCell.setAttribute('aria-label', 'Number 1'); }
      else rankCell.textContent = String(i + 1);
      li.append(rankCell, img, who, pts);
      const pname = p.name || r.name;
      if (online.player && pname) {
        li.classList.add('clickable'); li.tabIndex = 0;
        li.onclick = () => openPlayer(pname);
        li.onkeydown = e => { if (e.key === 'Enter') openPlayer(pname); };
      }
      return li;
    }));
  }
  const mine = online.myBest(boardTab);
  note.textContent = b.state === 'slow' ? 'Still waiting for the scoreboard. It may be out of date.'
    : boardTab === 'friends' ? (frData && !frData.friends.length ? 'Add friends from the Friends tab to race their best Endless scores here.' : 'You and your friends, by best Endless score.')
    : boardTab === 'blitz' ? `Most points in 60 seconds. Golden plums add 3s. ${mine ? 'Your best: ' + mine.toLocaleString() + '.' : ''}`
    : boardTab === 'levels' ? `Most level stars collected (out of 45). ${mine ? 'You have ' + mine + '.' : ''}`
    : boardTab === 'daily' ? `Everyone plays the same seed today. ${mine ? 'Your best today: ' + mine.toLocaleString() + '.' : ''}`
      : `Best Endless runs of all time. ${mine ? 'Your best: ' + mine.toLocaleString() + '.' : ''}`;
  if (online.auth && !online.auth.user) note.textContent += ' Sign in to post your own scores.';
}

// ---------- level select ----------
const LOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" fill="currentColor"/><path d="M8 11V8a4 4 0 0 1 8 0v3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
function openLevels() {
  selLevel = Math.min(Math.max(1, curLevel), profile.levels.unlocked, plusLocked(FREE_LEVELS + 1) ? FREE_LEVELS : 15);
  renderLevels(); setState('select');
}
function renderLevels() {
  const lv = profile.levels, grid = $('levelGrid');
  grid.replaceChildren(...LEVELS.map(L => {
    const n = L.n, pl = plusLocked(n), locked = !pl && n > lv.unlocked, stars = lv.stars[String(n)] || 0;
    const b = el('button', 'lvl-tile' + (n === selLevel ? ' sel' : '') + (stars ? ' done' : '') + (pl ? ' plus-lock' : ''));
    b.disabled = locked;
    b.setAttribute('aria-label', pl ? `Level ${n}, part of Coil Rush Plus` : locked ? `Level ${n}, locked` : `Level ${n}, ${L.name}, ${stars} stars`);
    if (pl) { b.append(String(n)); b.append(el('span', 'plus-tag', 'PLUS')); b.onclick = () => openPlus(`Level ${n} is part of Plus`); return b; }
    if (locked) b.innerHTML = LOCK;
    else {
      b.append(String(n));
      const st = el('small');
      for (let i = 0; i < 3; i++) { const s = el(i < stars ? 'span' : 'i', null, '★'); st.append(s); }
      b.append(st);
    }
    b.onclick = () => { if (selLevel === n) start('levels', false, n); else { selLevel = n; sfx.click(); renderLevels(); } };
    return b;
  }));
  const L = LEVELS[selLevel - 1], best = lv.best[String(selLevel)] || 0;
  $('liName').textContent = `${selLevel} · ${L.name}`;
  $('liHint').textContent = L.hint;
  $('liMeta').textContent = `Eat ${L.target} · ★★ ${L.target * 20} · ★★★ ${L.target * 35}${best ? ' · Best ' + best.toLocaleString() : ''}`;
  $('btnLevelGo').firstChild.textContent = `Play level ${selLevel} `;
  const total = Object.values(lv.stars).reduce((a, b) => a + b, 0);
  $('starTotal').textContent = `${total} / 45 ★`;
}
function moveLevel(d) {
  const delta = { left: -1, right: 1, up: -5, down: 5 }[d];
  const max = Math.min(profile.levels.unlocked, plusLocked(FREE_LEVELS + 1) ? FREE_LEVELS : 15);
  const n = Math.max(1, Math.min(max, selLevel + delta));
  if (n !== selLevel) { selLevel = n; sfx.click(); renderLevels(); }
}
$('btnLevelGo').onclick = () => start('levels', false, selLevel);
$('btnLevelsBack').onclick = () => { setState('menu'); renderBests(); };
$('btnLevels').onclick = () => openLevels();

function again() {
  if (challenge) {
    const doc = challenge.doc;
    if (doc && doc.status === 'active') { startChallenge(doc, true); return; }
    challenge = null; start('endless', true); return;
  }
  if (mode === 'levels') {
    const next = game && game.won && curLevel < 15 ? curLevel + 1 : curLevel;
    if (plusLocked(next)) { openPlus(`Level ${next} is part of Plus`); return; }
    start('levels', true, next);
  }
  else start(mode, true);
}

// ---------- input ----------
const KEYS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', KeyW: 'up', KeyS: 'down', KeyA: 'left', KeyD: 'right' };
function steer(d) {
  if (state === 'over' && performance.now() - overAt > 650) { again(); game.enqueue(d); return; }
  if (state === 'select') { moveLevel(d); return; }
  if (state === 'playing' || state === 'ready') game.enqueue(d);
  else if (state === 'menu') {
    const order = ['endless', 'daily', 'blitz', 'levels', 'zen'], n = order.length;
    if (d === 'left' || d === 'up') selMode = order[(order.indexOf(selMode) + n - 1) % n];
    else selMode = order[(order.indexOf(selMode) + 1) % n];
    sfx.click(); renderBests();
  }
}
function primary() {
  if (state === 'menu') { if (selMode === 'levels') openLevels(); else start(selMode); }
  else if (state === 'select') start('levels', false, selLevel);
  else if (state === 'playing') { setState('paused'); sfx.click(); }
  else if (state === 'paused') setState('playing');
  else if (state === 'over') again();
}
function turn(side) {
  if (state === 'playing' || state === 'ready') game.turn(side);
  else steer(side);
}
function back() {
  if (state === 'playing') setState('paused');
  else if (state === 'paused' || state === 'over' || state === 'select') {
    if (mode === 'levels' && state !== 'select') openLevels(); else { setState('menu'); renderBests(); }
  }
}
addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches && e.target.matches('input:not([type="range"]), textarea')) return;
  if (openModal) { if (e.code === 'Escape') closeModal(); return; }
  if (e.target.closest && e.target.closest('button') && (e.code === 'Enter' || e.code === 'Space') && state !== 'playing') return;
  if (e.target.matches && e.target.matches('input[type="range"]')) return;
  unlockAudio();
  const d = KEYS[e.code];
  if (d) { e.preventDefault(); steer(d); return; }
  if (e.code === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); if (state === 'playing') return; primary(); }
  else if (e.code === 'Space' || e.code === 'KeyP') { e.preventDefault(); primary(); }
  else if (e.code === 'Escape') { e.preventDefault(); back(); }
  else if (e.code === 'KeyM') toggleSound();
  else if (e.code === 'KeyN') toggleMusic();
});

// swipe on the board
let sw = null;
const wrap = $('boardWrap');
wrap.addEventListener('pointerdown', e => {
  if (e.target.closest('.overlay')) return;
  sw = { x: e.clientX, y: e.clientY };
});
wrap.addEventListener('pointermove', e => {
  if (!sw) return;
  const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 22) return;
  steer(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up'));
  sw = { x: e.clientX, y: e.clientY };
});
addEventListener('pointerup', () => { sw = null; });
addEventListener('pointercancel', () => { sw = null; });
// ---------- on-screen controls ----------
const press = b => { b.classList.add('on'); setTimeout(() => b.classList.remove('on'), 110); };
document.querySelectorAll('.ctl-dpad button').forEach(b => b.addEventListener('pointerdown', e => {
  e.preventDefault(); unlockAudio(); press(b); haptic(6); steer(b.dataset.dir);
}));
document.querySelectorAll('.ctl-turn button').forEach(b => b.addEventListener('pointerdown', e => {
  e.preventDefault(); unlockAudio(); press(b); haptic(6); turn(b.dataset.turn);
}));
// Floating joystick: the touch point becomes the centre, direction follows the drag.
const stickZone = $('stickZone'), stickBase = $('stickBase'), knob = $('stickKnob');
let stick = null;
function moveStick(e) {
  const dx = e.clientX - stick.x, dy = e.clientY - stick.y, len = Math.hypot(dx, dy);
  const R = stickBase.offsetWidth * 0.32, k = len > R ? R / len : 1;
  knob.style.transform = `translate(${dx * k}px, ${dy * k}px)`;
  if (len < 16) return;
  if (len > R * 1.6) { stick.x = e.clientX - (dx / len) * R; stick.y = e.clientY - (dy / len) * R; } // origin follows a long drag
  const d = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
  if (d !== stick.dir) { stick.dir = d; stickBase.dataset.dir = d; haptic(6); steer(d); }
}
stickZone.addEventListener('pointerdown', e => {
  e.preventDefault(); unlockAudio();
  try { stickZone.setPointerCapture(e.pointerId); } catch (_) {}
  stick = { id: e.pointerId, x: e.clientX, y: e.clientY, dir: null };
  stickZone.classList.add('active');
});
stickZone.addEventListener('pointermove', e => { if (stick && e.pointerId === stick.id) moveStick(e); });
const endStick = e => {
  if (!stick || e.pointerId !== stick.id) return;
  stick = null; stickZone.classList.remove('active'); knob.style.transform = ''; stickBase.dataset.dir = '';
};
stickZone.addEventListener('pointerup', endStick);
stickZone.addEventListener('pointercancel', endStick);

function applyControls() {
  document.querySelectorAll('.ctl-pick button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.ctl === profile.controls)));
  document.querySelectorAll('.ctl').forEach(c => { c.hidden = c.dataset.for !== profile.controls; });
}
document.querySelectorAll('.ctl-pick button').forEach(b => b.addEventListener('click', () => {
  profile.controls = b.dataset.ctl; applyControls(); sfx.click();
  P.saveLocal(profile); online?.saveProfile(profile);
}));
applyControls();

document.querySelectorAll('.mode').forEach(b => b.addEventListener('click', () => { if (b.dataset.mode === 'levels') { selMode = 'levels'; openLevels(); } else start(b.dataset.mode); }));
$('btnResume').onclick = () => setState('playing');
$('btnQuit').onclick = () => { if (mode === 'levels') openLevels(); else { setState('menu'); renderBests(); } };
$('btnAgain').onclick = () => again();
$('btnMenu').onclick = () => { setState('menu'); renderBests(); };

document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
  for (const t of ['missions', 'leaders', 'challenges', 'friends', 'club', 'progress', 'skins', 'live']) $('tab-' + t).hidden = t !== b.dataset.tab;
  if (b.dataset.tab === 'progress') renderProgress();
  if (b.dataset.tab === 'friends') refreshFriends();
  const wasClub = clubTabOpen; clubTabOpen = b.dataset.tab === 'club';
  if (clubTabOpen) refreshClub();
  if (wasClub !== clubTabOpen && online && online.clubs) startClubPoll();
  if (b.dataset.tab === 'challenges') refreshChallenges();
  try { localStorage.setItem('coilrush.tab', b.dataset.tab); } catch (e) {}
});
function pickBoard(which) {
  boardTab = which;
  for (const [id, w] of [['lbDaily', 'daily'], ['lbAll', 'all'], ['lbBlitz', 'blitz'], ['lbLevels', 'levels'], ['lbFriends', 'friends']]) $(id).setAttribute('aria-pressed', String(w === which));
  renderBoard();
}
$('lbDaily').onclick = () => pickBoard('daily');
$('lbAll').onclick = () => pickBoard('all');
$('lbLevels').onclick = () => pickBoard('levels');
$('lbBlitz').onclick = () => pickBoard('blitz');
$('lbFriends').onclick = () => { pickBoard('friends'); refreshFriends(); };

function toggleSound() {
  profile.sound = !profile.sound; setSound(profile.sound);
  $('soundBtn').setAttribute('aria-pressed', String(!profile.sound));
  $('soundBtn').setAttribute('aria-label', profile.sound ? 'Turn sound effects off' : 'Turn sound effects on');
  P.saveLocal(profile);
  if (profile.sound) { unlockAudio(); sfx.click(); }
}
$('soundBtn').onclick = toggleSound;
function toggleMusic() {
  profile.music = !profile.music;
  unlockAudio(); setMusic(profile.music);
  $('musicBtn').setAttribute('aria-pressed', String(!profile.music));
  $('musicBtn').setAttribute('aria-label', profile.music ? 'Turn music off' : 'Turn music on');
  P.saveLocal(profile); online?.saveProfile(profile);
  toast(profile.music ? 'Music on' : 'Music off');
}
$('musicBtn').onclick = toggleMusic;

// sound settings popover
const panel = $('audioPanel'), audioBtn = $('audioBtn');
// The panel lives at page level (the header row scrolls and fades its edges, which would clip it)
// and is placed under the gear button each time it opens.
document.body.append(panel);
function placePanel() {
  const r = audioBtn.getBoundingClientRect();
  panel.style.top = Math.round(Math.max(r.bottom, document.querySelector('.top').getBoundingClientRect().bottom) + 8) + 'px';
  panel.style.right = Math.max(16, Math.round(innerWidth - r.right)) + 'px';
  panel.style.left = 'auto';
}
function setPanel(open) {
  panel.hidden = !open; audioBtn.setAttribute('aria-expanded', String(open));
  if (open) { placePanel(); guardBack(); }
}
addEventListener('resize', () => { if (!panel.hidden) placePanel(); });
addEventListener('scroll', () => { if (!panel.hidden) placePanel(); }, { passive: true });
// Fade the edges of the scrollable badge row so it's obvious there is more to see.
const topRow = document.querySelector('.top-right');
function updateTopFade() {
  const scrollable = topRow.scrollWidth > topRow.clientWidth + 2;
  topRow.classList.toggle('fade-l', scrollable && topRow.scrollLeft > 2);
  topRow.classList.toggle('fade-r', scrollable && topRow.scrollLeft + topRow.clientWidth < topRow.scrollWidth - 2);
}
topRow.addEventListener('scroll', updateTopFade, { passive: true });
addEventListener('resize', updateTopFade);
new MutationObserver(updateTopFade).observe(topRow, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'], characterData: true });
setTimeout(updateTopFade, 300);
audioBtn.onclick = e => { e.stopPropagation(); unlockAudio(); setPanel(panel.hidden); };
document.addEventListener('pointerdown', e => { if (!panel.hidden && !panel.contains(e.target) && !e.target.closest('.audio-wrap')) setPanel(false); });
addEventListener('keydown', e => { if (e.code === 'Escape' && !panel.hidden) { setPanel(false); e.stopImmediatePropagation(); } }, true);
function syncVolumeUI() {
  $('musicVol').value = profile.musicVol; $('musicVolOut').textContent = profile.musicVol;
  $('sfxVol').value = profile.sfxVol; $('sfxVolOut').textContent = profile.sfxVol;
}
let volSave = null;
function onVolume() {
  profile.musicVol = +$('musicVol').value; profile.sfxVol = +$('sfxVol').value;
  $('musicVolOut').textContent = profile.musicVol; $('sfxVolOut').textContent = profile.sfxVol;
  setVolumes(profile.musicVol / 100, profile.sfxVol / 100);
  clearTimeout(volSave); volSave = setTimeout(() => { P.saveLocal(profile); online?.saveProfile(profile); }, 600);
}
$('musicVol').addEventListener('input', () => { unlockAudio(); if (!profile.music && +$('musicVol').value > 0) toggleMusic(); onVolume(); });
$('sfxVol').addEventListener('input', () => { unlockAudio(); if (!profile.sound && +$('sfxVol').value > 0) toggleSound(); onVolume(); });
$('sfxVol').addEventListener('change', () => sfx.eat(3));
syncVolumeUI();
$('musicBtn').setAttribute('aria-pressed', String(!profile.music));
$('btnPlay').addEventListener('click', () => {
  unlockAudio();
  if (state === 'ready') { setState('menu'); renderBests(); return; }
  if (state === 'dying') return;
  primary();
});
$('soundBtn').setAttribute('aria-pressed', String(!profile.sound));

const autoPause = () => { if (state === 'playing') setState('paused'); };
addEventListener('blur', autoPause);
document.addEventListener('visibilitychange', () => { if (document.hidden) autoPause(); suspendAudio(document.hidden); });
// Browsers only allow audio after a gesture: start the music on the first touch or click anywhere.
addEventListener('pointerdown', () => unlockAudio(), { once: true });

// ---------- accounts, player cards, live feed (Netlify build) ----------
let openModal = null, acctMode = 'login';
function showModal(id) {
  if (state === 'playing') setState('paused');
  guardBack();
  if (openModal && openModal !== id) $(openModal).hidden = true;
  openModal = id; $(id).hidden = false;
  if (id === 'chatModal') return;
  const first = $(id).querySelector('input, button:not(.sheet-x)'); if (first) setTimeout(() => first.focus(), 30);
}
function closeModal() { if (openModal) { $(openModal).hidden = true; openModal = null; } }
for (const id of ['acctModal', 'playerModal']) {
  $(id).addEventListener('pointerdown', e => { if (e.target === $(id)) closeModal(); });
}
$('acctClose').onclick = closeModal; $('pmClose').onclick = closeModal;

function setAcctMode(m) {
  acctMode = m;
  $('amLogin').setAttribute('aria-pressed', String(m === 'login'));
  $('amRegister').setAttribute('aria-pressed', String(m === 'register'));
  $('acctTitle').textContent = m === 'login' ? 'Welcome back' : 'Create your account';
  $('acctSub').textContent = m === 'login' ? 'Sign in to sync your progress across devices and post scores.' : 'Just a username and a password. Your current progress moves into the new account.';
  $('acctSubmit').textContent = m === 'login' ? 'Sign in' : 'Create account';
  $('acctPass').autocomplete = m === 'login' ? 'current-password' : 'new-password';
  $('acctHelp').hidden = m === 'login';
  $('acctErr').textContent = '';
}
$('amLogin').onclick = () => setAcctMode('login');
$('amRegister').onclick = () => setAcctMode('register');

function renderAcct() {
  const a = online?.auth; if (!a) return;
  const u = a.user;
  $('acctBtn').hidden = false;
  $('acctBtn').classList.toggle('guest', !u);
  $('acctName').textContent = u ? u.name : 'Sign in';
  $('acctPlus').hidden = !(u && isPlus());
  $('acctCrown').hidden = !(u && isChampion(u.id));
  $('acctBtn').setAttribute('aria-label', u ? `Account: ${u.name}` : 'Sign in or create an account');
  $('acctAva').style.backgroundImage = u ? `url("${avatarFor(u.name)}")` : '';
  $('acctOut').hidden = !!u; $('acctIn').hidden = !u;
  if (u) {
    $('acctMe').textContent = u.name;
    const li = P.levelInfo(profile.xp), stars = Object.values(profile.levels.stars).reduce((x, y) => x + y, 0);
    const rows = [['Rank', li.level], ['Runs', profile.games], ['Endless best', profile.best.endless], ['Level stars', `${stars} / 45`]];
    $('acctStats').replaceChildren(...rows.map(([k, v]) => { const d = el('div'); d.append(el('dt', null, k), el('dd', null, typeof v === 'number' ? v.toLocaleString() : v)); return d; }));
  }
}
$('acctBtn').onclick = () => { renderAcct(); if (!online.auth.user) setAcctMode(acctMode); showModal('acctModal'); };
$('btnGuestSignIn').onclick = () => { setAcctMode('register'); renderAcct(); showModal('acctModal'); };
$('acctLogout').onclick = async () => { await online.auth.logout(); closeModal(); toast('Signed out. Progress stays on this device.'); };
$('acctProfile').onclick = () => { const u = online.auth.user; closeModal(); if (u) openPlayer(u.name); };
$('acctForm').addEventListener('submit', async e => {
  e.preventDefault();
  const user = $('acctUser').value.trim(), pass = $('acctPass').value, err = $('acctErr'), btn = $('acctSubmit');
  if (!/^[A-Za-z0-9_]{3,16}$/.test(user)) { err.textContent = 'Usernames are 3–16 letters, numbers or underscores.'; $('acctUser').focus(); return; }
  if (pass.length < 6) { err.textContent = 'Passwords need at least 6 characters.'; $('acctPass').focus(); return; }
  err.textContent = ''; btn.disabled = true; btn.textContent = acctMode === 'login' ? 'Signing in…' : 'Creating account…';
  try {
    authKind = acctMode;
    const u = acctMode === 'login' ? await online.auth.login(user, pass) : await online.auth.register(user, pass);
    $('acctPass').value = '';
    closeModal();
    toast(acctMode === 'login' ? `Signed in as ${u.name}` : `Welcome, ${u.name}! Your progress is now saved.`, 'mint');
  } catch (ex) {
    err.textContent = ex.message || 'That did not work. Try again.';
  } finally {
    btn.disabled = false; btn.textContent = acctMode === 'login' ? 'Sign in' : 'Create account';
  }
});

// Swap the in-memory profile (sign-in / sign-out), keeping this device's sound and control settings.
function applyProfile(next) {
  for (const k of P.SETTINGS) next[k] = profile[k];
  profile = next; missions = P.ensureDay(profile);
  P.saveLocal(profile);
  renderAll(); renderAcct();
}
let authKind = null;   // 'login' | 'register', set just before the request
async function onAuthChange(user) {
  const kind = authKind; authKind = null;
  if (state === 'playing' || state === 'paused' || state === 'ready') { game = null; setState('menu'); }
  if (user) {
    const guest = profile;
    P.useKey(P.keyFor(user));
    const cached = P.loadLocal();                     // this account's copy on this device, if any
    const remote = await online.loadProfile();        // the account's copy on the server
    let next = remote && (remote.xp || 0) >= (cached.xp || 0) ? P.fromRemote(remote) : cached;
    if (kind === 'register' && !remote) {
      // A brand-new account takes over the guest's progress; the guest slot starts fresh.
      next = guest;
      const fresh = P.defaultProfile(); for (const k of P.SETTINGS) fresh[k] = guest[k];
      P.saveLocal(fresh, P.GUEST_KEY);
    }
    applyProfile(next);
    online.saveProfile(profile);
    await online.loadMine();
    if (online.pendingClaim && await online.redeemClaim()) {
      buyAfterLogin = false; sfx.clear();
      toast('Plus unlocked on your account: levels 6 to 15 and the exclusive skins are yours', 'gold');
    }
    renderPlusUI();
    if (online.push) { await online.push.adopt(); renderNotif(); }
    if (online.hasChat) { chatLastNotified = Date.now(); refreshInbox(); }
    refreshNotes();
    if (acceptAfterLogin) { const id = acceptAfterLogin; acceptAfterLogin = null; chAct('accept', id, doc => { chInvite = null; startChallenge(doc); }); }
    else refreshChallenges();
    if (buyAfterLogin && !isPlus()) { buyAfterLogin = false; openPlus('Your account is ready'); }
    if (online.friends) {
      $('lbFriends').hidden = false; frKnownIn = null; await refreshFriends(); await refreshClub();
      if (pendingClubCode) { const code = pendingClubCode; pendingClubCode = null; if (!clubMine) clubAct(() => online.clubs.join({ code }), 'You joined the club!'); }
    }
  } else {
    P.useKey(P.GUEST_KEY);
    applyProfile(P.loadLocal());
    renderPlusUI();
    renderNotif(); chWaiting = 0; chatUnread = 0; $('chatBadge').hidden = true; refreshNotes(); setTitle();
    frData = null; clubMine = null; clubPeek = null; $('lbFriends').hidden = true; if (boardTab === 'friends') pickBoard('daily');
    renderFriends(); refreshClub();
  }
  renderBoard();
}

const PLAYER_FIELDS = [['Rank', 'rank'], ['Runs', 'runs'], ['Endless best', 'endless'], ['Daily best today', 'daily'], ['Blitz best', 'blitz'], ['Level stars', 'stars'], ['Levels cleared', 'cleared'], ['Challenge wins', 'challengeWins']];
const CROWN_NAMES = { endless: '#1 All-time', daily: '#1 Today', blitz: '#1 Blitz', levels: '#1 Levels' };
async function openPlayer(name) {
  if (!online?.player) return;
  $('pmName').textContent = name; $('pmSince').textContent = 'Loading…'; $('pmErr').textContent = '';
  $('pmStats').replaceChildren(); $('pmAvatar').src = avatarFor(name); $('pmCrowns').replaceChildren(); $('pmActions').hidden = true;
  showModal('playerModal');
  try {
    const p = await online.player(name);
    $('pmName').textContent = p.name;
    $('pmAvatar').src = avatarFor(p.name);
    $('pmSince').textContent = (p.plus ? 'Plus member · ' : '') + 'Playing since ' + new Date(p.joined).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    $('pmCrowns').replaceChildren(...(p.crowns || []).map(k => { const c = el('span', 'crown-chip'); c.innerHTML = CROWN_SVG; c.append(CROWN_NAMES[k] || '#1'); return c; }));
    const me = online.auth && online.auth.user;
    $('pmActions').hidden = !((online.hasChallenges || online.friends) && (!me || me.id !== p.id));
    $('pmChallenge').onclick = () => { closeModal(); openChallengeForm(p.name); };
    $('pmMessage').hidden = !online.hasChat || (online.friends && p.friend !== 'friends');   // messages are friends-only
    $('pmMessage').onclick = () => { closeModal(); openChat(p.name); };
    const fb = $('pmFriend'), fs = p.friend;
    fb.hidden = !online.friends || !me || !fs || me.id === p.id;
    if (!fb.hidden) {
      fb.textContent = fs === 'friends' ? '✓ Friends' : fs === 'incoming' ? 'Accept friend' : fs === 'outgoing' ? 'Request sent' : 'Add friend';
      fb.disabled = fs === 'outgoing'; fb.className = 'btn' + (fs === 'incoming' ? ' primary' : '');
      fb.onclick = async () => {
        if (fs === 'friends') { if (!confirm(`Remove ${p.name} from your friends?`)) return; }
        fb.disabled = true;
        try {
          const r = fs === 'friends' ? await online.friends.remove(p.name) : fs === 'incoming' ? await online.friends.accept(p.name) : await online.friends.request(p.name);
          toast(fs === 'friends' ? `Removed ${p.name}` : r.status === 'friends' ? `You and ${p.name} are now friends` : `Friend request sent to ${p.name}`, 'mint');
          refreshFriends(); closeModal();
        } catch (e) { $('pmErr').textContent = e.message; fb.disabled = false; }
      };
    }
    $('pmClub').hidden = !p.club;
    if (p.club) { $('pmClub').replaceChildren(el('span', 'club-badge', p.club.tag), ' ' + p.club.name); $('pmClub').onclick = async () => { try { clubPeek = myId() && clubMine && clubMine.id === p.club.id ? null : await online.clubs.get(p.club.id); closeModal(); document.querySelector('.tabs [data-tab="club"]')?.click(); renderClub(); } catch (e) {} }; }
    $('pmStats').replaceChildren(...PLAYER_FIELDS.map(([k, f]) => {
      const d = el('div'); d.append(el('dt', null, k), el('dd', null, f === 'stars' ? `${p.stars} / 45` : f === 'cleared' ? `${p.cleared} / 15` : Number(p[f] || 0).toLocaleString())); return d;
    }));
  } catch (e) {
    $('pmSince').textContent = ''; $('pmErr').textContent = e.message || 'Could not load that player.';
  }
}
$('findForm').addEventListener('submit', e => {
  e.preventDefault();
  const n = $('findName').value.trim();
  if (n) openPlayer(n);
});

const ago = t => { const s = Math.max(1, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
let msSeen = null, msToastAt = 0;
async function renderFeed(data) {
  renderAcct();
  if (data.community) renderCommunity(data.community);
  // live milestone pop-ups (no permission needed)
  const ms = data.events.filter(e => e.mode === 'milestone');
  const fresh = msSeen != null ? ms.filter(e => e.at > msSeen && e.id !== myId()).sort((a, b) => b.value - a.value) : [];
  if (fresh.length && Date.now() - msToastAt > 30e3) {
    msToastAt = Date.now();
    toast(`🎉 ${fresh[0].name} just crossed ${Number(fresh[0].value).toLocaleString()} points!` + (fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ''), 'gold', { social: true });
  }
  msSeen = Math.max(msSeen || 0, ...ms.map(e => e.at), Date.now() - 60e3);
  const o = online.online();
  $('lvOnline').textContent = o ? o.here : '–';
  $('lvPlaying').textContent = o ? o.playing : '–';
  $('lvPlayers').textContent = data.stats.players.toLocaleString();
  $('lvRunsToday').textContent = data.stats.runsToday.toLocaleString();
  $('liveUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const list = $('feedList');
  if (!data.events.length) { list.replaceChildren(el('li', 'empty', 'No runs yet. Yours could be the first.')); return; }
  const ps = await online.profiles(data.events.map(e => e.id));
  list.replaceChildren(...data.events.slice(0, 25).map(e => {
    const li = el('li'), img = el('img'); img.alt = ''; img.src = ps[e.id]?.avatarUrl || '';
    const what = el('span', 'what'), who = el('b', null, e.name);
    who.onclick = () => openPlayer(e.name);
    if (isChampion(e.id)) { const c = el('span', 'crown-ic'); c.innerHTML = CROWN_SVG; what.append(c); }
    const txt = e.mode === 'giveaway' ? ' won Coil Rush Plus in the giveaway 🎁'
      : e.mode === 'milestone' ? ` crossed ${Number(e.value).toLocaleString()} points for the first time 🎉`
      : e.mode === 'levels' ? ` cleared level ${e.level} ${'★'.repeat(e.stars || 1)}`
      : e.mode === 'challenge' ? (e.draw ? ` and ${e.vs} drew a ${Number(e.target).toLocaleString()} challenge` : ` beat ${e.vs} to ${Number(e.target).toLocaleString()}${e.reach != null ? ` in ${Number(e.reach).toFixed(1)}s` : ''}`)
      : ` scored ${Number(e.score).toLocaleString()} in ${MODES[e.mode]?.name || 'Endless'}`;
    what.append(who, document.createTextNode(txt));
    li.append(img, what, el('time', null, ago(e.at)));
    return li;
  }));
}

// ---------- Coil Rush Plus ----------
let buyAfterLogin = false;
function renderPlusUI() {
  const on = paywallOn();
  $('plusLine').hidden = !on || isPlus();
  $('acctPlus').hidden = !(online?.auth?.user && isPlus());
  if (on && online.payments.price) for (const id of ['plusPrice', 'plusPrice2']) { const e = $(id); if (e) e.textContent = online.payments.price; }
  renderSkins();
  if (state === 'select') renderLevels();
}
function openPlus(reason = 'Get the whole game') {
  if (!paywallOn()) return;
  $('plusReason').textContent = reason;
  const owned = isPlus();
  $('plusBuyBox').hidden = owned; $('plusOwned').hidden = !owned; $('plusWaiting').hidden = true; $('plusClaim').hidden = true;
  $('plusErr').textContent = '';
  const guest = !online.auth.user;
  $('plusGuestNote').hidden = !guest; $('plusDirectBox').hidden = !guest;
  $('plusBuy').replaceChildren(...(guest ? [document.createTextNode('Create a FREE account')]
    : [document.createTextNode('Get Plus for '), Object.assign(el('span', null, online.payments.price || '$2.99'), { id: 'plusPrice' })]));
  showModal('plusModal');
}
$('plusClose').onclick = closeModal;
$('plusModal').addEventListener('pointerdown', e => { if (e.target === $('plusModal')) closeModal(); });
$('plusLine').onclick = () => openPlus();
function goCheckout() {
  const url = online.buyUrl();
  if (!url) { $('plusErr').textContent = 'Checkout is not available right now. Try again later.'; return; }
  P.saveLocal(profile);
  location.href = url;
}
function openRegister(sub, thenBuy) {
  buyAfterLogin = thenBuy; closeModal(); setAcctMode('register');
  if (sub) $('acctSub').textContent = sub;
  renderAcct(); showModal('acctModal');
}
$('plusBuy').onclick = () => {
  if (!online.auth.user) { openRegister('A FREE account saves your progress and scores, and lets you add Plus any time.', true); return; }
  goCheckout();
};
$('plusDirect').onclick = goCheckout;   // guest pays first; the purchase is claimed by their next sign-in
$('plusClaimBtn').onclick = () => openRegister('Create your FREE account and the Plus you just bought is added to it.', false);
// Back from Stripe: the webhook can take a few seconds, so poll until the account shows Plus.
async function confirmPurchase() {
  history.replaceState(null, '', location.pathname + location.search);
  if (!online?.auth?.user) {
    // Guest checkout: wait for Stripe's confirmation, then ask them to make (or sign in to) an account.
    if (!online?.pendingClaim) { toast('Sign in to the account you bought Plus with.'); return; }
    openPlus('Thanks for your purchase');
    $('plusBuyBox').hidden = true; $('plusWaiting').hidden = false;
    for (let i = 0; i < 20; i++) {
      if (await online.claimPaid()) { $('plusWaiting').hidden = true; $('plusClaim').hidden = false; $('plusReason').textContent = 'One last step'; sfx.clear(); return; }
      await new Promise(r => setTimeout(r, 2000));
    }
    $('plusWaiting').hidden = true;
    $('plusErr').textContent = 'Your payment is still being confirmed. Create your FREE account and Plus will be added as soon as it arrives.';
    $('plusClaim').hidden = false;
    return;
  }
  if (online.pendingClaim && await online.redeemClaim()) { renderPlusUI(); renderAcct(); }
  openPlus('Thanks for your purchase');
  $('plusBuyBox').hidden = true; $('plusWaiting').hidden = false;
  for (let i = 0; i < 20; i++) {
    if (await online.refreshMe()) {
      $('plusWaiting').hidden = true; $('plusOwned').hidden = false; $('plusReason').textContent = 'Welcome to Plus';
      sfx.clear(); renderPlusUI(); renderAcct(); renderBoard();
      toast('Plus unlocked: levels 6 to 15 and the exclusive skins are yours', 'gold');
      return;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  $('plusWaiting').hidden = true;
  $('plusErr').textContent = 'Your payment went through, but Plus has not appeared yet. Reload the page in a minute. If it still is not there, contact us with your username.';
}

// ---------- share ----------
function shareUrl() {
  const tag = mode === 'levels' ? '#levels' : mode === 'daily' ? '#daily' : '';
  if (online && online.kind === 'netlify') return location.origin + '/' + tag;
  if (window.claude) return 'https://claude.ai/artifact/UoUdpSsFiEfQnEK31YAeuF' + tag;
  return location.protocol.startsWith('http') ? location.origin + location.pathname : '';
}
function shareMessage() {
  const s = runStats(true), time = fmtTime(s.seconds), url = shareUrl();
  let lines;
  if (mode === 'levels') {
    const L = LEVELS[curLevel - 1], st = levelResult ? levelResult.stars : 0;
    lines = game.won
      ? [`🐍 Coil Rush · Level ${curLevel}: ${L.name}`, `Cleared ${'★'.repeat(st)}${'☆'.repeat(3 - st)} · ${game.score.toLocaleString()} pts · ${time}`]
      : [`🐍 Coil Rush · Level ${curLevel}: ${L.name}`, `${game.eaten}/${L.target} berries before I crashed. Can you clear it?`];
  } else {
    const title = mode === 'daily' ? `Daily Run ${dayKey()}` : 'Endless';
    const extras = [`🍓 ${s.berries}`, s.goldens ? `⭐ ${s.goldens}` : '', s.fevers ? `🔥 Fever ×${s.fevers}` : ''].filter(Boolean).join('  ');
    lines = [`🐍 Coil Rush · ${title}`, `${game.score.toLocaleString()} pts · ×${s.maxCombo} combo · ${time}`, extras];
  }
  lines.push(url ? `Beat me: ${url}` : 'Beat my score!');
  return lines.filter(Boolean).join('\n');
}
let shareFile = null, shareObjUrl = null;
function cardData() {
  const st = runStats(true), u = online?.auth?.user;
  const L = mode === 'levels' ? LEVELS[curLevel - 1] : null;
  const base = {
    score: game.score, skin: skin(), url: shareUrl(),
    player: u ? u.name : null, badge: u && isPlus() ? 'PLUS' : null,
    playerSub: `Rank ${P.levelInfo(profile.xp).level}` + (profile.streak > 1 ? ` · ${profile.streak}-day streak` : ''),
    crown: !!(u && isChampion(u.id)),
  };
  if (L) return { ...base, modeLabel: `Level ${curLevel} · ${L.name}`, accent: '#7af0cf', stars: game.won ? (levelResult ? levelResult.stars : 1) : 0,
    scoreLabel: game.won ? 'points · level cleared' : `points · ${game.eaten} of ${L.target} berries`,
    stats: [['Berries', `${game.eaten}/${L.target}`], ['Combo', '×' + st.maxCombo], ['Time', fmtTime(st.seconds)]],
    cta: game.won ? 'Can you clear it?' : 'Can you do better?' };
  if (challenge) return { ...base, modeLabel: `Challenge · ${challenge.target.toLocaleString()}`, accent: '#c6a2ff',
    scoreLabel: challenge.reach != null ? `points · hit ${challenge.target.toLocaleString()} in ${challenge.reach.toFixed(1)}s` : 'points',
    stats: [['Target', challenge.target.toLocaleString()], ['Time', challenge.reach != null ? challenge.reach.toFixed(1) + 's' : fmtTime(st.seconds)], ['Combo', '×' + st.maxCombo], ['Versus', challenge.opp.slice(0, 9)]],
    cta: 'Think you are faster?' };
  return { ...base, modeLabel: mode === 'daily' ? `Daily Run · ${dayKey()}` : 'Endless', accent: mode === 'daily' ? '#ffc94a' : '#ff7a59',
    stats: [['Combo', '×' + st.maxCombo], ['Length', st.length], ['Time', fmtTime(st.seconds)], ['Golden', st.goldens]] };
}
async function openShare() {
  const text = shareMessage(), url = shareUrl();
  const enc = encodeURIComponent;
  $('shareX').href = 'https://x.com/intent/post?text=' + enc(text);
  $('shareWa').href = 'https://wa.me/?text=' + enc(text);
  $('shareTg').href = 'https://t.me/share/url?url=' + enc(url) + '&text=' + enc(text.replace(/\n?Beat me:.*$/, ''));
  $('shareRd').href = 'https://www.reddit.com/submit?url=' + enc(url) + '&title=' + enc(text.split('\n').slice(0, 2).join(' · '));
  $('shareFb').href = 'https://www.facebook.com/sharer/sharer.php?u=' + enc(url);
  for (const id of ['shareFb', 'shareTg', 'shareRd']) $(id).hidden = !url;
  $('shareText').hidden = true; $('shareImg').hidden = true; $('shareMaking').hidden = false;
  for (const id of ['shareNative', 'shareSave', 'shareCopyImg']) $(id).hidden = true;
  showModal('shareModal');
  try {
    const { blob } = await makeShareCard(cardData());
    if (shareObjUrl) URL.revokeObjectURL(shareObjUrl);
    shareObjUrl = URL.createObjectURL(blob);
    shareFile = new File([blob], `coil-rush-${mode}-${game.score}.png`, { type: 'image/png' });
    $('shareImg').src = shareObjUrl; $('shareImg').hidden = false; $('shareMaking').hidden = true;
    const canFiles = !!(navigator.canShare && navigator.canShare({ files: [shareFile] }));
    $('shareNative').hidden = !canFiles;
    $('shareSave').hidden = !!window.claude;              // downloads are blocked inside claude.ai
    $('shareCopyImg').hidden = !(window.ClipboardItem && navigator.clipboard && navigator.clipboard.write);
    $('shareHint').textContent = window.claude
      ? 'Right-click or long-press the image to save it, then post it anywhere.'
      : canFiles ? 'Share image opens Instagram, TikTok, WhatsApp and more.' : 'Save the image, then post it on Instagram, TikTok or anywhere else.';
  } catch (e) {
    reportError(e, 'sharecard');
    $('shareMaking').textContent = 'Could not draw the picture, but you can still copy the text.';
  }
}
$('btnShare').onclick = () => openShare();
$('shareClose').onclick = closeModal;
$('shareModal').addEventListener('pointerdown', e => { if (e.target === $('shareModal')) closeModal(); });
$('shareNative').onclick = async () => {
  try { await navigator.share({ files: [shareFile], text: shareMessage(), title: 'Coil Rush' }); }
  catch (e) { if (!e || e.name !== 'AbortError') toast('Sharing did not work here. Save the image instead.'); }
};
$('shareSave').onclick = () => {
  const a = document.createElement('a'); a.href = shareObjUrl; a.download = shareFile.name;
  document.body.append(a); a.click(); a.remove(); toast('Image saved', 'mint');
};
$('shareCopyImg').onclick = async () => {
  try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': shareFile })]); toast('Image copied. Paste it into any post.', 'mint'); }
  catch (e) { toast('Copying images is not supported here. Save it instead.'); }
};
$('shareCopy').onclick = async () => {
  const text = shareMessage();
  try { await navigator.clipboard.writeText(text); toast('Copied! Paste it anywhere to challenge your friends.', 'mint'); return; } catch (e) {}
  const box = $('shareText'); box.value = text; box.hidden = false; box.focus(); box.select();
};

// ---------- crowns ----------
const CROWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7.5l4.6 4 4.4-6.5 4.4 6.5 4.6-4-1.8 11H4.8z" fill="currentColor"/><rect x="4.8" y="19.6" width="14.4" height="2" rx="1" fill="currentColor"/></svg>';
function isChampion(id) {
  if (!id) return false;
  const ch = (online && online.champions) || {};
  return Object.values(ch).includes(id) || ['daily', 'all', 'levels'].some(k => boards[k].rows && boards[k].rows[0] && boards[k].rows[0].id === id);
}

// ---------- challenges ----------
let chWaiting = 0;
function setTitle() {
  const n = chWaiting + (typeof chatUnread === 'number' ? chatUnread : 0) + (typeof notesUnread === 'number' ? notesUnread : 0);
  document.title = n ? `(${n}) Coil Rush` : 'Coil Rush';
  // Badge on the installed app's icon where supported (no notification permission needed on most platforms)
  try { if (n && navigator.setAppBadge) navigator.setAppBadge(n).catch(() => {}); else if (!n && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {}); } catch (e) {}
}
let chList = [], chKnown = null, chTarget = 1000, chInvite = null, acceptAfterLogin = null;
const fmtLeft = ms => { if (ms <= 0) return 'ending now'; const h = Math.floor(ms / 3.6e6), m = Math.floor((ms % 3.6e6) / 6e4); return h ? `${h}h ${m}m` : `${Math.max(1, m)}m`; };
const fmtRes = r => (!r ? 'no runs yet' : r.reach != null ? `${r.reach.toFixed(1)}s` : `best ${Number(r.best || 0).toLocaleString()}`);
const myId = () => (online && online.auth && online.auth.user ? online.auth.user.id : null);
const chLink = id => location.origin + '/#ch-' + id;

function startChallenge(doc, quick = false) {
  const me = myId(), opp = doc.from.id === me ? doc.to : doc.from;
  start('endless', quick, curLevel, { seed: hashStr('ch:' + doc.id), challenge: { id: doc.id, target: doc.target, opp: opp ? opp.name : 'someone', reach: null, doc } });
  toast(`Reach ${doc.target.toLocaleString()} as fast as you can`, 'gold');
}
function challengeHit() {
  challenge.reach = Math.round(runTime * 10) / 10;
  game.won = true; game.alive = false;
  sfx.clear(); haptic([30, 50, 30]);
  game.snake.forEach((c, i) => { if (i % 2 === 0) renderer.burst(c.x, c.y, i % 4 ? '#ffc94a' : '#c6a2ff', 6, 1.4); });
  toast(`${challenge.target.toLocaleString()} in ${challenge.reach.toFixed(1)}s!`, 'gold');
  dyingT = 0; state = 'dying';
}
function challengeStanding(doc) {
  const me = myId(), opp = doc.from.id === me ? doc.to : doc.from, mine = doc.results[me], theirs = opp ? doc.results[opp.id] : null;
  if (doc.status === 'done') return doc.winner === me ? `You won the challenge against ${opp.name}!` : doc.winner ? `${opp.name} won this one. Rematch?` : 'It was a draw.';
  const t = `You: ${fmtRes(mine)} · ${opp ? opp.name : 'Them'}: ${fmtRes(theirs)}`;
  return `${t} · ends in ${fmtLeft(doc.deadline - Date.now())}`;
}

function openChallengeForm(name = '') {
  document.querySelector('.tabs [data-tab="challenges"]').click();
  $('chName').value = name; updateChButton();
  $('tab-challenges').scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (online.auth.user) setTimeout(() => $('chName').focus(), 300);
}
function updateChButton() {
  const n = $('chName').value.trim();
  $('chCreate').textContent = n ? `Challenge ${n} to ${chTarget.toLocaleString()}` : `Create a ${chTarget.toLocaleString()} challenge link`;
}
document.querySelectorAll('.ch-targets button').forEach(b => b.onclick = () => {
  chTarget = +b.dataset.target;
  document.querySelectorAll('.ch-targets button').forEach(x => x.setAttribute('aria-checked', String(x === b)));
  updateChButton(); sfx.click();
});
$('chName').addEventListener('input', updateChButton);
$('chSignup').onclick = () => openRegister('A FREE account lets you challenge players and saves your progress.', false);
$('chForm').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('chName').value.trim(), btn = $('chCreate'), err = $('chErr');
  if (name && !/^[A-Za-z0-9_]{3,16}$/.test(name)) { err.textContent = 'Usernames are 3–16 letters, numbers or underscores.'; return; }
  err.textContent = ''; btn.disabled = true;
  try {
    const c = await online.challenges.create(name, chTarget);
    $('chName').value = ''; updateChButton();
    if (!c.to) await shareChallengeLink(c); else toast(`Challenge sent to ${c.to.name}`, 'mint');
    await refreshChallenges();
  } catch (ex) { err.textContent = ex.message || 'Could not create the challenge.'; }
  finally { btn.disabled = false; }
});
async function shareChallengeLink(c) {
  const text = `I challenge you to hit ${c.target.toLocaleString()} points in Coil Rush. Same board, fastest time wins. ${chLink(c.id)}`;
  if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(text); toast('Challenge link copied. Send it to anyone!', 'mint'); }
  catch (e) { toast('Copy this link: ' + chLink(c.id)); }
}
async function chAct(fn, id, ok) {
  try { const c = await online.challenges[fn](id); if (ok) ok(c); await refreshChallenges(); }
  catch (e) { toast(e.message || 'That did not work.'); await refreshChallenges(); }
}

function chItem(c) {
  const me = myId(), fromMe = c.from.id === me, opp = fromMe ? c.to : c.from;
  const box = el('div', 'ch-item'), top = el('div', 'ch-top'), btns = el('div', 'ch-btns');
  const who = el('b', null, opp ? `vs ${opp.name}` : 'Open challenge link');
  if (opp && isChampion(opp.id)) { const cr = el('span', 'crown-ic'); cr.innerHTML = CROWN_SVG; who.prepend(cr); }
  top.append(who, el('span', 'ch-target', c.target.toLocaleString()));
  box.append(top);
  const line = t => { const p = el('div', 'ch-line'); p.textContent = t; box.append(p); return p; };
  const btn = (label, cls, fn) => { const b = el('button', 'btn ' + cls, label); b.onclick = fn; btns.append(b); };
  if (c.status === 'pending' && !fromMe) {
    box.classList.add('incoming');
    line(`${c.from.name} wants to race you to ${c.target.toLocaleString()} points · expires in ${fmtLeft(c.expiresAt - Date.now())}`);
    btn('Accept and play', 'primary', () => chAct('accept', c.id, doc => startChallenge(doc)));
    btn('Decline', '', () => chAct('decline', c.id));
  } else if (c.status === 'pending') {
    line(c.to ? `Waiting for ${c.to.name} to accept · expires in ${fmtLeft(c.expiresAt - Date.now())}` : `Anyone with the link can accept · expires in ${fmtLeft(c.expiresAt - Date.now())}`);
    if (!c.to) btn('Share link', 'primary', () => shareChallengeLink(c));
    btn('Cancel', '', () => chAct('cancel', c.id));
  } else if (c.status === 'active') {
    const p = line(''); p.append('You: ', el('strong', null, fmtRes(c.results[me])), ` · ${opp.name}: `, el('strong', null, fmtRes(c.results[opp.id])));
    line(`Ends in ${fmtLeft(c.deadline - Date.now())}, or as soon as you both hit ${c.target.toLocaleString()}`);
    btn(c.results[me] && c.results[me].reach != null ? 'Beat your time' : 'Play', 'primary', () => startChallenge(c));
    if (online.hasChat) btn('Message', '', () => openChat(opp.name));
  } else {
    const r = el('div', 'ch-line ch-result');
    if (c.status === 'done') {
      r.classList.add(c.winner === me ? 'win' : c.winner ? 'loss' : '');
      r.textContent = c.winner === me ? 'You won' : c.winner ? `${opp.name} won` : 'Draw';
      box.append(r);
      line(`You: ${fmtRes(c.results[me])} · ${opp.name}: ${fmtRes(c.results[opp.id])}`);
      if (opp) btn('Rematch', '', () => openChallengeForm(opp.name));
      if (opp && online.hasChat) btn('Message', '', () => openChat(opp.name));
    } else {
      r.textContent = c.status === 'declined' ? (fromMe ? `${opp.name} declined` : 'You declined') : c.status === 'cancelled' ? 'Cancelled' : 'Expired';
      box.append(r);
    }
  }
  if (btns.children.length) box.append(btns);
  return box;
}
function renderChallenges() {
  if (!online || !online.hasChallenges) return;
  const signedIn = !!myId();
  $('chGuest').hidden = signedIn; $('chForm').hidden = !signedIn;
  const lists = $('chLists'); lists.replaceChildren();
  renderInvite();
  if (!signedIn && chInvite && chInvite.status === 'pending') $('chGuest').hidden = true;   // the invite already has a sign-up button
  if (!signedIn) { $('chBadge').hidden = true; return; }
  const me = myId();
  const groups = [
    ['Waiting for you', chList.filter(c => c.status === 'pending' && c.from.id !== me)],
    ['In progress', chList.filter(c => c.status === 'active')],
    ['Sent', chList.filter(c => c.status === 'pending' && c.from.id === me)],
    ['Finished', chList.filter(c => !['pending', 'active'].includes(c.status)).slice(0, 8)],
  ];
  for (const [title, items] of groups) {
    if (!items.length) continue;
    lists.append(el('h3', null, title), ...items.map(chItem));
  }
  if (!chList.length) lists.append(el('p', 'ch-empty', 'No challenges yet. Pick a target above and challenge someone from the leaderboard, or send a link to a friend.'));
  const waiting = groups[0][1].length + chList.filter(c => c.status === 'active' && !(c.results[me] && c.results[me].reach != null)).length;
  $('chBadge').hidden = !waiting; $('chBadge').textContent = waiting;
  chWaiting = waiting; setTitle();
  $('chUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
async function refreshChallenges() {
  if (!online || !online.hasChallenges || !myId()) { renderChallenges(); return; }
  try {
    const list = await online.challenges.list();
    const me = myId();
    if (chKnown) {
      for (const c of list) {
        const prev = chKnown.get(c.id);
        if (!prev && c.status === 'pending' && c.from.id !== me) {
          toast(`⚔️ ${c.from.name} challenged you to ${c.target.toLocaleString()}!`, 'gold', { social: true }); if (state !== 'playing') sfx.goldenSpawn();
          // Tab in the background and push isn't set up on this device: show a notification from the page.
          if (document.hidden && notifState !== 'on' && online.push) online.push.showLocal("You've been challenged!", `${c.from.name} challenged you to hit ${c.target.toLocaleString()} points.`);
        }
        if (prev && prev !== 'done' && c.status === 'done') {
          const opp = c.from.id === me ? c.to : c.from;
          toast(c.winner === me ? `You beat ${opp.name} to ${c.target.toLocaleString()}!` : c.winner ? `${opp.name} beat you to ${c.target.toLocaleString()}` : `Your challenge with ${opp.name} was a draw`, c.winner === me ? 'gold' : '', { social: true });
        }
        if (prev === 'pending' && c.status === 'active' && c.from.id === me) toast(`${c.to.name} accepted your ${c.target.toLocaleString()} challenge!`, 'mint', { social: true });
      }
    }
    chKnown = new Map(list.map(c => [c.id, c.status]));
    chList = list;
  } catch (e) {}
  renderChallenges();
}

// Invite links: #ch-<id>
function renderInvite() {
  const box = $('chInvite');
  if (!chInvite) { box.hidden = true; return; }
  const c = chInvite, me = myId();
  box.hidden = false; box.replaceChildren();
  const p = el('p');
  if (c.status !== 'pending' || (c.to && c.to.id !== me) || c.from.id === me) {
    p.textContent = c.from.id === me ? 'This is your own challenge link. Send it to a friend!' : 'This challenge is no longer open.';
    box.append(p); return;
  }
  p.append(el('b', null, c.from.name), ` challenges you to hit ${c.target.toLocaleString()} points. Same board, fastest time wins.`);
  const b = el('button', 'btn primary', me ? 'Accept and play' : 'Create a FREE account to accept');
  b.onclick = () => {
    if (!me) { acceptAfterLogin = c.id; openRegister(`${c.from.name} challenged you. Create a FREE account to accept.`, false); return; }
    chAct('accept', c.id, doc => { chInvite = null; startChallenge(doc); });
  };
  box.append(p, b);
}

function openChallengeHash() {
  const cm = location.hash.match(/^#chat-([A-Za-z0-9_]{3,16})$/);
  if (cm && online && online.hasChat) { history.replaceState(null, '', location.pathname + location.search); openChat(cm[1]); return; }
  if (location.hash === '#challenges' && online && online.challenges) {
    history.replaceState(null, '', location.pathname + location.search);
    document.querySelector('.tabs [data-tab="challenges"]').click();
    $('tab-challenges').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const m = location.hash.match(/^#ch-([A-Za-z0-9_-]{8,24})$/);
  if (!m || !online || !online.challenges) return;
  history.replaceState(null, '', location.pathname + location.search);
  online.challenges.get(m[1]).then(c => {
    chInvite = c; document.querySelector('.tabs [data-tab="challenges"]').click();
    if (c.status === 'pending' && c.from.id !== myId()) toast(`${c.from.name} challenged you! See Challenges.`, 'gold');
    renderInvite();
    $('chInvite').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }).catch(() => toast('That challenge link no longer works.'));
}

// ---------- notifications ----------
let notifState = 'unsupported';
const NOTIF_TEXT = {
  on: ['On for this device', "You'll get a notification when someone challenges you, accepts, sets a time or wins."],
  off: ['Off', 'Get a notification when someone challenges you, even when the game is closed.'],
  'ios-install': ['Needs one step on iPhone', 'Tap the Share button, then "Add to Home Screen". Open Coil Rush from your Home Screen and turn notifications on there.'],
  denied: ['Blocked', 'Notifications are blocked for this site. Allow them in your browser or phone settings, then come back here.'],
  guest: ['Off', 'Create a FREE account to get a notification when someone challenges you.'],
};
async function renderNotif() {
  if (!online || !online.push) return;
  const signedIn = !!myId();
  notifState = signedIn ? await online.push.state() : 'guest';
  $('notifSection').hidden = notifState === 'unsupported';
  const [label, hint] = NOTIF_TEXT[notifState] || NOTIF_TEXT.off;
  $('notifState').textContent = label;
  $('notifState').className = 'notif-state' + (notifState === 'on' ? ' on' : notifState === 'denied' ? ' blocked' : '');
  $('notifHint').textContent = hint;
  $('notifToggle').hidden = notifState === 'ios-install' || notifState === 'denied';
  $('notifToggle').textContent = notifState === 'on' ? 'Turn off' : notifState === 'guest' ? 'Create account' : 'Turn on';
  $('notifTest').hidden = notifState !== 'on';
  // banner in the Challenges tab
  let dismissed = false; try { dismissed = localStorage.getItem('coilrush.notifBannerHidden') === '1'; } catch (e) {}
  const showBanner = signedIn && !dismissed && (notifState === 'off' || notifState === 'ios-install');
  $('notifBanner').hidden = !showBanner;
  $('notifBanner').classList.toggle('no-btn', notifState === 'ios-install');
  $('notifBannerBtn').hidden = notifState === 'ios-install';
  $('notifBannerText').textContent = notifState === 'ios-install' ? 'On iPhone: tap Share, then "Add to Home Screen". Open Coil Rush from there and turn notifications on.' : 'Get a notification on this device when someone challenges you.';
}
async function turnOnNotif() {
  if (!myId()) { openRegister('Create a FREE account to get challenge notifications.', false); return; }
  try { await online.push.enable(); toast('Notifications are on. We will let you know when you are challenged.', 'mint'); sfx.click(); }
  catch (e) { toast(e.message || 'Could not turn on notifications.'); }
  renderNotif();
}
$('notifToggle').onclick = async () => {
  if (notifState === 'on') { await online.push.disable(); toast('Notifications turned off for this device.'); renderNotif(); }
  else turnOnNotif();
};
$('notifBannerBtn').onclick = turnOnNotif;
$('notifBannerX').onclick = () => { try { localStorage.setItem('coilrush.notifBannerHidden', '1'); } catch (e) {} $('notifBanner').hidden = true; };
$('notifTest').onclick = async () => {
  try { await online.push.test(); toast('Test sent. It should pop up in a moment.', 'mint'); } catch (e) { toast(e.message || 'Could not send a test.'); }
};
// A tapped notification focuses an open game tab: jump to Challenges.
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', ev => {
  if (!ev.data || ev.data.type !== 'open') return;
  const hash = new URL(ev.data.url, location.origin).hash, cm = hash.match(/^#chat-([A-Za-z0-9_]{3,16})$/);
  if (cm) openChat(cm[1]);
  else { document.querySelector('.tabs [data-tab="challenges"]')?.click(); refreshChallenges(); }
});

// ---------- in-game notifications (the bell) — work without any permission ----------
let notesUnread = 0, notesList = [], notesPrefs = null;
const bellPanel = $('bellPanel'); document.body.append(bellPanel);
const NOTE_ICON = { streak: '🔥', comeback: '🐍', milestone: '🎉', info: '⚔️', giveaway: '🎁' };
async function refreshNotes() {
  if (!online || !online.hasNotes || !myId()) { notesUnread = 0; $('bellBtn').hidden = true; setTitle(); return; }
  $('bellBtn').hidden = false;
  try { const r = await online.notes(); notesList = r.notes; notesUnread = r.unread; notesPrefs = r.prefs; } catch (e) { return; }
  $('bellBadge').hidden = !notesUnread; $('bellBadge').textContent = notesUnread > 99 ? '99+' : notesUnread;
  setTitle(); renderPrefs();
  if (!bellPanel.hidden) renderBell();
}
function renderBell() {
  const list = $('bellList');
  if (!notesList.length) list.replaceChildren(el('li', 'empty', 'Nothing yet. Challenges, streak reminders and player milestones will show up here.'));
  else list.replaceChildren(...notesList.map(n => {
    const li = el('li', n.at > (notesSeenLocal || 0) ? 'new' : ''), b = el('button'), t = el('span', 'bt');
    t.append(el('b', null, n.title), el('span', null, n.body));
    b.append(el('span', 'bi', NOTE_ICON[n.kind] || '🔔'), t, el('time', null, ago2(n.at)));
    b.onclick = () => { setBell(false); const h = (n.url || '').split('#')[1]; if (h) { location.hash = '#' + h; } else if (n.kind === 'milestone' && n.who) openPlayer(n.who); };
    li.append(b); return li;
  }));
  $('bellFoot').textContent = notifState === 'on' ? '' : 'Tip: turn on notifications in Options to get these even when the game is closed.';
}
let notesSeenLocal = 0;
function setBell(open) {
  bellPanel.hidden = !open; $('bellBtn').setAttribute('aria-expanded', String(open));
  if (!open) return;
  guardBack();
  const r = $('bellBtn').getBoundingClientRect();
  bellPanel.style.top = Math.round(Math.max(r.bottom, document.querySelector('.top').getBoundingClientRect().bottom) + 8) + 'px';
  bellPanel.style.right = Math.max(16, Math.round(innerWidth - r.right)) + 'px'; bellPanel.style.left = 'auto';
  renderBell();
  notesSeenLocal = Date.now();
  if (notesUnread) { notesUnread = 0; $('bellBadge').hidden = true; setTitle(); online.notesSeen().catch(() => {}); }
}
$('bellBtn').onclick = e => { e.stopPropagation(); setBell(bellPanel.hidden); };
$('bellClose').onclick = () => setBell(false);
document.addEventListener('pointerdown', e => { if (!bellPanel.hidden && !bellPanel.contains(e.target) && !e.target.closest('#bellBtn')) setBell(false); });
function renderPrefs() {
  const show = !!(online && online.hasNotes && myId() && notesPrefs);
  $('prefRows').hidden = !show;
  if (show) { $('prefStreak').checked = notesPrefs.streakReminders; $('prefMilestones').checked = notesPrefs.milestoneAlerts; }
}
$('prefStreak').onchange = () => online.setPrefs({ streakReminders: $('prefStreak').checked }).then(() => toast($('prefStreak').checked ? 'Streak reminders on' : 'Streak reminders off')).catch(() => {});
$('prefMilestones').onchange = () => online.setPrefs({ milestoneAlerts: $('prefMilestones').checked }).then(() => toast($('prefMilestones').checked ? 'Milestone alerts on' : 'Milestone alerts off')).catch(() => {});

// ---------- direct messages ----------
// While a chat is open it checks for new messages every 2.5s; otherwise the inbox is checked every
// 20s (once a minute in a background tab) and push notifications cover the rest.
let chatWith = null, chatMsgs = [], chatSince = 0, chatSeenAt = 0, chatBlockedState = { byMe: false, byThem: false };
let chatUnread = 0, chatLastNotified = Date.now(), chatTimer = null, chatBusy = false;
function slowWhenHidden(fn, ms) { let n = 0; return setInterval(() => { n++; if (!document.hidden || n % 3 === 0) fn(); }, ms); }
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const ago2 = t => { const m = Math.round((Date.now() - t) / 6e4); return m < 1 ? 'now' : m < 60 ? m + 'm' : m < 1440 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };

function openChat(name) {
  if (!online || !online.hasChat) return;
  showModal('chatModal');
  if (!myId()) { showInboxView(); return; }
  if (name) openThread(name); else showInboxView();
}
function showInboxView() {
  chatWith = null; clearInterval(chatTimer);
  $('chatInboxView').hidden = false; $('chatThreadView').hidden = true;
  const signedIn = !!myId();
  $('chatGuest').hidden = signedIn; $('chatNewForm').hidden = !signedIn; $('chatList').hidden = !signedIn; $('chatNewErr').textContent = '';
  if (signedIn) refreshInbox();
}
async function refreshInbox() {
  if (!online || !online.hasChat || !myId()) { chatUnread = 0; $('chatBadge').hidden = true; setTitle(); return; }
  let data; try { data = await online.chat.inbox(); } catch (e) { return; }
  chatUnread = data.unread; $('chatBadge').hidden = !chatUnread; $('chatBadge').textContent = chatUnread > 99 ? '99+' : chatUnread; setTitle();
  // pop-up for new messages that arrived while you weren't looking at that chat
  for (const c of data.conversations) {
    if (c.unread && c.last && c.last.at > chatLastNotified && c.last.from !== myId() && !(openModal === 'chatModal' && chatWith && chatWith.toLowerCase() === c.with.name.toLowerCase())) {
      toast(`💬 ${c.with.name}: ${c.last.text}`, 'mint', { social: true }); if (state !== 'playing') sfx.click();
      if (document.hidden && notifState !== 'on' && online.push) online.push.showLocal(c.with.name, c.last.text);
    }
  }
  chatLastNotified = Math.max(chatLastNotified, ...data.conversations.map(c => (c.last ? c.last.at : 0)));
  const list = $('chatList'); if (list.hidden) return;
  if (!data.conversations.length) { list.replaceChildren(el('li', 'empty', 'No messages yet. Messages are for friends only: add friends from the Friends tab, then tap Message.')); return; }
  list.replaceChildren(...data.conversations.map(c => {
    const li = el('li', c.unread ? 'unread' : ''), b = el('button'), img = el('img'); img.alt = ''; img.src = avatarFor(c.with.name);
    const main = el('span', 'cl-main'), nm = el('span', 'cl-name', c.with.name);
    if (isChampion(c.with.id)) { const cr = el('span', 'crown-ic'); cr.innerHTML = CROWN_SVG; nm.prepend(cr); }
    main.append(nm, el('span', 'cl-last', (c.last.from === myId() ? 'You: ' : '') + c.last.text));
    const side = el('span', 'cl-side'); side.append(el('span', null, ago2(c.updatedAt)));
    if (c.unread) side.append(el('span', 'cl-dot', String(c.unread)));
    b.append(img, main, side); b.onclick = () => openThread(c.with.name); li.append(b); return li;
  }));
}
$('chatNewForm').addEventListener('submit', e => {
  e.preventDefault();
  const n = $('chatNewName').value.trim();
  if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) { $('chatNewErr').textContent = 'Usernames are 3–16 letters, numbers or underscores.'; return; }
  if (n.toLowerCase() === (online.auth.user.name || '').toLowerCase()) { $('chatNewErr').textContent = "That's you!"; return; }
  $('chatNewName').value = ''; openThread(n);
});

let chatFriends = true;   // messages are friends-only; the server says whether this pair are friends
async function openThread(name) {
  chatFriends = true;
  chatWith = name; chatMsgs = []; chatSince = 0; chatSeenAt = 0;
  $('chatInboxView').hidden = true; $('chatThreadView').hidden = false; $('chatMenu').hidden = true;
  $('chatName').textContent = name; $('chatAva').src = avatarFor(name); $('chatSub').textContent = 'Loading…';
  $('chatMsgs').replaceChildren(); $('chatBlocked').hidden = true; $('chatInput').value = '';
  try {
    const t = await online.chat.thread(name, 0);
    if (chatWith !== name) return;
    chatWith = t.with.name; $('chatName').textContent = t.with.name;
    if (isChampion(t.with.id)) { const cr = el('span', 'crown-ic'); cr.innerHTML = CROWN_SVG; $('chatName').prepend(cr); }
    $('chatSub').textContent = 'Tap for profile';
    applyThread(t);
    refreshInbox();
  } catch (e) {
    $('chatSub').textContent = '';
    $('chatMsgs').replaceChildren(el('p', 'msg-hint', e.message || 'Could not open this chat.'));
    $('chatForm').hidden = true; $('chatQuick').hidden = true;
    return;
  }
  clearInterval(chatTimer);
  chatTimer = setInterval(pollThread, 2500);
  if (matchMedia('(pointer: fine)').matches) $('chatInput').focus();
}
function applyThread(t) {
  for (const m of t.messages) if (!chatMsgs.some(x => x.id === m.id)) chatMsgs.push(m);
  chatMsgs.sort((a, b) => a.at - b.at);
  if (chatMsgs.length) chatSince = Math.max(chatSince, ...chatMsgs.filter(m => !m.pending).map(m => m.at));
  chatSeenAt = t.otherSeenAt || chatSeenAt;
  chatBlockedState = t.blocked || chatBlockedState;
  chatFriends = t.friends !== false;
  renderMsgs();
}
async function pollThread() {
  if (!chatWith || openModal !== 'chatModal' || document.hidden || chatBusy) return;
  chatBusy = true;
  try { const name = chatWith, t = await online.chat.thread(name, chatSince); if (chatWith === name) applyThread(t); } catch (e) {}
  chatBusy = false;
}
function renderMsgs() {
  const box = $('chatMsgs'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60, me = myId();
  const nodes = []; let prev = 0;
  if (!chatMsgs.length && chatFriends) nodes.push(el('p', 'msg-hint', `Say hi to ${chatWith}! Messages are visible only to the two of you.`));
  for (const m of chatMsgs) {
    if (m.at - prev > 5 * 60e3) nodes.push(el('div', 'msg-time', clock(m.at)));
    prev = m.at;
    const b = el('div', 'msg' + (m.from === me ? ' mine' : '') + (m.pending ? ' pending' : '') + (m.failed ? ' failed' : ''), m.text);
    if (m.failed) { b.title = 'Not sent. Tap to try again.'; b.onclick = () => { chatMsgs = chatMsgs.filter(x => x !== m); sendChat(m.text); }; }
    nodes.push(b);
  }
  const lastMine = [...chatMsgs].reverse().find(m => m.from === me && !m.pending && !m.failed);
  if (lastMine && chatSeenAt >= lastMine.at && chatMsgs[chatMsgs.length - 1] === lastMine) nodes.push(el('div', 'msg-seen', 'Seen'));
  if (chatMsgs.some(m => m.failed)) nodes.push(el('div', 'msg-seen', 'Not sent. Tap the message to retry.'));
  box.replaceChildren(...nodes);
  if (atBottom || chatMsgs[chatMsgs.length - 1]?.from === me) box.scrollTop = box.scrollHeight;
  const { byMe, byThem } = chatBlockedState, locked = byMe || byThem || !chatFriends;
  $('chatBlocked').hidden = !locked;
  $('chatBlocked').textContent = byMe ? `You blocked ${chatWith}. Unblock them from the ⋯ menu to chat.` : byThem ? "You can't message this player." : '';
  if (!byMe && !byThem && !chatFriends) {
    const name = chatWith, fd = frData || { incoming: [], outgoing: [] }, low = name.toLowerCase();
    const incoming = fd.incoming.some(r => r.name.toLowerCase() === low), outgoing = fd.outgoing.some(r => r.name.toLowerCase() === low);
    const box = $('chatBlocked');
    box.append(el('span', null, incoming ? `${name} wants to be friends. Accept to start chatting.` : outgoing ? `Friend request sent. You can chat once ${name} accepts.` : `Messages are for friends only. Add ${name} as a friend to chat. You can still challenge them.`));
    const row = el('span', 'chat-lock-btns');
    if (!outgoing) {
      const fb = el('button', 'btn primary small', incoming ? 'Accept friend' : 'Add friend');
      fb.onclick = async () => {
        fb.disabled = true;
        try {
          const r = incoming ? await online.friends.accept(name) : await online.friends.request(name);
          toast(r.status === 'friends' ? `You and ${name} are now friends` : `Friend request sent to ${name}`, 'mint');
          await refreshFriends(); chatFriends = r.status === 'friends'; renderMsgs();
        } catch (e) { toast(e.message || 'That did not work.'); fb.disabled = false; }
      };
      row.append(fb);
    }
    const cb = el('button', 'btn small', '⚔️ Challenge'); cb.onclick = () => { closeModal(); openChallengeForm(name); };
    row.append(cb); box.append(row);
  }
  $('chatForm').hidden = locked; $('chatQuick').hidden = locked;
  $('chatBlock').textContent = byMe ? 'Unblock' : 'Block';
}
async function sendChat(text) {
  text = text.trim(); if (!text || !chatWith) return;
  const temp = { id: 'tmp' + Math.random(), from: myId(), text, at: Date.now(), pending: true };
  chatMsgs.push(temp); renderMsgs();
  try {
    const m = await online.chat.send(chatWith, text);
    chatMsgs = chatMsgs.filter(x => x !== temp);
    if (!chatMsgs.some(x => x.id === m.id)) chatMsgs.push(m);
    chatMsgs.sort((a, b) => a.at - b.at); chatSince = Math.max(chatSince, m.at);
  } catch (e) {
    temp.pending = false; temp.failed = true; toast(e.message || 'Message not sent.');
  }
  renderMsgs();
}
$('chatInput').addEventListener('focus', () => setTimeout(() => { const b = $('chatMsgs'); b.scrollTop = b.scrollHeight; }, 300));
addEventListener('resize', () => { if (openModal === 'chatModal' && document.activeElement === $('chatInput')) { const b = $('chatMsgs'); b.scrollTop = b.scrollHeight; } });
$('chatForm').addEventListener('submit', e => { e.preventDefault(); const v = $('chatInput').value; $('chatInput').value = ''; sendChat(v); });
$('chatQuick').querySelectorAll('button').forEach(b => b.onclick = () => sendChat(b.textContent));
$('chatClose').onclick = closeModal;
$('chatBack').onclick = showInboxView;
$('chatBtn').onclick = () => openChat();
$('chatSignup').onclick = () => openRegister('Create a FREE account to chat with other players.', false);
$('chatWho').onclick = () => { const n = chatWith; closeModal(); openPlayer(n); };
$('chatChallenge').onclick = () => { const n = chatWith; closeModal(); openChallengeForm(n); };
$('chatMore').onclick = () => { const open = $('chatMenu').hidden; $('chatMenu').hidden = !open; $('chatMore').setAttribute('aria-expanded', String(open)); };
$('chatBlock').onclick = async () => {
  $('chatMenu').hidden = true;
  const block = !chatBlockedState.byMe, n = chatWith;
  try { await online.chat.block(n, block); chatBlockedState = { ...chatBlockedState, byMe: block }; renderMsgs(); toast(block ? `${n} is blocked. They can't message you.` : `${n} is unblocked.`); }
  catch (e) { toast(e.message || 'That did not work.'); }
};
$('chatReport').onclick = async () => {
  $('chatMenu').hidden = true;
  try { await online.chat.report(chatWith, 'Reported from chat'); toast('Thanks for reporting. We will review it. You can also block this player from the ⋯ menu.'); }
  catch (e) { toast(e.message || 'Could not send the report.'); }
};

// ---------- graphics ----------
function renderGfx() {
  document.querySelectorAll('.gfx-pick button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.gfx === profile.graphics)));
  $('gfxHint').textContent = profile.graphics === 'auto'
    ? (renderer.lowFx ? 'Auto picked Smooth for this device.' : "Auto switches to Smooth on phones that can't keep up.")
    : profile.graphics === 'smooth' ? 'Fewer effects and sharper speed on slower phones.' : 'All glow and particle effects.';
}
function applyGfx() { renderer.setLowFx(profile.graphics === 'smooth'); frameAvg = 16; frameCount = 0; renderGfx(); }
document.querySelectorAll('.gfx-pick button').forEach(b => b.onclick = () => {
  profile.graphics = b.dataset.gfx; P.saveLocal(profile); online?.saveProfile(profile); sfx.click(); applyGfx();
});
applyGfx();

// ---------- Android Back button ----------
// Keep one extra history entry while anything is open, so Back closes it instead of leaving the game.
let backGuarded = false;
function guardBack() { if (!backGuarded) { try { history.pushState({ coilBack: true }, ''); backGuarded = true; } catch (e) {} } }
function handleBack() {
  if (!panel.hidden) { setPanel(false); return true; }
  if (!bellPanel.hidden) { setBell(false); return true; }
  if (!$('chatMenu').hidden) { $('chatMenu').hidden = true; return true; }
  if (openModal) { if (openModal === 'chatModal' && chatWith) showInboxView(); else closeModal(); return true; }
  if (state === 'playing' || state === 'ready') { setState('paused'); return true; }
  if (state === 'paused' || state === 'over' || state === 'select') { back(); return true; }
  return false;
}
addEventListener('popstate', () => {
  backGuarded = false;
  if (handleBack() && (openModal || !panel.hidden || state !== 'menu')) guardBack();
});

// ---------- coach (Claude) ----------
$('btnCoach').onclick = async () => {
  const sample = online?.sample; if (!sample) return;
  const btn = $('btnCoach'), out = $('coachText');
  btn.disabled = true; out.textContent = 'Thinking…';
  const prompt = `You coach players of Coil Rush, a snake arcade game on a 21x21 grid. Rules: berries give 10 points times the combo multiplier; eating the next berry quickly raises the combo up to x8, being slow resets it. Golden plums are worth 50 times the multiplier and fade after a few seconds. Power-ups: Ghost (pass through your tail and rocks), Slow-mo, Magnet (pulls food toward you), Shield (saves you from one crash), Double (points count twice). Blitz mode is a 60-second sprint where golden plums add 3 seconds. Speed rises every 6 berries, and in Endless and Daily Run rocks start dropping from speed 3 with a blinking warning first. Walls kill except in Zen.

Give this player ONE specific, encouraging tip for their next run, in at most two short sentences. No greeting, no lists.

Their run: mode ${MODES[mode].name}, score ${game.score}, final length ${game.snake.length}, max combo x${game.stats.maxCombo}, golden plums ${game.stats.goldens}, power-ups used ${game.stats.powers}, reached speed ${game.stats.maxLevel}, survived ${Math.floor(runTime)} seconds, died because: ${CAUSES[game.cause] || 'unknown'}. Their best in this mode is ${profile.best[mode] || 0}.`;
  try {
    const { text } = await sample(prompt, { modelTier: 'quick', onText: ({ text }) => { out.textContent = text; } });
    out.textContent = text.trim(); btn.hidden = true;
  } catch (e) {
    if (e && e.code === 'not_granted') { $('coach').hidden = true; return; }
    out.textContent = e && e.code === 'rate_limited' ? 'The coach is busy. Try again in a minute.' : 'The coach could not answer this time.';
    btn.disabled = false;
  }
};

// ---------- boot ----------
try { const t = localStorage.getItem('coilrush.tab'); if (t) document.querySelector(`.tabs [data-tab="${t}"]`)?.click(); } catch (e) {}
renderAll(); renderReset();
setInterval(renderReset, 30000);
setInterval(() => {
  if (!online) return;
  const o = online.online();
  if (!o) return;
  $('online').hidden = false;
  const label = o.label || 'here';
  $('onlineText').textContent = o.playing > 0 ? `${o.here} ${label} · ${o.playing} playing` : `${o.here} ${label} now`;
}, 1500);
setInterval(() => { if (state === 'playing') renderMissions(); }, 1000);
$('appVersion').textContent = `Coil Rush v${VERSION}`;

// Deep links from shared results: #daily or #levels open that mode's card.
if (location.hash === '#daily' || location.hash === '#levels') { selMode = location.hash.slice(1); renderBests(); }
setState('menu');
requestAnimationFrame(frame);

// ---------- friends ----------
let frData = null, frKnownIn = null, frBusy = false;
const seenText = f => f.online ? (f.playing ? 'Playing now' : 'Online') : f.seenAt ? `Seen ${ago(f.seenAt)} ago` : 'Not seen yet';
const dot = f => el('i', 'dot' + (f.online ? (f.playing ? ' playing' : ' on') : ''));
async function refreshFriends() {
  if (!online || !online.friends || !myId()) { frData = null; renderFriends(); return; }
  try {
    const d = await online.friends.list();
    if (frKnownIn) for (const r of d.incoming) if (!frKnownIn.has(r.id)) toast(`👋 ${r.name} wants to be friends`, 'mint', { social: true });
    frKnownIn = new Set(d.incoming.map(r => r.id));
    frData = d;
  } catch (e) {}
  renderFriends();
  if (boardTab === 'friends') renderBoard();
}
async function frAct(fn, name, okMsg) {
  if (frBusy) return; frBusy = true; $('frErr').textContent = '';
  try { await online.friends[fn](name); if (okMsg) toast(okMsg, 'mint'); sfx.click(); await refreshFriends(); }
  catch (e) { $('frErr').textContent = e.message || 'Something went wrong.'; }
  finally { frBusy = false; }
}
function frRow(f, buttons, sub) {
  const li = el('li', 'fr-row');
  const img = el('img'); img.alt = ''; img.src = avatarFor(f.name);
  const who = el('span', 'who'); const nm = el('b', null, f.name);
  if (f.club) nm.append(el('span', 'club-tag', f.club));
  who.append(nm, el('small', null, sub));
  const av = el('span', 'av'); av.append(img); if (f.online != null) av.append(dot(f));
  li.append(av, who);
  const btns = el('span', 'fr-btns');
  for (const [label, cls, fn] of buttons) { const b = el('button', 'btn small ' + cls, label); b.onclick = e => { e.stopPropagation(); fn(); }; btns.append(b); }
  li.append(btns);
  li.tabIndex = 0; li.onclick = () => openPlayer(f.name); li.onkeydown = e => { if (e.key === 'Enter' && e.target === li) openPlayer(f.name); };
  return li;
}
function renderFriends() {
  const signedIn = !!myId();
  $('frGuest').hidden = signedIn; $('frForm').hidden = !signedIn;
  const box = $('frLists'); box.replaceChildren();
  $('frBadge').hidden = true; $('frCount').textContent = '';
  if (!signedIn) return;
  if (!frData) { box.append(el('p', 'ch-empty', 'Loading your friends…')); return; }
  const { friends, incoming, outgoing } = frData;
  if (incoming.length) {
    box.append(el('h3', null, 'Friend requests'));
    const ol = el('ol', 'fr-list');
    ol.append(...incoming.map(r => frRow(r, [['Accept', 'primary', () => frAct('accept', r.name, `You and ${r.name} are now friends`)], ['Decline', '', () => frAct('remove', r.name)]], `Asked ${ago(r.at)} ago`)));
    box.append(ol);
    $('frBadge').hidden = false; $('frBadge').textContent = incoming.length;
  }
  const on = friends.filter(f => f.online).length;
  $('frCount').textContent = friends.length ? `${on} of ${friends.length} online` : '';
  box.append(el('h3', null, 'Your friends'));
  if (!friends.length) box.append(el('p', 'ch-empty', 'No friends yet. Add someone by username above, or tap a player on the leaderboard and choose Add friend.'));
  else {
    const ol = el('ol', 'fr-list');
    ol.append(...friends.map(f => frRow(f, [['Message', '', () => openChat(f.name)], ['Race', 'primary', () => openChallengeForm(f.name)]],
      `${seenText(f)} · Best ${f.endless.toLocaleString()}${f.blitz ? ' · Blitz ' + f.blitz.toLocaleString() : ''}`)));
    box.append(ol);
  }
  if (outgoing.length) {
    box.append(el('h3', null, 'Sent'));
    const ol = el('ol', 'fr-list');
    ol.append(...outgoing.map(r => frRow(r, [['Cancel', '', () => frAct('remove', r.name)]], `Waiting since ${ago(r.at)} ago`)));
    box.append(ol);
  }
}
$('frForm').addEventListener('submit', async e => {
  e.preventDefault();
  const n = $('frName').value.trim(); if (!n) return;
  if (frBusy) return; frBusy = true; $('frErr').textContent = '';
  try {
    const r = await online.friends.request(n); $('frName').value = '';
    toast(r.status === 'friends' ? `You and ${n} are now friends` : `Friend request sent to ${n}`, 'mint'); sfx.click();
    await refreshFriends();
  } catch (err) { $('frErr').textContent = err.message || 'Could not send that request.'; }
  finally { frBusy = false; }
});
$('frSignup').onclick = () => openRegister('A FREE account lets you add friends and saves your progress.', false);

// Friends leaderboard: you + your friends, by Endless best.
function friendsBoardRows() {
  if (!frData) return null;
  const me = online.auth.user;
  const rows = frData.friends.map(f => ({ id: f.id, name: f.name, score: f.endless, blitz: f.blitz, online: f.online, club: f.club || '' }));
  rows.push({ id: me.id, name: me.name, score: online.myBest('all'), blitz: online.myBest('blitz'), club: clubMine ? clubMine.tag : '' });
  return rows.sort((a, b) => b.score - a.score);
}

// ---------- clubs ----------
let clubMine, clubTop = null, clubQuery = '', clubBusy = false, clubPeek = null, clubPoll = null, clubTabOpen = false;
async function refreshClub(full = true) {
  if (!online || !online.clubs) return;
  try {
    if (myId()) {
      const prev = clubMine;
      clubMine = await online.clubs.mine();
      if (prev && clubMine && prev.id === clubMine.id && clubTabOpen === false) {
        const before = new Set((prev.wall || []).map(m => m.id));
        const fresh = (clubMine.wall || []).filter(m => !before.has(m.id) && m.from && m.from !== myId());
        if (fresh.length) toast(`💬 ${fresh[fresh.length - 1].name} in ${clubMine.tag}: ${fresh[fresh.length - 1].text.slice(0, 60)}`, '', { social: true });
      }
    } else clubMine = null;
    if (full && !clubMine) clubTop = await online.clubs.top(clubQuery);
  } catch (e) {}
  renderClub();
}
async function clubAct(fn, okMsg) {
  if (clubBusy) return; clubBusy = true;
  const err = $('clErr'); if (err) err.textContent = '';
  try { const r = await fn(); if (okMsg) toast(okMsg, 'mint'); sfx.click(); clubPeek = null; await refreshClub(); return r; }
  catch (e) { const er = $('clErr'); if (er) er.textContent = e.message || 'Something went wrong.'; else toast(e.message, ''); }
  finally { clubBusy = false; }
}
const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 - 20) % 10] || ['th', 'st', 'nd', 'rd'][n % 100] || 'th');
function clubCard(c) {
  const li = el('li', 'club-row');
  const tag = el('span', 'club-badge', c.tag);
  const who = el('span', 'who'); who.append(el('b', null, c.name), el('small', null, `${c.members}/30 members · ${c.total.toLocaleString()} pts this week${c.open ? '' : ' · invite only'}`));
  li.append(tag, who);
  if (myId() && c.open && c.members < 30) {
    const b = el('button', 'btn small primary', 'Join'); b.onclick = e => { e.stopPropagation(); clubAct(() => online.clubs.join({ id: c.id }), `Welcome to ${c.name}!`); };
    li.append(b);
  }
  li.tabIndex = 0; li.onclick = async () => { try { clubPeek = await online.clubs.get(c.id); renderClub(); $('tab-club').scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) {} };
  return li;
}
function memberList(c) {
  const ol = el('ol', 'fr-list club-members');
  ol.append(...c.members.map((m, i) => {
    const li = el('li', 'fr-row' + (m.id === myId() ? ' me' : ''));
    const av = el('span', 'av'); const img = el('img'); img.alt = ''; img.src = avatarFor(m.name); av.append(img, dot(m));
    const who = el('span', 'who'); const nm = el('b', null, m.name);
    if (m.role === 'owner') nm.append(el('span', 'club-tag owner', 'Owner'));
    if (m.id === myId()) nm.append(el('small', null, ' you'));
    who.append(nm, el('small', null, seenText(m)));
    const pts = el('span', 'pts', m.pts.toLocaleString());
    li.append(el('span', 'rank', String(i + 1)), av, who, pts);
    if (c.isOwner && m.id !== myId()) {
      const k = el('button', 'btn small ghost', 'Remove'); k.title = `Remove ${m.name} from the club`;
      k.onclick = e => { e.stopPropagation(); if (confirm(`Remove ${m.name} from ${c.name}?`)) clubAct(() => online.clubs.kick(m.id), `${m.name} was removed`); };
      li.append(k);
    }
    li.tabIndex = 0; li.onclick = () => openPlayer(m.name);
    return li;
  }));
  return ol;
}
function renderClub() {
  const signedIn = !!myId(), body = $('clBody');
  $('clGuest').hidden = signedIn;
  body.replaceChildren();
  const c = clubPeek || clubMine;
  if (c) {
    $('clTitle').textContent = c.name;
    $('clSub').textContent = `[${c.tag}] · ${c.members.length}/${c.max} members`;
    if (clubPeek && !clubPeek.member) {
      const back = el('button', 'btn small ghost', '← All clubs'); back.onclick = () => { clubPeek = null; renderClub(); }; body.append(back);
    }
    const stats = el('dl', 'live-stats club-stats');
    const add = (k, v) => { const d = el('div'); d.append(el('dt', null, k), el('dd', null, v)); stats.append(d); };
    add('This week', c.total.toLocaleString()); add('Club rank', c.place ? ordinal(c.place) : '–');
    add('Online', String(c.members.filter(m => m.online).length)); add('Last week', c.last ? c.last.total.toLocaleString() : '–');
    body.append(stats, el('p', 'note', 'Every Endless, Daily and Blitz point members score this week counts. Totals reset every Monday.'));
    body.append(el('h3', 'sub', 'Members'), memberList(c));
    if (c.member) {
      // invite
      const inv = el('div', 'club-invite');
      const link = `${location.origin}/#club-${c.code}`;
      inv.append(el('span', null, 'Invite code '), el('b', 'code', c.code));
      const cp = el('button', 'btn small', 'Share invite');
      cp.onclick = async () => {
        const text = `Join my Coil Rush club ${c.name} [${c.tag}]: ${link}`;
        try { if (navigator.share) await navigator.share({ title: 'Coil Rush club', text, url: link }); else { await navigator.clipboard.writeText(link); toast('Invite link copied', 'mint'); } } catch (e) {}
      };
      inv.append(cp); body.append(inv);
      // wall
      body.append(el('h3', 'sub', 'Club chat'));
      const wall = el('ol', 'club-wall'); wall.id = 'clWall';
      const msgs = c.wall || [];
      if (!msgs.length) wall.append(el('li', 'sys', 'No messages yet. Say hi to your club!'));
      wall.append(...msgs.map(m => {
        const li = el('li', m.sys ? 'sys' : m.from === myId() ? 'mine' : '');
        if (m.sys) li.textContent = m.text;
        else { li.append(el('b', null, m.name), el('span', null, m.text), el('time', null, ago(m.at))); }
        return li;
      }));
      body.append(wall);
      const f = el('form', 'find club-post'); f.noValidate = true;
      const inp = el('input'); inp.id = 'clMsg'; inp.placeholder = 'Message your club'; inp.maxLength = 300; inp.autocomplete = 'off';
      const send = el('button', 'btn primary', 'Send'); send.type = 'submit';
      f.append(inp, send);
      f.onsubmit = async e => {
        e.preventDefault(); const t = inp.value.trim(); if (!t) return;
        try { await online.clubs.post(t); inp.value = ''; await refreshClub(false); setTimeout(() => $('clMsg')?.focus(), 0); }
        catch (er) { $('clErr').textContent = er.message; }
      };
      body.append(f, el('p', 'form-err', '')); body.lastChild.id = 'clErr';
      requestAnimationFrame(() => { const w = $('clWall'); if (w) w.scrollTop = w.scrollHeight; });
      // owner + leave
      const row = el('div', 'club-foot');
      if (c.isOwner) {
        const t = el('button', 'btn small', c.open ? 'Make invite-only' : 'Open to everyone');
        t.onclick = () => clubAct(() => online.clubs.settings(!c.open), c.open ? 'Only players with the code can join now' : 'Anyone can join now');
        row.append(t);
      }
      const lv = el('button', 'btn small ghost', 'Leave club');
      lv.onclick = () => { if (confirm(c.isOwner && c.members.length > 1 ? `Leave ${c.name}? Ownership passes to the longest-serving member.` : c.members.length === 1 ? `Leave ${c.name}? You're the last member, so the club will close.` : `Leave ${c.name}?`)) clubAct(() => online.clubs.leave(), `You left ${c.name}`); };
      row.append(lv); body.append(row);
    } else if (signedIn && !clubMine) {
      if (c.open && c.members.length < c.max) { const j = el('button', 'btn primary', `Join ${c.name}`); j.onclick = () => clubAct(() => online.clubs.join({ id: c.id }), `Welcome to ${c.name}!`); body.append(j); }
      else body.append(el('p', 'note', c.open ? 'This club is full.' : 'This club is invite-only. Ask a member for the code.'));
      body.append(el('p', 'form-err', '')); body.lastChild.id = 'clErr';
    }
    return;
  }
  $('clTitle').textContent = 'Clubs'; $('clSub').textContent = '';
  if (signedIn) {
    const intro = el('p', 'note', 'Team up with up to 30 players. Every point you score adds to your club\'s weekly total.');
    // create
    const cf = el('form', 'club-create'); cf.noValidate = true;
    const nm = el('input'); nm.placeholder = 'Club name'; nm.maxLength = 24; nm.autocomplete = 'off'; nm.id = 'clName';
    const tg = el('input'); tg.placeholder = 'TAG'; tg.maxLength = 4; tg.autocomplete = 'off'; tg.id = 'clTag'; tg.className = 'tag-in';
    tg.oninput = () => { tg.value = tg.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); };
    const cb = el('button', 'btn primary', 'Create'); cb.type = 'submit';
    cf.append(nm, tg, cb);
    cf.onsubmit = e => { e.preventDefault(); clubAct(() => online.clubs.create(nm.value.trim(), tg.value.trim()), 'Club created! Share your invite code.'); };
    // join by code
    const jf = el('form', 'find'); jf.noValidate = true;
    const code = el('input'); code.placeholder = 'Have an invite code?'; code.maxLength = 6; code.autocomplete = 'off'; code.id = 'clCode';
    code.oninput = () => { code.value = code.value.toUpperCase(); };
    const jb = el('button', 'btn', 'Join'); jb.type = 'submit'; jf.append(code, jb);
    jf.onsubmit = e => { e.preventDefault(); if (code.value.trim()) clubAct(() => online.clubs.join({ code: code.value.trim() }), 'You joined the club!'); };
    const err = el('p', 'form-err'); err.id = 'clErr';
    body.append(intro, el('h3', 'sub', 'Start a club'), cf, el('h3', 'sub', 'Join with a code'), jf, err);
  }
  // top clubs + search
  const head = el('div', 'club-head'); head.append(el('h3', 'sub', 'Top clubs this week'));
  const sf = el('form', 'find small'); sf.noValidate = true;
  const q = el('input'); q.placeholder = 'Search clubs'; q.value = clubQuery; q.maxLength = 24;
  sf.append(q); sf.onsubmit = async e => { e.preventDefault(); clubQuery = q.value.trim(); clubTop = null; renderClub(); clubTop = await online.clubs.top(clubQuery).catch(() => []); renderClub(); };
  head.append(sf); body.append(head);
  if (!clubTop) body.append(el('p', 'ch-empty', 'Loading clubs…'));
  else if (!clubTop.length) body.append(el('p', 'ch-empty', clubQuery ? 'No clubs match that search.' : 'No clubs yet. Start the first one!'));
  else { const ol = el('ol', 'fr-list clubs'); ol.append(...clubTop.map(clubCard)); body.append(ol); }
}
$('clSignup').onclick = () => openRegister('A FREE account lets you join a club and saves your progress.', false);
function openClubHash() {
  if (!online || !online.clubs) return false;
  const tab = n => { document.querySelector(`.tabs [data-tab="${n}"]`)?.click(); $('tab-' + n).scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  if (location.hash === '#friends') { history.replaceState(null, '', location.pathname + location.search); tab('friends'); return true; }
  if (location.hash === '#club') { history.replaceState(null, '', location.pathname + location.search); tab('club'); return true; }
  const m = location.hash.match(/^#club-([A-Za-z0-9]{6})$/);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search);
  tab('club');
  const code = m[1].toUpperCase();
  if (!myId()) { toast('Create a FREE account to join this club', 'gold'); openRegister('Create a FREE account to join the club you were invited to.', false); pendingClubCode = code; return true; }
  if (clubMine) { toast(`You're already in ${clubMine.name}. Leave it first to join another club.`); return true; }
  clubAct(() => online.clubs.join({ code }), 'You joined the club!');
  return true;
}
let pendingClubCode = null;
function startClubPoll() {
  clearInterval(clubPoll);
  clubPoll = setInterval(() => { if (!document.hidden && myId()) refreshClub(false); }, clubTabOpen ? 8000 : 45000);
}

initOnline().then(async api => {
  onlineChecked = true;
  online = api;
  if (!api) { renderBoard(); return; }
  // Cloud profile: keep whichever copy has more progress.
  const remote = await api.loadProfile();
  if (remote && typeof remote === 'object' && (remote.xp || 0) > profile.xp) {
    profile = P.fromRemote(remote);
    missions = P.ensureDay(profile); setSound(profile.sound); setMusic(profile.music); setVolumes(profile.musicVol / 100, profile.sfxVol / 100); syncVolumeUI(); P.saveLocal(profile); applyControls();
    $('musicBtn').setAttribute('aria-pressed', String(!profile.music)); $('soundBtn').setAttribute('aria-pressed', String(!profile.sound));
  } else if (api.uid && profile.games > 0) api.saveProfile(profile);
  await api.loadMine();
  if (api.sample) $('coach').hidden = false;
  if (api.payments) renderPlusUI();
  if (location.hash === '#plus-thanks') confirmPurchase();
  else if (api.pendingClaim && !(api.auth && api.auth.user)) api.claimPaid().then(paid => { if (paid) toast('You have Plus waiting. Create your FREE account to claim it.', 'gold'); });
  if (api.auth) {
    $('tabBtn-live').hidden = false; $('lbLevels').hidden = false; $('tabBtn-challenges').hidden = false;
    if (api.friends) {
      $('tabBtn-friends').hidden = false; $('tabBtn-club').hidden = false; $('lbFriends').hidden = !api.auth.user;
      refreshFriends(); slowWhenHidden(refreshFriends, 45000);
      refreshClub(); startClubPoll();
      openClubHash(); addEventListener('hashchange', openClubHash);
    }
    refreshChallenges(); slowWhenHidden(refreshChallenges, 20000);
    $('chatBtn').hidden = false; refreshInbox(); slowWhenHidden(refreshInbox, 20000);
    refreshNotes(); slowWhenHidden(refreshNotes, 30000);
    if (api.community) renderCommunity(api.community);
    renderNotif();
    openChallengeHash();
    addEventListener('hashchange', openChallengeHash);   // link opened in a tab that already has the game
    renderAcct();
    api.auth.onChange(user => { onAuthChange(user).catch(e => reportError(e, 'auth')); });
    // A saved session that has expired: fall back to the guest slot.
    if (!api.auth.user && P.currentKey() !== P.GUEST_KEY) await onAuthChange(null);
    api.onFeed(renderFeed);
    try { const t = localStorage.getItem('coilrush.tab'); if (t === 'live') document.querySelector('.tabs [data-tab="live"]')?.click(); } catch (e) {}
  }
  if (api.hasBoard) {
    boards.daily.state = boards.all.state = 'loading';
    api.watchBoards((which, b) => { boards[which] = b; if (which === boardTab) renderBoard(); renderAcct(); });
  }
  api.onRun(async ({ by, score, mode: m }) => {
    const ps = by ? await api.profiles([by]) : {};
    const name = (by && ps[by] && ps[by].name) || 'Someone';
    toast(`${name} just scored ${score.toLocaleString()} in ${MODES[m].name}`, '', { social: true });
  });
  setState(state);
  renderAll();
});
