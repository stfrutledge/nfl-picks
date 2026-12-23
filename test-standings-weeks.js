// Tests for the Standings tab's table scope.
//
// The standings table can show the season so far or one week of it, chosen
// by the toggle sitting over it - the same idea as the History tab's, over
// the season in progress. A week's table is the same engine over the one
// week, so the season is the sum of the weeks; the columns that describe a
// season's shape are left off it; and the controls hold their place across
// the redraw that every live-score refresh triggers.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const APP = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const PARSER = fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8');
// charts.js draws with Chart.js, which there is none of here; every function
// it defines is stubbed so renderDashboard can run through to the table.
const CHART_STUBS = [...fs.readFileSync(path.join(__dirname, 'charts.js'), 'utf8')
    .matchAll(/^(?:async )?function (\w+)\s*\(/gm)].map(m => `function ${m[1]}() {}`).join('\n')
    + '\nconst CHART_COLORS = { Stephen: "#1", Sean: "#2", Dylan: "#3", Jason: "#4", Daniel: "#5", Cowherd: "#6" };';

/** An element stub that remembers what it was given, class list included. */
function node(id, written) {
    const classes = new Set();
    let html = '';
    return {
        set innerHTML(v) { html = v; written[id] = v; },
        get innerHTML() { return html; },
        set textContent(v) { written[id + ':text'] = v; },
        get textContent() { return written[id + ':text'] || ''; },
        value: '', style: {}, className: '', disabled: false, title: '', dataset: {}, options: [],
        classList: {
            add: c => classes.add(c), remove: c => classes.delete(c),
            toggle: (c, force) => { (force === undefined ? !classes.has(c) : force) ? classes.add(c) : classes.delete(c); },
            contains: c => classes.has(c)
        },
        appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
        addEventListener() {}, closest: () => null,
        querySelector: () => node(id + ' thead', written),
        querySelectorAll: () => [], getAttribute: () => null, focus() {}, click() {},
        getContext: () => null
    };
}

function makeAppEnv() {
    const store = new Map();
    const written = {};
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
            getElementById: id => nodeFor(id),
            querySelector: sel => nodeFor(sel),
            querySelectorAll: () => [],
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, remove() {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: { clipboard: null },
        fetch: async () => ({ ok: true, json: async () => ({ success: true }), text: async () => '{}' }),
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval: () => {},
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 },
        alert() {},
        confirm: () => true,
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    env.globalThis = env;

    const snapshot = `
        const HISTORICAL_DATA_SEASON = ${new Date().getMonth() >= 6
            ? new Date().getFullYear() : new Date().getFullYear() - 1};
        const HISTORICAL_GAMES = {};
        const HISTORICAL_RESULTS = {};
        const HISTORICAL_PICKS = {};
        ${CHART_STUBS}
    `;
    const exports = `;
    showToast = () => {};
    return ({
        CURRENT_SEASON, COWHERD, FIRST_PLAYOFF_WEEK,
        standingsWeeks, populateStandingsWeeks, standingsWeekStats, stepStandingsWeek,
        standingsRangeStats, populateStandingsRange, setStandingsRangeEnd,
        updateStandingsScopeControls, setStandingsScope, renderStandingsTable,
        renderDashboard, calculateStatsForWeeks, openFromApp,
        chooseStandingsWeeks, toggleStandingsPhoneDetail, gamesBack,
        picksComplete, trendPhoneSeries, trendPhonePath, trendPhoneTap,
        __appReady: () => {
            initialLoadComplete = true;
            setActiveCategory = async c => { currentCategory = c; };
            setActiveSubcategory = async c => { currentSubcategory = c; renderDashboard(); };
        }, standingsFromComputed, PICKERS_WITH_COWHERD,
        __scope: () => standingsScope,
        __week: () => standingsWeek,
        __setWeek: w => { standingsWeek = w; },
        __range: () => [standingsRangeFrom, standingsRangeTo],
        __setRange: (a, b) => { standingsRangeFrom = a; standingsRangeTo = b; },
        NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK,
        __setState: s => {
            if ('allPicks' in s) allPicks = s.allPicks;
            if ('currentPicker' in s) currentPicker = s.currentPicker;
            if ('currentWeek' in s) currentWeek = s.currentWeek;
            if ('currentSubcategory' in s) currentSubcategory = s.currentSubcategory;
        }
    });`;
    const fn = new Function(
        'window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia',
        PARSER + '\n' + snapshot + '\n' + APP + exports
    );
    const api = fn(env.window, env.document, env.localStorage, env.navigator,
        (...a) => env.fetch(...a), env.console, env.performance, env.alert,
        env.confirm, env.addEventListener, env.matchMedia);
    api.__written = written;
    api.__node = nodeFor;
    return api;
}

function game(id, away, home, extra = {}) {
    return {
        id, away, home, spread: 3, favorite: 'home', day: 'Sun', time: '1:00 PM',
        kickoff: '2099-01-01T18:00:00Z', ...extra
    };
}
const finalGame = (id, away, home, awayScore, homeScore) =>
    game(id, away, home, { status: 'STATUS_FINAL', completed: true, awayScore, homeScore });

/**
 * Three weeks of the season in progress. Home -3 in each.
 *   Week 1: Rams @ Seahawks, 20-24 - home covers by a point.
 *   Week 2: Bills @ Chiefs, 30-20 - the away dog wins outright.
 *   Week 3: Jets @ Dolphins, not played.
 * Stephen: week 1 Seahawks starred (win), week 2 Chiefs on the line (loss),
 * week 3 Dolphins (nothing yet). Sean: week 1 Rams (loss).
 */
function setup() {
    const api = makeAppEnv();
    api.NFL_GAMES_BY_WEEK[1] = [finalGame(1, 'Rams', 'Seahawks', 20, 24)];
    api.NFL_GAMES_BY_WEEK[2] = [finalGame(2, 'Bills', 'Chiefs', 30, 20)];
    api.NFL_GAMES_BY_WEEK[3] = [game(3, 'Jets', 'Dolphins')];
    api.NFL_RESULTS_BY_WEEK[1] = { 1: { awayScore: 20, homeScore: 24, winner: 'home' } };
    api.NFL_RESULTS_BY_WEEK[2] = { 2: { awayScore: 30, homeScore: 20, winner: 'away' } };
    api.__setState({
        currentWeek: 3,
        currentSubcategory: 'line',
        allPicks: {
            1: { Stephen: { rams_seahawks: { line: 'home', winner: 'home', blazin: true } },
                 Sean: { rams_seahawks: { line: 'away', winner: 'away' } } },
            2: { Stephen: { bills_chiefs: { line: 'home' } } },
            3: { Stephen: { jets_dolphins: { line: 'home' } } }
        }
    });
    return api;
}

let failures = 0, total = 0;
function check(name, fn) {
    total++;
    try { fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
function section(name) { console.log(`\n${name}`); }

const rec = s => `${s.wins}-${s.losses}-${s.pushes}`;

section('A week’s table is that week alone');

check('a week’s record is that week’s, in the table’s shape', () => {
    const api = setup();
    const week1 = api.standingsWeekStats(1, 'line');
    assert.strictEqual(rec(week1.Stephen), '1-0-0');
    assert.strictEqual(rec(week1.Sean), '0-1-0');
    assert.strictEqual(week1.Stephen.totalPicks, 1);
    const week2 = api.standingsWeekStats(2, 'line');
    assert.strictEqual(rec(week2.Stephen), '0-1-0');
    assert.strictEqual(week2.Sean.totalPicks, 0, 'he did not play week 2');
    const b5 = api.standingsWeekStats(2, 'blazin');
    assert.strictEqual(b5.Stephen.totalPicks, 0, 'nothing starred that week');
});

check('the weeks add up to the season', () => {
    const api = setup();
    const season = api.standingsFromComputed(
        api.calculateStatsForWeeks(1, 3, api.PICKERS_WITH_COWHERD), 'line');
    const sum = [1, 2, 3].map(w => api.standingsWeekStats(w, 'line'))
        .reduce((t, s) => t + s.Stephen.totalPicks, 0);
    assert.strictEqual(sum, season.Stephen.totalPicks);
    assert.strictEqual(season.Stephen.totalPicks, 2);
});

section('The week list holds only weeks with something in them');

check('an unplayed week is not offered, and playoff weeks never are', () => {
    const api = setup();
    assert.deepStrictEqual(api.standingsWeeks(), [1, 2]);
    api.NFL_GAMES_BY_WEEK[api.FIRST_PLAYOFF_WEEK] = [finalGame(9, 'Rams', 'Seahawks', 20, 24)];
    api.NFL_RESULTS_BY_WEEK[api.FIRST_PLAYOFF_WEEK] = { 9: { awayScore: 20, homeScore: 24, winner: 'home' } };
    assert.deepStrictEqual(api.standingsWeeks(), [1, 2], 'the playoffs have their own table');
});

check('the latest played week is the default, and a kept choice survives', () => {
    const api = setup();
    api.populateStandingsWeeks();
    assert.strictEqual(api.__week(), 2);
    api.updateStandingsScopeControls();
    assert.match(api.__written['standings-scope-select'], /value="2"/);
    assert.ok(!/value="3"/.test(api.__written['standings-scope-select']));

    api.__setWeek(1);
    api.populateStandingsWeeks();
    assert.strictEqual(api.__week(), 1, 'a week still on offer is kept');
    api.__setWeek(7);
    api.populateStandingsWeeks();
    assert.strictEqual(api.__week(), 2, 'one that is not falls back to the latest');
});

check('an unchanged list is not rewritten under an open dropdown', () => {
    const api = setup();
    api.updateStandingsScopeControls();
    const dropdown = api.__node('standings-scope-select');
    let writes = 0;
    Object.defineProperty(dropdown, 'innerHTML', {
        get: () => api.__written['standings-scope-select'],
        set: v => { writes++; api.__written['standings-scope-select'] = v; }
    });
    api.updateStandingsScopeControls();
    api.updateStandingsScopeControls();
    assert.strictEqual(writes, 0);
});

section('The controls hold their place');

check('the week arrows show only on one week', () => {
    const api = setup();
    api.updateStandingsScopeControls();
    assert.ok(api.__node('standings-week-arrows').classList.contains('hidden'));
    assert.ok(!api.__node('standings-scope').classList.contains('hidden'), 'the dropdown is shown');
    api.setStandingsScope('week');
    assert.strictEqual(api.__scope(), 'week');
    assert.ok(!api.__node('standings-week-arrows').classList.contains('hidden'));
    api.setStandingsScope('bogus');
    assert.strictEqual(api.__scope(), 'week', 'an unknown scope is ignored');
    api.setStandingsScope('season');
    assert.ok(api.__node('standings-week-arrows').classList.contains('hidden'));
});

check('the Playoffs sub-tab has no weeks to choose, and its own title', () => {
    const api = setup();
    api.__setState({ currentSubcategory: 'playoffs' });
    api.updateStandingsScopeControls();
    assert.ok(api.__node('standings-scope').classList.contains('hidden'));
    assert.strictEqual(api.__written['standings-title:text'], 'Playoffs');
    api.__setState({ currentSubcategory: 'line' });
    api.updateStandingsScopeControls();
    assert.strictEqual(api.__written['standings-title:text'], 'Season Standings');
});

section('The table renders the scope it is on');

check('the season table keeps its season columns', () => {
    const api = setup();
    api.renderDashboard();
    assert.match(api.__written['#standings-table thead'], /Last 3 Wks/);
    assert.match(api.__written['#standings-table thead'], /vs \d{4}/);
    assert.match(api.__written['standings-table-body'], /Stephen/);
});

check('a week’s table is the record alone', () => {
    const api = setup();
    api.setStandingsScope('week');
    const head = api.__written['#standings-table thead'];
    assert.doesNotMatch(head, /Last 3|Best Week|vs \d{4}/, 'no season-shape columns');
    assert.match(head, /Total/);
    const body = api.__written['standings-table-body'];
    // Week 2, the latest played: Stephen 0-1 on the line, Sean nothing.
    assert.match(body, /data-picker="Stephen"[\s\S]*?<td>0<\/td>\s*<td>1<\/td>/, 'Stephen’s week 2');
    assert.match(body, /data-picker="Sean"[\s\S]*?<td>0<\/td>\s*<td>0<\/td>/, 'Sean has nothing that week');
});

check('switching the week redraws that week', () => {
    const api = setup();
    api.setStandingsScope('week');
    api.__setWeek(1);
    api.renderDashboard();
    const body = api.__written['standings-table-body'];
    assert.match(body, /data-picker="Stephen"[\s\S]*?<td>1<\/td>\s*<td>0<\/td>/, 'Stephen’s week 1');
    assert.match(body, /data-picker="Sean"[\s\S]*?<td>0<\/td>\s*<td>1<\/td>/, 'Sean’s week 1');
});

section('The ← → arrows step a played week at a time');

check('the arrows move a week and redraw it, the dropdown following', () => {
    const api = setup();
    api.setStandingsScope('week');                  // opens on week 2, the latest
    assert.strictEqual(api.__week(), 2);
    api.stepStandingsWeek(-1);
    assert.strictEqual(api.__week(), 1);
    assert.strictEqual(api.__node('standings-scope-select').value, '1', 'the dropdown shows the week stepped to');
    assert.match(api.__written['standings-table-body'],
        /data-picker="Stephen"[\s\S]*?<td>1<\/td>\s*<td>0<\/td>/, 'Stephen’s week 1 drawn');
    api.stepStandingsWeek(1);
    assert.strictEqual(api.__week(), 2);
    assert.strictEqual(api.__node('standings-scope-select').value, '2');
});

check('each arrow is greyed at its end, and does nothing there', () => {
    const api = setup();
    api.setStandingsScope('week');
    const prev = api.__node('standings-prev-week-btn');
    const next = api.__node('standings-next-week-btn');
    assert.strictEqual(next.disabled, true, 'week 2 is the latest');
    assert.strictEqual(prev.disabled, false);
    api.stepStandingsWeek(1);
    assert.strictEqual(api.__week(), 2, 'no week past the latest');
    api.stepStandingsWeek(-1);
    assert.strictEqual(prev.disabled, true, 'week 1 is the first');
    assert.strictEqual(next.disabled, false);
    api.stepStandingsWeek(-1);
    assert.strictEqual(api.__week(), 1, 'no week before the first');
});

check('the arrows step over a week with no result, as the dropdown does', () => {
    const api = setup();
    api.NFL_GAMES_BY_WEEK[4] = [finalGame(4, 'Bears', 'Lions', 10, 27)];
    api.NFL_RESULTS_BY_WEEK[4] = { 4: { awayScore: 10, homeScore: 27, winner: 'home' } };
    assert.deepStrictEqual(api.standingsWeeks(), [1, 2, 4], 'week 3 is unplayed');
    api.setStandingsScope('week');
    api.__setWeek(2);
    api.stepStandingsWeek(1);
    assert.strictEqual(api.__week(), 4);
    api.stepStandingsWeek(-1);
    assert.strictEqual(api.__week(), 2);
});

check('one set of controls serves every width', () => {
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const top = html.slice(html.indexOf('id="standings-subtabs"'), html.indexOf('id="live-subtabs"'));
    assert.match(top, /id="standings-title"[\s\S]*data-subcategory="blazin"[\s\S]*id="standings-prev-week-btn"[\s\S]*id="standings-next-week-btn"[\s\S]*id="standings-scope-select"[\s\S]*id="standings-range-from"/,
        'title, switch, then the weeks');
    assert.doesNotMatch(html, /id="standings-phone-(scope|from|to|prev-btn)"/, 'no second set for phones');
});

check('the scope survives the redraw a live refresh triggers', () => {
    const api = setup();
    api.setStandingsScope('week');
    api.__setWeek(1);
    api.renderDashboard();
    api.renderDashboard();
    assert.strictEqual(api.__scope(), 'week');
    assert.strictEqual(api.__week(), 1);
    assert.doesNotMatch(api.__written['#standings-table thead'], /vs \d{4}/);
});

check('nothing played yet says so', () => {
    const api = makeAppEnv();
    api.__setState({ currentSubcategory: 'line', currentWeek: 1 });
    api.setStandingsScope('week');
    assert.match(api.__written['standings-table-body'], /No weeks played yet/);
});

section('The phone table is the same numbers, narrower');

check('the season: one record column, last season beside it, the rest on a tap', () => {
    const api = setup();
    api.renderDashboard();
    const head = api.__written['standings-phone-head'];
    assert.match(head, /Record[\s\S]*Win %[\s\S]*vs \d{4}/);
    assert.match(head, /GB/);
    assert.doesNotMatch(head, /Last 3|Push|Net/);
    assert.match(api.__written['standings-phone-body'], /data-phone-picker="Stephen"[\s\S]*?<td>1-1<\/td>/);
    assert.doesNotMatch(api.__written['standings-phone-body'], /Last 3 weeks/);
    api.toggleStandingsPhoneDetail('Stephen');
    assert.match(api.__written['standings-phone-body'], /Picks<b>2<\/b>[\s\S]*Last 3 weeks[\s\S]*Best week/);
    api.renderDashboard();
    assert.match(api.__written['standings-phone-body'], /Last 3 weeks/, 'a score refresh leaves it open');
    api.toggleStandingsPhoneDetail('Stephen');
    assert.doesNotMatch(api.__written['standings-phone-body'], /Last 3 weeks/);
});

check('games back is counted as a league table counts it', () => {
    const { gamesBack } = setup();
    const rec = (wins, losses) => ({ wins, losses });
    assert.strictEqual(gamesBack(rec(39, 30), rec(34, 34)), 4.5);
    assert.strictEqual(gamesBack(rec(4, 1), rec(3, 2)), 1);
    assert.strictEqual(gamesBack(rec(4, 1), rec(4, 1)), null, 'level');
    assert.strictEqual(gamesBack(rec(4, 1), rec(0, 0)), null, 'nothing decided');
    assert.strictEqual(gamesBack(rec(1, 0), rec(10, 3)), null, 'never a minus');
});

check('its dropdown picks the season, a week or a range', () => {
    const api = setup();
    api.chooseStandingsWeeks('1');
    assert.strictEqual(api.__scope(), 'week');
    assert.strictEqual(api.__week(), 1);
    assert.strictEqual(api.__node('standings-scope-select').value, '1');
    assert.ok(!api.__node('standings-week-arrows').classList.contains('hidden'));
    assert.match(api.__written['standings-phone-body'], /Stephen[\s\S]*?<td>1-0<\/td>/);
    assert.doesNotMatch(api.__written['standings-phone-body'], /data-phone-picker/, 'nothing to open');
    api.stepStandingsWeek(1);
    assert.strictEqual(api.__node('standings-scope-select').value, '2', 'it follows the arrows');
    api.chooseStandingsWeeks('range');
    assert.ok(!api.__node('standings-range-selector').classList.contains('hidden'));
    assert.ok(api.__node('standings-week-arrows').classList.contains('hidden'));
    api.chooseStandingsWeeks('season');
    assert.strictEqual(api.__scope(), 'season');
});

check('best week waits for that picker\'s picks in that record to finish, not the week', () => {
    const api = setup();
    const week = 40;    // ahead of the current week, whatever the date
    api.NFL_GAMES_BY_WEEK[week] = [finalGame(1, 'Rams', 'Seahawks', 20, 24), game(2, 'Bills', 'Chiefs')];
    api.__setState({ allPicks: { [week]: {
        Stephen: { rams_seahawks: { line: 'home', blazin: true }, bills_chiefs: { line: 'home' } }
    } } });
    const record = (wins, losses) => ({ wins, losses, pushes: 0 });
    const best = category => api.standingsFromComputed({
        Stephen: { [category]: record(1, 0), byWeek: [{ week, [category]: record(1, 0) }] }
    }, category).Stephen.bestWeek;
    assert.strictEqual(best('blazin'), '40 (1-0)', 'his one Blazin’ 5 game is over');
    assert.strictEqual(best('line'), '', 'his Bills-Chiefs line pick is still to play');
    assert.strictEqual(api.picksComplete(week, 'Sean', 'line'), true, 'nothing picked is nothing to wait for');
    api.NFL_GAMES_BY_WEEK[week][1] = finalGame(2, 'Bills', 'Chiefs', 30, 20);
    assert.strictEqual(best('line'), '40 (1-0)');
});

section('The season chart on a phone');

check('each week is the season to that point, with place, games back and the week itself', () => {
    const api = setup();
    const { last, weeks } = api.trendPhoneSeries(api.calculateStatsForWeeks(1, 3, api.PICKERS_WITH_COWHERD), 'line');
    assert.strictEqual(last, 2, 'stops at the last week played');
    assert.strictEqual(rec(weeks[1].Stephen), '1-0-0');
    assert.strictEqual(weeks[1].Sean.back, 1);
    assert.strictEqual(weeks[1].Stephen.back, 0);
    assert.strictEqual(rec(weeks[2].Stephen), '1-1-0');
    assert.strictEqual(rec(weeks[2].Stephen.that), '0-1-0');
    assert.strictEqual(weeks[2].Sean.that, null, 'he did not play week 2');
    assert.strictEqual(weeks[2].Sean.back, 0.5);
    assert.strictEqual(weeks[2].Cowherd, undefined, 'Blazin 5 only');
});

check('win % is curved, games back is straight and never goes past the Lead line', () => {
    const { trendPhonePath } = setup();
    const points = [[0, 10], [10, 40], [20, 10], [30, 10]];
    assert.match(trendPhonePath(points, true), /C/);
    assert.strictEqual(trendPhonePath(points, false), 'M0.0 10.0L10.0 40.0L20.0 10.0L30.0 10.0');
});

check('the table is under win % only, and the app\'s picker is the one in colour', () => {
    const api = setup();
    api.__setState({ currentPicker: 'Stephen' });
    api.renderDashboard();
    assert.match(api.__written['trend-phone-list'], /data-trend-who="Stephen" aria-pressed="true"/);
    assert.match(api.__written['trend-phone-list'], /data-trend-who="Sean" aria-pressed="false"/);
    assert.doesNotMatch(api.__written['trend-phone-plot'], /trend-end/, 'no names on the chart over a list of them');
    api.trendPhoneTap({ trendWho: 'Sean' });
    api.renderDashboard();
    assert.match(api.__written['trend-phone-list'], /data-trend-who="Sean" aria-pressed="true"/, 'kept on a refresh');
    api.trendPhoneTap({ trendMode: 'gb' });
    assert.strictEqual(api.__written['trend-phone-list'], '');
    assert.match(api.__written['trend-phone-plot'], /trend-end[\s\S]*Stephen[\s\S]*Lead/);
    assert.doesNotMatch(api.__written['trend-phone-plot'], /NaN|undefined/);
});

check('nothing played yet draws no chart', () => {
    const api = makeAppEnv();
    api.__setState({ currentSubcategory: 'line', currentWeek: 1 });
    api.renderDashboard();
    assert.match(api.__written['trend-phone-plot'], /No weeks played yet/);
});

section('A week range is those weeks together');

check('a range is the sum of its weeks, and the full range is the season', () => {
    const api = setup();
    const both = api.standingsRangeStats(1, 2, 'line');
    assert.strictEqual(rec(both.Stephen), '1-1-0');
    assert.strictEqual(rec(both.Sean), '0-1-0');
    assert.strictEqual(rec(api.standingsRangeStats(2, 2, 'line').Stephen),
        rec(api.standingsWeekStats(2, 'line').Stephen), 'a one-week range is that week');
    const season = api.standingsFromComputed(
        api.calculateStatsForWeeks(1, 3, api.PICKERS_WITH_COWHERD), 'line');
    assert.strictEqual(both.Stephen.totalPicks, season.Stephen.totalPicks);
});

check('the range opens as every played week, and a kept choice survives', () => {
    const api = setup();
    api.populateStandingsRange();
    assert.deepStrictEqual(api.__range(), [1, 2]);
    assert.match(api.__written['standings-range-from'], /value="1" selected/);
    assert.match(api.__written['standings-range-to'], /value="2" selected/);
    assert.ok(!/value="3"/.test(api.__written['standings-range-to']), 'no unplayed week');
    api.__setRange(2, 2);
    api.populateStandingsRange();
    assert.deepStrictEqual(api.__range(), [2, 2]);
    api.__setRange(1, 9);
    api.populateStandingsRange();
    assert.deepStrictEqual(api.__range(), [1, 2], 'an end not on offer falls back');
});

check('moving one end past the other pulls it along', () => {
    const api = setup();
    api.setStandingsScope('range');
    api.setStandingsRangeEnd('from', '2');
    assert.deepStrictEqual(api.__range(), [2, 2]);
    api.setStandingsRangeEnd('to', '1');
    assert.deepStrictEqual(api.__range(), [1, 1]);
    api.setStandingsRangeEnd('sideways', '2');
    assert.deepStrictEqual(api.__range(), [1, 1], 'an unknown end is ignored');
});

check('the range table is the record alone, over the range', () => {
    const api = setup();
    api.setStandingsScope('range');
    assert.ok(!api.__node('standings-range-selector').classList.contains('hidden'));
    assert.ok(api.__node('standings-week-arrows').classList.contains('hidden'));
    assert.doesNotMatch(api.__written['#standings-table thead'], /Last 3|Best Week|vs \d{4}/);
    // Weeks 1-2: Stephen 1-1 on the line.
    assert.match(api.__written['standings-table-body'],
        /data-picker="Stephen"[\s\S]*?<td>1<\/td>\s*<td>1<\/td>/);
    api.renderDashboard();
    assert.strictEqual(api.__scope(), 'range', 'survives a refresh');
    api.setStandingsScope('season');
    assert.ok(api.__node('standings-range-selector').classList.contains('hidden'));
});

check('nothing played yet says so on a range too', () => {
    const api = makeAppEnv();
    api.__setState({ currentSubcategory: 'line', currentWeek: 1 });
    api.setStandingsScope('range');
    assert.match(api.__written['standings-table-body'], /No weeks played yet/);
});

section('A Blazin’ 5 results notification opens that week');

(async () => {
    total++;
    const name = 'results open Individual Weeks on the notification’s week';
    try {
        const api = setup();
        api.__appReady();
        await api.openFromApp('standings-blazin', 1);
        assert.strictEqual(api.__scope(), 'week', 'Individual Weeks');
        assert.strictEqual(api.__week(), 1, 'the week the results are about, not the latest');
        assert.ok(!api.__node('standings-week-arrows').classList.contains('hidden'));
        assert.strictEqual(api.__node('standings-scope-select').value, '1');

        const later = setup();
        later.__appReady();
        await later.openFromApp('standings-blazin', 3);
        assert.strictEqual(later.__week(), 2, 'a week with no results yet falls back to the latest');
        console.log(`  ok  ${name}`);
    } catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }

    console.log(failures ? `\n${failures} of ${total} CHECKS FAILED` : `\nALL ${total} CHECKS PASSED`);
    process.exit(failures ? 1 : 0);
})();
