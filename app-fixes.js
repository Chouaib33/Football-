'use strict';

/* Small compatibility fixes layered after app.js so the original data sources and routes stay intact. */
(() => {
  const parseTsdbTimestamp = event => {
    const parse = value => {
      const raw = String(value ?? '').trim();
      if (!raw) return null;
      if (/^\d{10}$/.test(raw) || /^\d{13}$/.test(raw)) {
        const millis = Number(raw) * (raw.length === 10 ? 1000 : 1);
        const epoch = new Date(millis);
        return Number.isFinite(epoch.getTime()) ? epoch.toISOString() : null;
      }
      const iso = raw.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
      const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso);
      const date = new Date(hasZone ? iso : `${iso}Z`);
      return Number.isFinite(date.getTime()) ? date.toISOString() : null;
    };
    return parse(event.strTimestamp) || parse(event.dateEvent && `${event.dateEvent}T${event.strTime || '00:00:00'}`);
  };

  window.parseTsdbTimestamp = parseTsdbTimestamp;
  window.parseTsdbEvent = function (event) {
    const status = (event.strStatus || '').toUpperCase();
    const state = ['FT', 'AET', 'PEN', 'MATCH FINISHED'].includes(status) ? 'post'
      : ['1H', '2H', 'HT', 'ET', 'LIVE'].includes(status) || event.strProgress ? 'in' : 'pre';
    const score = value => {
      if (value == null || value === '') return null;
      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };
    const homeScore = score(event.intHomeScore), awayScore = score(event.intAwayScore);
    return {
      id: String(event.idEvent), leagueId: 'botola', date: parseTsdbTimestamp(event),
      state, clock: event.strProgress || '', statusText: event.strStatus || '',
      home: { id: String(event.idHomeTeam), name: event.strHomeTeam, crest: event.strHomeTeamBadge || '', score: homeScore,
        winner: state === 'post' && homeScore != null && awayScore != null && homeScore > awayScore },
      away: { id: String(event.idAwayTeam), name: event.strAwayTeam, crest: event.strAwayTeamBadge || '', score: awayScore,
        winner: state === 'post' && homeScore != null && awayScore != null && awayScore > homeScore },
      venue: event.strVenue || '', round: event.intRound ? `الجولة ${event.intRound}` : '',
      roundNum: Number(event.intRound) || 0,
    };
  };

  const originalEspnParser = window.parseEspnEvent;
  if (typeof originalEspnParser === 'function') {
    window.parseEspnEvent = (event, leagueId) => {
      const match = originalEspnParser(event, leagueId);
      const score = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
      return { ...match,
        home: { ...match.home, score: score(match.home.score) },
        away: { ...match.away, score: score(match.away.score) },
      };
    };
  }

  window.matchRow = function (match) {
    const favoriteHome = isFav(match.leagueId, match.home.id);
    const favoriteAway = isFav(match.leagueId, match.away.id);
    const center = match.state === 'pre'
      ? `<span class="kickoff">${fmtTime(match.date)}</span>`
      : `<span class="score"><span class="${match.home.winner ? 'winner' : ''}">${match.home.score ?? '-'}</span> - <span class="${match.away.winner ? 'winner' : ''}">${match.away.score ?? '-'}</span></span>`;
    return `<div class="match-row">
      <span class="team-side home">
        <button class="team-side" data-action="team" data-league="${esc(match.leagueId)}" data-id="${esc(match.home.id)}" aria-label="صفحة ${esc(match.home.name)}">${crestImg(match.home)}<span class="tname">${esc(match.home.name)}</span></button>
        ${favoriteHome ? '<span class="fav-star on" aria-label="فريق مفضل">★</span>' : ''}
      </span>
      <span class="score-box"><button class="match-score-link" data-action="match" data-league="${esc(match.leagueId)}" data-id="${esc(match.id)}" aria-label="تفاصيل مباراة ${esc(match.home.name)} و${esc(match.away.name)}">${center}<span class="status-line">${statusLabel(match)}</span></button></span>
      <span class="team-side away">
        <button class="team-side" data-action="team" data-league="${esc(match.leagueId)}" data-id="${esc(match.away.id)}" aria-label="صفحة ${esc(match.away.name)}">${crestImg(match.away)}<span class="tname">${esc(match.away.name)}</span></button>
        ${favoriteAway ? '<span class="fav-star on" aria-label="فريق مفضل">★</span>' : ''}
      </span>
    </div>`;
  };

  window.computeTable = function (matches) {
    const teams = new Map();
    const ensure = team => {
      if (!teams.has(team.id)) teams.set(team.id, {
        id: team.id, name: team.name, crest: team.crest,
        p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, pts: 0, form: [],
      });
      const row = teams.get(team.id);
      if (team.crest) row.crest = team.crest;
      return row;
    };
    matches.forEach(match => { ensure(match.home); ensure(match.away); });
    matches.filter(match => match.state === 'post' &&
      Number.isFinite(match.home.score) && Number.isFinite(match.away.score)).forEach(match => {
      const home = ensure(match.home), away = ensure(match.away);
      home.p++; away.p++;
      home.gf += match.home.score; home.ga += match.away.score;
      away.gf += match.away.score; away.ga += match.home.score;
      if (match.home.score > match.away.score) {
        home.w++; away.l++; home.pts += 3; home.form.push('W'); away.form.push('L');
      } else if (match.home.score < match.away.score) {
        away.w++; home.l++; away.pts += 3; away.form.push('W'); home.form.push('L');
      } else {
        home.d++; away.d++; home.pts++; away.pts++; home.form.push('D'); away.form.push('D');
      }
    });
    return [...teams.values()]
      .map(team => ({ ...team, gd: team.gf - team.ga, form: team.form.slice(-5) }))
      .sort((a, b) => b.pts - a.pts || b.gd - a.gd || b.gf - a.gf || a.name.localeCompare(b.name));
  };
})();