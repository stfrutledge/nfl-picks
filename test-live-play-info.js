// Tests for what the Live box shows between scoreboard updates.
//
// ESPN moves a game's clock once a play and never says whether it is running,
// so the box shows facts instead: the last play as ESPN wrote it, how long ago
// it reached the page, the timeouts left, what just changed, and a notice when
// the page's own fetches are failing. The things worth guarding are that
// nothing is invented - no time for a play the page did not see arrive - that
// a repeated play text still counts as a new play, and that a long stoppage
// in a game never reads as the feed failing.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const { fixedClock } = require('./fixed-clock');

const APP = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const PARSER = fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8');

const TEST_NOW = '2026-12-14T03:00:00Z';
const TEST_SEASON = 2026;

/** An element stub that remembers what it was given. */
function node(id, written) {
    return {
        set innerHTML(v) { written[id] = v; },
        get innerHTML() { return written[id] || ''; },
        set textContent(v) { written[id + ':text'] = v; },
        get textContent() { return written[id + ':text'] || ''; },
        style: {}, className: '', disabled: false, title: '', dataset: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
        addEventListener() {}, closest: () => null,
        querySelector: () => node(id + ' thead', written),
        querySelectorAll: () => [], getAttribute: () => null, focus() {}, click() {}
    };
}

function makeAppEnv({ withDom = false, now = TEST_NOW, fetch = null, timers = null } = {}) {
    const store = new Map();
    const written = {};
    // Stable per id: a test that looks an element up twice has to see the
    // same one, or nothing set on it is observable.
    const nodes = new Map();
    const nodeFor = id => {
        if (!nodes.has(id)) nodes.set(id, node(id, written));
        return nodes.get(id);
    };
    const env = {
        localStorage: {
            getItem: k => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: k => store.delete(k),
            key: i => Array.from(store.keys())[i] || null,
            get length() { return store.size; }
        },
        document: {
            addEventListener: () => {},
            getElementById: id => (withDom ? nodeFor(id) : null),
            querySelector: sel => (withDom ? nodeFor(sel) : null),
            querySelectorAll: () => [],
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, remove() {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: { clipboard: null },
        fetch: fetch || (async () => ({ ok: true, json: async () => ({ success: true }), text: async () => '{}' })),
        setTimeout: timers ? timers.setTimeout : setTimeout,
        clearTimeout: timers ? timers.clearTimeout : clearTimeout,
        setInterval: () => 0,
        clearInterval: () => {},
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 },
        alert() {},
        confirm: () => true,
        addEventListener: () => {},
        // setActiveCategory is async, so a missing stub here is an unhandled
        // rejection - silent while the file exited synchronously, fatal now
        // that the polling checks below keep it running.
        scrollTo: () => {},
        matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    env.globalThis = env;

    const snapshot = `
        const HISTORICAL_DATA_SEASON = ${TEST_SEASON};
        const HISTORICAL_GAMES = {};
        const HISTORICAL_RESULTS = {};
        const HISTORICAL_PICKS = {};
    `;
    const exports = `;
    return ({
        noteLivePlays, livePlayInfo, livePlayHtml, livePlayText, timeoutPipsHtml,
        sinceText, liveFeedStalled, liveBoxColumnsHtml, LIVE_PLAY_INFO_ENABLED,
        LIVE_CHANGE_MARK_MS, LIVE_REFRESH_PLAYING_MS, livePlays,
        __setLive: c => { liveScoresCache = c; liveScoresLatest = c; },
        __setFetch: s => {
            if ('ok' in s) liveScoresLastFetchOk = s.ok;
            if ('at' in s) liveScoresLastFetchAt = s.at;
            if ('okAt' in s) liveScoresLastOkAt = s.okAt;
            if ('startedAt' in s) liveScoresFetchStartedAt = s.startedAt;
        }
    });`;
    const fn = new Function(
        'window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia', 'Date',
        'setTimeout', 'clearTimeout',
        PARSER + '\n' + snapshot + '\n' + APP + exports
    );
    return fn(env.window, env.document, env.localStorage, env.navigator,
        (...a) => env.fetch(...a), env.console, env.performance, env.alert,
        env.confirm, env.addEventListener, env.matchMedia, fixedClock(now),
        env.setTimeout, env.clearTimeout);
}

const T0 = Date.parse(TEST_NOW);
const game = { away: 'Steelers', home: 'Jaguars', espnId: '401873123' };
const KEY = 'Pittsburgh Steelers@Jacksonville Jaguars';

function entry(over = {}) {
    return {
        espnId: '401873123', homeTeam: 'Jacksonville Jaguars', awayTeam: 'Pittsburgh Steelers',
        awayScore: 6, homeScore: 17, status: 'STATUS_IN_PROGRESS', period: 3, clock: '9:12',
        downDistance: '2nd & 7 at PIT 35', shortDownDistance: '2nd & 7',
        lastPlay: '(Shotgun) R.Wilson pass short left to G.Pickens to PIT 35 for 3 yards (T.Campbell).',
        awayTimeouts: 3, homeTimeouts: 2, ...over
    };
}

function show(app, e, at) {
    const scores = { [KEY]: e };
    app.__setLive(scores);
    app.noteLivePlays(scores, at);
}

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`  ok   ${name}`);
}

test('off on the live site: only the local server has it', () => {
    const app = makeAppEnv();
    assert.strictEqual(app.LIVE_PLAY_INFO_ENABLED, false);
    const html = app.liveBoxColumnsHtml({
        game: { away: 'Steelers', home: 'Jaguars' }, state: 'in-progress', status: '9:12 - 3rd',
        scored: { awayScore: 6, homeScore: 17 }, hasBall: () => false, inProgress: true,
        downText: '2nd & 7', sideRow: () => '', detailsButton: ''
    });
    assert(!html.includes('lb-play'), 'no play row without the flag');
    assert(!html.includes('lb-timeouts'), 'no timeouts without the flag');
});

test('a play already showing when the page opened has no time', () => {
    const app = makeAppEnv();
    show(app, entry(), T0);
    const info = app.livePlayInfo(game, T0 + 1000);
    assert.strictEqual(info.text, 'R.Wilson pass short left to G.Pickens to PIT 35 for 3 yards (T.Campbell).');
    assert.strictEqual(info.playAt, null, 'when it happened is not known');
    assert(!app.livePlayHtml(info).includes('data-play-at'), 'so no "ago" is shown');
});

test('the next play is timed from when it arrived, and marked new', () => {
    const app = makeAppEnv();
    show(app, entry(), T0);
    show(app, entry({ clock: '8:40', downDistance: '3rd & 4 at PIT 38', lastPlay: 'J.Warren up the middle to PIT 38 for 3 yards.' }), T0 + 33000);
    const info = app.livePlayInfo(game, T0 + 35000);
    assert.strictEqual(info.playAt, T0 + 33000);
    assert.deepStrictEqual(info.fresh, { score: false, awayScore: false, homeScore: false, down: true, play: true });
    const html = app.livePlayHtml(info);
    assert(html.includes(`data-play-at="${T0 + 33000}"`));
    assert(html.includes('lb-new'));
    // Past the highlight window, nothing is marked new.
    assert.deepStrictEqual(app.livePlayInfo(game, T0 + 33000 + app.LIVE_CHANGE_MARK_MS).fresh, {});
});

test('the same words at a new clock are a new play (two timeouts, a kneel)', () => {
    const app = makeAppEnv();
    show(app, entry({ clock: '1:10', lastPlay: 'Timeout #1 by PIT at 01:10.' }), T0);
    show(app, entry({ clock: '0:44', lastPlay: 'Timeout #1 by PIT at 01:10.' }), T0 + 40000);
    assert.strictEqual(app.livePlayInfo(game, T0 + 41000).playAt, T0 + 40000);
});

test('a refetch with nothing new keeps the play time and marks nothing', () => {
    const app = makeAppEnv();
    show(app, entry(), T0);
    show(app, entry({ lastPlay: 'J.Warren up the middle for 3 yards.' }), T0 + 30000);
    show(app, entry({ lastPlay: 'J.Warren up the middle for 3 yards.' }), T0 + 60000);
    const info = app.livePlayInfo(game, T0 + 61000);
    assert.strictEqual(info.playAt, T0 + 30000, 'the play is still 31s old');
    assert.deepStrictEqual(info.fresh, {});
});

test('a score is marked new', () => {
    const app = makeAppEnv();
    show(app, entry(), T0);
    show(app, entry({ homeScore: 24, lastPlay: 'T.Lawrence pass to B.Thomas for 12 yards, TOUCHDOWN.' }), T0 + 20000);
    const fresh = app.livePlayInfo(game, T0 + 21000).fresh;
    assert.strictEqual(fresh.score, true);
    assert.strictEqual(fresh.homeScore, true, 'the side that scored flashes');
    assert.strictEqual(fresh.awayScore, false, 'the other side does not');
    const html = app.liveBoxColumnsHtml({
        game: { away: 'Steelers', home: 'Jaguars' }, state: 'in-progress', status: '9:12 - 3rd',
        scored: { awayScore: 6, homeScore: 24 }, hasBall: () => false, inProgress: true,
        downText: '', sideRow: () => '', detailsButton: '', play: app.livePlayInfo(game, T0 + 21000)
    });
    assert.strictEqual((html.match(/lb-col-score lb-new/g) || []).length, 1, 'one score flashes');
    assert(html.includes('lb-col-score lb-new">24'), 'and it is the 24');
});

test('the formation is taken off the front of a play, nothing else', () => {
    const app = makeAppEnv();
    assert.strictEqual(app.livePlayText('(No Huddle, Shotgun) R.Wilson sacked at PIT 20 for -6 yards (J.Allen).'),
        'R.Wilson sacked at PIT 20 for -6 yards (J.Allen).');
    assert.strictEqual(app.livePlayText('Two-Minute Warning'), 'Two-Minute Warning');
    assert.strictEqual(app.livePlayText(''), '');
});

test('the play text is escaped', () => {
    const app = makeAppEnv();
    const html = app.livePlayHtml({ text: 'A <b>bold</b> & "quoted" play', playAt: null, fresh: {} });
    assert(html.includes('A &lt;b&gt;bold&lt;/b&gt; &amp; &quot;quoted&quot; play'));
});

test('timeouts: three marks, the ones left filled; none when ESPN gives no count', () => {
    const app = makeAppEnv();
    const html = app.timeoutPipsHtml('Steelers', 1);
    assert.strictEqual((html.match(/lb-pip left/g) || []).length, 1);
    assert.strictEqual((html.match(/lb-pip/g) || []).length, 3);
    assert(html.includes('1 timeout left'));
    assert.strictEqual(app.timeoutPipsHtml('Steelers', undefined), '');
    assert.strictEqual(app.timeoutPipsHtml('Steelers', null), '');
});

test('"ago" reads as a person would say it', () => {
    const app = makeAppEnv();
    assert.strictEqual(app.sinceText(2000), 'just now');
    assert.strictEqual(app.sinceText(35000), '35s ago');
    assert.strictEqual(app.sinceText(60000), '1m ago');
    assert.strictEqual(app.sinceText(130000), '2m 10s ago');
});

test('the feed notice: a failed fetch, or nothing working for 2.5 polls', () => {
    const app = makeAppEnv();
    const poll = app.LIVE_REFRESH_PLAYING_MS;
    show(app, entry(), T0);
    // Never fetched: nothing to say.
    assert.strictEqual(app.liveFeedStalled(T0), false);
    app.__setFetch({ ok: true, at: T0, okAt: T0, startedAt: T0 - 300 });
    assert.strictEqual(app.liveFeedStalled(T0 + poll), false);
    // A long stoppage in the game changes nothing: the fetches still work.
    app.__setFetch({ ok: true, at: T0 + 2 * poll, okAt: T0 + 2 * poll });
    assert.strictEqual(app.liveFeedStalled(T0 + 3 * poll), false);
    // A failed fetch says so straight away.
    app.__setFetch({ ok: false, at: T0 + 3 * poll });
    assert.strictEqual(app.liveFeedStalled(T0 + 3 * poll + 1), true);
    // Nothing back for too long (timers frozen in the background, say).
    app.__setFetch({ ok: true, at: T0, okAt: T0, startedAt: T0 - 300 });
    assert.strictEqual(app.liveFeedStalled(T0 + 2.5 * poll + 1), true);
    // ...unless a fetch is under way right now.
    app.__setFetch({ startedAt: T0 + 2.5 * poll });
    assert.strictEqual(app.liveFeedStalled(T0 + 2.5 * poll + 1000), false);
});

console.log(`\nAll ${passed} live play info tests passed.`);
