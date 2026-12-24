// Tests for the faults the December 2026 code review found on the site:
// picks lost by Clear My Picks and by a failed Cowherd save, over/under picks
// after kickoff, a locked pick's own numbers on the card and in the export,
// the pull-to-refresh under an open popup, straight-up ties, exactly 50%, and
// what the season export keeps. (The playoff reminders' own checks are in
// test-worker-automations.js.)
//
// The saving checks run the site against the real Apps Script over a fake
// sheet, so what one phone writes is what the next one reads.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { fixedClock } = require('./fixed-clock');

const read = f => fs.readFileSync(path.join(__dirname, f), 'utf8');
const APP = read('app.js');
const PARSER = read('parser.js');
const SHEET = read('google-apps-script-simple.js');
const NOW = '2026-10-11T18:00:00Z';   // the Sunday of week 5, 1pm games under way
const WEEK = 5;
const WILD_CARD = 19;
const STARTED = '2026-10-11T17:00:00Z';
const LATER = '2026-10-11T20:25:00Z';

/** The Apps Script over tabs held in memory. */
function makeSheet() {
    const tabs = {};
    let clock = Date.parse(NOW);
    // Each write a second after the last, as the reader orders rows by time.
    class SheetDate extends Date {
        constructor(...args) { if (args.length) super(...args); else super(clock += 1000); }
    }
    const tab = name => {
        const rows = tabs[name];
        return {
            appendRow: r => rows.push(r),
            getDataRange: () => ({ getValues: () => rows.map(r => [...r]) }),
            getRange: (r, c, h = 1, w = 1) => ({
                setFontWeight() {}, setValue(v) { rows[r - 1][c - 1] = v; },
                setValues(v) { v.forEach((line, i) => line.forEach((x, j) => { rows[r - 1 + i][c - 1 + j] = x; })); },
                getValues: () => Array.from({ length: h }, (_, i) =>
                    Array.from({ length: w }, (_, j) => rows[r - 1 + i]?.[c - 1 + j] ?? ''))
            })
        };
    };
    const book = {
        getSheetByName: name => (tabs[name] ? tab(name) : null),
        insertSheet: name => { tabs[name] = []; return tab(name); }
    };
    const api = new Function('SpreadsheetApp', 'ContentService', 'Logger', 'Date',
        SHEET + ';return { doPost, getAllPicks };')(
        { getActiveSpreadsheet: () => book },
        { createTextOutput: text => ({ setMimeType: () => text }), MimeType: { JSON: 'json' } },
        { log() {} }, SheetDate);
    return {
        post: body => api.doPost({ postData: { contents: body } }),
        all: () => JSON.parse(JSON.stringify(api.getAllPicks(2026)))
    };
}

/** One phone. `store` is its saved data, kept across a reload. */
function phone({ sheet = makeSheet(), store = new Map() } = {}) {
    const net = { failing: false };
    const toasts = [];
    const nodes = {};
    const listeners = {};
    const page = { popup: false };
    const el = () => {
        const classes = new Set();
        return {
            innerHTML: '', textContent: '', className: '', style: { setProperty() {}, removeProperty() {} }, dataset: {},
            classList: { add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)),
                toggle() {}, contains: c => classes.has(c) },
            appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {}, addEventListener() {},
            closest: () => null, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => null
        };
    };
    const env = {
        localStorage: {
            getItem: k => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k),
            key: i => [...store.keys()][i] || null,
            get length() { return store.size; }
        },
        document: {
            addEventListener: (type, fn) => { listeners[type] = fn; },
            getElementById: id => (nodes[id] ||= el()),
            querySelector: sel => (sel === '.modal-overlay.show' && page.popup ? el() : null),
            querySelectorAll: () => [],
            createElement: el,
            head: { appendChild() {} },
            body: el(), documentElement: el()
        },
        navigator: { clipboard: null },
        fetch: async (url, opts = {}) => {
            if (net.failing) throw new TypeError('Failed to fetch');
            if (opts.method === 'POST') {
                const text = sheet.post(opts.body);
                return { ok: true, text: async () => text, json: async () => JSON.parse(text) };
            }
            if (String(url).includes('action=allpicks')) return { ok: true, json: async () => sheet.all() };
            return { ok: true, json: async () => ({}), text: async () => '{}' };
        },
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 }, alert() {}, confirm: () => true, addEventListener() {},
        matchMedia: () => ({ matches: false, addEventListener() {} }),
        scrollY: 0, ontouchstart: null
    };
    env.window = env;
    const api = new Function(
        'window', 'document', 'localStorage', 'navigator', 'fetch', 'console', 'performance',
        'alert', 'confirm', 'addEventListener', 'matchMedia', 'setTimeout', 'clearTimeout',
        'setInterval', 'clearInterval', 'Date',
        PARSER + `
        const HISTORICAL_DATA_SEASON = 2026, HISTORICAL_GAMES = {}, HISTORICAL_RESULTS = {}, HISTORICAL_PICKS = {};
        ` + APP + `;
        showToast = m => __toasts.push(m);
        showConfirmModal = (title, message, onConfirm) => onConfirm();
        showUndoToast = (message, undo) => { __undo = undo; };
        var __toasts = [], __undo;
        return {
            NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK, clearCurrentPickerPicks, savePicksToStorage,
            flushPendingSync, loadAllPicksFromBackup, loadPicksFromStorage, saveCowherdPicks,
            handleOUSelect, exportAllPicksText, renderGames, calculateStatsForWeeks,
            standingsFromComputed, historyStandingsStats, historyStandingsRowsHtml, renderInsights,
            renderGroupStats, setupPullToRefresh, exportHistoricalData: window.exportHistoricalData,
            toasts: __toasts, undo: () => __undo(),
            picks: (week, picker) => allPicks[week]?.[picker] || {},
            cleared: (week, picker) => Boolean(clearedPicks[week]?.[picker]),
            set: s => {
                if ('week' in s) currentWeek = s.week;
                if ('picker' in s) currentPicker = s.picker;
                if ('allPicks' in s) allPicks = s.allPicks;
                if ('subcategory' in s) currentSubcategory = s.subcategory;
                if ('read' in s) backupMergedOnce = s.read;
            }
        };`)(
        env, env.document, env.localStorage, env.navigator, env.fetch, env.console, env.performance,
        env.alert, env.confirm, env.addEventListener, env.matchMedia, () => 0, () => {}, () => 0, () => {},
        fixedClock(NOW));
    api.NFL_GAMES_BY_WEEK[WEEK] = [
        game(1, 'Rams', 'Seahawks', { kickoff: STARTED }),
        game(2, 'Bills', 'Chiefs'),
        game(3, 'Jets', 'Dolphins')
    ];
    api.set({ week: WEEK, picker: 'Stephen', allPicks: {}, read: true });
    return { api, net, store, sheet, nodes, listeners, page, env };
}

function game(id, away, home, extra = {}) {
    return { id, away, home, spread: 3, favorite: 'home', day: 'Sunday', time: '4:25 PM', kickoff: LATER, ...extra };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const lines = picks => Object.fromEntries(Object.entries(picks).filter(([, p]) => p.line).map(([k, p]) => [k, p.line]));

/** Make line and straight-up picks and save them, as clicks do. */
async function pick(p, sides, week = WEEK, picker = 'Stephen') {
    const mine = { ...p.api.picks(week, picker) };
    Object.entries(sides).forEach(([k, side]) => { mine[k] = { ...mine[k], line: side, winner: side }; });
    const all = { [week]: { [picker]: mine } };
    p.api.set({ allPicks: all });
    p.api.savePicksToStorage(false, false, week, picker, Object.keys(sides));
    await p.api.flushPendingSync();
    await settle();
}
/** Another phone opening the site now. */
async function opens(sheet) {
    const p = phone({ sheet });
    await p.api.loadAllPicksFromBackup();
    await settle();
    return p;
}

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const section = name => console.log(`\n${name}`);

(async () => {

section('Clear My Picks keeps what it says it keeps');

await check('a started game survives on another phone, and the rest are cleared', async () => {
    const p = phone();
    await pick(p, { rams_seahawks: 'home', bills_chiefs: 'home', jets_dolphins: 'away' });
    p.api.clearCurrentPickerPicks();
    await p.api.flushPendingSync(); await settle();
    assert.deepStrictEqual(lines(p.api.picks(WEEK, 'Stephen')), { rams_seahawks: 'home' });

    const other = await opens(p.sheet);
    assert.deepStrictEqual(lines(other.api.picks(WEEK, 'Stephen')), { rams_seahawks: 'home' });
});

await check('and the next pick does not blank it', async () => {
    const p = phone();
    await pick(p, { rams_seahawks: 'home', bills_chiefs: 'home' });
    p.api.clearCurrentPickerPicks();
    await p.api.flushPendingSync(); await settle();
    const other = await opens(p.sheet);
    await pick(other, { jets_dolphins: 'home' });
    const third = await opens(p.sheet);
    assert.deepStrictEqual(lines(third.api.picks(WEEK, 'Stephen')), { rams_seahawks: 'home', jets_dolphins: 'home' });
});

await check('a pick locked before kickoff survives too', async () => {
    const p = phone();
    p.api.set({ allPicks: { [WEEK]: { Stephen: {
        bills_chiefs: { line: 'home', winner: 'home', frozenAt: '2026-10-10T12:00:00Z', frozenSpread: 3, frozenFavorite: 'home' },
        jets_dolphins: { line: 'home', winner: 'home' } } } } });
    p.api.savePicksToStorage(false, false, WEEK, 'Stephen', ['bills_chiefs', 'jets_dolphins']);
    await p.api.flushPendingSync(); await settle();
    p.api.clearCurrentPickerPicks();
    await p.api.flushPendingSync(); await settle();
    const other = await opens(p.sheet);
    assert.deepStrictEqual(lines(other.api.picks(WEEK, 'Stephen')), { bills_chiefs: 'home' });
});

await check('a week with nothing kept is still marked cleared', async () => {
    const p = phone();
    await pick(p, { bills_chiefs: 'home' });
    p.api.clearCurrentPickerPicks();
    await p.api.flushPendingSync(); await settle();
    assert.strictEqual(p.api.cleared(WEEK, 'Stephen'), true);
    const other = await opens(p.sheet);
    assert.deepStrictEqual(lines(other.api.picks(WEEK, 'Stephen')), {});
});

await check('Undo puts everything back everywhere', async () => {
    const p = phone();
    await pick(p, { rams_seahawks: 'home', bills_chiefs: 'home' });
    p.api.clearCurrentPickerPicks();
    await p.api.flushPendingSync(); await settle();
    p.api.undo();
    await p.api.flushPendingSync(); await settle();
    const other = await opens(p.sheet);
    assert.deepStrictEqual(lines(other.api.picks(WEEK, 'Stephen')), { rams_seahawks: 'home', bills_chiefs: 'home' });
});

section('Cowherd’s five outlive a failed save');

await check('failed, page reloaded, then sent: his picks reach the sheet', async () => {
    const p = phone();
    p.net.failing = true;
    p.api.saveCowherdPicks(WEEK, [{ key: 'rams_seahawks', side: 'home', spread: -3 }, { key: 'bills_chiefs', side: 'away', spread: 7 }]);
    await settle();

    const again = phone({ sheet: p.sheet, store: p.store });
    again.api.loadPicksFromStorage();
    await again.api.loadAllPicksFromBackup(); await settle();
    await again.api.flushPendingSync(); await settle();

    const other = await opens(p.sheet);
    const his = other.api.picks(WEEK, 'Cowherd');
    assert.deepStrictEqual(lines(his), { rams_seahawks: 'home', bills_chiefs: 'away' });
    assert.strictEqual(his.bills_chiefs.frozenSpread, 7, 'at the number he gave');
});

await check('once saved, his picks come from the backup and not this phone', async () => {
    const p = phone();
    p.api.saveCowherdPicks(WEEK, [{ key: 'rams_seahawks', side: 'home', spread: -3 }]);
    await settle();
    const again = phone({ sheet: p.sheet, store: p.store });
    again.api.loadPicksFromStorage();
    assert.deepStrictEqual(again.api.picks(WEEK, 'Cowherd'), {});
});

section('Playoff over/unders');

const clickOver = (api, key = 'bills_chiefs') => api.handleOUSelect({
    preventDefault() {}, stopPropagation() {},
    currentTarget: { dataset: { gameId: '1', pickKey: key, value: 'over' }, disabled: false,
        classList: { add() {}, remove() {} } }
});
function playoff(kickoff, extra = {}) {
    const p = phone();
    p.api.NFL_GAMES_BY_WEEK[WILD_CARD] = [game(1, 'Bills', 'Chiefs', { overUnder: 47, kickoff, ...extra })];
    p.api.set({ week: WILD_CARD });
    return p;
}

await check('refused once the game has started, on a page drawn before kickoff', () => {
    const p = playoff(STARTED);
    clickOver(p.api);
    assert.deepStrictEqual(p.api.picks(WILD_CARD, 'Stephen'), {});
    assert.deepStrictEqual(p.api.toasts, ['This game has started, picks are locked']);
});

await check('taken before kickoff, and it lifts a cleared week', () => {
    const p = playoff(LATER);
    p.api.clearCurrentPickerPicks();
    assert.strictEqual(p.api.cleared(WILD_CARD, 'Stephen'), true);
    clickOver(p.api);
    assert.strictEqual(p.api.picks(WILD_CARD, 'Stephen').bills_chiefs.overUnder, 'over');
    assert.strictEqual(p.api.cleared(WILD_CARD, 'Stephen'), false);
});

const locked = { line: 'home', winner: 'home', frozenAt: '2026-10-10T12:00:00Z', frozenSpread: 3, frozenFavorite: 'home' };

await check('a locked pick’s card shows the total it is graded at', () => {
    for (const extra of [{ overUnder: 'over', totalLine: 44, frozenOverUnder: 44 }, { overUnder: 'over', totalLine: 44 }]) {
        const p = playoff(LATER);
        p.api.set({ allPicks: { [WILD_CARD]: { Stephen: { bills_chiefs: { ...locked, ...extra } } } } });
        p.api.renderGames();
        assert.match(p.nodes['games-list'].innerHTML, /O\/U 44</);
    }
});

await check('and an unlocked one the current total', () => {
    const p = playoff(LATER);
    p.api.set({ allPicks: { [WILD_CARD]: { Stephen: { bills_chiefs: { line: 'home', winner: 'home', overUnder: 'over', totalLine: 44 } } } } });
    p.api.renderGames();
    assert.match(p.nodes['games-list'].innerHTML, /O\/U 47</);
});

section('Export All Picks');

await check('a locked pick is written at its own line, a riding one at the board’s', () => {
    const p = phone();
    p.api.NFL_GAMES_BY_WEEK[WEEK][1].spread = 6.5;
    p.api.set({ allPicks: { [WEEK]: {
        Stephen: { bills_chiefs: { ...locked } }, Sean: { bills_chiefs: { line: 'away', winner: 'home' } } } } });
    const text = p.api.exportAllPicksText();
    assert.match(text, /Chiefs \(-3\), Chiefs win/);
    assert.match(text, /Bills \(\+6\.5\), Chiefs win/);
});

section('Pull to refresh');

/** Drag down 200px; true when the page took the drag for itself. */
function drag(p) {
    let taken = false;
    p.listeners.touchstart({ touches: [{ clientY: 100 }] });
    p.listeners.touchmove({ touches: [{ clientY: 300 }], preventDefault: () => { taken = true; } });
    return taken;
}

await check('works on the page, and leaves a drag in an open popup alone', () => {
    const p = phone();
    p.api.setupPullToRefresh();
    assert.strictEqual(drag(p), true);
    const q = phone();
    q.api.setupPullToRefresh();
    q.page.popup = true;
    assert.strictEqual(drag(q), false);
});

section('Straight Up ties');

function tied() {
    const p = phone();
    p.api.NFL_GAMES_BY_WEEK[WEEK] = [game(1, 'Rams', 'Seahawks', { kickoff: STARTED }), game(2, 'Bills', 'Chiefs', { kickoff: STARTED })];
    p.api.NFL_RESULTS_BY_WEEK[WEEK] = { 1: { awayScore: 20, homeScore: 20, winner: 'tie' }, 2: { awayScore: 10, homeScore: 20, winner: 'home' } };
    p.api.set({ allPicks: { [WEEK]: { Stephen: { rams_seahawks: { winner: 'home' }, bills_chiefs: { winner: 'home' } } } } });
    return p;
}

await check('Standings counts one, without moving the win %', () => {
    const { api } = tied();
    const row = api.standingsFromComputed(api.calculateStatsForWeeks(WEEK, WEEK), 'winner').Stephen;
    assert.deepStrictEqual([row.wins, row.losses, row.draws, row.percentage], [1, 0, 1, 100]);
});

await check('History shows it in the record', () => {
    const { api } = tied();
    const stats = api.historyStandingsStats(2026);
    assert.strictEqual(stats.Stephen.suPushes, 1);
    assert.strictEqual(stats.Stephen.totalPushes, 1, 'counted once');
    assert.match(api.historyStandingsRowsHtml([stats.Stephen]), /history-record">1-0-1</);
});

section('Exactly 50% is neither colour');

await check('When We All Agree and the group stats', () => {
    for (const [pct, cls] of [[50, ''], [51, 'positive'], [49, 'negative'], [null, '']]) {
        const p = phone();
        p.api.set({ subcategory: 'line' });
        p.api.renderInsights({ percentage: pct, wins: 1, losses: 1, pushes: 0, split: 0, games: [] });
        p.api.renderGroupStats({ linePicks: { wins: 1, losses: 1, pushes: 0, percentage: pct } });
        for (const id of ['consensus-card', 'group-stats-grid']) {
            const html = p.nodes[id].innerHTML;
            assert.ok(html.length > 0, `${id} drew`);
            const found = (html.match(/\b(positive|negative)\b/) || [''])[0];
            assert.strictEqual(found, cls, `${id} at ${pct}`);
        }
    }
});

section('The season export');

await check('keeps each game’s kickoff and total', () => {
    const p = phone();
    p.api.NFL_GAMES_BY_WEEK[WEEK][0].overUnder = 44.5;
    const games = p.api.exportHistoricalData().games[WEEK];
    assert.strictEqual(games[0].kickoff, STARTED);
    assert.strictEqual(games[0].overUnder, 44.5);
    assert.ok(!('overUnder' in games[1]), 'no total is left out, not written as 0');
});

if (failures > 0) {
    console.log(`\n${failures} of ${total} CHECKS FAILED\n`);
    process.exit(1);
}
console.log(`\nALL ${total} CHECKS PASSED\n`);
})();
