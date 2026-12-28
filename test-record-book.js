// Tests for the History tab's Record Book.
//
// What is worth guarding: a streak only counts what is certain (games at
// one kickoff are one moment, and a window holding the other kind of result
// ends a run and adds nothing to the next), pushes neither extend nor end a
// streak, ties share a place, a pick's miss is measured from its own side of
// the line, and the records read the rows the way the standings grade them.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const APP = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

/** A top-level function or const from app.js, by name, as source. */
function source(name) {
    const fn = new RegExp(`^function ${name}\\(`, 'm').exec(APP);
    const constant = new RegExp(`^const ${name} = `, 'm').exec(APP);
    const m = fn || constant;
    if (!m) throw new Error(`${name} not found in app.js`);
    const end = fn ? APP.indexOf('\n}\n', m.index) + 3 : APP.indexOf('\n', m.index) + 1;
    return APP.slice(m.index, end);
}

const NAMES = ['RECORD_BOOK_SEASON_MIN', 'RECORD_BOOK_B5_SEASON_MIN', 'RECORD_BOOK_TOP', 'recordBookMoment', 'certainRuns', 'certainStreak', 'recordBookWeekName',
    'recordBookWeek', 'recordBookSpan', 'recordBookCoverMargin', 'recordBookLinePick', 'recordBookScore',
    'recordBookRank', 'recordBookBoth', 'recordBookData', 'recordWatchCounts', 'recordWatchHits', 'recordWatchPicks', 'RECORD_WATCH_PERIOD'];
const board = { picks: {}, games: [] };
const site = new Function('board', `
    const CURRENT_SEASON = 2026;
    const PICKERS = ['Ann', 'Bob'];
    const historyWeekName = w => 'Week ' + w;
    const isPlayoffWeek = w => w > 18;
    const TEAM_NAME_MAP = { Buccs: 'Buccaneers' };
    const hasUsableLine = s => s !== null && s !== undefined && s !== '' && !Number.isNaN(Number(s));
    const weeklyPicksCache = {};
    const getResultsForWeekAndSeason = () => ({});
    const getPicksForWeekAndSeason = () => board.picks;
    const getGamesForWeekAndSeason = () => board.games;
    const getGameResult = g => g.final || null;
    const liveProvisionalResult = g => (g.live ? { homeScore: g.live.score[0], awayScore: g.live.score[1], provisional: true } : null);
    const getLiveGameStatus = g => g.live || null;
    const pickFromSources = (g, picks) => ({ ...(picks || {})[g.id] });
    const gradePick = (week, game, picker, pick, result) => ({ week, game, picker, pick, result, line: { spread: 3, favorite: 'home' },
        lineOutcome: pick.line ? 'wins' : null,
        straightUp: !pick.winner || result.homeScore === result.awayScore ? null : 'wins' });
    ${NAMES.map(source).join('\n')}
    return { ${NAMES.join(', ')} };
`)(board);

let failed = 0;
function check(name, fn) {
    try { fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const T = (h, m = 0) => Date.UTC(2022, 10, 20, h, m);
const item = (moment, outcome, tag) => ({ moment, outcome, row: { tag, season: 2022, week: 11 } });

console.log('Streaks: only what is certain');

check("a win and a loss at one kickoff end a run and add nothing", () => {
    // Stephen, 2022: the week 11 1 PM window held a win and a loss; then losses; then a
    // 1 PM window with a loss and a win. Schedule order said 14, certain is 12.
    const items = [
        item(T(18), 'losses', 'a'), item(T(18), 'wins', 'b'), item(T(18), 'losses', 'c'),
        item(T(21), 'losses', 'd'), item(T(25), 'losses', 'e'),
        ...Array.from({ length: 10 }, (_, i) => item(T(30 + i * 24), 'losses', 'f' + i)),
        item(T(300), 'losses', 'g'), item(T(300), 'wins', 'h')
    ];
    const s = site.certainStreak(items, 'losses');
    assert.strictEqual(s.value, 12);
    assert.strictEqual(s.first.tag, 'd');
    assert.strictEqual(s.last.tag, 'f9');
    assert.strictEqual(s.active, false);
});

check('a window of all one kind counts every pick in it', () => {
    const s = site.certainStreak([item(T(18), 'wins'), item(T(18), 'wins'), item(T(18), 'wins'), item(T(21), 'wins')], 'wins');
    assert.strictEqual(s.value, 4);
    assert.strictEqual(s.active, true, 'runs to the last pick: still going');
});

check('a push neither extends nor ends a streak', () => {
    const s = site.certainStreak([item(T(1), 'wins'), item(T(2), 'pushes'), item(T(3), 'wins'), item(T(4), 'losses')], 'wins');
    assert.strictEqual(s.value, 2);
    assert.strictEqual(s.active, false);
});

check('a window of pushes and the wanted result still counts the wanted ones', () => {
    const s = site.certainStreak([item(T(1), 'wins'), item(T(2), 'pushes'), item(T(2), 'wins')], 'wins');
    assert.strictEqual(s.value, 2);
});

check('two runs of the same length: the later one, still going', () => {
    const s = site.certainStreak([item(T(1), 'wins', 'a'), item(T(2), 'wins', 'b'), item(T(3), 'losses'),
        item(T(4), 'wins', 'c'), item(T(5), 'wins', 'd')], 'wins');
    assert.deepStrictEqual([s.value, s.first.tag, s.last.tag, s.active], [2, 'c', 'd', true]);
});

check('nothing to count is zero, not an error', () => {
    const s = site.certainStreak([], 'wins');
    assert.deepStrictEqual([s.value, s.first, s.active], [0, null, false]);
});

check('a game with no kickoff is its own moment, in schedule order', () => {
    const a = site.recordBookMoment({ id: 3 }, 2020, 15), b = site.recordBookMoment({ id: 4 }, 2020, 15);
    assert.ok(b > a);
    assert.strictEqual(site.recordBookMoment({ id: 9, kickoff: '2020-12-19T17:30Z' }, 2020, 15), Date.parse('2020-12-19T17:30Z'));
});

console.log('Ranking');

check('best first, ties share a place, the next place skips', () => {
    const r = site.recordBookRank([{ picker: 'A', value: 9 }, { picker: 'B', value: 3 }, { picker: 'C', value: 9 }, { picker: 'D', value: 2 }]);
    assert.deepStrictEqual(r.map(e => [e.picker, e.place]), [['A', 1], ['C', 1], ['B', 3], ['D', 4]]);
});

check('a long list is ranked without rescanning it for every entry', () => {
    // The worst-pick card ranks thousands; comparing each with all of them froze History for seconds.
    let reads = 0;
    const list = Array.from({ length: 2000 }, (_, i) => ({ picker: 'A', get value() { reads++; return i % 50; } }));
    const r = site.recordBookRank(list);
    assert.strictEqual(r[40].place, 41, 'after the 40 that share first');
    assert.ok(reads < 200000, `${reads} reads of 2,000 values`);
});

check('lower is better for the worst-of records; a picker with nothing is left out', () => {
    const r = site.recordBookRank([{ picker: 'A', value: 0.44 }, null, { picker: 'B', value: 0.47 }], true);
    assert.deepStrictEqual(r.map(e => e.picker), ['A', 'B']);
});

check('Best each: one row a picker, their best; All-time: the top five, a picker as often as they earned it', () => {
    const e = (picker, value, recency) => ({ picker, value, recency });
    const both = site.recordBookBoth([e('Ann', 12, 1), e('Ann', 11, 2), e('Ann', 10, 3), e('Bob', 9, 4), e('Bob', 12, 5), e('Cat', 3, 6)]);
    assert.deepStrictEqual(both.ranked.map(x => [x.picker, x.value, x.place]), [['Bob', 12, 1], ['Ann', 12, 1], ['Cat', 3, 3]],
        'equal bests: the more recent first, sharing first place');
    assert.deepStrictEqual(both.top.map(x => [x.picker, x.value, x.place]), [['Bob', 12, 1], ['Ann', 12, 1], ['Ann', 11, 3], ['Ann', 10, 4], ['Bob', 9, 5]]);
});

check('every run, not only the longest: the last one still going', () => {
    const runs = site.certainRuns([item(T(1), 'wins'), item(T(2), 'wins'), item(T(3), 'losses'), item(T(4), 'wins')], 'wins');
    assert.deepStrictEqual(runs.map(r => [r.value, r.active]), [[2, false], [1, true]]);
});

console.log('Single picks');

const pickRow = (side, favorite, spread, away, home) => ({
    pick: { line: side }, line: { spread, favorite },
    game: { away: 'Titans', home: 'Texans' }, result: { awayScore: away, homeScore: home }
});

check('a miss is measured from the side taken', () => {
    // Titans -1.5 at the Texans, lost 57-14: missed by 44.5
    const r = pickRow('away', 'away', 1.5, 14, 57);
    assert.strictEqual(site.recordBookCoverMargin(r), -44.5);
    assert.strictEqual(site.recordBookLinePick(r), 'Titans -1.5');
    assert.strictEqual(site.recordBookScore(r), 'Texans 57, Titans 14');
});

check('an underdog that loses by less than the number covers', () => {
    const r = pickRow('home', 'away', 6.5, 20, 17);
    assert.strictEqual(site.recordBookCoverMargin(r), 3.5);
    assert.strictEqual(site.recordBookLinePick(r), 'Texans +6.5');
});

check("half a point: the bad beat", () => {
    assert.strictEqual(site.recordBookCoverMargin(pickRow('home', 'home', 3.5, 17, 20)), -0.5);
});

console.log('Records from graded rows');

let clock = 0;
function row(picker, season, week, { line = 'wins', su = null, blazin = false, kickoff, spread = 3, favorite = 'home', side = 'home', winner = 'home', score = [17, 24] } = {}) {
    const moment = kickoff ?? (clock += 3600e3);
    return { picker, season, week, moment, lineOutcome: line, straightUp: su,
        pick: { line: side, winner, blazin }, line: { spread, favorite },
        game: { id: moment, away: 'Jets', home: 'Bills' }, result: { awayScore: score[0], homeScore: score[1] } };
}

check('winning seasons in a row: consecutive finished seasons over .500, most recent marked as going', () => {
    const rows = [];
    const season = (picker, year, wins, losses) => {
        for (let i = 0; i < wins; i++) rows.push(row(picker, year, 1 + (i % 17)));
        for (let i = 0; i < losses; i++) rows.push(row(picker, year, 1 + (i % 17), { line: 'losses' }));
    };
    season('Ann', 2022, 60, 50); season('Ann', 2023, 55, 50); season('Ann', 2024, 60, 52); season('Ann', 2025, 58, 50);
    season('Bob', 2022, 40, 70); season('Bob', 2023, 60, 50); season('Bob', 2024, 60, 50); season('Bob', 2025, 40, 70);
    season('Ann', 2026, 1, 200); // the season in progress never counts
    const groups = site.recordBookData(rows, ['Ann', 'Bob']);
    const rec = groups.find(g => g.group === 'Seasons').records.find(r => r.title === 'Winning seasons in a row');
    assert.deepStrictEqual(rec.variants.map(v => v.key), ['b5', 'line'], "Blazin' 5 first, then ATS; no straight up");
    const ats = rec.variants.find(v => v.key === 'line').ranked;
    assert.deepStrictEqual(ats.map(e => [e.picker, e.value, e.active]), [['Ann', 4, true], ['Bob', 2, false]]);
    assert.strictEqual(ats[0].detail, '2022 to 2025');
});

check("winning seasons in a row, Blazin' 5: its own seasons, from the starred picks alone", () => {
    const rows = [];
    // Ann: losing on every line pick, winning on her Blazin' 5 two years running,
    // twice (2020-2021, then 2024-2025): the later run is the one shown, still going.
    for (const year of [2020, 2021, 2024, 2025]) {
        for (let i = 0; i < 30; i++) rows.push(row('Ann', year, 1 + (i % 17), { blazin: true }));
        for (let i = 0; i < 20; i++) rows.push(row('Ann', year, 1 + (i % 17), { line: 'losses', blazin: true }));
        for (let i = 0; i < 80; i++) rows.push(row('Ann', year, 1 + (i % 17), { line: 'losses' }));
    }
    const rec = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Seasons').records.find(r => r.title === 'Winning seasons in a row');
    const b5 = rec.variants.find(v => v.key === 'b5').ranked[0];
    assert.deepStrictEqual([b5.value, b5.detail, b5.active], [2, '2024 to 2025', true]);
    assert.strictEqual(rec.variants.find(v => v.key === 'line').ranked.length, 0, 'no winning ATS season: nobody listed');
});

check('best season: two decimals break a tie that one decimal hides, and show where they do', () => {
    const rows = [];
    const season = (picker, year, wins, losses) => {
        for (let i = 0; i < wins; i++) rows.push(row(picker, year, 1 + (i % 17)));
        for (let i = 0; i < losses; i++) rows.push(row(picker, year, 1 + (i % 17), { line: 'losses' }));
    };
    season('Ann', 2024, 153, 113);   // 57.52%
    season('Bob', 2017, 138, 102);   // 57.50%
    const rec = site.recordBookData(rows, ['Ann', 'Bob']).find(g => g.group === 'Seasons').records.find(r => r.title === 'Best season');
    const ats = rec.variants.find(v => v.key === 'line').ranked;
    assert.deepStrictEqual(ats.map(e => [e.picker, e.place, e.display]), [['Ann', 1, '57.52%'], ['Bob', 2, '57.50%']]);
});

check("week-based Blazin' 5 records only count weeks with all five picks", () => {
    const rows = [];
    const b5week = (week, outcomes) => outcomes.forEach(o => rows.push(row('Ann', 2024, week, { line: o, blazin: true })));
    b5week(1, ['losses', 'losses', 'losses', 'wins', 'wins']);
    b5week(2, ['losses', 'wins']);                                   // short: skipped
    b5week(3, ['losses', 'losses', 'losses', 'losses', 'losses']);
    b5week(4, ['wins', 'wins', 'wins', 'wins', 'wins']);
    const weeks = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Weeks').records;
    const run = weeks.find(r => r.title.startsWith('Losing'));
    assert.strictEqual(run.ranked[0].value, 2, 'weeks 1 and 3, week 2 neither breaking nor counting');
    const winning = weeks.find(r => r.title.startsWith('Winning'));
    assert.deepStrictEqual([winning.ranked[0].value, winning.ranked[0].active], [1, true], 'week 4 alone, still going');
    assert.strictEqual(weeks.find(r => r.title.startsWith('5-0')).ranked[0].value, 1);
    assert.strictEqual(weeks.find(r => r.title.startsWith('0-5')).ranked[0].value, 1);
});

check('one team under two names ("Buccs", "Buccaneers") is one run', () => {
    const bucs = (week, name, side = 'home') => ({ ...row('Ann', 2024, week), game: { id: week * 1000, away: 'Jets', home: name } });
    const rows = [bucs(1, 'Buccs'), bucs(2, 'Buccaneers'), bucs(3, 'Buccs')];
    const teams = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Picks').records;
    const covers = teams.find(r => r.title.startsWith('Covers')).ranked[0];
    assert.deepStrictEqual([covers.team, covers.value], ['Buccaneers', 3]);
});

check('won and lost by half a point', () => {
    const rows = [
        row('Ann', 2024, 1, { line: 'wins', side: 'home', favorite: 'home', spread: 3.5, score: [17, 21] }),   // covered by 0.5
        row('Ann', 2024, 2, { line: 'losses', side: 'home', favorite: 'home', spread: 3.5, score: [17, 20] }), // missed by 0.5
        row('Ann', 2024, 3, { line: 'losses', side: 'home', favorite: 'home', spread: 3.5, score: [17, 19] })  // missed by 1.5
    ];
    const picks = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Picks').records;
    assert.strictEqual(picks.find(r => r.title === 'Won by half a point').ranked[0].value, 1);
    assert.strictEqual(picks.find(r => r.title === 'Lost by half a point').ranked[0].value, 1);
});

check("the biggest upset called: Blazin' 5 and ATS only (Straight Up showed the same list and was dropped)", () => {
    const rows = [
        row('Ann', 2024, 1, { line: 'wins', side: 'away', winner: 'away', favorite: 'home', spread: 7, score: [24, 17] }),
        row('Ann', 2024, 2, { line: 'wins', side: 'home', winner: 'home', favorite: 'home', spread: 14, score: [10, 30] }), // a favourite: not an upset
        row('Ann', 2024, 3, { line: 'losses', side: 'away', winner: 'away', favorite: 'home', spread: 16, score: [10, 30] }) // called, but lost
    ];
    const up = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Picks').records.find(r => r.title.startsWith('Biggest'));
    assert.deepStrictEqual(up.variants.map(v => v.key), ['b5', 'line']);
    assert.deepStrictEqual(up.variants.find(v => v.key === 'line').ranked.map(e => e.display), ['+7']);
});

check("biggest upset on the line: an underdog taken that won outright; Blazin' 5 only counts starred ones", () => {
    const rows = [
        // Ann took the +7 dog, starred, picked it to win, and it won 24-17
        row('Ann', 2024, 1, { line: 'wins', side: 'away', winner: 'away', favorite: 'home', spread: 7, blazin: true, score: [24, 17] }),
        // the +10 dog, picked to win, lost by 3 but covered: no upset
        row('Ann', 2024, 2, { line: 'wins', side: 'away', winner: 'away', favorite: 'home', spread: 10, score: [17, 20] }),
        // the +4 dog, not starred, picked to win, won outright
        row('Ann', 2024, 3, { line: 'wins', side: 'away', winner: 'away', favorite: 'home', spread: 4, score: [21, 20] }),
        // the +17 dog taken on the line but the favourite picked to win: not a call (Stephen, 2020 Jets)
        row('Ann', 2024, 4, { line: 'wins', side: 'away', winner: 'home', favorite: 'home', spread: 17, score: [23, 20] })
    ];
    const up = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Picks').records.find(r => r.title.startsWith('Biggest'));
    const v = key => up.variants.find(x => x.key === key).ranked.map(e => e.display);
    assert.deepStrictEqual(v('b5'), ['+7']);
    assert.deepStrictEqual(v('line'), ['+7']);
    assert.strictEqual(up.variants.find(x => x.key === 'line').top.length, 2, 'all-time lists both upsets');
    assert.strictEqual(up.variants.find(x => x.key === 'b5').ranked[0].game.text, 'Jets +7');
});

check("worst line pick: Blazin' 5 counts only starred picks", () => {
    const rows = [
        row('Ann', 2024, 1, { line: 'losses', side: 'home', favorite: 'home', spread: 3, score: [40, 10] }),                 // missed by 33
        row('Ann', 2024, 2, { line: 'losses', side: 'home', favorite: 'home', spread: 3, score: [24, 20], blazin: true })    // missed by 7
    ];
    const worst = site.recordBookData(rows, ['Ann']).find(g => g.group === 'Picks').records.find(r => r.title === 'Worst line pick');
    assert.strictEqual(worst.variants.find(v => v.key === 'line').ranked[0].value, 33);
    assert.strictEqual(worst.variants.find(v => v.key === 'b5').ranked[0].value, 7);
});

console.log('Record watch: the Live tab, when a record is about to change');

// Ann holds the line-pick run at 5 (2024). Bob has 4 going into this week.
const HOUR = 3600e3, SUNDAY = Date.UTC(2026, 11, 27, 18);
const at = (r, moment, id) => ({ ...r, moment, game: { ...r.game, id } });
const history = [
    ...[1, 2, 3, 4, 5].map(w => row('Ann', 2024, w)), row('Ann', 2024, 6, { line: 'losses' }),
    row('Bob', 2026, 11, { line: 'losses' }), ...[12, 13, 14, 15].map(w => row('Bob', 2026, w))
];
const live = (picker, outcome, moment, id, more = {}) => at(row(picker, 2026, 16, { line: outcome, ...more }), moment, id);
const runs = hits => hits.filter(h => h.title === 'Line picks won in a row').map(h => [h.picker, h.display, h.breaks, h.was.names.join()]);

check('a run that would tie the record says so, and names who has it', () => {
    assert.deepStrictEqual(runs(site.recordWatchHits(history, [live('Bob', 'wins', SUNDAY, 1)], [], 16)), [['Bob', '5', false, 'Ann']]);
});
check('one that would break it', () => {
    const late = [live('Bob', 'wins', SUNDAY, 1), live('Bob', 'wins', SUNDAY, 2)];
    const hits = site.recordWatchHits(history, late, [], 16);
    assert.deepStrictEqual(runs(hits), [['Bob', '6', true, 'Ann']]);
    assert.strictEqual(hits.find(h => h.title === 'Line picks won in a row').on.length, 2);
});
check('nothing while it falls short, or with no game nearly over', () => {
    assert.deepStrictEqual(runs(site.recordWatchHits(history, [live('Bob', 'losses', SUNDAY, 1)], [], 16)), []);
    assert.deepStrictEqual(site.recordWatchHits(history, [], [], 16), []);
});
check('an undecided pick at the same kickoff keeps it off; one kicking off later does not', () => {
    const late = [live('Bob', 'wins', SUNDAY, 1)];
    const waiting = moment => [{ picker: 'Bob', pick: { line: 'home' }, moment }];
    assert.deepStrictEqual(runs(site.recordWatchHits(history, late, waiting(SUNDAY), 16)), []);
    assert.strictEqual(runs(site.recordWatchHits(history, late, waiting(SUNDAY + 3 * HOUR), 16)).length, 1);
    assert.strictEqual(runs(site.recordWatchHits(history, late, [{ ...waiting(SUNDAY)[0], picker: 'Ann' }], 16)).length, 1);
});
check("a week's record waits for every pick in the week", () => {
    const old = [1, 2, 3].map(() => row('Ann', 2024, 1));
    const late = [1, 2, 3, 4].map(i => live('Bob', 'wins', SUNDAY, i));
    const week = undecided => site.recordWatchHits(old, late, undecided, 16).filter(h => h.title === 'Best line-pick week').map(h => [h.picker, h.display, h.breaks]);
    assert.deepStrictEqual(week([]), [['Bob', '4-0', true]]);
    assert.deepStrictEqual(week([{ picker: 'Bob', pick: { line: 'away' }, moment: SUNDAY + 9 * HOUR }]), []);
});
check('a game counts only from the fourth quarter, and a level one has no winner yet', () => {
    const game = (id, period, score) => ({ id, home: 'H', away: 'A', kickoff: '2026-12-27T18:00Z', live: { period, score } });
    board.games = [game(1, 1, [0, 3]), game(2, 3, [0, 3]), game(3, 4, [0, 3]), game(4, 5, [3, 3])];
    const p = { line: 'away', winner: 'away' };
    board.picks = { Ann: { 1: p, 2: p, 3: p, 4: p } };
    const { late, undecided } = site.recordWatchPicks(16);
    assert.deepStrictEqual(late.map(r => r.game.id), [3, 4]);
    assert.strictEqual(undecided.length, 3, 'the two early games, and the level one straight up');
    assert.deepStrictEqual(undecided[2].pick, { winner: 'away' });
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nAll passed');
