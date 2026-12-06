'use strict';
/* تطبيق كرة القدم — Arabic RTL football app
   Data: ESPN public endpoints (big five + Champions League),
         TheSportsDB free test key (Botola / Moroccan Championship, league id 4520).
   Original code. Times shown in Africa/Casablanca. */

const TZ = 'Africa/Casablanca';
const TSDB_KEY = '123'; // TheSportsDB free test key (old '3' key is disabled)
const BOTOLA_ID = 4520; // Moroccan Championship on TheSportsDB (4635 is Faroe Islands)

const LEAGUES = [
  { id: 'botola', name: 'البطولة المغربية', country: 'المغرب', source: 'tsdb',
    logo: 'https://r2.thesportsdb.com/images/media/league/badge/bhuork1638558615.png' },
  { id: 'eng.1', name: 'الدوري الإنجليزي', country: 'إنجلترا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/23.png' },
  { id: 'esp.1', name: 'الدوري الإسباني', country: 'إسبانيا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/15.png' },
  { id: 'ger.1', name: 'الدوري الألماني', country: 'ألمانيا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/10.png' },
  { id: 'ita.1', name: 'الدوري الإيطالي', country: 'إيطاليا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/12.png' },
  { id: 'fra.1', name: 'الدوري الفرنسي', country: 'فرنسا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/9.png' },
  { id: 'uefa.champions', name: 'دوري أبطال أوروبا', country: 'أوروبا', source: 'espn',
    logo: 'https://a.espncdn.com/i/leaguelogos/soccer/500/2.png' },
];
const leagueById = id => LEAGUES.find(l => l.id === id);

const $app = document.getElementById('app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const initials = name => (name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();

/* ---------- dates in Morocco time ---------- */
function casaParts(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
  const o = {}; p.forEach(x => o[x.type] = x.value);
  return { y: +o.year, m: +o.month, d: +o.day };
}
function dayKey(offset = 0) { // YYYYMMDD in Casablanca, offset days from today
  const { y, m, d } = casaParts();
  const dt = new Date(Date.UTC(y, m - 1, d + offset));
  return dt.toISOString().slice(0, 10).replace(/-/g, '');
}
function keyToDate(key) { return new Date(Date.UTC(+key.slice(0, 4), +key.slice(4, 6) - 1, +key.slice(6, 8), 12)); }
const fmtDayName = key => new Intl.DateTimeFormat('ar-MA', { timeZone: TZ, weekday: 'short' }).format(keyToDate(key));
const fmtDayNum = key => new Intl.DateTimeFormat('ar-MA', { timeZone: TZ, day: 'numeric', month: 'short' }).format(keyToDate(key));
const fmtFullDate = d => new Intl.DateTimeFormat('ar-MA', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(d);
const fmtTime = iso => new Intl.DateTimeFormat('ar-MA', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
const fmtDateShort = iso => new Intl.DateTimeFormat('ar-MA', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(iso));
function matchDayKey(iso) { const { y, m, d } = casaParts(new Date(iso)); return `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`; }
function botolaSeason() { const { y, m } = casaParts(); return m >= 7 ? `${y}-${y + 1}` : `${y - 1}-${y}`; }

/* ---------- cache + fetch (with stale fallback for offline) ---------- */
const memCache = new Map();
function cacheGet(url) {
  if (memCache.has(url)) return memCache.get(url);
  try { const raw = localStorage.getItem('api:' + url); if (raw) return JSON.parse(raw); } catch (e) {}
  return null;
}
function cacheSet(url, entry) {
  memCache.set(url, entry);
  try { localStorage.setItem('api:' + url, JSON.stringify(entry)); } catch (e) { /* quota: memory only */ }
}
async function fetchJSON(url, ttlMs = 5 * 60 * 1000) {
  const hit = cacheGet(url);
  if (hit && Date.now() - hit.t < ttlMs) return hit.data;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    cacheSet(url, { t: Date.now(), data });
    markUpdated();
    return data;
  } catch (err) {
    if (hit) return hit.data; // stale data beats an error screen
    throw err;
  }
}
function clearApiCache() {
  memCache.clear();
  try { Object.keys(localStorage).filter(k => k.startsWith('api:')).forEach(k => localStorage.removeItem(k)); } catch (e) {}
}
function markUpdated() {
  const el = document.getElementById('lastUpdated');
  if (el) el.textContent = 'آخر تحديث: ' + fmtTime(new Date().toISOString()) + ' بتوقيت المغرب';
}
const espn = path => `https://site.api.espn.com/apis/site/v2/sports/soccer/${path}`;
const tsdb = path => `https://www.thesportsdb.com/api/v1/json/${TSDB_KEY}/${path}`;

/* ---------- favorites (localStorage) ---------- */
let favorites = {};
try { favorites = JSON.parse(localStorage.getItem('favTeams') || '{}'); } catch (e) { favorites = {}; }
const favKey = (leagueId, teamId) => `${leagueId}:${teamId}`;
const isFav = (leagueId, teamId) => !!favorites[favKey(leagueId, teamId)];
function toggleFav(leagueId, team) {
  const k = favKey(leagueId, team.id);
  if (favorites[k]) delete favorites[k];
  else favorites[k] = { leagueId, id: String(team.id), name: team.name, crest: team.crest || '' };
  try { localStorage.setItem('favTeams', JSON.stringify(favorites)); } catch (e) {}
  return !!favorites[k];
}

/* ---------- match normalisation ---------- */
function parseEspnEvent(ev, leagueId) {
  const comp = (ev.competitions || [])[0] || {};
  const status = comp.status || ev.status || {};
  const state = status.type?.state || 'pre';
  const side = ha => {
    const c = (comp.competitors || []).find(x => x.homeAway === ha) || {};
    const score = c.score != null ? (typeof c.score === 'object' ? c.score.displayValue ?? c.score.value : c.score) : null;
    return {
      id: String(c.team?.id ?? ''), name: c.team?.displayName || c.team?.name || '—',
      crest: c.team?.logo || c.team?.logos?.[0]?.href || '',
      score: score == null || score === '' ? null : Number(score),
      winner: !!c.winner,
    };
  };
  return {
    id: String(ev.id), leagueId, date: ev.date, state,
    clock: status.displayClock || '', statusText: status.type?.shortDetail || status.type?.detail || '',
    home: side('home'), away: side('away'),
    venue: comp.venue?.fullName || '', round: ev.season?.slug || comp.notes?.[0]?.headline || '',
  };
}
function parseTsdbEvent(e) {
  const st = (e.strStatus || '').toUpperCase();
  const state = ['FT', 'AET', 'PEN', 'MATCH FINISHED'].includes(st) ? 'post'
    : ['1H', '2H', 'HT', 'ET', 'LIVE'].includes(st) || e.strProgress ? 'in' : 'pre';
  const num = v => (v == null || v === '' ? null : Number(v));
  const hs = num(e.intHomeScore), as = num(e.intAwayScore);
  return {
    id: String(e.idEvent), leagueId: 'botola',
    date: (e.strTimestamp ? e.strTimestamp + 'Z' : `${e.dateEvent}T${e.strTime || '00:00:00'}Z`),
    state, clock: e.strProgress || '', statusText: e.strStatus || '',
    home: { id: String(e.idHomeTeam), name: e.strHomeTeam, crest: e.strHomeTeamBadge || '', score: hs, winner: state === 'post' && hs > as },
    away: { id: String(e.idAwayTeam), name: e.strAwayTeam, crest: e.strAwayTeamBadge || '', score: as, winner: state === 'post' && as > hs },
    venue: e.strVenue || '', round: e.intRound ? `الجولة ${e.intRound}` : '',
    roundNum: Number(e.intRound) || 0,
  };
}

/* ---------- data loaders ---------- */
async function loadEspnDay(leagueId, key) {
  const d = await fetchJSON(espn(`${leagueId}/scoreboard?dates=${key}`), 2 * 60 * 1000);
  return (d.events || []).map(ev => parseEspnEvent(ev, leagueId));
}
let botolaPromise = null;
function loadBotolaMatches(force = false) {
  if (botolaPromise && !force) return botolaPromise;
  botolaPromise = (async () => {
    const season = botolaSeason();
    const rounds = [];
    for (let start = 1; start <= 30; start += 5) {
      const batch = [];
      for (let r = start; r < start + 5 && r <= 30; r++)
        batch.push(fetchJSON(tsdb(`eventsround.php?id=${BOTOLA_ID}&r=${r}&s=${season}`), 30 * 60 * 1000)
          .then(d => d.events || []).catch(() => []));
      const got = await Promise.all(batch);
      rounds.push(...got);
      if (start > 10 && got.every(g => g.length === 0)) break; // no more published rounds
    }
    return rounds.flat().map(parseTsdbEvent).sort((a, b) => new Date(a.date) - new Date(b.date));
  })();
  return botolaPromise;
}
async function loadDayMatches(key) {
  const jobs = LEAGUES.map(async l => {
    try {
      const matches = l.source === 'tsdb'
        ? (await loadBotolaMatches()).filter(m => matchDayKey(m.date) === key)
        : await loadEspnDay(l.id, key);
      return { league: l, matches };
    } catch (e) { return { league: l, matches: [], error: true }; }
  });
  return Promise.all(jobs);
}
function computeTable(matches) { // full table from played matches (Botola)
  const teams = new Map();
  const ensure = t => {
    if (!teams.has(t.id)) teams.set(t.id, { id: t.id, name: t.name, crest: t.crest, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, form: [] });
    const row = teams.get(t.id); if (t.crest) row.crest = t.crest; return row;
  };
  matches.forEach(m => { ensure(m.home); ensure(m.away); });
  matches.filter(m => m.state === 'post' && m.home.score != null).forEach(m => {
    const h = ensure(m.home), a = ensure(m.away);
    h.p++; a.p++; h.gf += m.home.score; h.ga += m.away.score; a.gf += m.away.score; a.ga += m.home.score;
    if (m.home.score > m.away.score) { h.w++; a.l++; h.pts += 3; h.form.push('W'); a.form.push('L'); }
    else if (m.home.score < m.away.score) { a.w++; h.l++; a.pts += 3; a.form.push('W'); h.form.push('L'); }
    else { h.d++; a.d++; h.pts++; a.pts++; h.form.push('D'); a.form.push('D'); }
  });
  return [...teams.values()]
    .map(t => ({ ...t, gd: t.gf - t.ga, form: t.form.slice(-5) }))
    .sort((x, y) => y.pts - x.pts || y.gd - x.gd || y.gf - x.gf || x.name.localeCompare(y.name));
}
async function loadStandings(league, season) {
  if (league.source === 'tsdb') return computeTable(await loadBotolaMatches());
  const url = `https://site.api.espn.com/apis/v2/sports/soccer/${league.id}/standings${season ? `?season=${season}` : ''}`;
  const d = await fetchJSON(url, 10 * 60 * 1000);
  const entries = d.children?.[0]?.standings?.entries || [];
  const stat = (e, n) => { const s = e.stats?.find(x => x.name === n); return s ? Number(s.value ?? s.displayValue) || 0 : 0; };
  return entries.map(e => ({
    id: String(e.team.id), name: e.team.displayName, crest: e.team.logos?.[0]?.href || '',
    p: stat(e, 'gamesPlayed'), w: stat(e, 'wins'), d: stat(e, 'ties'), l: stat(e, 'losses'),
    gf: stat(e, 'pointsFor'), ga: stat(e, 'pointsAgainst'), gd: stat(e, 'pointDifferential'),
    pts: stat(e, 'points'), rank: stat(e, 'rank'), form: [],
  })).sort((a, b) => (a.rank || 99) - (b.rank || 99));
}

/* ---------- render helpers ---------- */
const crestImg = (team, cls = 'crest') => team.crest
  ? `<img class="${cls}" src="${esc(team.crest)}" alt="" loading="lazy" onerror="this.outerHTML='<span class=crest-fallback>${esc(initials(team.name))}</span>'">`
  : `<span class="crest-fallback">${esc(initials(team.name))}</span>`;
const avatarImg = (name, photo) => photo
  ? `<img class="avatar" src="${esc(photo)}" alt="${esc(name)}" loading="lazy" onerror="this.outerHTML='<span class=avatar-fallback>${esc(initials(name))}</span>'">`
  : `<span class="avatar-fallback">${esc(initials(name))}</span>`;
const formBadges = form => form && form.length
  ? `<span class="form-badges">${form.map(f => `<i class="${f}">${f}</i>`).join('')}</span>` : '';
const skeleton = (n = 4) => Array.from({ length: n }, () => '<div class="skeleton"></div>').join('');
const emptyBox = msg => `<div class="card empty">${esc(msg)}</div>`;
const errorBox = msg => `<div class="card error-box"><p>${esc(msg)}</p><button class="btn secondary" data-action="retry">إعادة المحاولة</button></div>`;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(t._h); t._h = setTimeout(() => t.hidden = true, 2600);
}
function statusLabel(m) {
  if (m.state === 'in') return `<span class="status-live"><span class="live-dot"></span>مباشر ${esc(m.clock || '')}</span>`;
  if (m.state === 'post') return 'انتهت';
  return fmtDateShort(m.date);
}
function matchRow(m) {
  const favH = isFav(m.leagueId, m.home.id), favA = isFav(m.leagueId, m.away.id);
  const center = m.state === 'pre'
    ? `<div class="kickoff">${fmtTime(m.date)}</div>`
    : `<div class="score"><span class="${m.home.winner ? 'winner' : ''}">${m.home.score ?? '-'}</span> - <span class="${m.away.winner ? 'winner' : ''}">${m.away.score ?? '-'}</span></div>`;
  return `<div class="match-row" data-action="match" data-league="${m.leagueId}" data-id="${m.id}" role="button" tabindex="0" aria-label="تفاصيل المباراة">
    <span class="team-side home">
      <button class="team-side" data-action="team" data-league="${m.leagueId}" data-id="${m.home.id}" aria-label="صفحة ${esc(m.home.name)}">${crestImg(m.home)}<span class="tname">${esc(m.home.name)}</span></button>
      ${favH ? '<span class="fav-star on">★</span>' : ''}
    </span>
    <span class="score-box">${center}<div class="status-line">${statusLabel(m)}</div></span>
    <span class="team-side away">
      <button class="team-side" data-action="team" data-league="${m.leagueId}" data-id="${m.away.id}" aria-label="صفحة ${esc(m.away.name)}">${crestImg(m.away)}<span class="tname">${esc(m.away.name)}</span></button>
      ${favA ? '<span class="fav-star on">★</span>' : ''}
    </span>
  </div>`;
}
function leagueGroup(league, matches) {
  if (!matches.length) return '';
  const sorted = [...matches].sort((a, b) =>
    (a.state === 'in' ? 0 : 1) - (b.state === 'in' ? 0 : 1) || new Date(a.date) - new Date(b.date));
  return `<section class="card league-group">
    <button class="league-group-head" data-action="league" data-id="${league.id}">
      <img src="${esc(league.logo)}" alt="" loading="lazy" onerror="this.style.display='none'">
      ${esc(league.name)} <span class="muted small">${esc(league.country)}</span>
      <span class="chev">‹</span>
    </button>
    ${sorted.map(matchRow).join('')}
  </section>`;
}
const leagueCard = l => `<button class="league-card" data-action="league" data-id="${l.id}" aria-label="${esc(l.name)}">
  <img src="${esc(l.logo)}" alt="" loading="lazy" onerror="this.style.display='none'">
  <div class="lname">${esc(l.name)}</div><div class="lcountry">${esc(l.country)}</div>
</button>`;

/* ---------- HOME ---------- */
let homeDayOffset = 0, homeFilter = 'all', homeLeagueFilter = 'all', liveTimer = null;
async function renderHome() {
  setActiveNav('home');
  const key = dayKey(homeDayOffset);
  const dayBtns = [];
  for (let o = -7; o <= 7; o++) {
    const k = dayKey(o);
    dayBtns.push(`<button class="day-btn ${o === homeDayOffset ? 'active' : ''}" data-action="day" data-offset="${o}">
      <small>${o === 0 ? 'اليوم' : fmtDayName(k)}</small>${fmtDayNum(k)}</button>`);
  }
  $app.innerHTML = `
    <section class="hero">
      <h1>${homeDayOffset === 0 ? 'مباريات اليوم' : 'المباريات'}</h1>
      <div class="date">${fmtFullDate(keyToDate(key))} · بتوقيت المغرب</div>
      <div class="hero-stats" id="heroStats">
        <div class="hero-stat"><b>…</b>مباراة</div>
        <div class="hero-stat"><b>…</b>مباشرة الآن</div>
        <div class="hero-stat"><b>…</b>هدف</div>
      </div>
    </section>
    <button class="home-search" data-action="open-search">🔍 ابحث عن فريق أو دوري أو لاعب…</button>
    <h2 class="section-title">🏆 الدوريات</h2>
    <div class="leagues-strip">${LEAGUES.map(leagueCard).join('')}</div>
    <div class="day-strip" id="dayStrip">${dayBtns.join('')}</div>
    <div class="chips" id="homeChips">
      <button class="chip ${homeFilter === 'all' ? 'active' : ''}" data-action="filter" data-f="all">الكل</button>
      <button class="chip live ${homeFilter === 'live' ? 'active' : ''}" data-action="filter" data-f="live">🔴 مباشر <span id="liveCount"></span></button>
      <button class="chip ${homeFilter === 'fav' ? 'active' : ''}" data-action="filter" data-f="fav">⭐ فرقي</button>
      ${LEAGUES.map(l => `<button class="chip ${homeLeagueFilter === l.id ? 'active' : ''}" data-action="league-filter" data-id="${l.id}">${esc(l.name)}</button>`).join('')}
    </div>
    <div id="homeMatches">${skeleton(5)}</div>
    <h2 class="section-title">📰 أخبار كرة القدم</h2>
    <div id="homeNews">${skeleton(2)}</div>`;
  document.querySelector('.day-btn.active')?.scrollIntoView({ inline: 'center', block: 'nearest' });

  const groups = await loadDayMatches(key);
  if (!location.hash || location.hash === '#/') { /* still home */ } else return;
  const all = groups.flatMap(g => g.matches);
  const live = all.filter(m => m.state === 'in');
  const goals = all.reduce((s, m) => s + (m.home.score || 0) + (m.away.score || 0), 0);
  const hs = document.getElementById('heroStats');
  if (hs) hs.innerHTML = `
    <div class="hero-stat"><b>${all.length}</b>مباراة</div>
    <div class="hero-stat"><b>${live.length}</b>مباشرة الآن</div>
    <div class="hero-stat"><b>${goals}</b>هدف</div>`;
  const lc = document.getElementById('liveCount');
  if (lc) lc.textContent = live.length ? `(${live.length})` : '';

  let shown = groups;
  if (homeLeagueFilter !== 'all') shown = shown.filter(g => g.league.id === homeLeagueFilter);
  if (homeFilter === 'live') shown = shown.map(g => ({ ...g, matches: g.matches.filter(m => m.state === 'in') }));
  if (homeFilter === 'fav') shown = shown.map(g => ({
    ...g, matches: g.matches.filter(m => isFav(m.leagueId, m.home.id) || isFav(m.leagueId, m.away.id)),
  }));
  const box = document.getElementById('homeMatches');
  if (box) {
    const html = shown.map(g => leagueGroup(g.league, g.matches)).join('');
    box.innerHTML = html || emptyBox(homeFilter === 'live' ? 'لا توجد مباريات مباشرة الآن'
      : homeFilter === 'fav' ? 'لا مباريات لفرقك المفضلة في هذا اليوم — تابع فريقاً بالنجمة من صفحته'
      : 'لا توجد مباريات في هذا اليوم في الدوريات المتابعة');
  }
  clearInterval(liveTimer);
  if (live.length && homeDayOffset === 0) liveTimer = setInterval(() => { if (!location.hash || location.hash === '#/') renderHome(); }, 60000);

  loadNews(['esp.1', 'eng.1']).then(articles => {
    const nb = document.getElementById('homeNews');
    if (nb) nb.innerHTML = articles.length
      ? `<div class="news-strip">${articles.map(newsCard).join('')}</div>`
      : emptyBox('الأخبار غير متاحة حالياً من المصدر المجاني');
  }).catch(() => {});
}
async function loadNews(leagueIds) {
  const out = [];
  for (const id of leagueIds) {
    try {
      const d = await fetchJSON(espn(`${id}/news`), 15 * 60 * 1000);
      (d.articles || []).forEach(a => out.push({
        title: a.headline, img: a.images?.[0]?.url || '',
        link: a.links?.web?.href || '', league: leagueById(id)?.name || '', date: a.published || '',
      }));
    } catch (e) {}
  }
  return out.slice(0, 12);
}
const newsCard = a => `<button class="news-card" data-action="news" data-link="${esc(a.link)}">
  ${a.img ? `<img src="${esc(a.img)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
  <span class="nbody"><span class="ntitle">${esc(a.title)}</span>
  <span class="muted small" style="display:block;margin-top:6px">${esc(a.league)}${a.date ? ' · ' + fmtDateShort(a.date) : ''}</span></span>
</button>`;

function renderLeagues() {
  setActiveNav('leagues');
  $app.innerHTML = `<h1 class="section-title">🏆 كل الدوريات</h1>
    <div class="leagues-grid">${LEAGUES.map(leagueCard).join('')}</div>
    <p class="muted small" style="margin-top:16px">اضغط على أي دوري لعرض الترتيب والمباريات والهدافين والفرق.</p>`;
}

/* ---------- LEAGUE PAGE ---------- */
let leagueTab = 'standings', leagueSeason = '', scorersKind = 'goalsLeaders', botolaRound = 0;
async function renderLeague(leagueId) {
  const league = leagueById(leagueId);
  if (!league) { $app.innerHTML = errorBox('الدوري غير موجود'); return; }
  setActiveNav('leagues');
  const tabs = [['standings', 'الترتيب'], ['matches', 'المباريات']];
  if (league.source === 'espn') tabs.push(['scorers', 'الهدافون'], ['teams', 'الفرق'], ['news', 'الأخبار']);
  else tabs.push(['teams', 'الفرق']);
  if (!tabs.some(t => t[0] === leagueTab)) leagueTab = 'standings';
  $app.innerHTML = `
    <section class="page-hero">
      <button class="back-btn" data-action="back">→ رجوع</button>
      <img class="logo" src="${esc(league.logo)}" alt="" onerror="this.style.display='none'">
      <h1>${esc(league.name)}</h1><div>${esc(league.country)}</div>
    </section>
    <div class="tabs">${tabs.map(([id, label]) =>
      `<button class="chip ${leagueTab === id ? 'active' : ''}" data-action="league-tab" data-tab="${id}" data-league="${league.id}">${label}</button>`).join('')}
    </div>
    <div id="leagueBody">${skeleton(5)}</div>`;
  const body = document.getElementById('leagueBody');
  try {
    if (leagueTab === 'standings') body.innerHTML = await standingsHTML(league);
    else if (leagueTab === 'matches') body.innerHTML = await leagueMatchesHTML(league);
    else if (leagueTab === 'scorers') body.innerHTML = await scorersHTML(league);
    else if (leagueTab === 'teams') body.innerHTML = await leagueTeamsHTML(league);
    else if (leagueTab === 'news') {
      const articles = await loadNews([league.id]);
      body.innerHTML = articles.length ? `<div class="news-list">${articles.map(newsCard).join('')}</div>`
        : emptyBox('لا أخبار متاحة حالياً');
    }
  } catch (e) {
    body.innerHTML = errorBox('تعذر تحميل البيانات من المصدر المجاني. تحقق من الاتصال وحاول مجدداً.');
  }
}
async function standingsHTML(league) {
  const seasonPicker = league.source === 'espn' ? `<div class="chips">
    ${[['', 'الموسم الحالي'], ['2025', '2025-26'], ['2024', '2024-25']].map(([v, l]) =>
      `<button class="chip ${leagueSeason === v ? 'active' : ''}" data-action="season" data-season="${v}" data-league="${league.id}">${l}</button>`).join('')}
  </div>` : '';
  const rows = await loadStandings(league, leagueSeason || undefined);
  if (!rows.length) return seasonPicker + emptyBox('الترتيب غير متاح حالياً');
  const total = rows.length;
  const posClass = i => league.id === 'uefa.champions' ? (i < 8 ? 'ucl' : '')
    : i < 4 ? 'ucl' : i >= total - 3 ? 'rel' : '';
  return seasonPicker + `<div class="card" style="overflow-x:auto"><table class="standings">
    <thead><tr><th>#</th><th style="text-align:right">الفريق</th><th>لعب</th><th>فاز</th><th>تعادل</th><th>خسر</th>
    <th>له</th><th>عليه</th><th>+/-</th><th>نقاط</th>${league.source === 'tsdb' ? '<th>آخر 5</th>' : ''}<th></th></tr></thead>
    <tbody>${rows.map((t, i) => `<tr>
      <td><span class="pos ${posClass(i)}">${i + 1}</span></td>
      <td class="team-cell"><button class="team-side" data-action="team" data-league="${league.id}" data-id="${t.id}">${crestImg(t)}<span class="tname">${esc(t.name)}</span></button></td>
      <td>${t.p}</td><td>${t.w}</td><td>${t.d}</td><td>${t.l}</td><td>${t.gf}</td><td>${t.ga}</td>
      <td>${t.gd > 0 ? '+' : ''}${t.gd}</td><td><b>${t.pts}</b></td>
      ${league.source === 'tsdb' ? `<td>${formBadges(t.form)}</td>` : ''}
      <td><button class="fav-star ${isFav(league.id, t.id) ? 'on' : ''}" data-action="fav" data-league="${league.id}" data-id="${t.id}" data-name="${esc(t.name)}" data-crest="${esc(t.crest)}" aria-label="متابعة ${esc(t.name)}">★</button></td>
    </tr>`).join('')}</tbody></table></div>
    <div class="legend"><span>🔵 مراكز مؤهلة أوروبياً</span><span>🔴 مراكز الهبوط</span>
    ${league.source === 'tsdb' ? '<span>جدول البطولة محسوب من نتائج الجولات المنشورة في المصدر المجاني</span>' : ''}</div>`;
}
async function leagueMatchesHTML(league) {
  if (league.source === 'tsdb') {
    const all = await loadBotolaMatches();
    const rounds = [...new Set(all.map(m => m.roundNum).filter(Boolean))].sort((a, b) => a - b);
    if (!botolaRound || !rounds.includes(botolaRound)) {
      const upcoming = all.find(m => m.state !== 'post');
      botolaRound = upcoming ? upcoming.roundNum : rounds[rounds.length - 1];
    }
    const matches = all.filter(m => m.roundNum === botolaRound);
    return `<div class="chips">${rounds.map(r =>
      `<button class="chip ${r === botolaRound ? 'active' : ''}" data-action="round" data-round="${r}">الجولة ${r}</button>`).join('')}</div>
      ${leagueGroup(league, matches) || emptyBox('لا مباريات منشورة لهذه الجولة بعد')}`;
  }
  const jobs = [];
  for (let o = -7; o <= 7; o++) jobs.push(loadEspnDay(league.id, dayKey(o)).catch(() => []));
  const matches = (await Promise.all(jobs)).flat().sort((a, b) => new Date(a.date) - new Date(b.date));
  if (!matches.length) return emptyBox('لا مباريات في الأسبوعين الماضي والمقبل');
  const byDay = new Map();
  matches.forEach(m => { const k = matchDayKey(m.date); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(m); });
  return [...byDay.entries()].map(([k, ms]) =>
    `<h3 class="section-title" style="font-size:16px">${k === dayKey(0) ? 'اليوم · ' : ''}${fmtFullDate(keyToDate(k))}</h3>${leagueGroup(league, ms)}`).join('');
}
async function scorersHTML(league) {
  const d = await fetchJSON(espn(`${league.id}/statistics${leagueSeason ? `?season=${leagueSeason}` : ''}`), 15 * 60 * 1000);
  const cats = d.stats || [];
  const cat = cats.find(c => c.name === scorersKind) || cats[0];
  const leaders = (cat?.leaders || []).slice(0, 25);
  const toggle = `<div class="chips">
    <button class="chip ${scorersKind === 'goalsLeaders' ? 'active' : ''}" data-action="scorers-kind" data-kind="goalsLeaders" data-league="${league.id}">⚽ الهدافون</button>
    <button class="chip ${scorersKind === 'assistsLeaders' ? 'active' : ''}" data-action="scorers-kind" data-kind="assistsLeaders" data-league="${league.id}">🎯 صانعو الأهداف</button>
  </div>`;
  if (!leaders.length) return toggle + emptyBox('بيانات الهدافين غير متاحة حالياً');
  return toggle + `<div class="card">${leaders.map((l, i) => {
    const a = l.athlete || {};
    const team = a.team || {};
    return `<div class="scorer-row">
      <span class="scorer-rank">${i + 1}</span>
      ${avatarImg(a.displayName, a.headshot?.href)}
      <span><b>${esc(a.displayName || '—')}</b>
      <span class="muted small" style="display:block">${esc(team.displayName || '')} ${esc(l.shortDisplayValue || '')}</span></span>
      <span class="scorer-goals">${l.value}</span>
    </div>`;
  }).join('')}</div>`;
}
async function leagueTeamsHTML(league) {
  const rows = await loadStandings(league);
  if (!rows.length) return emptyBox('الفرق غير متاحة حالياً');
  return `<div class="teams-grid">${rows.map(t =>
    `<button class="team-card" data-action="team" data-league="${league.id}" data-id="${t.id}">
      ${crestImg(t)}<div style="margin-top:6px">${esc(t.name)}</div>
      ${isFav(league.id, t.id) ? '<div class="fav-star on">★</div>' : ''}
    </button>`).join('')}</div>`;
}

/* ---------- MATCH PAGE ---------- */
let matchTab = 'details', countdownTimer = null;
const STAT_NAMES = {
  possessionPct: 'الاستحواذ %', totalShots: 'التسديدات', shotsOnTarget: 'تسديدات على المرمى',
  wonCorners: 'الركنيات', foulsCommitted: 'الأخطاء', yellowCards: 'بطاقات صفراء', redCards: 'بطاقات حمراء',
  offsides: 'التسلل', saves: 'تصديات الحارس', accuratePasses: 'تمريرات صحيحة', totalPasses: 'مجموع التمريرات',
  passPct: 'دقة التمرير %', tackles: 'تدخلات', interceptions: 'اعتراضات', clearances: 'تشتيتات',
};
function eventIcon(typeText = '') {
  const t = typeText.toLowerCase();
  if (t.includes('goal')) return '⚽';
  if (t.includes('yellow')) return '🟨';
  if (t.includes('red')) return '🟥';
  if (t.includes('substitution')) return '🔁';
  if (t.includes('penalty')) return '🎯';
  if (t.includes('kickoff') || t.includes('start')) return '▶️';
  if (t.includes('halftime')) return '⏸️';
  if (t.includes('end') || t.includes('full')) return '🏁';
  return '•';
}
async function renderMatch(leagueId, eventId) {
  const league = leagueById(leagueId);
  if (!league) { $app.innerHTML = errorBox('المباراة غير موجودة'); return; }
  setActiveNav('home');
  $app.innerHTML = skeleton(4);
  try {
    if (league.source === 'tsdb') return renderBotolaMatch(eventId);
    const s = await fetchJSON(espn(`${leagueId}/summary?event=${eventId}`), 60 * 1000);
    const comp = s.header?.competitions?.[0] || {};
    const m = parseEspnEvent({ id: eventId, date: comp.date, competitions: [comp], status: comp.status }, leagueId);
    const venue = s.gameInfo?.venue;
    const officials = (s.gameInfo?.officials || []).map(o => o.displayName).filter(Boolean);
    const attendance = s.gameInfo?.attendance;
    const broadcasts = [...new Set((s.broadcasts || []).map(b => b.media?.name || b.media?.shortName).filter(Boolean))];
    const keyEvents = s.keyEvents || [];
    const scorersOf = teamId => keyEvents
      .filter(e => String(e.team?.id) === String(teamId) && /goal/i.test(e.type?.text || '') && !/own goal/i.test(e.type?.text || ''))
      .map(e => `${e.participants?.[0]?.athlete?.displayName || ''} ${e.clock?.displayValue || ''}`.trim())
      .filter(Boolean);
    const tabs = [['details', 'التفاصيل'], ['lineups', 'التشكيلة'], ['stats', 'الإحصائيات'], ['table', 'الترتيب']];
    if (!tabs.some(t => t[0] === matchTab)) matchTab = 'details';
    let body = '';
    if (matchTab === 'details') {
      body = `<div class="card info-list">
        ${venue ? `<div class="info-row"><span class="k">🏟️ الملعب</span><span>${esc(venue.fullName)}${venue.address?.city ? ' · ' + esc(venue.address.city) : ''}</span></div>` : ''}
        ${officials.length ? `<div class="info-row"><span class="k">الحكم</span><span>${esc(officials[0])}</span></div>` : ''}
        ${attendance ? `<div class="info-row"><span class="k">الحضور</span><span>${Number(attendance).toLocaleString('ar-MA')}</span></div>` : ''}
        ${broadcasts.length ? `<div class="info-row"><span class="k">📺 القنوات</span><span>${esc(broadcasts.join('، '))}</span></div>` : ''}
        <div class="info-row"><span class="k">البطولة</span><span>${esc(league.name)}</span></div>
        <div class="info-row"><span class="k">التوقيت</span><span>${fmtFullDate(new Date(m.date))} · ${fmtTime(m.date)}</span></div>
      </div>
      <h3 class="section-title">أحداث المباراة</h3>
      ${keyEvents.length ? `<div class="card timeline">${keyEvents.map(e => `
        <div class="tl-event"><span class="tl-min">${esc(e.clock?.displayValue || '')}</span>
        <span class="tl-icon">${eventIcon(e.type?.text)}</span>
        <span>${esc(e.text || e.type?.text || '')}</span></div>`).join('')}</div>`
        : emptyBox('لا أحداث منشورة بعد لهذه المباراة')}
      ${lastFiveHTML(s, m)}`;
    } else if (matchTab === 'lineups') {
      body = lineupsHTML(s.rosters || [], m);
    } else if (matchTab === 'stats') {
      body = statsHTML(s.boxscore, m);
    } else if (matchTab === 'table') {
      const rows = await loadStandings(league);
      body = miniTableHTML(rows, [m.home.id, m.away.id], league);
    }
    $app.innerHTML = matchHeroHTML(league, m, scorersOf(m.home.id), scorersOf(m.away.id)) +
      `<div class="tabs">${tabs.map(([id, label]) =>
        `<button class="chip ${matchTab === id ? 'active' : ''}" data-action="match-tab" data-tab="${id}" data-league="${leagueId}" data-id="${eventId}">${label}</button>`).join('')}
       <button class="chip" data-action="share">↗ مشاركة</button></div>` + body;
    startCountdown(m);
  } catch (e) {
    $app.innerHTML = errorBox('تعذر تحميل تفاصيل المباراة من المصدر المجاني.');
  }
}
function matchHeroHTML(league, m, homeScorers = [], awayScorers = []) {
  const center = m.state === 'pre'
    ? `<div><div class="kickoff" style="font-size:26px">${fmtTime(m.date)}</div>
       <div class="countdown" data-countdown="${esc(m.date)}"></div></div>`
    : `<div class="big-score">${m.home.score ?? '-'} - ${m.away.score ?? '-'}</div>`;
  return `<section class="page-hero">
    <button class="back-btn" data-action="back">→ رجوع</button>
    <div class="small">${esc(league.name)}${m.round ? ' · ' + esc(m.round) : ''}</div>
    <div class="match-hero-teams">
      <button class="mt" data-action="team" data-league="${league.id}" data-id="${m.home.id}">${crestImg(m.home)}${esc(m.home.name)}
        ${homeScorers.length ? `<span class="small" style="font-weight:400">⚽ ${esc(homeScorers.join('، '))}</span>` : ''}</button>
      <div>${center}<div>${statusLabel(m)}</div></div>
      <button class="mt" data-action="team" data-league="${league.id}" data-id="${m.away.id}">${crestImg(m.away)}${esc(m.away.name)}
        ${awayScorers.length ? `<span class="small" style="font-weight:400">⚽ ${esc(awayScorers.join('، '))}</span>` : ''}</button>
    </div>
    ${m.venue ? `<div class="small" style="margin-top:8px">🏟️ ${esc(m.venue)}</div>` : ''}
  </section>`;
}
function startCountdown(m) {
  clearInterval(countdownTimer);
  const el = document.querySelector('[data-countdown]');
  if (!el || m.state !== 'pre') return;
  const tick = () => {
    const diff = new Date(m.date) - Date.now();
    if (diff <= 0) { el.textContent = 'المباراة على وشك البدء'; clearInterval(countdownTimer); return; }
    const h = Math.floor(diff / 3600000), min = Math.floor(diff % 3600000 / 60000), sec = Math.floor(diff % 60000 / 1000);
    el.textContent = `تبدأ بعد ${h > 0 ? h + ' س ' : ''}${min} د ${sec} ث`;
  };
  tick(); countdownTimer = setInterval(tick, 1000);
}
function lastFiveHTML(s, m) {
  const groups = s.lastFiveGames || [];
  if (!groups.length) return '';
  const render = g => {
    const events = (g.events || []).slice(0, 5);
    if (!events.length) return '';
    const me = { id: String(g.team?.id || ''), name: g.team?.displayName || '', crest: g.team?.logo || '' };
    return `<div class="card" style="margin-bottom:12px"><div class="league-group-head">${esc(me.name)} — آخر النتائج</div>
      ${events.map(ev => {
        const opp = { id: String(ev.opponent?.id || ''), name: ev.opponent?.displayName || '', crest: ev.opponentLogo || ev.opponent?.logo || '' };
        const homeFirst = ev.atVs !== '@';
        const mm = {
          id: String(ev.id), leagueId: m.leagueId, date: ev.gameDate, state: 'post', clock: '', statusText: '',
          home: { ...(homeFirst ? me : opp), score: Number(ev.homeTeamScore), winner: Number(ev.homeTeamScore) > Number(ev.awayTeamScore) },
          away: { ...(homeFirst ? opp : me), score: Number(ev.awayTeamScore), winner: Number(ev.awayTeamScore) > Number(ev.homeTeamScore) },
          venue: '', round: ev.competitionName || '',
        };
        return matchRow(mm);
      }).join('')}</div>`;
  };
  return `<h3 class="section-title">آخر 5 مباريات</h3>` + groups.map(render).join('');
}
function lineupsHTML(rosters, m) {
  if (!rosters.length) return emptyBox('التشكيلة غير منشورة بعد من المصدر المجاني');
  const playerRow = p => {
    const a = p.athlete || {};
    return `<div class="player-row">${avatarImg(a.displayName, a.headshot?.href)}
      <span class="jersey">${esc(p.jersey || a.jersey || '–')}</span>
      <span><b>${esc(a.displayName || '—')}</b>
      <span class="muted small" style="display:block">${esc(p.position?.abbreviation || a.position?.abbreviation || '')}${p.formationPlace ? ' · مركز ' + esc(p.formationPlace) : ''}</span></span>
    </div>`;
  };
  return `<div class="lineup-cols">${rosters.map(r => {
    const starters = (r.roster || []).filter(p => p.starter);
    const subs = (r.roster || []).filter(p => !p.starter);
    return `<section class="card">
      <div class="league-group-head">${crestImg({ name: r.team?.displayName, crest: r.team?.logo || r.team?.logos?.[0]?.href || '' })}
        ${esc(r.team?.displayName || '')} ${r.formation ? `<span class="muted">${esc(r.formation)}</span>` : ''}</div>
      ${starters.map(playerRow).join('') || emptyBox('لا تشكيلة أساسية منشورة')}
      ${subs.length ? `<div class="league-group-head">الاحتياط</div>${subs.map(playerRow).join('')}` : ''}
    </section>`;
  }).join('')}</div>`;
}
function statsHTML(boxscore, m) {
  const teams = boxscore?.teams || [];
  if (teams.length < 2) return emptyBox('إحصائيات المباراة غير متاحة من المصدر المجاني');
  const get = (t, n) => t.statistics?.find(x => x.name === n)?.displayValue;
  const names = Object.keys(STAT_NAMES).filter(n => get(teams[0], n) != null || get(teams[1], n) != null);
  if (!names.length) return emptyBox('إحصائيات المباراة غير متاحة بعد');
  return `<div class="card">${names.map(n => {
    const hv = parseFloat(get(teams[0], n)) || 0, av = parseFloat(get(teams[1], n)) || 0;
    const total = hv + av || 1;
    return `<div class="stat-row">
      <div class="stat-head"><span>${esc(get(teams[0], n) ?? '0')}</span>
      <span class="sname">${STAT_NAMES[n]}</span><span>${esc(get(teams[1], n) ?? '0')}</span></div>
      <div class="stat-bars">
        <span class="bar home-bar"><i style="width:${hv / total * 100}%"></i></span>
        <span class="bar away-bar"><i style="width:${av / total * 100}%"></i></span>
      </div></div>`;
  }).join('')}</div>
  <p class="muted small" style="margin-top:8px">${esc(m.home.name)} (أخضر) · ${esc(m.away.name)} (أزرق)</p>`;
}
function miniTableHTML(rows, highlightIds, league) {
  if (!rows.length) return emptyBox('الترتيب غير متاح حالياً');
  return `<div class="card" style="overflow-x:auto"><table class="standings">
    <thead><tr><th>#</th><th style="text-align:right">الفريق</th><th>لعب</th><th>+/-</th><th>نقاط</th></tr></thead>
    <tbody>${rows.map((t, i) => `<tr class="${highlightIds.includes(t.id) ? 'highlight' : ''}">
      <td><span class="pos">${i + 1}</span></td>
      <td class="team-cell"><button class="team-side" data-action="team" data-league="${league.id}" data-id="${t.id}">${crestImg(t)}<span class="tname">${esc(t.name)}</span></button></td>
      <td>${t.p}</td><td>${t.gd > 0 ? '+' : ''}${t.gd}</td><td><b>${t.pts}</b></td></tr>`).join('')}
    </tbody></table></div>`;
}
async function renderBotolaMatch(eventId) {
  const league = leagueById('botola');
  const all = await loadBotolaMatches();
  let m = all.find(x => x.id === String(eventId));
  if (!m) {
    const d = await fetchJSON(tsdb(`lookupevent.php?id=${eventId}`), 5 * 60 * 1000);
    if (d.events?.[0]) m = parseTsdbEvent(d.events[0]);
  }
  if (!m) { $app.innerHTML = errorBox('المباراة غير موجودة في المصدر المجاني'); return; }
  const rows = computeTable(all);
  const formOf = id => rows.find(t => t.id === id)?.form || [];
  $app.innerHTML = matchHeroHTML(league, m) + `
    <div class="tabs"><button class="chip" data-action="share">↗ مشاركة</button></div>
    <div class="card info-list">
      ${m.venue ? `<div class="info-row"><span class="k">🏟️ الملعب</span><span>${esc(m.venue)}</span></div>` : ''}
      <div class="info-row"><span class="k">البطولة</span><span>البطولة المغربية${m.round ? ' · ' + esc(m.round) : ''}</span></div>
      <div class="info-row"><span class="k">التوقيت</span><span>${fmtFullDate(new Date(m.date))} · ${fmtTime(m.date)}</span></div>
      <div class="info-row"><span class="k">آخر 5 — ${esc(m.home.name)}</span><span>${formBadges(formOf(m.home.id))}</span></div>
      <div class="info-row"><span class="k">آخر 5 — ${esc(m.away.name)}</span><span>${formBadges(formOf(m.away.id))}</span></div>
    </div>
    <p class="muted small" style="margin:12px 2px">أحداث المباراة والتشكيلات والإحصائيات غير متوفرة للبطولة في المصدر المجاني (TheSportsDB).</p>
    <h3 class="section-title">ترتيب البطولة</h3>
    ${miniTableHTML(rows, [m.home.id, m.away.id], league)}`;
  startCountdown(m);
}

/* ---------- TEAM PAGE ---------- */
let teamTab = 'matches';
const POS_GROUPS = [
  ['حراس المرمى', /goalkeeper|^g$|^gk$/i],
  ['الدفاع', /defen|back/i],
  ['الوسط', /midfield/i],
  ['الهجوم', /forward|striker|winger|attack/i],
];
function squadHTML(players) {
  if (!players.length) return emptyBox('قائمة اللاعبين غير متاحة من المصدر المجاني');
  const used = new Set();
  let html = '';
  for (const [label, re] of POS_GROUPS) {
    const group = players.filter(p => !used.has(p) && re.test(p.position || ''));
    group.forEach(p => used.add(p));
    if (group.length) html += `<h3 class="section-title" style="font-size:16px">${label}</h3><div class="card">${group.map(playerCard).join('')}</div>`;
  }
  const rest = players.filter(p => !used.has(p));
  if (rest.length) html += `<h3 class="section-title" style="font-size:16px">لاعبون آخرون</h3><div class="card">${rest.map(playerCard).join('')}</div>`;
  return html;
}
const playerCard = p => `<div class="player-row">${avatarImg(p.name, p.photo)}
  ${p.jersey ? `<span class="jersey">${esc(p.jersey)}</span>` : ''}
  <span><b>${esc(p.name)}</b><span class="muted small" style="display:block">
  ${esc([p.position, p.age ? p.age + ' سنة' : '', p.nationality].filter(Boolean).join(' · '))}</span></span></div>`;

async function renderTeam(leagueId, teamId) {
  const league = leagueById(leagueId);
  if (!league) { $app.innerHTML = errorBox('الفريق غير موجود'); return; }
  setActiveNav('leagues');
  $app.innerHTML = skeleton(4);
  try {
    const data = league.source === 'tsdb' ? await loadBotolaTeam(teamId) : await loadEspnTeam(league, teamId);
    const { team, matches, players, coach, stadium, founded } = data;
    const past = matches.filter(m => m.state === 'post').sort((a, b) => new Date(b.date) - new Date(a.date));
    const next = matches.filter(m => m.state !== 'post').sort((a, b) => new Date(a.date) - new Date(b.date));
    const form = past.slice(0, 5).reverse().map(m => {
      const mine = m.home.id === String(teamId) ? m.home : m.away;
      const opp = m.home.id === String(teamId) ? m.away : m.home;
      return mine.score > opp.score ? 'W' : mine.score < opp.score ? 'L' : 'D';
    });
    if (!['matches', 'squad'].includes(teamTab)) teamTab = 'matches';
    const fav = isFav(leagueId, teamId);
    $app.innerHTML = `
      <section class="page-hero">
        <button class="back-btn" data-action="back">→ رجوع</button>
        <button class="hero-fav ${fav ? 'on' : ''}" data-action="fav" data-league="${leagueId}" data-id="${teamId}"
          data-name="${esc(team.name)}" data-crest="${esc(team.crest || '')}" aria-label="متابعة الفريق">${fav ? '★' : '☆'}</button>
        ${team.crest ? `<img class="logo" src="${esc(team.crest)}" alt="" onerror="this.style.display='none'">` : ''}
        <h1>${esc(team.name)}</h1>
        <div>${esc(league.name)}${founded ? ' · تأسس ' + esc(founded) : ''}</div>
        ${stadium ? `<div class="small">🏟️ ${esc(stadium)}</div>` : ''}
        ${coach ? `<div class="small">المدرب: ${esc(coach)}</div>` : ''}
        ${form.length ? `<div style="margin-top:10px">${formBadges(form)}</div>` : ''}
      </section>
      <div class="tabs">
        <button class="chip ${teamTab === 'matches' ? 'active' : ''}" data-action="team-tab" data-tab="matches" data-league="${leagueId}" data-id="${teamId}">المباريات</button>
        <button class="chip ${teamTab === 'squad' ? 'active' : ''}" data-action="team-tab" data-tab="squad" data-league="${leagueId}" data-id="${teamId}">اللاعبون (${players.length})</button>
        <button class="chip" data-action="share">↗ مشاركة</button>
      </div>
      ${teamTab === 'squad' ? squadHTML(players) : `
        ${next.length ? `<h3 class="section-title">المباراة القادمة</h3>${leagueGroup(league, [next[0]])}
          ${next.length > 1 ? `<h3 class="section-title">مباريات مقبلة</h3>${leagueGroup(league, next.slice(1, 8))}` : ''}`
          : emptyBox('لا مباريات مقبلة منشورة')}
        ${past.length ? `<h3 class="section-title">آخر النتائج</h3>${leagueGroup(league, past.slice(0, 8))}` : ''}`}`;
  } catch (e) {
    $app.innerHTML = errorBox('تعذر تحميل صفحة الفريق من المصدر المجاني.');
  }
}
async function loadEspnTeam(league, teamId) {
  const [rosterD, scheduleD, infoD] = await Promise.all([
    fetchJSON(espn(`${league.id}/teams/${teamId}/roster`), 30 * 60 * 1000).catch(() => ({})),
    fetchJSON(espn(`${league.id}/teams/${teamId}/schedule`), 10 * 60 * 1000).catch(() => ({})),
    fetchJSON(espn(`${league.id}/teams/${teamId}`), 60 * 60 * 1000).catch(() => ({})),
  ]);
  const t = infoD.team || rosterD.team || scheduleD.team || {};
  const team = { id: String(teamId), name: t.displayName || t.name || 'فريق', crest: t.logos?.[0]?.href || t.logo || '' };
  const matches = (scheduleD.events || []).map(ev => parseEspnEvent(ev, league.id));
  if (!team.crest && matches.length) {
    const m = matches[0];
    team.crest = (m.home.id === String(teamId) ? m.home : m.away).crest;
    if (team.name === 'فريق') team.name = (m.home.id === String(teamId) ? m.home : m.away).name;
  }
  const players = (rosterD.athletes || []).map(a => ({
    name: a.displayName || a.fullName, photo: a.headshot?.href || '', jersey: a.jersey || '',
    position: a.position?.displayName || a.position?.name || '', age: a.age || '',
    nationality: a.citizenship || a.birthPlace?.country || '',
  }));
  const coachObj = Array.isArray(rosterD.coach) ? rosterD.coach[0] : rosterD.coach;
  const coach = coachObj ? (coachObj.displayName || [coachObj.firstName, coachObj.lastName].filter(Boolean).join(' ')) : '';
  return { team, matches, players, coach, stadium: t.venue?.fullName || '', founded: '' };
}
async function loadBotolaTeam(teamId) {
  const [infoD, playersD, all] = await Promise.all([
    fetchJSON(tsdb(`lookupteam.php?id=${teamId}`), 60 * 60 * 1000).catch(() => ({})),
    fetchJSON(tsdb(`lookup_all_players.php?id=${teamId}`), 60 * 60 * 1000).catch(() => ({})),
    loadBotolaMatches(),
  ]);
  const t = infoD.teams?.[0] || {};
  const matches = all.filter(m => m.home.id === String(teamId) || m.away.id === String(teamId));
  const fromMatch = matches.length ? (matches[0].home.id === String(teamId) ? matches[0].home : matches[0].away) : null;
  const team = {
    id: String(teamId), name: t.strTeam || fromMatch?.name || 'فريق',
    crest: t.strBadge || fromMatch?.crest || '',
  };
  const players = (playersD.player || []).map(p => ({
    name: p.strPlayer, photo: p.strCutout || p.strThumb || '', jersey: p.strNumber || '',
    position: p.strPosition || '', age: '', nationality: p.strNationality || '',
  }));
  return { team, matches, players, coach: '', stadium: t.strStadium || '', founded: t.intFormedYear || '' };
}

/* ---------- FAVORITES ---------- */
async function renderFavorites() {
  setActiveNav('favorites');
  const favs = Object.values(favorites);
  if (!favs.length) {
    $app.innerHTML = `<h1 class="section-title">⭐ فرقي</h1>
      ${emptyBox('لا فرق مفضلة بعد. اضغط النجمة ☆ في صفحة أي فريق أو في جدول الترتيب لمتابعته هنا.')}`;
    return;
  }
  $app.innerHTML = `<h1 class="section-title">⭐ فرقي (${favs.length})</h1>
    <div class="teams-grid">${favs.map(f =>
      `<button class="team-card" data-action="team" data-league="${f.leagueId}" data-id="${f.id}">
        ${crestImg(f)}<div style="margin-top:6px">${esc(f.name)}</div>
        <div class="muted small">${esc(leagueById(f.leagueId)?.name || '')}</div>
      </button>`).join('')}</div>
    <h2 class="section-title">المباريات القادمة لفرقك</h2><div id="favNext">${skeleton(3)}</div>`;
  const groups = await loadDayMatches(dayKey(0));
  const todays = groups.flatMap(g => g.matches)
    .filter(m => isFav(m.leagueId, m.home.id) || isFav(m.leagueId, m.away.id));
  const box = document.getElementById('favNext');
  if (!box) return;
  if (todays.length) {
    box.innerHTML = `<h3 class="section-title" style="font-size:16px">اليوم</h3>` +
      LEAGUES.map(l => leagueGroup(l, todays.filter(m => m.leagueId === l.id))).join('');
  } else {
    box.innerHTML = emptyBox('لا مباريات لفرقك اليوم — اضغط على فريق لعرض مباراته القادمة');
  }
}

/* ---------- SEARCH ---------- */
let searchIndex = null, searchBuilding = null;
async function buildSearchIndex() {
  if (searchIndex) return searchIndex;
  if (searchBuilding) return searchBuilding;
  searchBuilding = (async () => {
    const items = LEAGUES.map(l => ({ kind: 'دوري', name: l.name, sub: l.country, img: l.logo, hash: `#/league/${l.id}` }));
    const jobs = LEAGUES.filter(l => l.source === 'espn').map(async l => {
      try {
        const d = await fetchJSON(espn(`${l.id}/teams`), 60 * 60 * 1000);
        const teams = d.sports?.[0]?.leagues?.[0]?.teams || [];
        teams.forEach(x => { const t = x.team || x; items.push({
          kind: 'فريق', name: t.displayName || t.name, sub: l.name,
          img: t.logos?.[0]?.href || '', hash: `#/team/${l.id}/${t.id}` }); });
      } catch (e) {}
      try {
        const d = await fetchJSON(espn(`${l.id}/statistics`), 30 * 60 * 1000);
        (d.stats?.[0]?.leaders || []).slice(0, 20).forEach(ld => items.push({
          kind: 'لاعب', name: ld.athlete?.displayName || '', sub: `${l.name} · ${ld.value} هدف`,
          img: ld.athlete?.headshot?.href || '', hash: `#/league/${l.id}` }));
      } catch (e) {}
    });
    jobs.push((async () => {
      try {
        const rows = computeTable(await loadBotolaMatches());
        rows.forEach(t => items.push({ kind: 'فريق', name: t.name, sub: 'البطولة المغربية',
          img: t.crest, hash: `#/team/botola/${t.id}` }));
      } catch (e) {}
    })());
    await Promise.all(jobs);
    searchIndex = items.filter(i => i.name);
    return searchIndex;
  })();
  return searchBuilding;
}
function recentSearches() {
  try { return JSON.parse(localStorage.getItem('recentSearches') || '[]'); } catch (e) { return []; }
}
async function renderSearchResults(q) {
  const box = document.getElementById('searchResults');
  q = q.trim().toLowerCase();
  if (!q) {
    const rec = recentSearches();
    box.innerHTML = (rec.length
      ? `<p class="muted small" style="padding:6px 12px">عمليات بحث أخيرة</p>` +
        rec.map(r => `<button class="search-item" data-action="search-go" data-hash="${esc(r.hash)}" data-name="${esc(r.name)}">
          ${r.img ? `<img src="${esc(r.img)}" alt="" onerror="this.remove()">` : ''}<span>${esc(r.name)}</span>
          <span class="search-kind">${esc(r.kind)}</span></button>`).join('')
      : '<p class="muted" style="padding:16px">اكتب اسم فريق أو دوري أو لاعب…</p>');
    return;
  }
  box.innerHTML = '<p class="muted" style="padding:16px">جارٍ تجهيز البحث…</p>';
  const index = await buildSearchIndex();
  const hits = index.filter(i => i.name.toLowerCase().includes(q)).slice(0, 30);
  box.innerHTML = hits.length ? hits.map(i =>
    `<button class="search-item" data-action="search-go" data-hash="${esc(i.hash)}" data-name="${esc(i.name)}" data-kind="${esc(i.kind)}" data-img="${esc(i.img || '')}">
      ${i.img ? `<img src="${esc(i.img)}" alt="" loading="lazy" onerror="this.remove()">` : avatarImg(i.name, '')}
      <span><b>${esc(i.name)}</b><span class="muted small" style="display:block">${esc(i.sub || '')}</span></span>
      <span class="search-kind">${esc(i.kind)}</span></button>`).join('')
    : '<p class="muted" style="padding:16px">لا نتائج مطابقة</p>';
}
function openSearch() {
  const ov = document.getElementById('searchOverlay');
  ov.hidden = false;
  const input = document.getElementById('searchInput');
  input.value = '';
  renderSearchResults('');
  buildSearchIndex();
  setTimeout(() => input.focus(), 50);
}
function closeSearch() { document.getElementById('searchOverlay').hidden = true; }

/* ---------- ROUTER + ACTIONS ---------- */
function setActiveNav(name) {
  document.querySelectorAll('.bottom-nav button').forEach(b =>
    b.classList.toggle('active', b.dataset.nav === name));
}
function route() {
  clearInterval(liveTimer); clearInterval(countdownTimer);
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\//, '').split('/');
  window.scrollTo(0, 0);
  if (parts[0] === '' ) renderHome();
  else if (parts[0] === 'leagues') renderLeagues();
  else if (parts[0] === 'league') renderLeague(parts[1]);
  else if (parts[0] === 'match') renderMatch(parts[1], parts[2]);
  else if (parts[0] === 'team') renderTeam(parts[1], parts[2]);
  else if (parts[0] === 'favorites') renderFavorites();
  else renderHome();
}
const go = hash => { if (location.hash === hash) route(); else location.hash = hash; };

document.addEventListener('click', async e => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  if (a === 'go') go(el.dataset.hash);
  else if (a === 'back') history.length > 1 ? history.back() : go('#/');
  else if (a === 'league') { leagueTab = 'standings'; leagueSeason = ''; go(`#/league/${el.dataset.id}`); }
  else if (a === 'team') { e.stopPropagation(); teamTab = 'matches'; go(`#/team/${el.dataset.league}/${el.dataset.id}`); }
  else if (a === 'match') { matchTab = 'details'; go(`#/match/${el.dataset.league}/${el.dataset.id}`); }
  else if (a === 'day') { homeDayOffset = Number(el.dataset.offset); renderHome(); }
  else if (a === 'filter') { homeFilter = el.dataset.f; renderHome(); }
  else if (a === 'league-filter') {
    homeLeagueFilter = homeLeagueFilter === el.dataset.id ? 'all' : el.dataset.id; renderHome();
  }
  else if (a === 'league-tab') { leagueTab = el.dataset.tab; renderLeague(el.dataset.league); }
  else if (a === 'season') { leagueSeason = el.dataset.season; renderLeague(el.dataset.league); }
  else if (a === 'scorers-kind') { scorersKind = el.dataset.kind; renderLeague(el.dataset.league); }
  else if (a === 'round') { botolaRound = Number(el.dataset.round); renderLeague('botola'); }
  else if (a === 'match-tab') { matchTab = el.dataset.tab; renderMatch(el.dataset.league, el.dataset.id); }
  else if (a === 'team-tab') { teamTab = el.dataset.tab; renderTeam(el.dataset.league, el.dataset.id); }
  else if (a === 'fav') {
    e.stopPropagation();
    const on = toggleFav(el.dataset.league, { id: el.dataset.id, name: el.dataset.name, crest: el.dataset.crest });
    toast(on ? `⭐ أصبحت تتابع ${el.dataset.name}` : `ألغيت متابعة ${el.dataset.name}`);
    route();
  }
  else if (a === 'open-search') openSearch();
  else if (a === 'search-go') {
    const rec = recentSearches().filter(r => r.hash !== el.dataset.hash);
    rec.unshift({ hash: el.dataset.hash, name: el.dataset.name, kind: el.dataset.kind || '', img: el.dataset.img || '' });
    try { localStorage.setItem('recentSearches', JSON.stringify(rec.slice(0, 8))); } catch (err) {}
    closeSearch(); go(el.dataset.hash);
  }
  else if (a === 'news') { if (el.dataset.link) window.open(el.dataset.link, '_blank', 'noopener'); }
  else if (a === 'share') {
    const url = location.href;
    if (navigator.share) { try { await navigator.share({ title: document.title, url }); } catch (err) {} }
    else {
      try { await navigator.clipboard.writeText(url); toast('تم نسخ الرابط'); }
      catch (err) { toast(url); }
    }
  }
  else if (a === 'refresh') { clearApiCache(); botolaPromise = null; toast('جارٍ التحديث…'); route(); }
  else if (a === 'retry') route();
  else if (a === 'theme') {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('theme', next); } catch (err) {}
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.matches?.('.match-row')) e.target.click();
  if (e.key === 'Escape') closeSearch();
});
document.getElementById('searchInput').addEventListener('input', e => renderSearchResults(e.target.value));
document.getElementById('searchClose').addEventListener('click', closeSearch);
document.getElementById('searchClear').addEventListener('click', () => {
  const i = document.getElementById('searchInput'); i.value = ''; renderSearchResults(''); i.focus();
});
document.getElementById('searchOverlay').addEventListener('click', e => {
  if (e.target.id === 'searchOverlay') closeSearch();
});
window.addEventListener('hashchange', route);
window.addEventListener('online', () => toast('عاد الاتصال بالإنترنت'));
window.addEventListener('offline', () => toast('لا اتصال — تُعرض آخر بيانات محفوظة'));

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault(); deferredInstall = e;
  document.getElementById('installBtn').hidden = false;
});
document.getElementById('installBtn').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  document.getElementById('installBtn').hidden = true;
});

/* ---------- INIT ---------- */
(function init() {
  try {
    const theme = localStorage.getItem('theme');
    if (theme) document.documentElement.dataset.theme = theme;
  } catch (e) {}
  document.getElementById('splashLeagues').innerHTML =
    LEAGUES.map((l, i) => `<img src="${esc(l.logo)}" alt="" style="animation-delay:${i * 90}ms" onerror="this.remove()">`).join('');
  route();
  setTimeout(() => document.getElementById('splash').classList.add('hide'), 1400);
  setTimeout(() => document.getElementById('splash').remove(), 2100);
})();
