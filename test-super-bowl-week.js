// Finding the Super Bowl whichever ESPN playoff week it is on.
//
// Through the 2025 season ESPN's playoff week 4 was the Pro Bowl and 5 the
// Super Bowl. 2026 has no Pro Bowl week: the Super Bowl is on 4 and 5 answers
// with no games, so the site asking for 5 would have shown nothing to pick.
// The replies here are ESPN's own, as of 2 January 2027, cut to what is read.
//
// Run with: node test-super-bowl-week.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { fixedClock } = require('./fixed-clock');

const NOW = '2027-02-05T16:00:00Z';     // the Friday before Super Bowl week

const ROUNDS = ['Wild Card', 'Divisional Round', 'Conference Championships'];
const calendar = labels => [{ calendar: [
    { label: 'Regular Season', value: '2', entries: [{ label: 'Week 4', value: '4' }] },
    { label: 'Postseason', value: '3', entries: labels.map((label, i) => ({ label, value: String(i + 1) })) }] }];
const NO_PRO_BOWL = calendar([...ROUNDS, 'Super Bowl']);
const WITH_PRO_BOWL = calendar([...ROUNDS, 'Pro Bowl', 'Super Bowl']);

function event(id, date, headline, away, home) {
    return { id, date, name: `${away} at ${home}`, status: { type: { name: 'STATUS_SCHEDULED', state: 'pre', completed: false } },
        competitions: [{ notes: [{ type: 'event', headline }], competitors: [
            { homeAway: 'home', score: '0', team: { displayName: home } },
            { homeAway: 'away', score: '0', team: { displayName: away } }] }] };
}
const reply = (leagues, week, ...events) => ({ leagues, season: { type: 3, year: 2026 }, week: { number: week }, events });

// ESPN's two numberings, by playoff week.
const LXI = event('401873270', '2027-02-14T23:30Z', 'Super Bowl LXI', 'TBD', 'TBD');
const SEASON_2026 = { 4: reply(NO_PRO_BOWL, 4, LXI), 5: { leagues: NO_PRO_BOWL, events: [] } };
const SEASON_2025 = {
    4: reply(WITH_PRO_BOWL, 4, event('401831718', '2026-02-04T01:00Z', 'Pro Bowl Games', 'NFC ', 'AFC ')),
    5: reply(WITH_PRO_BOWL, 5, event('401772988', '2026-02-08T23:30Z', 'Super Bowl LX', 'Seattle Seahawks', 'New England Patriots'))
};
const withoutCalendar = season => Object.fromEntries(Object.entries(season).map(([w, r]) => [w, { ...r, leagues: [] }]));

function loadSite(season) {
    const asked = [], store = new Map();
    const el = () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {} });
    const env = {
        localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k), key: i => [...store.keys()][i] ?? null, get length() { return store.size; } },
        document: { addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
            createElement: el, head: { appendChild() {} }, body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: el() },
        navigator: {}, console: { log() {}, warn() {}, error() {}, info() {} }, performance: { now: () => 0 },
        alert() {}, confirm: () => false, addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
        fetch: async url => {
            const q = new URL(url).searchParams;
            asked.push(`${q.get('seasontype')}/${q.get('week')}/${q.get('dates')}`);
            return { ok: true, status: 200, json: async () => season[q.get('week')] };
        }
    };
    env.window = env;
    const src = fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8')
        + '\nconst HISTORICAL_DATA_SEASON=2026,HISTORICAL_GAMES={},HISTORICAL_RESULTS={},HISTORICAL_PICKS={};\n'
        + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8')
        + ';return { fetchNFLSchedule, superBowlEspnWeek };';
    const names = ['window', 'document', 'localStorage', 'navigator', 'fetch', 'console', 'performance', 'alert',
        'confirm', 'addEventListener', 'matchMedia'];
    const api = new Function(...names, 'Date', src)(...names.map(n => env[n]), fixedClock(NOW));
    return { api, asked };
}

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { await fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

(async () => {
    const tmp = path.join(os.tmpdir(), `nfl-picks-superbowl-${process.pid}.mjs`);
    fs.writeFileSync(tmp, fs.readFileSync(path.join(__dirname, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8')
        + '\nexport { superBowlEspnWeek, fetchScoreboard, nextWeekBoard, isPickedBoard, siteWeekFor };\n');
    const worker = await import(pathToFileURL(tmp).href);
    fs.unlinkSync(tmp);

    console.log('\nThe site');
    await check('no Pro Bowl (2026): week 22 is the Super Bowl on ESPN week 4, its teams still TBD', async () => {
        const { api, asked } = loadSite(SEASON_2026);
        const games = await api.fetchNFLSchedule(22, true);
        assert.deepStrictEqual(games.map(g => g.espnId), ['401873270']);
        assert.deepStrictEqual(asked, ['3/4/2026'], 'found at the first ask');
    });
    await check('a Pro Bowl on 4 (2025 and before): week 22 is the Super Bowl on 5', async () => {
        const { api, asked } = loadSite(SEASON_2025);
        const games = await api.fetchNFLSchedule(22, true);
        assert.deepStrictEqual(games.map(g => [g.espnId, g.away, g.home]), [['401772988', 'Seahawks', 'Patriots']]);
        assert.deepStrictEqual(asked, ['3/4/2026', '3/5/2026']);
    });
    await check('without ESPN’s calendar, both are still found, off the headline', async () => {
        for (const [season, id] of [[SEASON_2026, '401873270'], [SEASON_2025, '401772988']]) {
            const games = await loadSite(withoutCalendar(season)).api.fetchNFLSchedule(22, true);
            assert.deepStrictEqual(games.map(g => g.espnId), [id]);
        }
    });

    console.log('\nThe worker');
    const serve = season => { globalThis.fetch = async url => new Response(JSON.stringify(season[new URL(url).searchParams.get('week')])); };
    await check('no Pro Bowl: week 4 is picked, as week 22, and follows the conference round', async () => {
        serve(SEASON_2026);
        const board = await worker.fetchScoreboard({ season: 2026, week: 4, seasonType: 3 });
        assert.strictEqual(worker.isPickedBoard(board), true);
        assert.strictEqual(worker.siteWeekFor(board), 22);
        const next = await worker.nextWeekBoard({ season: 2026, seasonType: 3, week: 3, superBowlWeek: board.superBowlWeek });
        assert.strictEqual(next.games.length, 1);
        assert.strictEqual(await worker.nextWeekBoard(board), null, 'nothing after it');
    });
    await check('a Pro Bowl: week 4 is not picked, and 5 follows both it and the conference round', async () => {
        serve(SEASON_2025);
        const proBowl = await worker.fetchScoreboard({ season: 2025, week: 4, seasonType: 3 });
        assert.strictEqual(worker.isPickedBoard(proBowl), false);
        for (const week of [3, 4]) {
            const next = await worker.nextWeekBoard({ ...proBowl, week });
            assert.strictEqual(next.games[0].key, 'seahawks_patriots');
            assert.strictEqual(worker.isPickedBoard(next), true);
            assert.strictEqual(worker.siteWeekFor(next), 22);
        }
    });

    await check('the site and the worker read every reply the same', async () => {
        const { api } = loadSite(SEASON_2026);
        const replies = [SEASON_2026, SEASON_2025, withoutCalendar(SEASON_2026), withoutCalendar(SEASON_2025)].flatMap(Object.values);
        const read = [...replies, {}, null, { leagues: [{ calendar: ['2026-09-10T07:00Z'] }] }].map(r => [api.superBowlEspnWeek(r), worker.superBowlEspnWeek(r)]);
        assert.ok(read.every(([a, b]) => a === b), JSON.stringify(read));
        assert.deepStrictEqual(read.map(r => r[0]), [4, 4, 5, 5, 4, 5, 5, 5, 5, 5, 5]);
    });

    console.log(`\n${total - failures}/${total} passed`);
    process.exit(failures ? 1 : 0);
})();
