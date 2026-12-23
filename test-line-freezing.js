// Tests for freezing a pick at its line.
//
// By default a pick stores a SIDE, never a number, so it is graded against
// whatever the spread is when it is scored - take Seahawks -3 on Tuesday and a
// move to -6.5 by Sunday re-prices you silently. A player may instead freeze a
// game, which snapshots the current line onto the pick and makes that game
// final.
//
// Two rules this guards especially:
//   - a card can only be frozen once it is complete
//   - freezing freezes the Blazin' star too, so it must never leave a picker
//     unable to reach five
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { fixedClock } = require('./fixed-clock');

// The app's clock: inside 2026 week 5, the week these tests pick in. Off the
// real clock, once the season passed week 5 every game here was a past week's
// and locked, and the freeze checks all answered 'Game has already started'.
const TEST_NOW = '2026-10-07T16:00:00Z';

const APP = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const PARSER = fs.readFileSync(path.join(__dirname, 'parser.js'), 'utf8');
const SHEET = fs.readFileSync(path.join(__dirname, 'google-apps-script-simple.js'), 'utf8');
const STYLES = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');

/**
 * Every selector in styles.css that mentions `token`, comments stripped.
 * Nested blocks are fine: only the text before a '{' is read as a selector.
 */
function selectorsMentioning(token) {
    // Strip /* ... */ comments, then harvest the text before every '{'.
    let css = '', rest = STYLES;
    for (;;) {
        const open = rest.indexOf('/*');
        if (open === -1) { css += rest; break; }
        css += rest.slice(0, open);
        const close = rest.indexOf('*/', open + 2);
        if (close === -1) break;
        rest = rest.slice(close + 2);
    }

    const found = [];
    let from = 0;
    for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (ch !== '{' && ch !== '}') continue;
        if (ch === '{') {
            css.slice(from, i).split(',').forEach(sel => {
                const s = sel.trim();
                if (s && !s.startsWith('@') && s.includes(token)) found.push(s);
            });
        }
        from = i + 1;
    }
    return found;
}

/* ------------------------------------------------------------------ app.js */

/** A node stub complete enough for renderGames to run against. */
function node() {
    return {
        innerHTML: '', textContent: '', className: '', style: {}, disabled: false, title: '',
        dataset: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
        addEventListener() {}, closest: () => null, querySelector: () => null,
        querySelectorAll: () => [], getAttribute: () => null, focus() {}, click() {}
    };
}

function makeAppEnv({ confirms = true, withDom = false, freezeButtons = [] } = {}) {
    const store = new Map();
    const toasts = [];
    const posts = [];
    const prompts = [];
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
            getElementById: () => (withDom ? node() : null),
            querySelector: () => (withDom ? node() : null),
            querySelectorAll: sel => (sel === '.freeze-btn' ? freezeButtons : []),
            createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, remove() {} }),
            head: { appendChild: () => {} },
            body: { appendChild: () => {}, classList: { add() {}, remove() {}, toggle() {} } },
            documentElement: { setAttribute() {}, classList: { add() {}, remove() {} } }
        },
        navigator: { clipboard: null },
        fetch: async (url, opts) => {
            const body = opts && opts.body ? JSON.parse(opts.body) : null;
            if (body) posts.push(body);
            return { ok: true, json: async () => ({ success: true }), text: async () => '{"success":true}' };
        },
        setTimeout,
        clearTimeout,
        // renderGames starts the per-game countdown timers; a live interval
        // would keep the process alive for ever once a card has rendered.
        setInterval: () => 0,
        clearInterval: () => {},
        console: { log() {}, warn() {}, error() {}, info() {} },
        performance: { now: () => 0 },
        alert() {},
        confirm: msg => { prompts.push(String(msg)); return confirms; },
        addEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener() {} })
    };
    env.window = env;
    env.globalThis = env;

    const snapshot = `
        const HISTORICAL_DATA_SEASON = 2026;
        const HISTORICAL_GAMES = {};
        const HISTORICAL_RESULTS = {};
        const HISTORICAL_PICKS = {};
    `;
    // showToast is a function declaration in the same scope, so the binding can
    // be reassigned after load - shadowing it with a const collides.
    // A page that has read the Backup sheet: until then syncs are held (see
    // backupMergedOnce in app.js), and these checks are about the payload.
    const exports = `;backupMergedOnce = true;
    const TEST_TOASTS = [];
    showToast = (m, t) => TEST_TOASTS.push({ message: m, type: t });
    return ({
        MAX_BLAZIN_PICKS, PICKERS,
        lineForPick, atsWinnerForPick, isPickFrozen, isCardComplete,
        blazinReachableAfterFreezing, freezeEligibility, freezableGames,
        applyFreeze, freezeGameByKey, freezeAllCompleteGames,
        describeLine, describeLineForSide,
        calculateStatsForWeeks, standingsFromComputed, pickKey, countBlazinPicks,
        renderGames, renderSuperBowlSummary,
        isConfirmSuppressed, suppressConfirm, requestConfirmation,
        handlePickSelect, updateFreezeControls, loadSeasonData, CURRENT_SEASON,
        syncPicksToGoogleSheets,
        exportHistoricalData: window.exportHistoricalData,
        NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK,
        __toasts: () => TEST_TOASTS,
        __state: () => ({ allPicks }),
        __setState: s => {
            if ('allPicks' in s) allPicks = s.allPicks;
            if ('currentWeek' in s) currentWeek = s.currentWeek;
            if ('currentPicker' in s) currentPicker = s.currentPicker;
        }
    });`;
    const fn = new Function(
        'window', 'document', 'localStorage', 'navigator', 'fetch', 'console',
        'performance', 'alert', 'confirm', 'addEventListener', 'matchMedia', 'Date',
        PARSER + '\n' + snapshot + '\n' + APP + exports
    );
    const api = fn(env.window, env.document, env.localStorage, env.navigator,
        (...a) => env.fetch(...a), env.console, env.performance, env.alert,
        env.confirm, env.addEventListener, env.matchMedia, fixedClock(TEST_NOW));
    return { api, posts, prompts, toasts: () => api.__toasts() };
}

// Home favoured by 3 unless overridden.
function game(id, away, home, extra = {}) {
    return { id, away, home, spread: 3, favorite: 'home', day: 'Sun', time: '1:00 PM',
        kickoff: '2099-01-01T18:00:00Z', ...extra };
}

const WEEK = 5;

function setup({ games, picks = {}, week = WEEK, confirms = true, withDom = false, freezeButtons = [] } = {}) {
    const h = makeAppEnv({ confirms, withDom, freezeButtons });
    h.api.NFL_GAMES_BY_WEEK[week] = games;
    h.api.__setState({
        currentWeek: week, currentPicker: 'Stephen',
        allPicks: { [week]: { Stephen: { ...picks } } }
    });
    return h;
}

/** Six games so the five-star cap can actually be reached. */
function sixGames() {
    return [
        game(1, 'Rams', 'Seahawks'), game(2, 'Bills', 'Chiefs'), game(3, 'Jets', 'Dolphins'),
        game(4, 'Bears', 'Packers'), game(5, 'Giants', 'Eagles'), game(6, 'Saints', 'Falcons')
    ];
}
const complete = extra => ({ line: 'home', winner: 'home', ...extra });

/* ------------------------------------------ google-apps-script-simple.js */

const HEADER = ['Timestamp', 'Week', 'Picker', 'Game', 'Away Team', 'Home Team',
    'Away Spread', 'Home Spread', 'Line Pick', 'Winner Pick', 'Blazin',
    'O/U Pick', 'O/U Line', 'Line Outcome', 'Winner Outcome', 'O/U Outcome', 'Frozen At'];

function loadSheet(rows) {
    const SpreadsheetApp = {
        getActiveSpreadsheet: () => ({
            getSheetByName: name => (name === 'Backup' ? {
                getDataRange: () => ({ getValues: () => rows }),
                getRange: () => ({ setValues() {}, setValue() {}, setFontWeight() {}, getValues: () => [[]] }),
                appendRow() {}
            } : null),
            insertSheet: () => ({
                getDataRange: () => ({ getValues: () => [] }),
                getRange: () => ({ setValues() {}, setValue() {}, setFontWeight() {}, getValues: () => [[]] }),
                appendRow() {}
            })
        })
    };
    return new Function('SpreadsheetApp', 'ContentService', 'Logger',
        SHEET + ';return { getAllPicks, foldPickRow, lineFromRow, readPickRow };')(
        SpreadsheetApp,
        { createTextOutput: () => ({ setMimeType: () => ({}) }), MimeType: { JSON: 'json' } },
        { log() {} });
}

function sheetRow(ts, week, picker, key, away, home, awaySpread, homeSpread, line, winner, frozenAt) {
    return [ts, week, picker, key, away, home, awaySpread, homeSpread, line || '', winner || '',
        '', '', '', '', '', '', frozenAt || ''];
}

/* ----------------------------------------------------------------- runner */

/**
 * Fail rather than hang. An await that never settles does not throw: node just
 * runs out of work and exits 0, skipping every check after it and reporting
 * success. That is how a broken loadSeasonData looked like a passing suite.
 */
function withTimeout(promise, ms, what) {
    let timer;
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms);
        })
    ]);
}

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { await fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
function section(name) { console.log(`\n${name}`); }

(async () => {

section('Only a complete card can be frozen');

await check('a card with only a line pick cannot be frozen', async () => {
    const h = setup({ games: sixGames(), picks: { rams_seahawks: { line: 'home' } } });
    const e = h.api.freezeEligibility(h.api.NFL_GAMES_BY_WEEK[WEEK][0]);
    assert.strictEqual(e.canFreeze, false);
    assert.match(e.reason, /Make all picks/);
});

await check('line + winner is complete enough in the regular season', async () => {
    const h = setup({ games: sixGames(), picks: { rams_seahawks: complete() } });
    assert.strictEqual(h.api.freezeEligibility(h.api.NFL_GAMES_BY_WEEK[WEEK][0]).canFreeze, true);
});

await check('a Blazin star is not required for completeness', async () => {
    // It is capped at five a week, so most cards will never carry one.
    const h = setup({ games: sixGames(), picks: { rams_seahawks: complete() } });
    assert.strictEqual(h.api.isCardComplete(h.api.NFL_GAMES_BY_WEEK[WEEK][0], complete(), WEEK), true);
});

await check('the playoffs also require an over/under pick', async () => {
    const g = game(1, 'Rams', 'Seahawks', { overUnder: 44.5 });
    const h = setup({ games: [g], picks: { rams_seahawks: complete() }, week: 19 });
    assert.strictEqual(h.api.isCardComplete(g, complete(), 19), false);
    assert.strictEqual(h.api.isCardComplete(g, complete({ overUnder: 'over' }), 19), true);
});

await check('freezing without a line is refused', async () => {
    // Freezing at an absent spread would store undefined and push for ever.
    const g = game(1, 'Rams', 'Seahawks', { spread: undefined });
    const h = setup({ games: [g], picks: { rams_seahawks: complete() } });
    const e = h.api.freezeEligibility(g);
    assert.strictEqual(e.canFreeze, false);
    assert.match(e.reason, /No line available/);
});

section('A frozen pick keeps its own number');

await check('the line moving does not re-price a frozen pick', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() } });
    h.api.applyFreeze(games[0]);                    // frozen at -3

    games[0].spread = 7;                            // line moves after the freeze
    games[0].completed = true;
    games[0].awayScore = 10;
    games[0].homeScore = 15;                        // home by 5

    const line = h.api.standingsFromComputed(h.api.calculateStatsForWeeks(WEEK, WEEK), 'line');
    assert.deepStrictEqual(
        { w: line.Stephen.wins, l: line.Stephen.losses, p: line.Stephen.pushes },
        { w: 1, l: 0, p: 0 }, 'home by 5 covers the frozen -3');
});

await check('a riding pick does re-price when the line moves', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() } });  // not frozen

    games[0].spread = 7;
    games[0].completed = true;
    games[0].awayScore = 10;
    games[0].homeScore = 15;                        // home by 5, short of -7

    const line = h.api.standingsFromComputed(h.api.calculateStatsForWeeks(WEEK, WEEK), 'line');
    assert.strictEqual(line.Stephen.losses, 1, 'graded against the current -7');
});

await check('a favourite flip is honoured by the frozen line', async () => {
    const games = [game(1, 'Rams', 'Seahawks', { spread: 1.5, favorite: 'home' })];
    const h = setup({ games, picks: { rams_seahawks: { line: 'away', winner: 'away' } } });
    h.api.applyFreeze(games[0]);                    // frozen: Seahawks -1.5

    games[0].favorite = 'away';                     // line crosses zero
    games[0].spread = 2.5;
    games[0].completed = true;
    games[0].awayScore = 20;
    games[0].homeScore = 19;                        // away by 1

    const line = h.api.standingsFromComputed(h.api.calculateStatsForWeeks(WEEK, WEEK), 'line');
    assert.strictEqual(line.Stephen.wins, 1, 'away +1.5 covers a 1-point win');
});

await check('freezing records the line and marks the pick frozen', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() } });
    const frozen = h.api.applyFreeze(games[0]);
    assert.strictEqual(frozen.frozenSpread, 3);
    assert.strictEqual(frozen.frozenFavorite, 'home');
    assert.ok(frozen.frozenAt, 'carries a timestamp');
    assert.strictEqual(h.api.isPickFrozen(frozen), true);
});

section("Freezing must not strand the Blazin' 5 allocation");

await check('a freeze that would make five stars unreachable is refused', async () => {
    // Six games, no stars yet: freezing two leaves four candidates, so the
    // second freeze is the one that makes five impossible.
    const games = sixGames();
    const picks = {};
    games.forEach(g => { picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(); });
    const h = setup({ games, picks });

    h.api.applyFreeze(games[0]);
    const e = h.api.freezeEligibility(games[1]);
    assert.strictEqual(e.canFreeze, false);
    assert.match(e.reason, /Blazin/);
});

await check('with all five stars placed, freezing is unrestricted', async () => {
    const games = sixGames();
    const picks = {};
    games.forEach((g, i) => {
        picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(i < 5 ? { blazin: true } : {});
    });
    const h = setup({ games, picks });
    games.forEach(g => assert.strictEqual(h.api.freezeEligibility(g).canFreeze, true, g.home));
});

await check('a star is not lost when its game is frozen', async () => {
    const games = sixGames();
    const picks = {};
    games.forEach((g, i) => {
        picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(i < 5 ? { blazin: true } : {});
    });
    const h = setup({ games, picks });

    assert.strictEqual(h.api.countBlazinPicks(WEEK, 'Stephen'), 5);
    h.api.applyFreeze(games[0]);   // freezing a game that carries a star
    assert.strictEqual(h.api.countBlazinPicks(WEEK, 'Stephen'), 5, 'the star survives the freeze');
    assert.ok(h.api.blazinReachableAfterFreezing([], WEEK, 'Stephen') >= h.api.MAX_BLAZIN_PICKS,
        'and five remain reachable');
});

await check('the playoffs have no Blazin constraint', async () => {
    const games = [game(1, 'Rams', 'Seahawks', { overUnder: 44.5 })];
    const h = setup({ games, picks: { rams_seahawks: complete({ overUnder: 'over' }) }, week: 19 });
    assert.strictEqual(h.api.freezeEligibility(games[0], 19, 'Stephen').canFreeze, true);
});

section('Freeze all');

await check('is blocked until all five stars are placed', async () => {
    const games = sixGames();
    const picks = {};
    games.forEach(g => { picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(); });
    const h = setup({ games, picks });

    assert.strictEqual(h.api.freezeAllCompleteGames(), false);
    assert.match(h.toasts().pop().message, /Blazin/);
});

await check('freezes the complete games and reports the incomplete ones', async () => {
    const games = sixGames();
    const picks = {};
    games.forEach((g, i) => {
        const key = `${g.away.toLowerCase()}_${g.home.toLowerCase()}`;
        // Five starred and complete; the last two left half-picked.
        picks[key] = i < 4 ? complete({ blazin: true }) : (i === 4 ? complete({ blazin: true }) : { line: 'home' });
    });
    const h = setup({ games, picks });

    assert.strictEqual(h.api.freezeAllCompleteGames(), true);
    const state = h.api.__state().allPicks[WEEK].Stephen;
    assert.strictEqual(h.api.isPickFrozen(state.rams_seahawks), true);
    assert.strictEqual(h.api.isPickFrozen(state.saints_falcons), false, 'incomplete, still riding');
    assert.match(h.toasts().pop().message, /Locked 5 picks. 1 incomplete/);
});

await check('does nothing when the user declines the confirm', async () => {
    const games = sixGames();
    const picks = {};
    games.forEach((g, i) => {
        picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(i < 5 ? { blazin: true } : {});
    });
    const h = setup({ games, picks, confirms: false });
    assert.strictEqual(h.api.freezeAllCompleteGames(), false);
    assert.strictEqual(h.api.isPickFrozen(h.api.__state().allPicks[WEEK].Stephen.rams_seahawks), false);
});

section('A freeze survives the round trip');

await check('the whole-week sync carries the frozen line', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() } });
    h.api.applyFreeze(games[0]);
    games[0].spread = 9;                            // line moves before the sync

    await h.api.syncPicksToGoogleSheets(false);
    const row = h.posts.find(p => p.picks).picks.find(p => p.gameId === 'rams_seahawks');
    assert.ok(row.frozenAt, 'the freeze is sent');
    assert.strictEqual(row.homeSpread, -3, 'the spread columns carry the FROZEN line, not the new one');
});

await check('the archive keeps the frozen fields', async () => {
    // exportHistoricalData is a field whitelist - anything not copied is lost.
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() }, week: 1 });
    h.api.NFL_GAMES_BY_WEEK[1] = games;
    h.api.__setState({ currentWeek: 1, allPicks: { 1: { Stephen: { rams_seahawks: complete() } } } });
    h.api.applyFreeze(games[0], 1, 'Stephen');

    const dump = h.api.exportHistoricalData();
    const text = typeof dump === 'string' ? dump : JSON.stringify(dump);
    assert.match(text, /frozenAt/, 'frozenAt survives archiving');
    assert.match(text, /frozenSpread/);
});

section('The Lock button tracks the picks');

// The bug this exists for: renderGames computes each Lock button once, and
// handlePickSelect updates individual buttons rather than re-rendering, so
// the Lock button kept its draw-time state. Picking, deselecting and picking
// again left it stuck.

function clickPick(api, game, pickType, team) {
    api.handlePickSelect({
        preventDefault() {}, stopPropagation() {},
        currentTarget: {
            dataset: {
                gameId: String(game.id),
                pickKey: `${game.away.toLowerCase()}_${game.home.toLowerCase()}`,
                pickType, team
            },
            classList: { add() {}, remove() {}, contains: () => false }
        }
    });
}

await check('eligibility recovers after pick, deselect, pick again', async () => {
    const games = sixGames();
    const h = setup({ games });
    const game = games[0];

    // Home is the favourite, so this auto-picks the winner too - clicking the
    // winner as well would toggle it straight back off.
    clickPick(h.api, game, 'line', 'home');
    assert.strictEqual(h.api.freezeEligibility(game).canFreeze, true, 'after picking');

    clickPick(h.api, game, 'line', 'home');    // deselect
    assert.strictEqual(h.api.freezeEligibility(game).canFreeze, false, 'while incomplete');

    clickPick(h.api, game, 'line', 'home');    // pick again
    assert.strictEqual(h.api.freezeEligibility(game).canFreeze, true,
        'must be lockable again');
});

await check('a fully deselected game leaves no phantom pick behind', async () => {
    // pickedSpread/pickedFavorite are bookkeeping, not picks; if they linger
    // the game still looks picked to everything downstream.
    const games = sixGames();
    const h = setup({ games });

    clickPick(h.api, games[0], 'line', 'away');   // away is the underdog: no auto-winner
    assert.ok(h.api.__state().allPicks[WEEK].Stephen.rams_seahawks, 'pick exists');

    clickPick(h.api, games[0], 'line', 'away');   // deselect it again
    assert.strictEqual(
        h.api.__state().allPicks[WEEK].Stephen.rams_seahawks, undefined,
        'the entry is gone, not left holding pickedSpread');
});

await check('updateFreezeControls refreshes button state in place', async () => {
    const games = sixGames();
    const btn = { dataset: { pickKey: 'rams_seahawks' }, disabled: true, title: '' };
    const h = setup({ games, freezeButtons: [btn] });

    // No manual refresh: handlePickSelect must update the buttons itself.
    clickPick(h.api, games[0], 'line', 'home');   // auto-picks the winner too
    assert.strictEqual(btn.disabled, false, 'enabled once the card is complete');

    clickPick(h.api, games[0], 'line', 'home');   // deselect
    assert.strictEqual(btn.disabled, true, 'disabled again once incomplete');
    assert.match(btn.title, /Make all picks/);
});

section("Don't show this again");

// With no DOM the modal is absent and requestConfirmation falls back to the
// native confirm(), which the harness drives via `confirms`. That is what
// makes suppression observable here.

await check('nothing is suppressed by default', async () => {
    const h = setup({ games: sixGames() });
    assert.strictEqual(h.api.isConfirmSuppressed('lockPick'), false);
});

await check('a suppressed dialog runs its action without asking', async () => {
    const h = setup({
        games: sixGames(),
        picks: { rams_seahawks: complete() },
        confirms: false        // would decline if it were asked
    });
    h.api.suppressConfirm('lockPick');

    h.api.freezeGameByKey('rams_seahawks');
    assert.strictEqual(
        h.api.isPickFrozen(h.api.__state().allPicks[WEEK].Stephen.rams_seahawks), true,
        'locked without a prompt');
});

await check('an unsuppressed dialog still asks', async () => {
    const h = setup({
        games: sixGames(),
        picks: { rams_seahawks: complete() },
        confirms: false
    });
    h.api.freezeGameByKey('rams_seahawks');
    assert.strictEqual(
        h.api.isPickFrozen(h.api.__state().allPicks[WEEK].Stephen.rams_seahawks), false,
        'declined, so nothing was locked');
});

await check('suppression is per dialog, not global', async () => {
    const h = setup({ games: sixGames() });
    h.api.suppressConfirm('lockPick');
    assert.strictEqual(h.api.isConfirmSuppressed('lockPick'), true);
    assert.strictEqual(h.api.isConfirmSuppressed('somethingElse'), false);
});

await check('locking the whole week is never suppressible', async () => {
    // It finalises everything at once, so it should always ask.
    const games = sixGames();
    const picks = {};
    games.forEach((g, i) => {
        picks[`${g.away.toLowerCase()}_${g.home.toLowerCase()}`] = complete(i < 5 ? { blazin: true } : {});
    });
    const h = setup({ games, picks, confirms: false });
    h.api.suppressConfirm('lockPick');

    h.api.freezeAllCompleteGames();
    assert.strictEqual(
        h.api.isPickFrozen(h.api.__state().allPicks[WEEK].Stephen.rams_seahawks), false,
        'still asked, and was declined');
});

section('History can load the season in progress');

await check('loadSeasonData resolves for the current season', async () => {
    // It used to return null here, because it looked for an archive file that
    // does not exist until the season is over - so History showed an error.
    const games = sixGames();
    const h = setup({ games });
    const data = await withTimeout(
        h.api.loadSeasonData(h.api.CURRENT_SEASON), 3000, 'loadSeasonData');

    assert.ok(data, 'must not be null - History reports a failure if it is');
    assert.ok(data.games && data.games[WEEK], 'and must carry the week list');
    assert.strictEqual(data.isLive, true);
});

await check('a season arriving as a string still resolves', async () => {
    // <select> values are strings, and '2026' === 2026 is false. That sent the
    // current season past its branch into the archive loader, which 404s on a
    // historical-<year>.js that does not exist until the season is over.
    const games = sixGames();
    const h = setup({ games });
    const data = await withTimeout(
        h.api.loadSeasonData(String(h.api.CURRENT_SEASON)), 3000, 'loadSeasonData(string)');

    assert.ok(data, 'a string season must resolve the same as a number');
    assert.strictEqual(data.isLive, true);
});

section('The card renders');

// The bug this exists for: the frozen-state consts were declared BELOW the
// card-class list that reads them, so renderGames threw 'Cannot access
// frozen before initialization' on every render and the app showed
// "Failed to Load Data". Every other test exercised the scoring engine
// directly and never rendered a card, so nothing caught it.

await check('renderGames does not throw with a riding pick', async () => {
    const h = setup({
        games: sixGames(),
        picks: { rams_seahawks: complete() },
        withDom: true
    });
    h.api.renderGames();
});

await check('renderGames does not throw with a frozen pick', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() }, withDom: true });
    h.api.applyFreeze(games[0]);
    h.api.renderGames();
});

await check('renderGames does not throw when the line has drifted', async () => {
    const games = sixGames();
    const h = setup({
        games,
        picks: { rams_seahawks: complete({ pickedSpread: 3, pickedFavorite: 'home' }) },
        withDom: true
    });
    games[0].spread = 7;   // moved since the pick
    h.api.renderGames();
});

await check('renderSuperBowlSummary does not throw with a frozen pick', async () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() }, withDom: true });
    h.api.applyFreeze(games[0]);
    h.api.renderSuperBowlSummary();
});

section('A line is described from the side the picker took');

await check('the favourite reads as the favourite', async () => {
    const h = setup({ games: sixGames() });
    const g = h.api.NFL_GAMES_BY_WEEK[WEEK][0];   // Rams @ Seahawks, home -3
    assert.strictEqual(h.api.describeLineForSide(g, 'home'), 'Seahawks -3');
});

await check('the underdog reads as the underdog, not the other team', async () => {
    const h = setup({ games: sixGames() });
    const g = h.api.NFL_GAMES_BY_WEEK[WEEK][0];
    assert.strictEqual(h.api.describeLineForSide(g, 'away'), 'Rams +3');
});

await check('an away favourite flips the same way', async () => {
    const h = setup({ games: [game(1, 'Rams', 'Seahawks', { favorite: 'away', spread: 6.5 })] });
    const g = h.api.NFL_GAMES_BY_WEEK[WEEK][0];
    assert.strictEqual(h.api.describeLineForSide(g, 'away'), 'Rams -6.5');
    assert.strictEqual(h.api.describeLineForSide(g, 'home'), 'Seahawks +6.5');
});

await check('a pick’em still names the team', async () => {
    const h = setup({ games: [game(1, 'Rams', 'Seahawks', { spread: 0 })] });
    const g = h.api.NFL_GAMES_BY_WEEK[WEEK][0];
    assert.strictEqual(h.api.describeLineForSide(g, 'away'), "Rams Pick'em");
});

await check('no line, and no side, both still answer', async () => {
    const h = setup({ games: [game(1, 'Rams', 'Seahawks', { spread: null })] });
    const g = h.api.NFL_GAMES_BY_WEEK[WEEK][0];
    assert.strictEqual(h.api.describeLineForSide(g, 'away'), 'no line');
    // Nothing picked yet: fall back to naming the favourite.
    const h2 = setup({ games: sixGames() });
    assert.strictEqual(
        h2.api.describeLineForSide(h2.api.NFL_GAMES_BY_WEEK[WEEK][0], undefined),
        'Seahawks -3');
});

await check('the lock dialog quotes the pick, not the favourite', async () => {
    // Took the underdog: the prompt has to say "Rams +3", not "Seahawks -3".
    const h = setup({
        games: sixGames(),
        picks: { rams_seahawks: { line: 'away', winner: 'away' } },
        confirms: false
    });
    h.api.freezeGameByKey('rams_seahawks');
    assert.strictEqual(h.prompts.length, 1, 'it asked');
    assert.ok(h.prompts[0].includes('at Rams +3?'), h.prompts[0]);
    assert.ok(!h.prompts[0].includes('Seahawks -3'), h.prompts[0]);
});

section('Nothing scores a pick against the market line');

await check('there is no game-only ATS helper left to reach for', () => {
    // Every panel that scored a pick used to call calculateATSWinner(game,
    // result), which reads the line off the GAME - so a locked pick and every
    // Cowherd pick were graded at a number they were not playing, and the
    // panels disagreed with the standings and with the card's own colouring.
    //
    // All of them go through atsWinnerForPick() now, which leaves the old
    // helper dead. Deleting it is what stops the bug returning: it was the
    // shorter and more obvious-looking of the two to reach for.
    assert.doesNotMatch(APP, /function calculateATSWinner\s*\(/,
        'calculateATSWinner is back - score picks with atsWinnerForPick instead');
    assert.ok(/function calculateATSWinnerFrom\s*\(/.test(APP),
        'the shared arithmetic underneath is still there');
});

await check('a locked pick scores at its own number everywhere', () => {
    const games = sixGames();
    const h = setup({ games, picks: { rams_seahawks: complete() } });
    // Locked at the -3 on the board, then the line moves to -10.
    h.api.applyFreeze(games[0]);
    games[0].spread = 10;

    // Seahawks win by 4: covers the -3 it was locked at, not the -10 now up.
    const result = { awayScore: 20, homeScore: 24, winner: 'home' };
    const pick = h.api.__state().allPicks[WEEK].Stephen.rams_seahawks;
    assert.strictEqual(h.api.atsWinnerForPick(games[0], pick, result), 'home');
});

section('A locked pick stops looking special once the game starts');

await check('no .pick-frozen rule can reach a card that has kicked off', async () => {
    // .game-locked and .game-final own a started card outright: the grey
    // background, the 0.75 opacity and the blue FINAL stripe. A .pick-frozen
    // rule that still matches there overrides one of them and the card comes
    // out looking unlike every other finished game.
    const rules = selectorsMentioning('.pick-frozen');
    assert.ok(rules.length > 0, 'found the frozen-card rules at all');
    const leaks = rules.filter(sel => !sel.includes(':not(.game-locked)'));
    assert.deepStrictEqual(leaks, [], 'still painting a started card: ' + leaks.join(' | '));
});

section('The sheet reader treats a freeze as final');

await check('a frozen row outranks a later unfrozen one', async () => {
    // The whole-week snapshot means a stale tab can re-sync an unfrozen copy.
    const api = loadSheet([HEADER,
        sheetRow('2026-09-08T10:00:00Z', '2026_5', 'Stephen', 'rams_seahawks', 'Rams', 'Seahawks',
            3, -3, 'Seahawks', 'Seahawks', '2026-09-08T10:00:00Z'),
        sheetRow('2026-09-09T10:00:00Z', '2026_5', 'Stephen', 'rams_seahawks', 'Rams', 'Seahawks',
            7, -7, 'Seahawks', 'Seahawks', '')
    ]);
    const pick = api.getAllPicks().picks['2026_5'].Stephen.rams_seahawks;
    assert.ok(pick.frozenAt, 'still frozen');
    assert.strictEqual(pick.frozenSpread, 3, 'kept the frozen number, not the later -7');
    assert.strictEqual(pick.frozenFavorite, 'home');
});

await check('an unfrozen game is unaffected by the rule', async () => {
    const api = loadSheet([HEADER,
        sheetRow('2026-09-08T10:00:00Z', '2026_5', 'Stephen', 'bills_chiefs', 'Bills', 'Chiefs',
            3, -3, 'Chiefs', 'Chiefs', ''),
        sheetRow('2026-09-09T10:00:00Z', '2026_5', 'Stephen', 'bills_chiefs', 'Bills', 'Chiefs',
            3, -3, 'Bills', 'Bills', '')
    ]);
    const pick = api.getAllPicks().picks['2026_5'].Stephen.bills_chiefs;
    assert.strictEqual(pick.line, 'away', 'newest row wins as before');
    assert.strictEqual(pick.frozenAt, undefined);
});

await check('the favourite is recovered from the signed spread columns', async () => {
    const api = loadSheet([HEADER]);
    assert.deepStrictEqual(api.lineFromRow({ awaySpread: 3, homeSpread: -3 }), { spread: 3, favorite: 'home' });
    assert.deepStrictEqual(api.lineFromRow({ awaySpread: -2.5, homeSpread: 2.5 }), { spread: 2.5, favorite: 'away' });
});

if (failures > 0) {
    console.log(`\n${failures} of ${total} CHECKS FAILED\n`);
    process.exit(1);
}
console.log(`\nALL ${total} CHECKS PASSED\n`);
// Rendering a card schedules timers inside app.js, which would otherwise keep
// the process alive after the suite has finished. Exit explicitly.
process.exit(0);

})();
