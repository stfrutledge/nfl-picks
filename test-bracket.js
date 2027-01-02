// Tests for the playoff bracket:
//
//   - the rules: reseeding, who is at home, picks moving on at once, and a
//     later pick cleared when its team is no longer in the tie;
//   - the worker: when ESPN's seeds count as final, the lock, and results read round by round (the Super Bowl on ESPN week 4);
//   - scoring, the most points still possible, the tie-breaker and the table;
//   - the page: saves, a save that fails, and only your own bracket editable.
//
// The clock is fixed and nothing touches the network.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { fixedClock } = require('./fixed-clock.js');

const SITE = fs.readFileSync(path.join(__dirname, 'bracket.js'), 'utf8').replace(/\r\n/g, '\n');
const SEEDS_SOURCE = fs.readFileSync(path.join(__dirname, 'bracket-seeds.js'), 'utf8').replace(/\r\n/g, '\n');
const WORKER = fs.readFileSync(path.join(__dirname, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8').replace(/\r\n/g, '\n');
const tmp = path.join(os.tmpdir(), `nfl-picks-bracket-${process.pid}.mjs`);
fs.writeFileSync(tmp, WORKER + '\nexport { playBracket, bracketSeeds, bracketLock, readBracketState, handleBracket, bracketLocked, NFL_PICKERS, BRACKET_TEAMS };\n');
process.on('exit', () => fs.rmSync(tmp, { force: true }));

const KICKOFF = Date.parse('2027-01-16T21:30:00Z');
const BEFORE = Date.parse('2027-01-13T12:00:00Z');
const PICKERS = ['Daniel', 'Dylan', 'Jason', 'Sean', 'Stephen'];
const SEEDS = {
    afc: ['Bills', 'Broncos', 'Jaguars', 'Bengals', 'Chiefs', 'Steelers', 'Patriots'],
    nfc: ['49ers', 'Bears', 'Panthers', 'Giants', 'Lions', 'Vikings', 'Seahawks']
};

function memoryStorage() {
    const items = new Map();
    return { getItem: k => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)), removeItem: k => items.delete(k) };
}

/** bracket.js as the page runs it, with the site's globals stubbed. */
function loadSite({ now = BEFORE, picker = 'Jason', localhost = false, search = '', fetch = async () => { throw new Error('offline'); }, storage = memoryStorage(), season = {} } = {}) {
    const timers = [], toasts = [];
    const site = new Function('Date', 'location', 'IS_LOCALHOST', 'fetch', 'localStorage', 'setTimeout', 'toasts', 'picker', 'season', `
        const WORKER_PROXY_URL = 'https://worker.test', CURRENT_SEASON = 2026, CURRENT_NFL_WEEK = 19;
        const PICKERS = ${JSON.stringify(PICKERS)};
        let currentPicker = picker, currentCategory = 'make-picks';
        const document = { getElementById: () => null }, module = undefined, console = { warn() {} };
        const clearTimeout = () => {}, showToast = text => toasts.push(text), showUndoToast = (text, undo) => toasts.push(undo), streamHidesResult = g => g.id === 'held';
        const NFL_GAMES_BY_WEEK = season.games || {}, NFL_RESULTS_BY_WEEK = {}, liveScoresCache = season.live || {};
        const getGameResult = g => g.final ? g : null, liveProvisionalResult = g => g.playing ? g : null;
        const liveEntryIn = (cache, g) => cache[g.espnId] || null;
        ${SEEDS_SOURCE}
        ${SITE}
        return { playBracket, bracketResults, bracketPickState, bracketPoints, bracketBestPossible, bracketScoreOff, bracketTable, bracketConfEndings,
            bracketScoreNote, bracketVisibleGames, bracketSeedsNow, bracketSettled, loadBracket, changeBracket, clearBracket, saveBrackets, bracketOf, bracketEditable, bracketPending,
            view: p => { bracketViewing = p; }, BRACKET_SLOTS, BRACKET_URL };`)(
        fixedClock(new Date(now).toISOString()), { origin: 'http://localhost:8000', search }, localhost, fetch, storage,
        (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, toasts, picker, season);
    return { ...site, timers, toasts, storage };
}

let failures = 0;
async function check(name, fn) {
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.stack.split('\n').slice(0, 4).join('\n       ')}`); }
}
function section(name) { console.log(`\n${name}`); }

const site = loadSite();
const tie = (ties, slot) => `${ties[slot].away?.name || '-'} @ ${ties[slot].home?.name || '-'}`;
const play = picks => site.playBracket(SEEDS, picks);
const WC = { 'afc-wc-2': 'Broncos', 'afc-wc-3': 'Steelers', 'afc-wc-4': 'Chiefs' };

// One player's whole bracket, and games that finish as `winners` says.
const FULL = { ...WC, 'nfc-wc-2': 'Seahawks', 'nfc-wc-3': 'Vikings', 'nfc-wc-4': 'Lions',
    'afc-div-1': 'Bills', 'afc-div-2': 'Broncos', 'nfc-div-1': '49ers', 'nfc-div-2': 'Lions', 'afc-conf': 'Bills', 'nfc-conf': 'Lions', sb: 'Bills' };
const game = (round, text, more = {}) => {
    const [, away, awayScore, home, homeScore] = text.match(/^(\S+) (\d+) (\S+) (\d+)$/);
    return { id: `${round}-${home}`, away, home, awayScore: +awayScore, homeScore: +homeScore, final: true, state: 'post', kickoff: KICKOFF, timed: true, ...more };
};
const GAMES = {
    wc: ['Patriots 17 Broncos 24', 'Steelers 20 Jaguars 13', 'Chiefs 27 Bengals 23', 'Seahawks 10 Bears 21', 'Vikings 23 Panthers 16', 'Lions 30 Giants 14'].map(t => game('wc', t)),
    div: ['Steelers 13 Bills 31', 'Chiefs 26 Broncos 20', 'Vikings 17 49ers 24', 'Lions 28 Bears 24'].map(t => game('div', t)),
    conf: ['Chiefs 21 Bills 27', 'Lions 24 49ers 20'].map(t => game('conf', t)),
    sb: [game('sb', 'Bills 30 Lions 20')]
};

// ESPN's own shapes.
let TEAMS;      // the worker's two conferences
const TEAM_CITY = { Bills: 'Buffalo', '49ers': 'San Francisco' };
function standings({ played = 17, through = 7, clincher = 'y', seeds = SEEDS } = {}) {
    return { children: ['afc', 'nfc'].map(conf => {
        const rest = TEAMS[conf].filter(t => !seeds[conf].includes(t));
        return { abbreviation: conf.toUpperCase(), standings: { entries: [...seeds[conf], ...rest].reverse().map((t, j) => {
            const i = 15 - j;
            return { team: { displayName: `${TEAM_CITY[t] || 'City'} ${t}` }, stats: [
                { name: 'playoffSeed', value: i + 1 }, { name: 'wins', value: played - 1 }, { name: 'losses', value: 0 }, { name: 'ties', value: 1 },
                ...(i < through ? [{ name: 'clincher', displayValue: i === 0 ? '*' : clincher }] : i > 12 ? [{ name: 'clincher', displayValue: 'e' }] : [])] };
        }) } };
    }) };
}
function scoreboard(games, { week = 1, superBowl = 4 } = {}) {
    return { week: { number: week }, leagues: [{ calendar: [{ value: '3', entries: [{ value: String(superBowl), label: 'Super Bowl' }] }] }],
        events: games.map((g, i) => ({ id: g.id || String(i), date: new Date(g.kickoff || KICKOFF).toISOString(),
            status: { type: { name: g.final ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', state: g.state || 'pre', completed: !!g.final } },
            competitions: [{ timeValid: g.timed !== false, competitors: [
                { homeAway: 'home', score: String(g.homeScore || 0), team: { displayName: g.home === 'TBD' ? 'TBD' : `City ${g.home}` } },
                { homeAway: 'away', score: String(g.awayScore || 0), team: { displayName: g.away === 'TBD' ? 'TBD' : `City ${g.away}` } }] }] })) };
}
const TBD = Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, away: 'TBD', home: 'TBD', timed: false, kickoff: Date.parse('2027-01-16T05:00:00Z') }));
const DRAW = ['afc', 'nfc'].flatMap(c => [[2, 7], [3, 6], [4, 5]].map(([h, a]) => ({ id: `${c}${h}`, home: SEEDS[c][h - 1], away: SEEDS[c][a - 1], timed: true, kickoff: KICKOFF })));

(async () => {
    const worker = await import(pathToFileURL(tmp).href);
    TEAMS = worker.BRACKET_TEAMS;
    const kv = new Map(), writes = [];
    const ENV = { NOTIFY_STATE: { get: async k => kv.get(k) ?? null, put: async (k, v) => { writes.push(k); kv.set(k, v); } } };
    /** ESPN answering with these boards (by playoff week) and standings; null is a refusal. */
    const espn = ({ weeks = {}, table = null } = {}) => {
        const asked = [];
        globalThis.fetch = async target => {
            const url = new URL(String(target));
            const data = url.pathname.endsWith('/standings') ? table : weeks[url.searchParams.get('week')] ?? null;
            asked.push(url.pathname.endsWith('/standings') ? 'standings' : `week ${url.searchParams.get('week')}`);
            return data ? new Response(JSON.stringify(data)) : new Response('', { status: 403 });
        };
        return asked;
    };
    const post = async (body, now = BEFORE) => {
        const r = await worker.handleBracket(new Request('https://w.test/bracket', { method: 'POST', body: JSON.stringify({ season: 2026, ...body }) }), new URL('https://w.test/bracket'), ENV, now, worker.readBracketState);
        return { status: r.status, body: await r.json() };
    };
    const get = async (now = BEFORE) => {
        const r = await worker.handleBracket(new Request('https://w.test/bracket?season=2026'), new URL('https://w.test/bracket?season=2026'), ENV, now, worker.readBracketState);
        return r.json();
    };
    const ready = () => { kv.clear(); writes.length = 0; return espn({ weeks: { 1: scoreboard(DRAW) }, table: standings() }); };

    section('The rules');

    await check('wild card: 2 v 7, 3 v 6, 4 v 5, the better seed at home, the 1 seed waiting', () => {
        const { ties } = play({});
        assert.deepStrictEqual(['afc-wc-2', 'afc-wc-3', 'afc-wc-4', 'afc-div-1', 'afc-div-2'].map(s => tie(ties, s)),
            ['Patriots @ Broncos', 'Steelers @ Jaguars', 'Chiefs @ Bengals', '- @ Bills', '- @ -']);
    });

    await check('divisional: all eight ways a wild card round can end, the 1 seed always gets the lowest left', () => {
        for (let n = 0; n < 8; n++) {
            const seeds = [[2, 7], [3, 6], [4, 5]].map((pair, i) => pair[(n >> i) & 1]);
            const name = s => SEEDS.nfc[s - 1];
            const { ties } = play({ 'nfc-wc-2': name(seeds[0]), 'nfc-wc-3': name(seeds[1]), 'nfc-wc-4': name(seeds[2]) });
            const [home, away, lowest] = [...seeds].sort((a, b) => a - b);
            assert.strictEqual(tie(ties, 'nfc-div-1'), `${name(lowest)} @ 49ers`);
            assert.strictEqual(tie(ties, 'nfc-div-2'), `${name(away)} @ ${name(home)}`);
        }
    });

    await check('the better seed hosts the conference final, whichever game it came from', () => {
        assert.strictEqual(tie(play({ ...WC, 'afc-div-1': 'Steelers', 'afc-div-2': 'Chiefs' }).ties, 'afc-conf'), 'Steelers @ Chiefs');
        assert.strictEqual(tie(play({ ...WC, 'afc-div-1': 'Bills', 'afc-div-2': 'Chiefs' }).ties, 'afc-conf'), 'Chiefs @ Bills');
    });

    await check('a picked team moves on at once, and shifts when a later pick changes who is lowest', () => {
        let { ties } = play({ 'afc-wc-4': 'Bengals' });
        assert.strictEqual(tie(ties, 'afc-div-1'), 'Bengals @ Bills');
        ({ ties } = play({ 'afc-wc-4': 'Bengals', 'afc-wc-3': 'Steelers' }));
        assert.strictEqual(tie(ties, 'afc-div-1'), 'Steelers @ Bills');
        assert.strictEqual(tie(ties, 'afc-div-2'), 'Bengals @ -');
    });

    await check('changing a pick clears every later pick of a team no longer there, and only those', () => {
        const changed = play({ ...FULL, 'nfc-wc-4': 'Giants' });
        assert.deepStrictEqual(['nfc-div-2', 'nfc-conf'].map(s => changed.picks[s]), [undefined, undefined]);
        assert.deepStrictEqual(['nfc-div-1', 'afc-conf', 'sb'].map(s => changed.picks[s]), ['49ers', 'Bills', 'Bills']);
        // The Broncos still win their tie, now against somebody else.
        assert.strictEqual(play({ ...FULL, 'afc-wc-4': 'Bengals' }).picks['afc-div-2'], 'Broncos');
    });

    await check('a whole bracket survives being played, and a team in no such tie does not', () => {
        assert.deepStrictEqual(play(FULL).picks, FULL);
        assert.deepStrictEqual(play({ 'afc-wc-2': 'Bills', sb: 'Bills', nonsense: 'Bills' }).picks, {});
    });

    await check('the worker plays a bracket exactly as the site does', () => {
        let seed = 7;
        const random = n => (seed = seed * 16807 % 2147483647) % n;
        const teams = [...SEEDS.afc, ...SEEDS.nfc, undefined];
        for (let i = 0; i < 2000; i++) {
            const picks = Object.fromEntries(site.BRACKET_SLOTS.map(s => [s, i % 2 ? teams[random(15)] : FULL[s]]));
            picks[site.BRACKET_SLOTS[random(13)]] = teams[random(15)];
            assert.deepStrictEqual(worker.playBracket(SEEDS, picks), play(picks));
        }
        assert.deepStrictEqual(worker.NFL_PICKERS, PICKERS);
    });

    section('When the seeds are final');

    const wildCard = games => games.map(g => ({ ...g, state: 'pre' }));
    await check('every team at 17 games: final at once, whether or not ESPN has marked who is in', () => {
        const read = worker.bracketSeeds(standings(), wildCard(TBD));
        assert.deepStrictEqual(read, { seeds: SEEDS, final: true });
        assert.strictEqual(worker.bracketSeeds(standings({ through: 0 }), []).final, true);
    });
    await check('a game still to play, or a team in the seven marked out: a projection', () => {
        assert.strictEqual(worker.bracketSeeds(standings({ played: 16 }), []).final, false);
        assert.strictEqual(worker.bracketSeeds(standings({ clincher: 'e' }), []).final, false);
        assert.deepStrictEqual(worker.bracketSeeds(standings({ played: 16 }), []).seeds, SEEDS);
    });
    await check('ESPN’s full wild card draw settles it too (a cancelled game, as in 2022)', () => {
        assert.strictEqual(worker.bracketSeeds(standings({ played: 16 }), wildCard(DRAW)).final, true);
        assert.strictEqual(worker.bracketSeeds(standings({ played: 16 }), wildCard(DRAW.slice(1))).final, false);
    });
    await check('a wild card draw that disagrees with the seeds is never final', () => {
        const swapped = DRAW.map(g => g.home === 'Broncos' ? { ...g, home: 'Jaguars' } : g);
        assert.strictEqual(worker.bracketSeeds(standings(), wildCard(swapped)).final, false);
    });
    await check('an unreadable reply gives no seeds', () => {
        assert.deepStrictEqual(worker.bracketSeeds({}, []), { seeds: null, final: false });
    });

    section('The lock');

    await check('the first wild card kickoff; 1:00 PM ET on the day while ESPN has no time', () => {
        assert.deepStrictEqual(worker.bracketLock(2026, [{ kickoff: KICKOFF + 9e6, timed: true }, { kickoff: KICKOFF, timed: true }]), { at: KICKOFF, exact: true });
        assert.deepStrictEqual(worker.bracketLock(2026, TBD), { at: Date.parse('2027-01-16T18:00:00Z'), exact: false });
        assert.deepStrictEqual(worker.bracketLock(2026, []), { at: Date.parse('2027-01-16T18:00:00Z'), exact: false });
        assert.strictEqual(worker.bracketLock(2025, []).at, Date.parse('2026-01-10T18:00:00Z'));
    });

    await check('the worker takes a bracket until the kickoff and refuses it from then on', async () => {
        ready();
        assert.strictEqual((await post({ picker: 'Jason', picks: FULL }, KICKOFF - 1000)).status, 200);
        const late = await post({ picker: 'Jason', picks: {} }, KICKOFF);
        assert.deepStrictEqual([late.status, late.body.error], [409, 'Brackets are locked']);
        assert.deepStrictEqual((await get(KICKOFF)).brackets.Jason.picks, FULL);
        assert.strictEqual((await get(KICKOFF)).locked, true);
    });
    await check('a lock that has passed cannot be reopened by ESPN moving the game', async () => {
        ready();
        await get(KICKOFF);
        espn({ weeks: { 1: scoreboard(DRAW.map(g => ({ ...g, kickoff: KICKOFF + 864e5 }))) }, table: standings() });
        assert.strictEqual((await post({ picker: 'Jason', picks: FULL }, KICKOFF + 1000)).status, 409);
    });
    await check('ESPN refusing leaves the stored lock and seeds in force', async () => {
        ready();
        await get();
        espn();
        const state = await get(KICKOFF + 1);
        assert.deepStrictEqual([state.seeds, state.lockAt, state.locked], [SEEDS, KICKOFF, true]);
    });
    await check('a wild card game under way early locks it', () => {
        assert.strictEqual(worker.bracketLocked({ lock: { at: KICKOFF }, games: { wc: [{ state: 'in' }] } }, BEFORE), true);
    });

    section('Saving');

    await check('nothing is taken before the seeds are confirmed', async () => {
        kv.clear();
        espn({ weeks: { 1: scoreboard(TBD) }, table: standings({ played: 16 }) });
        assert.strictEqual((await post({ picker: 'Jason', picks: FULL })).status, 409);
        const state = await get();
        assert.deepStrictEqual([state.seeds, state.projected], [null, SEEDS]);
    });
    await check('a bracket is stored cleaned: impossible picks and bad scores dropped', async () => {
        ready();
        const saved = await post({ picker: 'Jason', picks: { ...FULL, 'afc-wc-3': 'Jaguars', sb: 'Cowboys' }, score: { afc: 27, nfc: '<b>', x: 1 } });
        assert.strictEqual(saved.body.entry.picks.sb, undefined);
        assert.deepStrictEqual(saved.body.entry.score, { afc: 27 });
    });
    await check('each player’s is their own, everybody’s can be read, and a stranger is refused', async () => {
        ready();
        await post({ picker: 'Jason', picks: FULL });
        await post({ picker: 'Sean', picks: WC });
        assert.deepStrictEqual(Object.keys((await get()).brackets), ['Jason', 'Sean']);
        assert.strictEqual((await post({ picker: 'Cowherd', picks: WC })).status, 400);
        assert.strictEqual((await post({ picker: 'Jason', season: 'x', picks: WC })).status, 400);
    });
    await check('nobody sets the seeds, and ESPN correcting them before the lock reaches every bracket', async () => {
        ready();
        const other = { ...SEEDS, afc: ['Broncos', 'Bills', ...SEEDS.afc.slice(2)] };
        await post({ picker: 'Stephen', seeds: other, picks: FULL });
        assert.deepStrictEqual((await get()).seeds, SEEDS);
        const draw = DRAW.map(g => g.home === 'Broncos' ? { ...g, home: 'Bills' } : g);
        espn({ weeks: { 1: scoreboard(draw) }, table: standings({ seeds: other }) });
        assert.deepStrictEqual((await get()).seeds, other);
    });
    await check('reading again with nothing new writes nothing', async () => {
        ready();
        await get();
        const before = writes.length;
        await get(BEFORE + 60000);
        assert.strictEqual(writes.length, before);
    });

    section('Results');

    await check('rounds are read in turn, a finished one never again, the Super Bowl from ESPN week 4', async () => {
        kv.clear();
        const weeks = { 1: scoreboard(GAMES.wc), 2: scoreboard(GAMES.div), 3: scoreboard(GAMES.conf), 4: scoreboard(GAMES.sb, { week: 4 }), 5: scoreboard([], { week: 5 }) };
        espn({ weeks: { 1: scoreboard(DRAW) }, table: standings() });
        await get();
        espn({ weeks, table: standings() });
        const state = await get(KICKOFF + 30 * 864e5);
        assert.deepStrictEqual(site.bracketResults(state.games).final, { winner: 'Bills', loser: 'Lions', high: 30, low: 20 });
        assert.deepStrictEqual(espn({ weeks }), []);
        const asked = espn({ weeks });
        await get(KICKOFF + 31 * 864e5);
        assert.deepStrictEqual(asked, []);
    });

    await check('a live score is not stored, so a game going on writes once, not every minute', async () => {
        ready();
        const live = n => espn({ weeks: { 1: scoreboard(GAMES.wc.map(g => ({ ...g, final: false, state: 'in', homeScore: n }))) }, table: standings() });
        live(3); await get(KICKOFF + 60000);
        const before = writes.length;
        live(10); await get(KICKOFF + 120000);
        assert.strictEqual(writes.length, before);
    });

    await check('the worker’s router answers /bracket', async () => {
        ready();
        const r = await worker.default.fetch(new Request('https://w.test/bracket?season=2026'), ENV, { waitUntil() {} });
        assert.deepStrictEqual((await r.json()).seeds, SEEDS);
    });

    section('Scoring');

    await check('1, 2, 4 and 8 a round for the team picked to win it, whoever it played', () => {
        const results = site.bracketResults(GAMES);
        // wc 5 (not the Seahawks), div Bills, 49ers, Lions, conf Bills, Lions, sb Bills.
        assert.strictEqual(site.bracketPoints(FULL, results), 5 + 6 + 8 + 8);
        // The Lions beat the Bears, not the Vikings this bracket had them playing.
        assert.strictEqual(tie(play(FULL).ties, 'nfc-div-2'), 'Lions @ Vikings'.split(' @ ').sort((a, b) => SEEDS.nfc.indexOf(b) - SEEDS.nfc.indexOf(a)).join(' @ '));
        assert.strictEqual(site.bracketPickState('div', 'Lions', results), 'right');
    });
    await check('wrong in the round it lost, out after it, nothing while still in', () => {
        const results = site.bracketResults({ wc: GAMES.wc });
        assert.deepStrictEqual(['wc', 'div'].map(r => site.bracketPickState(r, 'Seahawks', results)), ['wrong', 'out']);
        assert.deepStrictEqual(['wc', 'div'].map(r => site.bracketPickState(r, 'Lions', results)), ['right', '']);
    });
    await check('a game going on counts for nothing', () => {
        assert.deepStrictEqual(site.bracketResults({ wc: [{ ...GAMES.wc[0], final: false }] }).won.wc, []);
    });
    await check('a viewer’s stream delay holds a result back', async () => {
        const held = { wc: [{ ...GAMES.wc[0], id: 'held' }, GAMES.wc[1]] };
        const page = loadSite({ fetch: async () => new Response(JSON.stringify({ seeds: SEEDS, lockAt: KICKOFF, games: held, brackets: {} })) });
        await page.loadBracket();
        assert.deepStrictEqual(page.bracketResults(page.bracketVisibleGames()).won.wc, ['Steelers']);
    });

    await check('the most still possible matches playing out every ending', () => {
        const others = [FULL, { ...FULL, sb: 'Lions' }, play({ ...FULL, 'afc-wc-4': 'Bengals' }).picks, WC, {},
            play({ ...WC, 'afc-div-1': 'Steelers', 'afc-div-2': 'Chiefs', 'afc-conf': 'Chiefs', sb: 'Chiefs' }).picks];
        for (const games of [{ wc: GAMES.wc }, { wc: GAMES.wc, div: GAMES.div.slice(0, 1) }, { wc: GAMES.wc, div: GAMES.div }, { wc: GAMES.wc.slice(0, 5) }, GAMES]) {
            const results = site.bracketResults(games);
            const [afc, nfc] = ['afc', 'nfc'].map(c => site.bracketConfEndings(SEEDS, c, results));
            const brute = others.map(picks => {
                let best = 0;
                for (const a of afc) for (const n of nfc) for (const champion of results.final ? [results.final.winner] : [a['afc-conf'], n['nfc-conf']]) {
                    const ending = { ...a, ...n, sb: champion }, won = { wc: [], div: [], conf: [], sb: [] };
                    for (const [slot, team] of Object.entries(ending)) won[slot === 'sb' ? 'sb' : slot.split('-')[1]].push(team);
                    best = Math.max(best, site.bracketPoints(picks, { won, lostIn: {} }));
                }
                return best;
            });
            assert.deepStrictEqual(site.bracketBestPossible(SEEDS, others, results), brute);
        }
    });
    await check('nothing played: a full bracket can reach 30', () => {
        assert.deepStrictEqual(site.bracketBestPossible(SEEDS, [FULL], site.bracketResults()), [30]);
    });
    await check('two picked teams that must now meet are not both counted', () => {
        // The upsets here put the Broncos and Jaguars, both picked on, in one game.
        const picks = play({ 'afc-wc-2': 'Broncos', 'afc-wc-3': 'Jaguars', 'afc-wc-4': 'Chiefs', 'afc-div-1': 'Chiefs', 'afc-div-2': 'Jaguars' }).picks;
        const games = { wc: ['Patriots 27 Broncos 24', 'Steelers 10 Jaguars 13', 'Chiefs 27 Bengals 23'].map(t => game('wc', t)) };
        // Jaguars and Chiefs now play each other: 2 so far, and only one of them can add 2.
        assert.deepStrictEqual(site.bracketBestPossible(SEEDS, [picks], site.bracketResults(games)), [4]);
    });

    section('The tie-breaker and the table');

    await check('points off the winner’s score plus the loser’s, whichever conference won', () => {
        const final = { winner: 'Bills', loser: 'Lions', high: 30, low: 20 };
        assert.strictEqual(site.bracketScoreOff({ afc: 27, nfc: 23 }, final), 6);
        assert.strictEqual(site.bracketScoreOff({ afc: 23, nfc: 27 }, final), 6);
        assert.strictEqual(site.bracketScoreOff({ afc: 27 }, final), null);
        assert.strictEqual(site.bracketScoreOff({ afc: 27, nfc: 23 }, null), null);
    });
    await check('level on points: the closer score wins, no score is last, equal shares the place', () => {
        const brackets = { Daniel: { picks: FULL, score: { afc: 27, nfc: 23 } }, Dylan: { picks: FULL, score: { afc: 30, nfc: 21 } },
            Jason: { picks: FULL }, Sean: { picks: FULL, score: { afc: 33, nfc: 17 } } };
        const rows = site.bracketTable(SEEDS, brackets, GAMES, PICKERS);
        assert.deepStrictEqual(rows.map(r => `${r.place} ${r.picker} ${r.points} ${r.off}`),
            ['1 Dylan 27 1', '2 Daniel 27 6', '2 Sean 27 6', '4 Jason 27 null', '5 Stephen 0 null']);
    });
    await check('before the Super Bowl the scores decide nothing', () => {
        const rows = site.bracketTable(SEEDS, { Sean: { picks: FULL, score: { afc: 30, nfc: 20 } }, Daniel: { picks: FULL } }, { wc: GAMES.wc }, PICKERS);
        assert.deepStrictEqual(rows.slice(0, 2).map(r => [r.picker, r.place]), [['Daniel', 1], ['Sean', 1]]);
    });
    await check('the note asks for the champion’s score to be the higher', () => {
        const view = score => ({ ...play(FULL), score, editable: true, results: site.bracketResults() });
        assert.strictEqual(site.bracketScoreNote(view({ afc: 20, nfc: 23 })).text, 'Bills need the higher score');
        assert.ok(!site.bracketScoreNote(view({ afc: 23, nfc: 20 })).warn);
    });

    section('The page');

    const answer = (data, status = 200) => new Response(JSON.stringify(data), { status });
    const server = (extra = {}) => ({ seeds: SEEDS, lockAt: KICKOFF, locked: false, games: {}, brackets: {}, ...extra });

    await check('a pick is kept on the device, saved under its own player, then let go', async () => {
        const sent = [];
        const page = loadSite({ fetch: async (url, options) => {
            if (!options) return answer(server());
            sent.push(JSON.parse(options.body));
            return answer({ ok: true, entry: { ...JSON.parse(options.body), at: BEFORE } });
        } });
        await page.loadBracket();
        page.changeBracket(b => { b.picks['afc-wc-2'] = 'Broncos'; });
        assert.ok(page.bracketPending().Jason);
        await page.saveBrackets();
        assert.deepStrictEqual([sent[0].picker, sent[0].season, sent[0].picks], ['Jason', 2026, { 'afc-wc-2': 'Broncos' }]);
        assert.deepStrictEqual(page.bracketPending(), {});
        await page.loadBracket();       // the worker's store can answer with the old copy for a while
        assert.deepStrictEqual(page.bracketOf('Jason').picks, { 'afc-wc-2': 'Broncos' });
    });
    await check('a save that fails is kept, tried again, and survives the page closing', async () => {
        const storage = memoryStorage();
        const page = loadSite({ storage, fetch: async (url, options) => options ? answer({}, 500) : answer(server()) });
        await page.loadBracket();
        page.changeBracket(b => { b.picks['afc-wc-2'] = 'Broncos'; });
        await page.saveBrackets();
        assert.ok(page.timers.some(t => t.ms === 15000));
        const sent = [];
        const later = loadSite({ storage, fetch: async (url, options) => {
            if (!options) return answer(server());
            sent.push(JSON.parse(options.body));
            return answer({ ok: true, entry: {} });
        } });
        await later.loadBracket();
        await later.saveBrackets();
        assert.deepStrictEqual(sent[0].picks, { 'afc-wc-2': 'Broncos' });
    });
    await check('a pick made while a save is on its way goes out after it', async () => {
        const sent = [];
        let release;
        const page = loadSite({ fetch: async (url, options) => {
            if (!options) return answer(server());
            sent.push(JSON.parse(options.body));
            if (sent.length === 1) await new Promise(r => { release = r; });
            return answer({ ok: true, entry: { picks: sent.at(-1).picks, at: BEFORE } });
        } });
        await page.loadBracket();
        page.changeBracket(b => { b.picks['afc-wc-2'] = 'Broncos'; });
        const first = page.saveBrackets();
        await new Promise(setImmediate);
        page.changeBracket(b => { b.picks['afc-wc-3'] = 'Steelers'; });
        release();
        await first;
        await page.saveBrackets();
        assert.deepStrictEqual(sent.at(-1).picks, { 'afc-wc-2': 'Broncos', 'afc-wc-3': 'Steelers' });
        assert.deepStrictEqual(page.bracketPending(), {});
    });
    await check('a save the worker refuses is dropped and said, never shown as saved', async () => {
        const page = loadSite({ fetch: async (url, options) => options ? answer({ error: 'Brackets are locked' }, 409) : answer(server()) });
        await page.loadBracket();
        page.changeBracket(b => { b.picks['afc-wc-2'] = 'Broncos'; });
        await page.saveBrackets();
        assert.deepStrictEqual([page.bracketPending(), page.bracketOf('Jason').picks], [{}, {}]);
        assert.deepStrictEqual(page.toasts, ['Bracket not saved: brackets are locked']);
    });
    await check('only your own can be changed, only before kickoff, and only with a name chosen', async () => {
        const open = { fetch: async () => answer(server({ brackets: { Sean: { picks: WC, at: 1 } } })) };
        const page = loadSite(open);
        await page.loadBracket();
        assert.strictEqual(page.bracketEditable(), true);
        page.view('Sean');
        page.changeBracket(b => { b.picks = {}; });
        assert.deepStrictEqual([page.bracketEditable(), page.bracketPending(), page.bracketOf('Sean').picks], [false, {}, WC]);
        for (const other of [{ picker: null }, { now: KICKOFF }]) {
            const closed = loadSite({ ...open, ...other });
            await closed.loadBracket();
            assert.strictEqual(closed.bracketEditable(), false);
        }
    });
    await check('Clear Bracket empties only your own, can be undone, and does nothing once locked', async () => {
        const mine = { picks: FULL, score: { afc: 27, nfc: 23 }, at: 1 };
        const open = { fetch: async () => answer(server({ brackets: { Jason: mine, Sean: mine } })) };
        const page = loadSite(open);
        await page.loadBracket();
        page.view('Sean');
        page.clearBracket();
        assert.deepStrictEqual(page.bracketPending(), {});
        page.view('Jason');
        page.clearBracket();
        assert.deepStrictEqual([page.bracketOf('Jason'), page.bracketOf('Sean').picks], [{ picks: {}, score: {} }, FULL]);
        page.view('Sean');
        page.toasts[0]();
        assert.deepStrictEqual(page.bracketOf('Jason'), { picks: FULL, score: { afc: 27, nfc: 23 } });
        const late = loadSite({ ...open, now: KICKOFF });
        await late.loadBracket();
        late.clearBracket();
        assert.deepStrictEqual(late.bracketPending(), {});
    });
    await check('before week 18 ends: the seeds as they stand, moving with a live score, and no picks', async () => {
        // The Bills and Broncos level on wins, the Bills ahead having beaten them; then the Broncos lead a late game.
        const game = (home, homeScore, away, awayScore, more = { final: true }) => ({ id: home + away, home, away, homeScore, awayScore, ...more });
        const games = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [i + 1, [game('Bills', 20, 'Jets', 10), game('Broncos', 20, 'Raiders', 10)]]));
        games[17] = [game('Bills', 24, 'Broncos', 20), game('Chiefs', 0, 'Raiders', 7)];
        games[18] = [game('Bills', 3, 'Jets', 10, { playing: true }), game('Broncos', 7, 'Raiders', 7, { playing: true })];
        const open = { season: { games }, fetch: async () => answer({ seeds: null, projected: SEEDS, lockAt: KICKOFF, games: {}, brackets: {} }) };
        const page = loadSite(open);
        await page.loadBracket();
        assert.strictEqual(page.bracketSeedsNow().afc[0], 'Bills');
        games[18] = [game('Bills', 3, 'Jets', 10, { playing: true }), game('Broncos', 14, 'Raiders', 7, { playing: true })];
        assert.strictEqual(page.bracketSeedsNow().afc[0], 'Bills');      // one loss each: the head to head
        games[17].push(game('Bills', 0, 'Vikings', 3));
        assert.strictEqual(page.bracketSeedsNow().afc[0], 'Broncos');
        page.changeBracket(b => { b.picks['afc-wc-2'] = 'Broncos'; });
        assert.deepStrictEqual([page.bracketEditable(), page.bracketPending()], [false, {}]);
        delete games[4];
        assert.deepStrictEqual(page.bracketSeedsNow(), SEEDS);           // a week missing: ESPN's projection
    });
    await check('settled the moment the worker has final seeds, but not before a delayed stream shows the end', async () => {
        const fetch = async () => answer(server());
        const page = loadSite({ fetch }), delayed = loadSite({ fetch, season: { games: { 18: [{ id: 'held' }] } } });
        await page.loadBracket(); await delayed.loadBracket();
        assert.deepStrictEqual([page.bracketSettled(), page.bracketSeedsNow()], [true, SEEDS]);
        assert.deepStrictEqual([delayed.bracketSettled(), delayed.bracketEditable()], [false, false]);
    });
    await check('a playoff game counts as soon as the live scores have it over', async () => {
        const live = { g1: { completed: true, homeScore: 24, awayScore: 17 } };
        const page = loadSite({ season: { live }, fetch: async () => answer(server({ games: { wc: [{ ...GAMES.wc[0], id: 'g1', final: false, homeScore: 0, awayScore: 0 }] } })) });
        await page.loadBracket();
        assert.deepStrictEqual(page.bracketResults(page.bracketVisibleGames()).won.wc, ['Broncos']);
    });
    await check('localhost talks to this PC, never the worker, and made-up brackets are localhost only', () => {
        assert.strictEqual(loadSite({ localhost: true }).BRACKET_URL, 'http://localhost:8000/bracket');
        assert.strictEqual(loadSite({ search: '?demo=bracket' }).BRACKET_URL, 'https://worker.test/bracket');
    });
    await check('no top-level name is declared in both app.js and bracket.js', () => {
        // Two scripts on one page share their names: a second const stops the whole file.
        const names = file => [...fs.readFileSync(path.join(__dirname, file), 'utf8').matchAll(/^(?:async )?(?:function|const|let|class) (\w+)/gm)].map(m => m[1]);
        const taken = new Set(['app.js', 'parser.js', 'charts.js', 'historical-data.js', 'bracket-seeds.js'].flatMap(names));
        assert.deepStrictEqual(names('bracket.js').filter(n => taken.has(n)), []);
    });

    console.log(failures ? `\n${failures} failed` : '\nAll bracket tests passed');
    process.exit(failures ? 1 : 0);
})();
