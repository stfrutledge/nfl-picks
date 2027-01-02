// ---------------------------------------------------------------------------
// The playoff bracket: every player picks the winner of every tie, through to
// the Super Bowl, whose final score is the tie-breaker.
//
// The NFL reseeds: the 1 seed plays the LOWEST seed left in the divisional
// round and the better seed is at home throughout, so a player's later ties
// and hosts are worked out from their own earlier picks (playBracket).
//
// The seeds, the lock, the results and the saved brackets come from the
// worker's /bracket, which also refuses a bracket after the lock. On localhost
// that is scripts/serve.js answering with the worker's code and a store of its
// own, so nothing done there reaches a real bracket.
//
// The rules are functions of what they are given; only the second half of the
// file touches the page.
// ---------------------------------------------------------------------------

const BRACKET_CONFS = ['afc', 'nfc'];
const BRACKET_ROUNDS = ['wc', 'div', 'conf', 'sb'];
const BRACKET_ROUND_NAMES = { wc: 'Wild Card', div: 'Divisional', conf: 'Conference', sb: 'Super Bowl' };
const BRACKET_POINTS = { wc: 1, div: 2, conf: 4, sb: 8 };
const BRACKET_ROUND_GAMES = { wc: 6, div: 4, conf: 2, sb: 1 };
// A tie is named by its conference, round and place: afc-wc-2 is the 2 seed's
// game, afc-div-1 the 1 seed's, afc-div-2 the other one.
const BRACKET_SLOTS = [
    ...BRACKET_CONFS.flatMap(c => [`${c}-wc-2`, `${c}-wc-3`, `${c}-wc-4`]),
    ...BRACKET_CONFS.flatMap(c => [`${c}-div-1`, `${c}-div-2`]),
    ...BRACKET_CONFS.map(c => `${c}-conf`), 'sb'];
// This season's logo; a season without one shows the heading alone.
const BRACKET_SUPER_BOWL_LOGOS = { 2026: { src: 'bracket-assets/super-bowl-lxi.svg', name: 'Super Bowl LXI' } };
const BRACKET_TEAMS = {
    afc: ['Bengals', 'Bills', 'Broncos', 'Browns', 'Chargers', 'Chiefs', 'Colts', 'Dolphins', 'Jaguars', 'Jets', 'Patriots', 'Raiders', 'Ravens', 'Steelers', 'Texans', 'Titans'],
    nfc: ['49ers', 'Bears', 'Buccaneers', 'Cardinals', 'Commanders', 'Cowboys', 'Eagles', 'Falcons', 'Giants', 'Lions', 'Packers', 'Panthers', 'Rams', 'Saints', 'Seahawks', 'Vikings']
};
const BRACKET_CITIES = {
    Bengals: 'Cincinnati', Bills: 'Buffalo', Broncos: 'Denver', Browns: 'Cleveland', Chargers: 'Los Angeles', Chiefs: 'Kansas City',
    Colts: 'Indianapolis', Dolphins: 'Miami', Jaguars: 'Jacksonville', Jets: 'New York', Patriots: 'New England', Raiders: 'Las Vegas',
    Ravens: 'Baltimore', Steelers: 'Pittsburgh', Texans: 'Houston', Titans: 'Tennessee', '49ers': 'San Francisco', Bears: 'Chicago',
    Buccaneers: 'Tampa Bay', Cardinals: 'Arizona', Commanders: 'Washington', Cowboys: 'Dallas', Eagles: 'Philadelphia', Falcons: 'Atlanta',
    Giants: 'New York', Lions: 'Detroit', Packers: 'Green Bay', Panthers: 'Carolina', Rams: 'Los Angeles', Saints: 'New Orleans',
    Seahawks: 'Seattle', Vikings: 'Minnesota'
};

function bracketRound(slot) {
    return slot === 'sb' ? 'sb' : slot.split('-')[1];
}

/**
 * Plays a bracket forward from the seeds ({ afc: [1 seed, ...], nfc }) through
 * one set of picks: { ties: { slot: { home, away } }, picks }, each side a
 * { name, seed, conf } or null while it is not known. Later ties come from the
 * earlier picks, the better seed at home, and a pick whose team is not in its
 * tie is dropped.
 *
 * A picked team moves on at once. Until a whole round is picked, a tie still
 * open is taken to go to the favourite, which decides only where the picked
 * teams sit: the 4 seed goes to the 1 seed's game, and moves to the other one
 * when a 6 or 7 seed is picked too. The worker has the same function: keep
 * them in step.
 */
function playBracket(seeds, picks) {
    const ties = {}, kept = {};
    const take = (slot, a, b, ranked = true) => {
        const [home, away] = !ranked || a.team.seed < b.team.seed ? [a, b] : [b, a];
        ties[slot] = { home: home.known ? home.team : null, away: away.known ? away.team : null };
        const won = [home, away].find(x => x.known && x.team.name === picks[slot]);
        if (won) kept[slot] = won.team.name;
        return won || { team: home.team, known: false };
    };
    const [afc, nfc] = ['afc', 'nfc'].map(conf => {
        const seed = n => ({ team: { name: seeds[conf][n - 1], seed: n, conf }, known: true });
        const [best, middle, lowest] = [[2, 7], [3, 6], [4, 5]]
            .map(([h, a]) => take(`${conf}-wc-${h}`, seed(h), seed(a)))
            .sort((x, y) => x.team.seed - y.team.seed);
        const first = take(`${conf}-div-1`, seed(1), lowest);
        return take(`${conf}-conf`, first, take(`${conf}-div-2`, best, middle));
    });
    take('sb', nfc, afc, false);
    return { ties, picks: kept };
}

/** What the finished games say: each round's winners, where each beaten team went out, and the Super Bowl once final. */
function bracketResults(games = {}) {
    const won = { wc: [], div: [], conf: [], sb: [] }, lostIn = {};
    let final = null;
    for (const round of BRACKET_ROUNDS) {
        for (const g of games[round] || []) {
            if (!g.final || g.homeScore === g.awayScore) continue;
            const home = g.homeScore > g.awayScore;
            won[round].push(home ? g.home : g.away);
            lostIn[home ? g.away : g.home] = round;
            if (round === 'sb') final = { winner: home ? g.home : g.away, loser: home ? g.away : g.home,
                high: Math.max(g.homeScore, g.awayScore), low: Math.min(g.homeScore, g.awayScore) };
        }
    }
    return { won, lostIn, final };
}

/**
 * How a pick stands: 'right', 'wrong' (beaten in that round), 'out' (beaten
 * before it) or '' while it can still come in. It is the team to win in that
 * round that counts, whoever it turned out to play.
 */
function bracketPickState(round, team, results) {
    if (results.won[round].includes(team)) return 'right';
    const lost = results.lostIn[team];
    return !lost ? '' : lost === round ? 'wrong' : 'out';
}

function bracketPoints(picks, results) {
    return Object.entries(picks).reduce((sum, [slot, team]) =>
        sum + (bracketPickState(bracketRound(slot), team, results) === 'right' ? BRACKET_POINTS[bracketRound(slot)] : 0), 0);
}

/** One conference's games not played yet, every way they can go: a list of { slot: winner }. */
function bracketConfEndings(seeds, conf, results) {
    const slots = BRACKET_SLOTS.filter(s => s.startsWith(conf)), other = {};
    let open = [{}];
    for (const slot of slots) {
        open = open.flatMap(picks => {
            const { home, away } = playBracket(seeds, { ...picks, ...other }).ties[slot];
            const done = [home, away].find(t => results.won[bracketRound(slot)].includes(t.name));
            return (done ? [done] : [home, away]).map(t => ({ ...picks, [slot]: t.name }));
        });
    }
    return open;
}

/**
 * The most points each set of picks can still finish on. Worked out by playing
 * every way the rest can go rather than adding up the teams still in: two of
 * them may now have to meet.
 */
function bracketBestPossible(seeds, allPicks, results) {
    const endings = Object.fromEntries(BRACKET_CONFS.map(c => [c, bracketConfEndings(seeds, c, results)]));
    return allPicks.map(picks => {
        // Each conference's best, and its best if its champion is the one
        // this player has winning the Super Bowl.
        const best = { afc: 0, nfc: 0 }, withChampion = { afc: -1, nfc: -1 };
        for (const conf of BRACKET_CONFS) {
            for (const ending of endings[conf]) {
                let points = 0;
                for (const round of ['wc', 'div', 'conf']) {
                    const winners = Object.entries(ending).filter(([s]) => bracketRound(s) === round).map(([, t]) => t);
                    points += BRACKET_POINTS[round] * Object.entries(picks)
                        .filter(([s, t]) => s.startsWith(conf) && bracketRound(s) === round && winners.includes(t)).length;
                }
                best[conf] = Math.max(best[conf], points);
                if (ending[`${conf}-conf`] === picks.sb) withChampion[conf] = Math.max(withChampion[conf], points);
            }
        }
        const plain = best.afc + best.nfc;
        if (results.final) return plain + (results.final.winner === picks.sb ? BRACKET_POINTS.sb : 0);
        return Math.max(plain,
            withChampion.afc < 0 ? 0 : withChampion.afc + best.nfc + BRACKET_POINTS.sb,
            withChampion.nfc < 0 ? 0 : withChampion.nfc + best.afc + BRACKET_POINTS.sb);
    });
}

/**
 * The tie-breaker: how far out a score guess was, the winner's score plus the
 * loser's, so it works with other teams in the final. Null without both.
 */
function bracketScoreOff(score, final) {
    if (!final || !Number.isInteger(score?.afc) || !Number.isInteger(score?.nfc)) return null;
    return Math.abs(Math.max(score.afc, score.nfc) - final.high) + Math.abs(Math.min(score.afc, score.nfc) - final.low);
}

/**
 * The table: points, then the tie-breaker once the Super Bowl is final (no
 * guess loses to any guess), then a shared place. Until then players level on
 * points share one too, listed by what they can still reach.
 */
function bracketTable(seeds, brackets, games, pickers) {
    const results = bracketResults(games);
    const played = pickers.map(p => playBracket(seeds, brackets[p]?.picks || {}).picks);
    const best = bracketBestPossible(seeds, played, results);
    const rows = pickers.map((picker, i) => ({ picker, points: bracketPoints(played[i], results), best: best[i],
        champion: played[i].sb || null, off: bracketScoreOff(brackets[picker]?.score, results.final) }));
    const level = (a, b) => a.points === b.points && (a.off ?? Infinity) === (b.off ?? Infinity);
    rows.sort((a, b) => b.points - a.points || (level(a, b) ? 0 : (a.off ?? Infinity) - (b.off ?? Infinity))
        || b.best - a.best || a.picker.localeCompare(b.picker));
    rows.forEach((row, i) => { row.place = i > 0 && level(row, rows[i - 1]) ? rows[i - 1].place : i + 1; });
    return rows;
}

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const BRACKET_FIRST_WEEK = 18;              // nothing is asked of the worker before the last week
const BRACKET_SAVE_DELAY_MS = 1200;         // a quick run of taps is one save
const BRACKET_RETRY_MS = 15 * 1000;
const BRACKET_REFRESH_MS = 2 * 60 * 1000;
const BRACKET_ADMIN = 'Stephen';
// Made-up brackets on the local server only: ?demo=bracket, bracket-live, bracket-done.
const BRACKET_DEMO = IS_LOCALHOST && /^bracket/.test(new URLSearchParams(location.search || '').get('demo') || '')
    ? new URLSearchParams(location.search).get('demo') : '';
const BRACKET_URL = `${IS_LOCALHOST ? location.origin : WORKER_PROXY_URL}/bracket`;

let bracketData = null;         // the worker's last answer
let bracketViewing = null;      // whose bracket is shown; the site's picker until another is chosen
let bracketHtml = '';           // what was last drawn, so an unchanged page is left alone
let bracketSaveTimer = null;
let bracketSaving = null;
let bracketLoading = null;
let bracketRefreshTimer = null;
const bracketConfirmed = {};    // what this page has saved, newer than a slow re-read of it

/** Changes not confirmed saved yet, { picker: { picks, score } }: on the device, so closing the page loses nothing. */
function bracketPending() {
    try { return JSON.parse(localStorage.getItem(`nfl_bracket_unsaved_${CURRENT_SEASON}`) || '{}'); } catch { return {}; }
}
function setBracketPending(pending) {
    const key = `nfl_bracket_unsaved_${CURRENT_SEASON}`;
    if (Object.keys(pending).length > 0) localStorage.setItem(key, JSON.stringify(pending));
    else localStorage.removeItem(key);
}

function bracketIsLocked() {
    return !!bracketData && (bracketData.locked || Date.now() >= bracketData.lockAt);
}

/** A player's bracket as it stands here: unsaved changes first, then the newer of this page's last save and the worker's copy. */
function bracketOf(picker) {
    const unsaved = !bracketIsLocked() && bracketPending()[picker];
    if (unsaved) return unsaved;
    const server = bracketData?.brackets?.[picker], mine = bracketConfirmed[picker];
    return (mine && (!server || mine.at > server.at) ? mine : server) || { picks: {}, score: {} };
}

function bracketPerson() {
    return bracketViewing || currentPicker;
}

/** Only your own bracket can be changed: looking at somebody else's must not edit it. */
function bracketEditable() {
    return !!bracketData?.seeds && !!currentPicker && bracketPerson() === currentPicker && !bracketIsLocked();
}

/** The finished games, less any a viewer with a stream delay has not seen end yet. */
function bracketVisibleGames() {
    const games = bracketData?.games || {};
    return Object.fromEntries(Object.entries(games).map(([round, list]) => [round, list.map(g =>
        g.final && streamHidesResult({ ...g, espnId: g.id, kickoff: new Date(g.kickoff).toISOString() }) ? { ...g, final: false } : g)]));
}

/** Up once the seeds are confirmed, until the new season. The admin also gets it before, to enter them by hand. */
function updateBracketTabVisibility() {
    const tab = document.getElementById('bracket-tab');
    if (!tab) return;
    const show = !!bracketData && (!!bracketData.seeds || currentPicker === BRACKET_ADMIN);
    tab.style.display = show ? '' : 'none';
    if (!show && currentCategory === 'bracket') setActiveCategory('make-picks');
}

async function loadBracket() {
    if (CURRENT_NFL_WEEK < BRACKET_FIRST_WEEK && !BRACKET_DEMO) return;
    if (bracketLoading) return bracketLoading;
    bracketLoading = (async () => {
        try {
            const response = await fetch(`${BRACKET_URL}?season=${CURRENT_SEASON}${BRACKET_DEMO && `&demo=${BRACKET_DEMO}`}`);
            if (!response.ok) throw new Error(`worker answered ${response.status}`);
            bracketData = await response.json();
        } catch (error) {
            console.warn('[Bracket] Could not load:', error.message);
        } finally {
            bracketLoading = null;
        }
        updateBracketTabVisibility();
        if (currentCategory === 'bracket') renderBracket();
        if (bracketData && !bracketIsLocked() && Object.keys(bracketPending()).length > 0) saveBrackets();
    })();
    return bracketLoading;
}

function startBracket() {
    setupBracket();
    loadBracket();
    if (bracketRefreshTimer) return;
    let beat = 0;
    bracketRefreshTimer = setInterval(() => {
        if (document.visibilityState === 'hidden') return;
        // Every beat while it is being looked at, every fifth otherwise.
        if (currentCategory === 'bracket' || ++beat % 5 === 0) loadBracket();
    }, BRACKET_REFRESH_MS);
}

function changeBracket(change) {
    if (!bracketEditable()) { loadBracket(); return; }
    const now = bracketOf(currentPicker);
    const next = { picks: { ...now.picks }, score: { ...now.score } };
    change(next);
    next.picks = playBracket(bracketData.seeds, next.picks).picks;
    setBracketPending({ ...bracketPending(), [currentPicker]: next });
    clearTimeout(bracketSaveTimer);
    bracketSaveTimer = setTimeout(saveBrackets, BRACKET_SAVE_DELAY_MS);
}

/** Sends every unsaved bracket, one after another. One that fails stays and is tried again. */
function saveBrackets() {
    clearTimeout(bracketSaveTimer);
    if (bracketSaving) return bracketSaving;
    bracketSaving = (async () => {
        let again = false;
        for (const [picker, entry] of Object.entries(bracketPending())) {
            const sent = JSON.stringify(entry);
            try {
                // text/plain: no preflight for a page on its way out to wait on.
                const response = await fetch(BRACKET_URL + (BRACKET_DEMO && `?demo=${BRACKET_DEMO}`), {
                    method: 'POST', headers: { 'Content-Type': 'text/plain' }, keepalive: true,
                    body: JSON.stringify({ season: CURRENT_SEASON, picker, ...entry })
                });
                const data = await response.json().catch(() => ({}));
                const refused = response.status >= 400 && response.status < 500;
                if (!response.ok && !refused) throw new Error(`worker answered ${response.status}`);
                if (response.ok) bracketConfirmed[picker] = data.entry;
                const pending = bracketPending();
                if (refused || JSON.stringify(pending[picker]) === sent) {
                    delete pending[picker];
                    setBracketPending(pending);
                } else again = true;
                if (refused) {
                    showToast(data.error ? `Bracket not saved: ${data.error.toLowerCase()}` : 'Bracket not saved', 'error');
                    setTimeout(loadBracket);
                }
            } catch (error) {
                console.warn('[Bracket] Could not save:', error.message);
                bracketSaveTimer = setTimeout(saveBrackets, BRACKET_RETRY_MS);
            }
        }
        bracketSaving = null;
        if (again) saveBrackets();
    })();
    return bracketSaving;
}

/** The seeds entered by the admin, or null to go back to ESPN's. */
async function saveBracketSeeds(seeds) {
    try {
        const response = await fetch(BRACKET_URL + (BRACKET_DEMO && `?demo=${BRACKET_DEMO}`), {
            method: 'POST', headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ season: CURRENT_SEASON, picker: currentPicker, seeds })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || `worker answered ${response.status}`);
        bracketData = data;
        showToast(seeds ? 'Seeds confirmed' : 'Back to ESPN’s seeds', 'success');
    } catch (error) {
        showToast(`Seeds not saved: ${error.message}`, 'error');
    }
    updateBracketTabVisibility();
    renderBracket();
}

function bracketLogo(team) {
    return `<img class="bk-logo bk-light" alt="" src="${getTeamLogo(team)}"><img class="bk-logo bk-dark" alt="" src="${getTeamLogoOnDark(team)}">`;
}

/** The team in full, or its abbreviation where the columns are narrow: CSS shows one. */
function bracketTeamName(team) {
    return `<span class="bk-full">${team}</span><span class="bk-short">${getTeamAbbreviation(team)}</span>`;
}

function bracketRowHtml(view, slot, side) {
    const team = view.ties[slot][side], at = `data-at="${slot}:${side}"`;
    if (!team) return `<button type="button" class="bk-team empty" disabled ${at} aria-label="Not decided yet"><span class="bk-in"></span></button>`;
    const round = bracketRound(slot), picked = view.picks[slot], on = picked === team.name;
    const state = on ? bracketPickState(round, team.name, view.results) : '';
    const mark = { right: `+${BRACKET_POINTS[round]}`, wrong: '✕', out: 'Out' }[state] || '';
    const says = { right: 'right', wrong: 'wrong', out: 'already out' }[state];
    return `<button type="button" class="bk-team ${state || (on ? 'on' : picked ? 'off' : '')}" ${view.editable ? '' : 'disabled'} ${at}
        data-slot="${slot}" data-team="${team.name}" aria-pressed="${on}" aria-label="${team.seed} seed ${team.name}${says ? `, ${says}` : ''}"><span class="bk-in"><span class="bk-seed">${team.seed}</span>${bracketLogo(team.name)}<span class="bk-name">${slot === 'sb' ? team.name : bracketTeamName(team.name)}</span>${mark ? `<span class="bk-mark">${mark}</span>` : ''}</span></button>`;
}

function bracketHeadHtml(round) {
    const points = BRACKET_POINTS[round];
    return `<h3 class="bk-round bk-r-${round}">${BRACKET_ROUND_NAMES[round]}<small>${points} ${points === 1 ? 'point' : 'points'}${round === 'sb' ? '' : ' each'}</small></h3>`;
}

function bracketConfHtml(view, conf) {
    const tie = slot => {
        const home = view.ties[slot].home;
        return `<div><span class="bk-at">${home ? `at ${BRACKET_CITIES[home.name]}` : ''}</span><div class="bk-tie">${bracketRowHtml(view, slot, 'away')}${bracketRowHtml(view, slot, 'home')}</div></div>`;
    };
    const rounds = ['wc', 'div', 'conf'], name = conf.toUpperCase();
    return `<section class="bk-conf bk-${conf}"><h2 class="bk-conf-name"><img alt="" src="https://a.espncdn.com/i/teamlogos/nfl/500/${conf}.png"><span>${name}</span></h2>
        ${rounds.map(bracketHeadHtml).join('')}
        ${rounds.map(r => `<div class="bk-col bk-r-${r}">${BRACKET_SLOTS.filter(s => s.startsWith(`${conf}-${r}`)).map(tie).join('')}</div>`).join('')}</section>`;
}

/** The line under the Super Bowl: what the score is for, what is wrong with it, or how the game ended. */
function bracketScoreNote(view) {
    const { final } = view.results;
    if (final) return { text: `Final: ${final.winner} ${final.high}, ${final.loser} ${final.low}` };
    const champion = view.ties.sb.home?.name === view.picks.sb ? 'nfc' : 'afc', other = champion === 'afc' ? 'nfc' : 'afc';
    const { [champion]: high, [other]: low } = view.score;
    if (view.editable && view.picks.sb && Number.isInteger(high) && Number.isInteger(low) && high <= low) {
        return { text: `${view.picks.sb} need the higher score`, warn: true };
    }
    return { text: 'The final score is the tie-breaker' };
}

function bracketSuperBowlHtml(view) {
    const logo = BRACKET_SUPER_BOWL_LOGOS[CURRENT_SEASON], champion = view.picks.sb;
    const state = champion ? bracketPickState('sb', champion, view.results) : '', gone = state === 'wrong' || state === 'out';
    const row = (side, conf) => {
        const team = view.ties.sb[side], value = view.score[conf];
        const box = !team ? '' : view.editable
            ? `<input class="bk-score" inputmode="numeric" maxlength="2" autocomplete="off" data-score="${conf}" aria-label="${team.name} score" value="${value ?? ''}">`
            : Number.isInteger(value) ? `<span class="bk-score">${value}</span>` : '';
        return `<div class="bk-sb-row">${bracketRowHtml(view, 'sb', side)}${box}</div>`;
    };
    const note = bracketScoreNote(view);
    return `<section class="bk-super">${bracketHeadHtml('sb')}<div class="bk-sb-body">
        ${logo ? `<img class="bk-sb-logo" alt="${logo.name}" src="${logo.src}">` : ''}
        <div class="bk-tie">${row('away', 'afc')}${row('home', 'nfc')}</div>
        <p class="bk-note${note.warn ? ' warn' : ''}" id="bracket-score-note">${note.text}</p>
        <div class="bk-champion ${gone ? 'gone' : ''}" data-champion="${champion || ''}">${champion ? `${bracketLogo(champion)}<b>${champion}</b><span>${gone ? 'Out' : 'Champions'}</span>` : ''}</div>
    </div></section>`;
}

function bracketTableHtml(games) {
    const rows = bracketTable(bracketData.seeds, Object.fromEntries(PICKERS.map(p => [p, bracketOf(p)])), games, PICKERS);
    const results = bracketResults(games), over = !!results.final;
    return `<div class="bk-table"><table><thead><tr><th>Player</th><th>Points</th><th>${over ? 'Score off by' : 'Can reach'}</th><th class="bk-left">Champions</th></tr></thead><tbody>${rows.map(r => {
        const gone = r.champion && ['wrong', 'out'].includes(bracketPickState('sb', r.champion, results));
        return `<tr data-viewing="${r.picker}" class="${r.picker === bracketPerson() ? 'shown' : ''}"><td><button type="button">${r.picker}</button></td><td class="bk-points">${r.points}</td><td>${over ? r.off ?? '-' : r.best}</td>
            <td>${r.champion ? `<span class="bk-pick ${gone ? 'gone' : ''}">${bracketLogo(r.champion)}${bracketTeamName(r.champion)}</span>` : '-'}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}

/** "Brackets lock at the first kickoff, Saturday 16 January, 4:30 PM ET." The time only once ESPN has one. */
function bracketLockText() {
    const at = new Date(bracketData.lockAt), zone = displayTimeZone();
    const part = options => at.toLocaleDateString('en-US', { timeZone: zone.id, ...options });
    const time = bracketData.lockExact ? `, ${displayGameTime({ kickoff: at.toISOString() })}` : '';
    return `Brackets lock at the first kickoff, ${part({ weekday: 'long' })} ${part({ day: 'numeric' })} ${part({ month: 'long' })}${time}.`;
}

function bracketLineText() {
    if (!currentPicker && !bracketPerson()) return 'Choose your name on Make Picks to fill in your bracket.';
    if (bracketPerson() !== currentPicker) return `This is ${bracketPerson()}’s bracket, to look at only.`;
    return bracketLockText();
}

/** The seeds by hand: the whole page for the admin before they are confirmed, folded away after. */
function bracketSeedsHtml() {
    const seeds = bracketData.seeds || bracketData.projected || {};
    const list = conf => `<div><h3>${conf.toUpperCase()}</h3>${[1, 2, 3, 4, 5, 6, 7].map(n => `<label><span>${n}</span><span class="plain-select"><select data-seed="${conf}-${n}" aria-label="${conf.toUpperCase()} ${n} seed"><option value="">Choose</option>${
        BRACKET_TEAMS[conf].map(t => `<option${seeds[conf]?.[n - 1] === t ? ' selected' : ''}>${t}</option>`).join('')}</select></span></label>`).join('')}</div>`;
    const form = `<div class="bk-seeds">${BRACKET_CONFS.map(list).join('')}</div>
        <div class="bk-seed-actions"><button type="button" class="btn btn-primary btn-small" id="bracket-seeds-save">Confirm these seeds</button>${
        bracketData.source === 'manual' ? '<button type="button" class="btn btn-secondary btn-small" id="bracket-seeds-espn">Use ESPN’s instead</button>' : ''}</div>`;
    return bracketData.seeds
        ? `<details class="bk-admin"><summary>Correct the seeds</summary><p class="bk-line">A pick that no longer fits is cleared from everyone’s bracket.</p>${form}</details>`
        : `<p class="bk-line">Only you see this page for now. The bracket opens for everyone by itself once ESPN’s seeds are final. These are its projections; if it is late or wrong, set them here.</p>${form}`;
}

/** Draws the tab. `fade`: after a pick, teams that moved fade across rather than jump. */
function renderBracket({ fade = false } = {}) {
    const body = document.getElementById('bracket-body'), select = document.getElementById('bracket-picker');
    if (!body || !select || !bracketData) return;
    const person = bracketPerson();
    select.innerHTML = `${person ? '' : '<option value="">Choose</option>'}${PICKERS.map(p => `<option${p === person ? ' selected' : ''}>${p}</option>`).join('')}`;

    let html;
    if (!bracketData.seeds) {
        html = currentPicker === BRACKET_ADMIN ? bracketSeedsHtml() : '';
    } else {
        const locked = bracketIsLocked(), games = bracketVisibleGames(), entry = person ? bracketOf(person) : { picks: {}, score: {} };
        const view = { ...playBracket(bracketData.seeds, entry.picks), score: entry.score || {}, results: bracketResults(games), editable: bracketEditable() };
        html = `${locked ? bracketTableHtml(games) : `<p class="bk-line">${bracketLineText()}</p>`}
            <div class="bk-sheet">${BRACKET_CONFS.map(c => bracketConfHtml(view, c)).join('')}${bracketSuperBowlHtml(view)}</div>
            ${!locked && currentPicker === BRACKET_ADMIN ? bracketSeedsHtml() : ''}`;
    }
    if (html === bracketHtml && body.childElementCount > 0) return;
    // A redraw for new data must not take a field away from under somebody.
    if (!fade && body.contains(document.activeElement) && /^(INPUT|SELECT)$/.test(document.activeElement.tagName)) return;

    const before = new Map();
    if (fade) body.querySelectorAll('[data-at]').forEach(el => before.set(el.dataset.at, { team: el.dataset.team || '', html: el.querySelector('.bk-in').innerHTML }));
    const champion = body.querySelector('.bk-champion')?.dataset.champion, focused = document.activeElement?.dataset?.at;
    bracketHtml = html;
    body.innerHTML = html;
    if (!fade) return;
    body.querySelectorAll('[data-at]').forEach(el => {
        const was = before.get(el.dataset.at);
        if (!was || was.team === (el.dataset.team || '')) return;
        el.querySelector('.bk-in').classList.add('bk-come');
        if (!was.team) return;
        const ghost = document.createElement('span');
        ghost.className = 'bk-in bk-gone';
        ghost.setAttribute('aria-hidden', 'true');
        ghost.innerHTML = was.html;
        ghost.addEventListener('animationend', () => ghost.remove());
        el.append(ghost);
    });
    const shown = body.querySelector('.bk-champion');
    if (shown && shown.dataset.champion !== champion) shown.classList.add('bk-come');
    if (focused) body.querySelector(`[data-at="${focused}"]`)?.focus({ preventScroll: true });
}

function viewBracketOf(picker) {
    bracketViewing = picker || null;
    renderBracket();
}

/** The site's picker changed: show theirs, and the tab if it is the admin's. */
function bracketPickerChanged() {
    bracketViewing = null;
    updateBracketTabVisibility();
    if (currentCategory === 'bracket') renderBracket();
}

function setupBracket() {
    const section = document.getElementById('bracket-section');
    if (!section || section.dataset.ready) return;
    section.dataset.ready = '1';
    section.addEventListener('click', event => {
        const team = event.target.closest('[data-slot]'), row = event.target.closest('[data-viewing]');
        if (team) {
            changeBracket(b => { b.picks[team.dataset.slot] = team.dataset.team; });
            renderBracket({ fade: true });
        } else if (row) {
            viewBracketOf(row.dataset.viewing);
        } else if (event.target.id === 'bracket-seeds-save') {
            const seeds = Object.fromEntries(BRACKET_CONFS.map(c => [c, [1, 2, 3, 4, 5, 6, 7].map(n => section.querySelector(`[data-seed="${c}-${n}"]`).value)]));
            const whole = BRACKET_CONFS.every(c => seeds[c].every(Boolean) && new Set(seeds[c]).size === 7);
            if (whole) saveBracketSeeds(seeds);
            else showToast('Each conference needs seven different teams', 'error');
        } else if (event.target.id === 'bracket-seeds-espn') {
            saveBracketSeeds(null);
        }
    });
    section.addEventListener('change', event => {
        if (event.target.id === 'bracket-picker') viewBracketOf(event.target.value);
    });
    // In place, so the cursor stays in the box.
    section.addEventListener('input', event => {
        const conf = event.target.dataset.score;
        if (!conf) return;
        const digits = event.target.value.replace(/\D/g, '');
        event.target.value = digits;
        changeBracket(b => { if (digits) b.score[conf] = Number(digits); else delete b.score[conf]; });
        const entry = bracketOf(currentPicker);
        const note = bracketScoreNote({ ...playBracket(bracketData.seeds, entry.picks), score: entry.score, results: bracketResults(), editable: true });
        const line = document.getElementById('bracket-score-note');
        line.textContent = note.text;
        line.classList.toggle('warn', !!note.warn);
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'hidden') loadBracket();
        else if (Object.keys(bracketPending()).length > 0) saveBrackets();
    });
}

if (typeof module !== 'undefined') {
    module.exports = { playBracket, bracketResults, bracketPickState, bracketPoints, bracketBestPossible, bracketScoreOff, bracketTable, BRACKET_SLOTS };
}
