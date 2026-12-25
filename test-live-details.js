// Tests for Live Game Details: the popup opened from a Live tab box on a game
// under way.
//
// Worth guarding: the worker's trim keeps each side by home/away (ESPN names
// teams by id), places win probability at each play's game time, keeps the
// drive in progress once and newest first, and survives an empty summary; the
// site reads who is covering at the board line (a pick'em included), counts
// game seconds through overtime, and is on on the live site
// (LIVE_DETAILS_ENABLED, since 6 December 2026).
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { fixedClock } = require('./fixed-clock');

const TEST_NOW = '2026-12-06T19:00:00Z';

const SOURCE = fs.readFileSync(path.join(__dirname, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8');
const tmp = path.join(os.tmpdir(), `nfl-picks-live-details-${process.pid}.mjs`);
fs.writeFileSync(tmp, SOURCE + '\nexport { trimLiveSummary, liveElapsed, liveOdds };\n');

// The app's Settings > Stream delay, in seconds, as the site's bridge reads it.
let appStreamDelay = 0;
let appStreamDelayReads = 0;

function loadSite(kept = null, fetcher = async () => ({ ok: false, json: async () => ({}) })) {
    const el = () => ({
        style: {}, dataset: {}, innerHTML: '',
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {}, addEventListener() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => []
    });
    const store = new Map(kept ? [['nfl_stream_history', JSON.stringify(kept)]] : []);
    const env = {
        localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k), key: i => [...store.keys()][i] ?? null, get length() { return store.size; } },
        document: {
            addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
            createElement: el, head: { appendChild() {} },
            body: { appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: {}, fetch: fetcher,
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 }, alert() {}, confirm: () => false,
        addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    env.NFLPicksApp = { streamDelay: () => { appStreamDelayReads++; return appStreamDelay; } };
    // The live site's address: LIVE_DETAILS_ENABLED must read false here.
    env.location = { search: '', hostname: 'stfrutledge.github.io' };
    const snapshot = `const HISTORICAL_DATA_SEASON = 0; const HISTORICAL_GAMES = {}; const HISTORICAL_RESULTS = {}; const HISTORICAL_PICKS = {};`;
    const fn = new Function('window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia', 'Date', 'location',
        fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8') + '\n' + snapshot + '\n'
        + fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8')
        + `;return ({ liveCoverState, liveGameSeconds, homeSpreadBadge, ballYardsFromAway, fieldDiagramHtml, gameTimeLabel, moneylineText, liveEntryFromEvent, LIVE_DETAILS_ENABLED, isLiveStretch, NFL_GAMES_BY_WEEK, CURRENT_NFL_WEEK,
            recordLiveSnapshot, appStreamSync, appStreamSyncGames, applyStreamDelay, delayedLiveScores, getLiveGameStatus, getGameResult, liveGameRank, renderBlazinGameBox, liveSummaries, liveSummaryData, preloadDelayedSummaries, streamDelayText, streamDelayMs, liveOddsFromCore, liveNowPanelHtml });`);
    return fn(env.window, env.document, env.localStorage, env.navigator, env.fetch, env.console,
        env.performance, env.alert, env.confirm, env.addEventListener, env.matchMedia, fixedClock(TEST_NOW), env.location);
}

const text = html => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// A summary in ESPN's shape, cut down: Chiefs (id 12) at Rams (id 14).
const KC = { id: '12', displayName: 'Kansas City Chiefs' };
const LAR = { id: '14', displayName: 'Los Angeles Rams' };
const espnPlay = (id, q, clock, text, extra = {}) => ({
    id, text, period: { number: q }, clock: { displayValue: clock }, type: { text: 'Rush' },
    start: { shortDownDistanceText: '1st & 10', possessionText: 'KC 25' }, statYardage: 4,
    awayScore: 0, homeScore: 0, scoringPlay: false, ...extra
});
const SUMMARY = {
    header: { competitions: [{
        status: { type: { state: 'in', shortDetail: '10:12 - 2nd', completed: false } },
        competitors: [
            { homeAway: 'home', team: LAR, score: '7', linescores: [{ displayValue: '7' }, { displayValue: '0' }] },
            { homeAway: 'away', team: KC, score: '3', linescores: [{ displayValue: '0' }, { displayValue: '3' }] }
        ]
    }] },
    drives: {
        previous: [
            { description: '6 plays, 75 yards, 3:10', displayResult: 'Touchdown', isScore: true, team: LAR,
                start: { text: 'LAR 25', period: { number: 1 }, clock: { displayValue: '15:00' } },
                plays: [espnPlay('1', 1, '15:00', 'Kickoff'), espnPlay('2', 1, '11:50', 'TD run', { scoringPlay: true, homeScore: 7 })] },
            { description: '3 plays, 5 yards', displayResult: 'Punt', team: KC,
                start: { text: 'KC 25', period: { number: 2 }, clock: { displayValue: '11:00' } },
                plays: [espnPlay('3', 2, '11:00', 'Run for 5')] }
        ],
        current: { description: '1 play, 4 yards', team: LAR,
            start: { text: 'LAR 30', period: { number: 2 }, clock: { displayValue: '10:30' } },
            plays: [espnPlay('4', 2, '10:30', 'Run for 4')] }
    },
    scoringPlays: [{ team: LAR, period: { number: 1 }, clock: { displayValue: '11:50' }, type: { text: 'Rushing Touchdown' },
        text: 'K.Williams 2 Yd Run', awayScore: 0, homeScore: 7 }],
    boxscore: {
        teams: [
            { team: KC, statistics: [{ name: 'totalYards', label: 'Total Yards', displayValue: '120' }, { name: 'notShown', displayValue: 'x' }] },
            { team: LAR, statistics: [{ name: 'totalYards', label: 'Total Yards', displayValue: '160' }] }
        ],
        players: [{ team: KC, statistics: [{ name: 'passing', labels: ['C/ATT', 'YDS'], athletes: [
            { athlete: { shortName: 'P. Mahomes', headshot: { href: 'https://a.espncdn.com/x.png' } }, stats: ['8/12', '96'] },
            { athlete: { shortName: 'Backup', headshot: { href: 'https://evil.example/x.png' } }, stats: ['0/0', '0'] },
            { athlete: { shortName: 'Third' }, stats: ['0/0', '0'] }
        ] }, { name: 'kicking', labels: [], athletes: [] }] }]
    },
    winprobability: [{ playId: '1', homeWinPercentage: 0.55 }, { playId: '2', homeWinPercentage: 0.672 }, { playId: 'gone', homeWinPercentage: 0.1 }],
    pickcenter: [{ provider: { name: 'DraftKings' }, details: 'LAR -2.5', spread: -2.5, overUnder: 44.5,
        awayTeamOdds: { moneyLine: 120 }, homeTeamOdds: { moneyLine: -140 } }]
};

let failures = 0, total = 0;
async function test(name, fn) {
    total++;
    try { await fn(); console.log(`  ok   ${name}`); }
    catch (error) { failures++; console.log(`  FAIL ${name}\n       ${error.message}`); }
}

(async () => {
    const worker = await import(pathToFileURL(tmp).href);
    const site = loadSite();

    await test('trim: sides by home/away, quarters and scores', () => {
        const out = worker.trimLiveSummary(SUMMARY);
        assert.deepStrictEqual(out.away, { team: 'Chiefs', score: 3, quarters: [0, 3] });
        assert.deepStrictEqual(out.home, { team: 'Rams', score: 7, quarters: [7, 0] });
        assert.strictEqual(out.state, 'in');
        assert.strictEqual(out.completed, false);
    });

    await test('trim: drives newest first, the one in progress marked and kept once', () => {
        const out = worker.trimLiveSummary(SUMMARY);
        assert.deepStrictEqual(out.drives.map(d => [d.side, d.current, d.result]),
            [['home', true, ''], ['away', false, 'Punt'], ['home', false, 'Touchdown']]);
        assert.strictEqual(out.drives[2].score, true);
        assert.strictEqual(out.drives[2].plays[1].scoring, true);
        // ESPN sometimes repeats the current drive as the last of `previous`.
        const repeated = JSON.parse(JSON.stringify(SUMMARY));
        repeated.drives.previous.push(repeated.drives.current);
        assert.strictEqual(worker.trimLiveSummary(repeated).drives.length, 3);
    });

    await test('trim: win probability placed at each play, unknown plays dropped', () => {
        const out = worker.trimLiveSummary(SUMMARY);
        assert.deepStrictEqual(out.probability, [[0, 55], [190, 67.2]]);
    });

    await test('trim: chosen team stats, leaders capped, headshots only from ESPN', () => {
        const out = worker.trimLiveSummary(SUMMARY);
        assert.deepStrictEqual(out.stats, [{ label: 'Total Yards', away: '120', home: '160' }]);
        const passing = out.players.away.passing;
        assert.strictEqual(passing.rows.length, 2);
        assert.strictEqual(passing.rows[0].headshot, 'https://a.espncdn.com/x.png');
        assert.strictEqual(passing.rows[1].headshot, '');
        assert.strictEqual(out.players.away.kicking, undefined);
    });

    await test('trim: the line, and an empty summary', () => {
        assert.deepStrictEqual(worker.trimLiveSummary(SUMMARY).odds, {
            provider: 'DraftKings', live: false, details: 'LAR -2.5', spread: -2.5, total: 44.5,
            awayMoneyline: 120, homeMoneyline: -140, kickoff: null
        });
        const empty = worker.trimLiveSummary(null);
        assert.deepStrictEqual([empty.drives, empty.scoring, empty.stats, empty.probability, empty.odds], [[], [], [], [], null]);
    });

    await test('trim: the live line, with the pre-game line as the kickoff line', () => {
        // ESPN's odds feed in a game (SF @ NYG, 6 December 2026): DraftKings'
        // pre-game item with its closing numbers, then the live one.
        const core = { items: [
            { provider: { id: '100', name: 'DraftKings' }, details: 'SF -7', spread: 7, overUnder: 47.5,
              awayTeamOdds: { moneyLine: -330 }, homeTeamOdds: { moneyLine: 266 } },
            { provider: { id: '200', name: 'DraftKings - Live Odds' }, details: 'SF -5.5', spread: 5.5, overUnder: 55.5,
              awayTeamOdds: { moneyLine: -276 }, homeTeamOdds: { moneyLine: 201 } }
        ] };
        assert.deepStrictEqual(worker.trimLiveSummary(SUMMARY, core).odds, {
            provider: 'DraftKings - Live Odds', live: true, details: 'SF -5.5', spread: 5.5, total: 55.5,
            awayMoneyline: -276, homeMoneyline: 201,
            kickoff: { spread: 7, total: 47.5, awayMoneyline: -330, homeMoneyline: 266 }
        });
        // The page reads the feed itself (ESPN refuses the worker): same line.
        assert.deepStrictEqual(site.liveOddsFromCore(core), worker.trimLiveSummary(SUMMARY, core).odds);
        // Before the live item appears, the worker's line stands.
        const before = { provider: 'DraftKings', live: false };
        assert.strictEqual(site.liveOddsFromCore({ items: [core.items[0]] }, before), before);
    });

    await test('game seconds through the quarters and overtime', () => {
        assert.strictEqual(worker.liveElapsed(1, '15:00'), 0);
        assert.strictEqual(worker.liveElapsed(2, '10:00'), 1200);
        assert.strictEqual(worker.liveElapsed(4, '0:00'), 3600);
        assert.strictEqual(worker.liveElapsed(5, '5:00'), 3900);
        assert.strictEqual(site.liveGameSeconds(3, '7:30'), 2250);
        assert.strictEqual(site.liveGameSeconds(5, '10:00'), 3600);
    });

    await test('who is covering the board line', () => {
        const game = { away: 'Chiefs', home: 'Rams', spread: 2.5, favorite: 'home' };
        assert.deepStrictEqual(site.liveCoverState(game, 3, 7), { side: 'home', by: 1.5 });
        assert.deepStrictEqual(site.liveCoverState(game, 7, 7), { side: 'away', by: 2.5 });
        const three = { ...game, spread: 3 };
        assert.deepStrictEqual(site.liveCoverState(three, 7, 10), { side: null, by: 0 });
        // A pick'em is a line: whoever leads covers.
        assert.deepStrictEqual(site.liveCoverState({ ...game, spread: 0 }, 10, 3), { side: 'away', by: 7 });
        // No line, no answer.
        assert.strictEqual(site.liveCoverState({ ...game, spread: null }, 3, 7), null);
    });

    await test('a home spread reads from the favourite', () => {
        const game = { away: 'Chiefs', home: 'Rams' };
        assert.match(text(site.homeSpreadBadge(game, -2.5)), /LAR -2\.5/);
        assert.match(text(site.homeSpreadBadge(game, 1.5)), /KC -1\.5/);
        assert.strictEqual(site.homeSpreadBadge(game, 0), 'PK');
        assert.strictEqual(site.moneylineText(120), '+120');
        assert.strictEqual(site.moneylineText(-140), '-140');
    });

    await test('the scoreboard entry carries timeouts, the last play and win probability', () => {
        const { entry } = site.liveEntryFromEvent({
            id: '1',
            status: { type: { name: 'STATUS_IN_PROGRESS', shortDetail: '10:12 - 2nd' }, period: 2, displayClock: '10:12' },
            competitions: [{
                competitors: [
                    { homeAway: 'home', team: { id: '14', displayName: 'Los Angeles Rams' }, score: '7', linescores: [{ value: 7 }, { value: 0 }] },
                    { homeAway: 'away', team: { id: '12', displayName: 'Kansas City Chiefs' }, score: '3', linescores: [{ value: 0 }, { value: 3 }] }
                ],
                situation: { possession: '14', possessionText: 'LAR 30', homeTimeouts: 3, awayTimeouts: 2,
                    lastPlay: { text: 'Run for 4', probability: { homeWinPercentage: 0.672 } } }
            }]
        });
        assert.deepStrictEqual([entry.possessionText, entry.lastPlay, entry.homeWinPct, entry.homeTimeouts, entry.awayTimeouts],
            ['LAR 30', 'Run for 4', 0.672, 3, 2]);
        assert.deepStrictEqual([entry.awayQuarters, entry.homeQuarters], [[0, 3], [7, 0]]);
    });

    await test('the ball is placed from the spot, away goal line on the left', () => {
        const game = { away: 'Chiefs', home: 'Rams' };
        // The spot names its side; ESPN's yardLine counts from the home goal line.
        assert.strictEqual(site.ballYardsFromAway(game, { possessionText: 'KC 26' }), 26);
        assert.strictEqual(site.ballYardsFromAway(game, { possessionText: 'LAR 33' }), 67);
        assert.strictEqual(site.ballYardsFromAway(game, { possessionText: '50' }), 50);
        assert.strictEqual(site.ballYardsFromAway(game, { possessionText: '', yardLine: 74 }), 26);
        assert.strictEqual(site.ballYardsFromAway(game, {}), null);
        // No ball, no field.
        assert.strictEqual(site.fieldDiagramHtml(game, { possessionText: 'KC 26' }), '');
        assert.match(site.fieldDiagramHtml(game, { possession: 'away', possessionText: 'KC 26', distance: 10 }), /gd-field-gain/);
    });

    await test('the win probability readout names the game clock', () => {
        assert.strictEqual(site.gameTimeLabel(0), 'Q1 15:00');
        assert.strictEqual(site.gameTimeLabel(1350), 'Q2 7:30');
        assert.strictEqual(site.gameTimeLabel(3599), 'Q4 0:01');
        assert.strictEqual(site.gameTimeLabel(3600), 'OT 10:00');
        assert.strictEqual(site.gameTimeLabel(3900), 'OT 5:00');
    });

    await test('Live is the default tab from Sunday\'s first kickoff until the last game ends', () => {
        // Thursday 8:15 PM ET, Sunday 1 PM and 4:25 PM ET, Monday 8:15 PM ET.
        const games = [
            { away: 'Bears', home: 'Packers', day: 'Thursday', kickoff: '2026-12-04T01:15:00Z', status: 'STATUS_FINAL' },
            { away: 'Lions', home: 'Falcons', day: 'Sunday', kickoff: '2026-12-06T18:00:00Z' },
            { away: 'Rams', home: 'Chiefs', day: 'Sunday', kickoff: '2026-12-06T21:25:00Z' },
            { away: 'Jets', home: 'Bills', day: 'Monday', kickoff: '2026-12-08T01:15:00Z' }
        ];
        site.NFL_GAMES_BY_WEEK[site.CURRENT_NFL_WEEK] = games;
        const at = iso => site.isLiveStretch(Date.parse(iso));
        assert.strictEqual(at('2026-12-04T02:00:00Z'), false, 'a lone Thursday night game');
        assert.strictEqual(at('2026-12-06T17:59:00Z'), false, 'Sunday before 1 PM');
        assert.strictEqual(at('2026-12-06T18:00:00Z'), true, 'Sunday 1 PM');
        assert.strictEqual(at('2026-12-07T15:00:00Z'), true, 'Monday, the night game still to play');
        games.forEach(g => { g.status = 'STATUS_FINAL'; });
        assert.strictEqual(at('2026-12-08T05:00:00Z'), false, 'every game over');
    });

    await test('a day of two or more games is Live from its first kickoff until its last game ends', () => {
        // 2026 week 16: Thursday night, three on Christmas Day, two on Saturday, then Sunday.
        const game = (day, kickoff) => ({ away: 'Rams', home: 'Bills', day, kickoff });
        const thu = game('Thursday', '2026-12-25T01:15:00Z');
        const fri = ['2026-12-25T18:00:00Z', '2026-12-25T21:30:00Z', '2026-12-26T01:15:00Z'].map(k => game('Friday', k));
        const sat = ['2026-12-26T21:30:00Z', '2026-12-27T01:00:00Z'].map(k => game('Saturday', k));
        const sun = game('Sunday', '2026-12-27T18:00:00Z');
        site.NFL_GAMES_BY_WEEK[site.CURRENT_NFL_WEEK] = [thu, ...fri, ...sat, sun];
        const at = iso => site.isLiveStretch(Date.parse(iso));
        const over = (...games) => games.forEach(g => { g.status = 'STATUS_FINAL'; });

        assert.strictEqual(at('2026-12-25T02:00:00Z'), false, 'a lone Thursday night game');
        over(thu);
        assert.strictEqual(at('2026-12-25T17:59:00Z'), false, 'Friday before the first kickoff');
        assert.strictEqual(at('2026-12-25T18:00:00Z'), true, 'Friday 1 PM');
        over(fri[0], fri[1]);
        assert.strictEqual(at('2026-12-26T01:00:00Z'), true, 'between games, the night one still to come');
        fri[2].status = 'STATUS_IN_PROGRESS';
        assert.strictEqual(at('2026-12-26T06:00:00Z'), true, 'a long night game still being played');
        over(fri[2]);
        assert.strictEqual(at('2026-12-26T04:30:00Z'), false, 'Friday over');
        assert.strictEqual(at('2026-12-26T21:30:00Z'), true, 'Saturday 4:30 PM');
        over(sat[0]);
        assert.strictEqual(at('2026-12-27T04:59:00Z'), true, 'Saturday night');
        assert.strictEqual(at('2026-12-27T06:00:00Z'), false, 'a game that never goes final does not hold it');
        assert.strictEqual(at('2026-12-27T18:00:00Z'), true, 'Sunday as before');
    });

    await test("the app's stream delay shows each scoreboard that much later", () => {
        const g = { id: 'g1', espnId: '777', away: 'Lions', home: 'Falcons', kickoff: '2026-12-06T18:00:00Z' };
        const board = (status, a, h) => ({ 'Detroit Lions@Atlanta Falcons': {
            espnId: '777', awayTeam: 'Detroit Lions', homeTeam: 'Atlanta Falcons', status,
            awayScore: a, homeScore: h, completed: status === 'STATUS_FINAL' } });
        assert.strictEqual(site.streamDelayMs(), 0, 'no delay set: real time');
        appStreamDelay = 47;
        assert.strictEqual(site.streamDelayMs(), 47000, 'to the second, as a sync sets it');
        appStreamDelay = 60;
        const t0 = Date.parse('2026-12-06T19:00:00Z');
        site.recordLiveSnapshot(board('STATUS_IN_PROGRESS', 7, 0), t0);
        site.recordLiveSnapshot(board('STATUS_IN_PROGRESS', 14, 0), t0 + 30000);
        site.recordLiveSnapshot(board('STATUS_FINAL', 21, 0), t0 + 60000);
        const stored = { g1: { winner: 'away', awayScore: 21, homeScore: 0 } };

        assert.strictEqual(site.delayedLiveScores(t0 + 30000).catchingUp, true, 'nothing a minute old yet');
        site.applyStreamDelay(t0 + 30000);
        assert.strictEqual(site.getLiveGameStatus(g).held, true, 'so the game is held');
        assert.strictEqual(site.getGameResult(g, stored), null, 'and its result waits');
        assert.strictEqual(site.liveGameRank(g, stored), 0, 'listed with the games being played, not Upcoming');
        const box = site.renderBlazinGameBox({ game: g, sides: { away: [], home: [] } }, stored);
        assert.match(box, /after your 1 min delay/);
        assert.match(box, /data-live="true"/);
        assert.doesNotMatch(box, /lb-col-score/, 'and no score');

        site.applyStreamDelay(t0 + 95000);
        assert.strictEqual(site.getLiveGameStatus(g).awayScore, 14, 'a minute behind');
        assert.strictEqual(site.getGameResult(g, stored), null, "the sheet's final waits for the stream");

        site.applyStreamDelay(t0 + 125000);
        assert.strictEqual(site.getGameResult(g, stored).awayScore, 21, 'then the final shows');

        // Grading reads the delay already applied: asking the app is a blocking
        // native call, and thousands of them froze the popup's Picks tab.
        const before = appStreamDelayReads;
        for (let i = 0; i < 100; i++) { site.getGameResult(g, stored); site.getLiveGameStatus(g); }
        assert.strictEqual(appStreamDelayReads, before, 'no native call a game');

        appStreamDelay = 0;
        site.applyStreamDelay(t0 + 61000);
        assert.strictEqual(site.getLiveGameStatus(g).completed, true, 'no delay: the newest');
    });

    await test('a reload keeps the scoreboards already waiting out the delay', () => {
        const g = { id: 'g1', espnId: '777', away: 'Lions', home: 'Falcons', kickoff: '2026-12-06T18:00:00Z', status: 'STATUS_IN_PROGRESS', awayScore: 21, homeScore: 0 };
        const board = a => ({ x: { espnId: '777', status: 'STATUS_IN_PROGRESS', awayScore: a, homeScore: 0 } });
        const now = Date.parse(TEST_NOW);
        appStreamDelay = 30;
        try {
            const again = loadSite([{ at: now - 3600000, scores: board(3) }, { at: now - 40000, scores: board(7) }, { at: now - 10000, scores: board(14) }]);
            assert.strictEqual(again.getLiveGameStatus(g).awayScore, 7, 'the one 30 seconds old shows at once');
            again.recordLiveSnapshot(board(21), now);
            assert.strictEqual(again.getLiveGameStatus(g).awayScore, 7, 'and the newest still waits');
            const old = loadSite([{ at: now - 3600000, scores: board(3) }]);
            assert.strictEqual(old.getLiveGameStatus(g).held, true, "an hour-old one is dropped, and the schedule's own score is not shown");
        } finally { appStreamDelay = 0; }
    });

    await test('with a delay, plays and stats are fetched before the popup is opened', async () => {
        const board = status => ({
            a: { espnId: '777', status, completed: status === 'STATUS_FINAL' },
            b: { espnId: '888', status: 'STATUS_SCHEDULED' }
        });
        const now = Date.parse(TEST_NOW), asked = [];
        const fetcher = async url => {
            if (String(url).includes('/espn-live')) asked.push(String(url).split('event=')[1]);
            return { ok: true, json: async () => ({ drives: [] }) };
        };
        const settle = () => new Promise(done => setTimeout(done, 20));
        const live = loadSite(null, fetcher);
        live.recordLiveSnapshot(board('STATUS_IN_PROGRESS'), now);
        live.preloadDelayedSummaries();
        await settle();
        assert.deepStrictEqual(asked, [], 'no delay: only the open game is fetched');

        appStreamDelay = 30;
        try {
            live.preloadDelayedSummaries();
            await settle();
            assert.deepStrictEqual(asked, ['777'], 'the game under way, not the one to come');
            assert.strictEqual(live.liveSummaryData('777'), null, 'not shown before its time');
            live.liveSummaries.get('777').history.unshift({ at: now - 40000, data: { old: true } });
            assert.strictEqual(live.liveSummaryData('777').old, true, 'the copy old enough is');
            live.recordLiveSnapshot(board('STATUS_FINAL'), now - 40000);
            live.applyStreamDelay(now);
            assert.ok(live.liveSummaryData('777').drives, 'over on the delayed scoreboard: the newest');
        } finally { appStreamDelay = 0; }
    });

    await test('sync to my stream: the delay is how long ago the app was sent that clock', () => {
        const live = loadSite();
        const t0 = Date.parse(TEST_NOW);
        const at = (secs, period, clock, extra = {}) => live.recordLiveSnapshot({
            a: { espnId: '777', awayTeam: 'Packers', homeTeam: 'Bears', status: 'STATUS_IN_PROGRESS', period, clock, ...extra },
            b: { espnId: '888', status: 'STATUS_SCHEDULED' }
        }, t0 + secs * 1000);
        at(0, 1, '3:00');
        at(30, 1, '2:30');      // ran the whole time
        at(60, 1, '2:20');      // then stopped
        at(90, 1, '2:20');
        at(120, 2, '15:00');
        assert.deepStrictEqual(live.appStreamSyncGames().games, [{ id: '777', name: 'Packers @ Bears' }]);
        const sync = (q, clock, pressed) => live.appStreamSync('777', q, clock, t0 + pressed * 1000);
        assert.deepStrictEqual(sync(1, '2:45', 60), { ok: true, seconds: 45 }, 'between two scoreboards');
        assert.deepStrictEqual(sync(1, '2:30', 60), { ok: true, seconds: 30 }, 'on one');
        assert.deepStrictEqual(sync(1, '2:20', 100), { ok: true, seconds: 60 }, 'the clock stopped between: the earliest it can have been, never short');
        assert.deepStrictEqual(sync(1, '0:00', 130), { ok: true, seconds: 10 }, "a quarter's end is the next one's start");
        assert.deepStrictEqual(sync(1, '2:45', 10), { ok: true, seconds: 0 }, 'a stream ahead of ESPN has no delay');
        assert.deepStrictEqual(sync(2, '14:00', 130), { wait: true }, 'not there yet');
        assert.match(sync(1, '3:30', 60).message, /long enough/, 'before the app was watching');
        at(600, 2, '10:00');
        assert.match(sync(2, '14:00', 610).message, /was closed/, 'a gap too wide to say');
        assert.match(sync(1, '2:45', 700).message, /10 minutes/);
    });

    await test('the line section: live, with no live line, and gone once final', () => {
        const g = { id: 'g9', away: 'Chargers', home: 'Buccaneers', spread: 3, favorite: 'home', overUnder: 45.5 };
        const kickoff = { spread: -3, total: 45.5, awayMoneyline: 130, homeMoneyline: -155 };
        const panel = (odds, final) => site.liveNowPanelHtml(g, { odds }, { inProgress: !final, final, score: side => ({ away: 17, home: 25 })[side], detail: {} });
        const live = panel({ provider: 'DraftKings - Live Odds', live: true, spread: -6, total: 47.5, awayMoneyline: 200, homeMoneyline: -250, kickoff }, false);
        assert.match(live, /Live line/);
        assert.match(text(live), /Kickoff Now/);
        // ESPN's summary line, as the worker sends it with no live line in the feed.
        const summary = { provider: 'DraftKings', live: false, spread: -6, total: 45.5, awayMoneyline: 190, homeMoneyline: -230, kickoff: null };
        const quiet = panel(summary, false);
        assert.match(quiet, /no live line right now/);
        assert.doesNotMatch(text(quiet.slice(quiet.indexOf("gd-live-line"))), /Now|Latest/, 'only the Kickoff column');
        assert.match(text(quiet), /TB -3/, 'at the line as the game began');
        assert.doesNotMatch(panel(summary, true), /gd-live-line/, 'no line section once the game is over');
    });

    await test('on on the live site', () => {
        assert.strictEqual(site.LIVE_DETAILS_ENABLED, true);
    });

    fs.unlinkSync(tmp);
    console.log(`\n${total - failures}/${total} passed`);
    process.exit(failures ? 1 : 0);
})();
