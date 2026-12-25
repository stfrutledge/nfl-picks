// Tests for the Lucky & Cruel card: when a decided line pick's cover turned
// for good, read off each game's scoring plays.
//
// Worth guarding: the worker stores a game's plays only once it is final, and
// serves a stored game without asking ESPN again; a pick is turned at the line
// it is graded at (a locked or Cowherd pick at its own number); a dog that
// never trailed the number has no turn; a timeline that does not end on the
// final score never ranks; and pushes are left out.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { fixedClock } = require('./fixed-clock');

// Week 7 of 2026, on its Tuesday.
const TEST_NOW = '2026-10-20T17:00:00Z';

const SOURCE = fs.readFileSync(path.join(__dirname, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8');
const tmp = path.join(os.tmpdir(), `nfl-picks-lucky-${process.pid}.mjs`);
fs.writeFileSync(tmp, SOURCE + '\nexport { trimScoringPlays, handleScoring, scoringKind };\n');

function loadSite() {
    const elements = {};
    const el = () => {
        const classes = new Set();
        return {
            style: {}, dataset: {}, innerHTML: '',
            classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
            setAttribute() {}, addEventListener() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => []
        };
    };
    elements['lucky-card'] = el();
    const store = new Map();
    const env = {
        localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k), key: i => [...store.keys()][i] ?? null, get length() { return store.size; } },
        document: {
            addEventListener() {}, getElementById: id => elements[id] || null, querySelector: () => null, querySelectorAll: () => [],
            createElement: el, head: { appendChild() {} },
            body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: {}, fetch: async () => ({ ok: false, json: async () => ({}) }),
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 }, alert() {}, confirm: () => false,
        addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    // The live site's address: the section is on there, not only on localhost.
    env.location = { search: '', hostname: 'stfrutledge.github.io' };
    const snapshot = `const HISTORICAL_DATA_SEASON = 0; const HISTORICAL_GAMES = {}; const HISTORICAL_RESULTS = {}; const HISTORICAL_PICKS = {};`;
    const fn = new Function('window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia', 'Date', 'location',
        fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8') + '\n' + snapshot + '\n'
        + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8')
        + `;return ({ coverTurn, coverMargin, gameSecondsElapsed, turnClockText, turnedLate, luckyPicks, luckScores, luckyGameHtml, luckyDetailHtml, toggleLuckyList, renderLuckyCard,
            LUCKY_COVERS_ENABLED, NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK,
            __setTimelines: t => { scoringTimelines = new Map(Object.entries(t)); },
            __setPicks: p => { allPicks = p; },
            __setSubcategory: c => { currentSubcategory = c; } });`);
    const api = fn(env.window, env.document, env.localStorage, env.navigator, env.fetch, env.console,
        env.performance, env.alert, env.confirm, env.addEventListener, env.matchMedia, fixedClock(TEST_NOW), env.location);
    api.__elements = elements;
    return api;
}

const final = (away, home) => ({ completed: true, status: 'STATUS_FINAL', awayScore: away, homeScore: home });
const resultOf = g => ({ winner: g.homeScore > g.awayScore ? 'home' : g.awayScore > g.homeScore ? 'away' : 'tie', awayScore: g.awayScore, homeScore: g.homeScore });
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const play = (q, left, away, home, kind = 'touchdown') => ({ q, left, kind, away, home });

// Bears +10.5 at Packers: down 31-17 with 3:00 left, a touchdown with 1:40 left makes it 31-24.
const BACKDOOR = {
    away: 24, home: 31,
    plays: [play(1, 600, 0, 7), play(2, 300, 0, 14), play(3, 400, 10, 14, 'field goal'), play(3, 100, 17, 14),
        play(4, 500, 17, 24), play(4, 180, 17, 31), play(4, 100, 24, 31)]
};

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { await fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').slice(0, 8).join(' | ')}`); }
}

(async () => {
    const { trimScoringPlays, handleScoring, scoringKind } = await import(pathToFileURL(tmp).href);

    console.log('\nWorker: /scoring');

    const summary = (completed, plays, away = 24, home = 31) => ({
        header: { competitions: [{ status: { type: { completed } }, competitors: [
            { homeAway: 'home', score: String(home) }, { homeAway: 'away', score: String(away) }] }] },
        scoringPlays: plays,
        boxscore: { huge: 'x'.repeat(500) }
    });
    const espnPlay = (q, value, a, h, text) => ({ period: { number: q }, clock: { value, displayValue: 'x' }, type: { text }, awayScore: a, homeScore: h });

    await check('a final game: the final score and each scoring play, oldest first; nothing else', () => {
        const out = trimScoringPlays(summary(true, [espnPlay(1, 643, 0, 3, 'Field Goal Good'), espnPlay(4, 99.6, 24, 31, 'Passing Touchdown')]));
        assert.deepStrictEqual(out, { away: 24, home: 31, plays: [
            { q: 1, left: 643, kind: 'field goal', away: 0, home: 3 },
            { q: 4, left: 100, kind: 'touchdown', away: 24, home: 31 }] });
    });

    await check('a game not final is not trimmed (and so never stored)', () => {
        assert.strictEqual(trimScoringPlays(summary(false, [])), null);
        assert.strictEqual(trimScoringPlays({}), null);
    });

    await check('scoring kinds read off ESPN’s play types', () => {
        assert.strictEqual(scoringKind('Interception Return Touchdown'), 'touchdown');
        assert.strictEqual(scoringKind('Field Goal Good'), 'field goal');
        assert.strictEqual(scoringKind('Safety'), 'safety');
        assert.strictEqual(scoringKind('Two-Point Conversion'), 'two-point conversion');
        assert.strictEqual(scoringKind('Something New'), 'score');
    });

    const kv = () => {
        const m = new Map();
        return { map: m, get: async k => (m.has(k) ? m.get(k) : null), put: async (k, v) => { m.set(k, v); } };
    };
    const req = (q) => [new Request(`https://w.example/scoring?${q}`), new URL(`https://w.example/scoring?${q}`)];

    await check('a final game is fetched once, stored, and then served from KV', async () => {
        const env = { NOTIFY_STATE: kv() };
        let fetched = 0;
        globalThis.fetch = async (u) => {
            fetched++;
            const id = new URL(u).searchParams.get('event');
            return new Response(JSON.stringify(id === '401' + '0000001'
                ? summary(true, [espnPlay(4, 100, 24, 31, 'Passing Touchdown')])
                : summary(false, [])));
        };
        const first = await (await handleScoring(...req('events=4010000001,4010000002'), env)).json();
        assert.deepStrictEqual(first.games['4010000001'].plays.length, 1);
        assert.strictEqual(first.games['4010000002'], null, 'not final: null');
        assert.ok(env.NOTIFY_STATE.map.has('scoring:4010000001'));
        assert.ok(!env.NOTIFY_STATE.map.has('scoring:4010000002'), 'not final: not stored');
        assert.strictEqual(fetched, 2);
        const again = await handleScoring(...req('events=4010000001'), env);
        assert.strictEqual(fetched, 2, 'a stored game is not fetched again');
        assert.match(again.headers.get('Cache-Control'), /max-age=86400/, 'all stored: cached a day');
    });

    await check('bad or too many ids are refused', async () => {
        const env = { NOTIFY_STATE: kv() };
        assert.strictEqual((await handleScoring(...req('events=abc'), env)).status, 400);
        assert.strictEqual((await handleScoring(...req(''), env)).status, 400);
        const many = Array.from({ length: 17 }, (_, i) => 4010000000 + i).join(',');
        assert.strictEqual((await handleScoring(...req(`events=${many}`), env)).status, 400);
    });

    console.log('\nSite: when a cover turned');
    const site = loadSite();

    await check('the section is on on the live site, and hidden on Straight Up', () => {
        const card = site.__elements['lucky-card'];
        assert.strictEqual(site.LUCKY_COVERS_ENABLED, true);
        site.__setSubcategory('blazin');
        site.renderLuckyCard();
        assert.ok(!card.classList.contains('hidden'));
        assert.match(card.innerHTML, /Lucky &amp; Cruel/);
        site.__setSubcategory('winner');
        site.renderLuckyCard();
        assert.ok(card.classList.contains('hidden'));
        site.__setSubcategory('blazin');
    });

    const dog = { spread: 10.5, favorite: 'home' };

    await check('a backdoor cover turns on the touchdown with 1:40 left', () => {
        const turn = site.coverTurn('away', dog, BACKDOOR, true);
        assert.deepStrictEqual(turn.play, BACKDOOR.plays[6]);
        assert.strictEqual(turn.before, -3.5, 'losing by 3.5 against the number just before');
        assert.strictEqual(turn.finalMargin, 3.5);
        assert.strictEqual(turn.elapsed, 3 * 900 + 800);
    });

    await check('the same score is the cruel turn for the favourite', () => {
        const turn = site.coverTurn('home', dog, BACKDOOR, false);
        assert.deepStrictEqual(turn.play, BACKDOOR.plays[6]);
        assert.strictEqual(turn.before, 3.5);
        assert.strictEqual(turn.finalMargin, -3.5);
    });

    await check('a dog that never trailed the number has no turn', () => {
        const comfy = { away: 20, home: 17, plays: [play(1, 600, 7, 0), play(2, 0, 7, 3, 'field goal'), play(4, 300, 20, 17)] };
        assert.strictEqual(site.coverTurn('away', { spread: 3, favorite: 'home' }, comfy, true), null);
    });

    await check('a favourite always turns: kickoff is 0-0 short of the number', () => {
        const romp = { away: 0, home: 21, plays: [play(1, 800, 0, 7), play(2, 100, 0, 14), play(3, 50, 0, 21)] };
        const turn = site.coverTurn('home', { spread: 7, favorite: 'home' }, romp, true);
        assert.deepStrictEqual(turn.play, romp.plays[1], 'level at 7-0, ahead of the number from 14-0');
        assert.strictEqual(turn.before, 0);
    });

    await check('a timeline that does not end on the final score never ranks', () => {
        assert.strictEqual(site.coverTurn('away', dog, { ...BACKDOOR, away: 27 }, true), null);
    });

    await check('a result the plays disagree with is no turn either', () => {
        assert.strictEqual(site.coverTurn('away', dog, BACKDOOR, false), null, 'the Bears covered; a loss has no turn');
    });

    await check('overtime counts after the fourth', () => {
        assert.strictEqual(site.gameSecondsElapsed(5, 300), 3600 + 300);
        assert.strictEqual(site.turnClockText(play(5, 300, 0, 0)), '5:00 left in OT');
        assert.strictEqual(site.turnClockText(play(4, 100, 0, 0)), '1:40 left');
        assert.strictEqual(site.turnClockText(play(4, 5, 0, 0)), '0:05 left');
    });

    await check('late is the last two minutes of the 4th, or overtime', () => {
        const late = (q, left) => site.turnedLate({ play: play(q, left, 0, 0) });
        assert.deepStrictEqual([late(4, 120), late(4, 0), late(5, 599)], [true, true, true]);
        assert.deepStrictEqual([late(4, 121), late(2, 0), late(3, 30)], [false, false, false]);
    });

    await check('the turn names who scored it, a try returned the other way included', () => {
        assert.strictEqual(site.coverTurn('away', dog, BACKDOOR, true).scorer, 'away');
        const returned = { away: 6, home: 2, plays: [play(4, 60, 6, 2)] };
        assert.strictEqual(site.coverTurn('away', { spread: 3, favorite: 'away' }, returned, true).scorer, 'away');
    });

    console.log('\nSite: the season’s picks');

    const games = [
        { id: 1, espnId: '9001', away: 'Bears', home: 'Packers', spread: 10.5, favorite: 'home', ...final(24, 31) },
        { id: 2, espnId: '9002', away: 'Lions', home: 'Vikings', spread: 3, favorite: 'away', ...final(20, 17) },
        { id: 3, espnId: '9003', away: 'Rams', home: 'Seahawks', spread: 6.5, favorite: 'home', ...final(10, 17) }
    ];
    site.NFL_GAMES_BY_WEEK[1] = games;
    site.NFL_RESULTS_BY_WEEK[1] = Object.fromEntries(games.map(g => [g.id, resultOf(g)]));
    site.__setTimelines({
        9001: BACKDOOR,
        // Lions -3 win 20-17: a push at the gun's field goal is a push, left out.
        9002: { away: 20, home: 17, plays: [play(1, 600, 7, 0), play(4, 200, 17, 17, 'field goal'), play(4, 0, 20, 17, 'field goal')] },
        // Rams +6.5 lose by 7 on a touchdown with 0:30 left in the 3rd: 10-10 to 10-17.
        9003: { away: 10, home: 17, plays: [play(1, 600, 7, 0), play(2, 0, 10, 10, 'field goal'), play(3, 30, 10, 17)] }
    });
    site.__setPicks({ 1: {
        Stephen: { bears_packers: { line: 'away', blazin: true }, lions_vikings: { line: 'away' }, rams_seahawks: { line: 'away', blazin: true } },
        Dylan: { bears_packers: { line: 'home', blazin: true } },
        // Locked at Bears +3.5: they lost by 7, so a loss, not a cover, turned when it went 17-24.
        Jason: { bears_packers: { line: 'away', blazin: true, frozenAt: 'x', frozenSpread: 3.5, frozenFavorite: 'home' } }
    } });

    await check('each pick is turned at its own line; pushes are left out', () => {
        const { lucky, cruel } = site.luckyPicks('line');
        assert.deepStrictEqual(lucky.map(e => `${e.row.picker} ${e.row.game.away}`), ['Stephen Bears']);
        assert.deepStrictEqual(cruel.map(e => `${e.row.picker} ${e.row.game.away}`), ['Dylan Bears', 'Jason Bears', 'Stephen Rams'],
            'latest first: 1:40 left in the 4th, then 8:20 in the 4th, then 0:30 in the 3rd');
        const jason = cruel.find(e => e.row.picker === 'Jason');
        assert.deepStrictEqual(jason.play, BACKDOOR.plays[4], 'locked at +3.5: no longer covering from 17-24');
    });

    await check('Blazin’ 5 only counts starred picks', () => {
        const { lucky, cruel } = site.luckyPicks('blazin');
        assert.ok(lucky.every(e => e.row.pick.blazin) && cruel.every(e => e.row.pick.blazin));
        assert.ok(!lucky.concat(cruel).some(e => e.row.game.away === 'Lions'));
    });

    await check('the score is late wins minus late losses, best first; an earlier turn counts for neither', () => {
        const scores = site.luckScores('line').map(s => [s.picker, s.score, s.lucky.length, s.cruel.length]);
        assert.deepStrictEqual(scores, [['Stephen', 1, 1, 0], ['Jason', 0, 0, 0], ['Dylan', -1, 0, 1]],
            'Jason turned with 8:20 left and Stephen’s Rams in the 3rd');
    });

    await check('a game reads the pick, the clock, the score that turned it and the final', () => {
        const { lucky } = site.luckyPicks('line');
        assert.strictEqual(text(site.luckyGameHtml(lucky[0], 'lucky')),
            'Bears +10.5 1:40 left Week 1 · Bears touchdown Bears 24, Packers 31');
    });

    await check('a long list shows three until asked for all of it; an empty one says so', () => {
        const [stephen] = site.luckScores('line');
        const long = { ...stephen, lucky: Array(5).fill(stephen.lucky[0]) };
        const games = () => site.luckyDetailHtml(long).split('class="lucky-game"').length - 1;
        assert.strictEqual(games(), 3);
        assert.match(text(site.luckyDetailHtml(long)), /Show all 5 Stephen's cruel losses None yet/);
        site.toggleLuckyList('lucky');
        assert.strictEqual(games(), 5);
        assert.match(text(site.luckyDetailHtml(long)), /Show fewer/);
    });

    fs.unlinkSync(tmp);
    console.log(failures ? `\n${failures} OF ${total} CHECKS FAILED` : `\nALL ${total} CHECKS PASSED`);
    process.exit(failures ? 1 : 0);
})();
