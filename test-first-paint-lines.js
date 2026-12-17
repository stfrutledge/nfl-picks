// The line a card shows before the sheet's lines are read.
//
// The page paints before the sheet read (2-5s through the Apps Script), and a
// game's line used to come from this device's saved copy - the line as it was
// on the last visit. Week 15 of 2026: a page opened on 49ers -12.5 and turned
// into -10.5 a few seconds later. Now a game still to kick off shows ESPN's
// current DraftKings line (the same reading the worker writes the sheet from)
// until the sheet's lines land, and the sheet still has the last word.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { fixedClock } = require('./fixed-clock');

const NOW = '2026-12-17T16:00:00Z';                 // Thursday, week 16
const FUTURE = '2026-12-21T01:20:00Z';              // Sunday night, still to come
const PAST = '2026-12-17T01:15:00Z';                // already kicked off

function makeEnv(fetchImpl) {
    const store = new Map();
    const env = {
        localStorage: {
            getItem: k => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k),
            key: i => Array.from(store.keys())[i] || null,
            get length() { return store.size; }
        },
        document: {
            addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {} }),
            head: { appendChild() {} }, body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: {}, console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 }, alert() {}, confirm: () => false, addEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    const src = fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8')
        + '\nconst HISTORICAL_DATA_SEASON=2026,HISTORICAL_GAMES={},HISTORICAL_RESULTS={},HISTORICAL_PICKS={};\n'
        + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8')
        + `;return { espnLine, loadWeekSchedule, loadSpreadsFromGoogleSheets, applySavedSpreads,
            saveSpread, NFL_GAMES_BY_WEEK, CURRENT_NFL_WEEK };`;
    const api = new Function('window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia', 'Date', src)(
        env.window, env.document, env.localStorage, env.navigator, (...a) => fetchImpl(...a), env.console,
        env.performance, env.alert, env.confirm, env.addEventListener, env.matchMedia, fixedClock(NOW));
    return { api, store };
}

function competition(away, home, date, awayLine, total) {
    return {
        id: `${away}-${home}`, name: `${away} at ${home}`, date,
        status: { type: { name: 'STATUS_SCHEDULED', completed: false } },
        competitions: [{
            competitors: [
                { homeAway: 'away', team: { displayName: away }, score: '0' },
                { homeAway: 'home', team: { displayName: home }, score: '0' }
            ],
            odds: awayLine == null ? [] : [{
                pointSpread: { away: { close: { line: awayLine } }, home: { close: { line: '' } } },
                total: { over: { close: { line: total } } }
            }]
        }]
    };
}

const BOARD = {
    events: [
        competition('Arizona Cardinals', 'San Francisco 49ers', FUTURE, '+10.5', 'o44.5'),
        competition('Los Angeles Rams', 'Seattle Seahawks', PAST, '+3', 'o41.5')
    ]
};

const json = body => ({ ok: true, status: 200, json: async () => body });

function network({ sheet }) {
    return async url => {
        if (url.includes('/espn')) return json(BOARD);
        if (url.includes('action=spreads')) {
            if (sheet === 'down') throw new TypeError('Failed to fetch');
            return json({ spreads: sheet, count: Object.keys(sheet).length, lastUpdated: NOW });
        }
        throw new Error('fetch not stubbed: ' + url);
    };
}

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const line = g => `${g.favorite} ${g.spread} / ${g.overUnder}`;

(async () => {
    await check('espnLine reads the away line into the sheet\'s shape', async () => {
        const { api } = makeEnv(network({ sheet: {} }));
        const comp = c => c.competitions[0];
        assert.deepStrictEqual(api.espnLine(comp(BOARD.events[0])), { spread: 10.5, favorite: 'home', overUnder: 44.5 });
        assert.deepStrictEqual(api.espnLine(comp(competition('A', 'B', FUTURE, '-3', 'o40'))),
            { spread: 3, favorite: 'away', overUnder: 40 });
        assert.deepStrictEqual(api.espnLine(comp(competition('A', 'B', FUTURE, 'PK', ''))),
            { spread: 0, favorite: 'home', overUnder: null }, 'a pick\'em is 0, never missing');
        assert.strictEqual(api.espnLine(comp(competition('A', 'B', FUTURE, null))), null);
    });

    await check('first paint: ESPN\'s line, not this device\'s copy from its last visit', async () => {
        const { api } = makeEnv(network({ sheet: {} }));
        const week = api.CURRENT_NFL_WEEK;
        api.saveSpread(week, 'Cardinals', '49ers', 12.5, 'home', 46.5);
        const games = await api.loadWeekSchedule(week, true, true);   // the startup call
        const niners = games.find(g => g.home === '49ers');
        assert.strictEqual(line(niners), 'home 10.5 / 44.5');
    });

    await check('a kicked-off game keeps the saved line it was played at', async () => {
        const { api } = makeEnv(network({ sheet: {} }));
        const week = api.CURRENT_NFL_WEEK;
        api.saveSpread(week, 'Rams', 'Seahawks', 3.5, 'home', 42);
        const games = await api.loadWeekSchedule(week, true, true);
        assert.strictEqual(line(games.find(g => g.home === 'Seahawks')), 'home 3.5 / 42');
    });

    await check('the sheet still has the last word once read', async () => {
        const { api } = makeEnv(network({ sheet: { cardinals_49ers: { spread: 10, favorite: 'home', overUnder: 45 } } }));
        const week = api.CURRENT_NFL_WEEK;
        api.saveSpread(week, 'Cardinals', '49ers', 12.5, 'home', 46.5);
        await api.loadWeekSchedule(week, true, true);
        await api.loadSpreadsFromGoogleSheets(week);
        api.applySavedSpreads();
        assert.strictEqual(line(api.NFL_GAMES_BY_WEEK[week].find(g => g.home === '49ers')), 'home 10 / 45');
        // and a reload of the schedule after the read keeps the sheet's spread
        // (the total comes back with the next applySavedSpreads, as before)
        const again = (await api.loadWeekSchedule(week, true, true)).find(g => g.home === '49ers');
        assert.strictEqual(`${again.favorite} ${again.spread}`, 'home 10');
    });

    await check('a failed sheet read does not put the old copy back over ESPN\'s', async () => {
        const { api } = makeEnv(network({ sheet: 'down' }));
        const week = api.CURRENT_NFL_WEEK;
        api.saveSpread(week, 'Cardinals', '49ers', 12.5, 'home', 46.5);
        await api.loadWeekSchedule(week, true, true);
        await api.loadSpreadsFromGoogleSheets(week);
        api.applySavedSpreads();
        assert.strictEqual(line(api.NFL_GAMES_BY_WEEK[week].find(g => g.home === '49ers')), 'home 10.5 / 44.5');
    });

    if (failures > 0) {
        console.log(`\n${failures} of ${total} CHECKS FAILED\n`);
        process.exit(1);
    }
    console.log(`\nALL ${total} CHECKS PASSED\n`);
})();
