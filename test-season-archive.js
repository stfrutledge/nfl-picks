// Tests for the season archive: the worker's copy of a finished season, made
// after the Super Bowl out of the picks, lines and scores already stored.
//
// Losing or quietly changing a season's record is the failure that matters, so
// most of these are about what it refuses to do: call a season with a gap
// complete, write over a complete one, or swap an archive for a smaller one.
//
// Run with: node test-season-archive.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { seasonFile } = require('./scripts/save-season.js');

const SOURCE = fs.readFileSync(path.join(__dirname, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8');
const tmp = path.join(os.tmpdir(), `nfl-picks-archive-${process.pid}.mjs`);
fs.writeFileSync(tmp, SOURCE + '\nexport { runSeasonArchive, handleSeason, seasonToArchive };\n');

const TEAMS = ['Bills', 'Dolphins', 'Jets', 'Patriots', 'Chiefs', 'Raiders', 'Broncos', 'Chargers'];
const PEOPLE = ['Daniel', 'Dylan', 'Jason', 'Sean', 'Stephen'];
const HOUR = 3600000;
const AFTER = Date.parse('2027-02-15T12:00:00Z');   // the day after the Super Bowl

/** A small season: 4 games a week, then playoffs of 6, 4, 2 and 1. */
function makeWorld() {
    const world = { boards: {}, lines: {}, results: {}, picks: {}, cleared: {}, calls: [], sheetDown: false, superBowlWeek: 4 };
    for (let week = 1; week <= 22; week++) {
        const n = week <= 18 ? 4 : { 19: 6, 20: 4, 21: 2, 22: 1 }[week];
        const games = Array.from({ length: n }, (_, i) => ({
            id: String(week * 100 + i),
            // Six games need more than eight teams: make the names up.
            away: week <= 18 ? TEAMS[i * 2] : `A${i}`, home: week <= 18 ? TEAMS[i * 2 + 1] : `H${i}`,
            date: new Date(Date.parse('2026-09-10T00:20:00Z') + (week - 1) * 7 * 24 * HOUR + i * HOUR).toISOString(),
            awayScore: 20, homeScore: 24, status: 'STATUS_FINAL'
        }));
        world.boards[week] = games;
        const w = `2026_${week}`;
        world.lines[w] = {}; world.results[w] = {}; world.picks[w] = {};
        for (const g of games) {
            const key = `${g.away}_${g.home}`.toLowerCase();
            world.lines[w][key] = { spread: 3, favorite: 'home', overUnder: 44.5 };
            world.results[w][key] = { awayScore: 20, homeScore: 24 };
            for (const p of PEOPLE) (world.picks[w][p] ||= {})[key] = { line: 'home', winner: 'home', blazin: week <= 18, overUnder: '', totalLine: '', lineOutcome: '' };
            if (week <= 18) (world.picks[w].Cowherd ||= {})[key] = { line: 'home', winner: '', blazin: true, frozenAt: 'x', frozenSpread: 5, frozenFavorite: 'home' };
        }
    }
    return world;
}

let world;
globalThis.fetch = async url => {
    const u = new URL(String(url)), q = u.searchParams;
    world.calls.push(u.href);
    if (u.host === 'sheet.test') {
        if (world.sheetDown) return new Response(JSON.stringify({ error: 'timed out' }));
        const body = { allresults: { results: world.results }, allpicks: { picks: world.picks, cleared: world.cleared },
            spreads: { spreads: world.lines[q.get('week')] } }[q.get('action')];
        return new Response(JSON.stringify(body));
    }
    const playoffs = q.get('seasontype') === '3', espnWeek = Number(q.get('week'));
    // The Super Bowl is on world.superBowlWeek. ESPN answers a week past the
    // end with no season, week or games, only the calendar; 4 is the Pro Bowl
    // when the Super Bowl is on 5.
    const sb = world.superBowlWeek;
    const leagues = [{ calendar: [{ value: '3', entries: ['Wild Card', 'Divisional Round', 'Conference Championships',
        ...(sb === 5 ? ['Pro Bowl'] : []), 'Super Bowl'].map((label, i) => ({ label, value: String(i + 1) })) }] }];
    if (playoffs && espnWeek > sb) return new Response(JSON.stringify({ leagues, events: [] }));
    if (playoffs && espnWeek === 4 && sb === 5) {
        return new Response(JSON.stringify({ leagues, season: { year: Number(q.get('dates')) }, week: { number: 4 }, events: [{
            id: '999', date: '2027-02-03T01:00Z', status: { type: { name: 'STATUS_FINAL', completed: true } },
            competitions: [{ competitors: [
                { homeAway: 'away', score: '66', team: { displayName: 'NFC' } },
                { homeAway: 'home', score: '52', team: { displayName: 'AFC' } }] }] }] }));
    }
    const week = playoffs ? (espnWeek === sb ? 22 : espnWeek + 18) : espnWeek;
    return new Response(JSON.stringify({
        leagues, season: { year: Number(q.get('dates')) }, week: { number: espnWeek },
        events: world.boards[week].map(g => ({
            id: g.id, date: g.date, status: { type: { name: g.status, completed: g.status === 'STATUS_FINAL' } },
            competitions: [{ competitors: [
                { homeAway: 'away', score: String(g.awayScore), team: { displayName: `City ${g.away}` } },
                { homeAway: 'home', score: String(g.homeScore), team: { displayName: `City ${g.home}` } }] }]
        }))
    }));
};

const makeEnv = () => {
    const map = new Map();
    return { APPS_SCRIPT_URL: 'https://sheet.test/exec', NOTIFY_STATE: {
        map, get: async k => map.get(k) ?? null, put: async (k, v) => { map.set(k, v); }, delete: async k => { map.delete(k); } } };
};
const stored = env => JSON.parse(env.NOTIFY_STATE.map.get('season:2026') || 'null');

let failures = 0, total = 0;
async function check(name, fn) {
    total++;
    try { world = makeWorld(); await fn(); console.log(`  ok   ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message.split('\n').slice(0, 8).join(' | ')}`); }
}

(async () => {
    const { default: worker, runSeasonArchive, handleSeason, seasonToArchive } = await import(pathToFileURL(tmp).href);

    /** Cron runs 15 minutes apart until one does nothing; when it got to. */
    async function runAll(env, now = AFTER) {
        for (let i = 0; i < 40; i++, now += HOUR / 4) {
            world.calls = [];
            const out = await runSeasonArchive(env, now);
            assert.ok(world.calls.length <= 6, `${world.calls.length} requests in one run`);
            if (out.skipped) return { now, out };
        }
        throw new Error('never finished');
    }

    console.log('\nWhen');
    await check('last season from February, and never one that is a file in the repo', async () => {
        assert.strictEqual(seasonToArchive(Date.parse('2027-02-15')), 2026);
        assert.strictEqual(seasonToArchive(Date.parse('2027-12-15')), 2026, 'still, if it was missed');
        assert.strictEqual(seasonToArchive(Date.parse('2028-01-15')), 2026);
        assert.ok((await runSeasonArchive(makeEnv(), Date.parse('2026-12-29'))).skipped);
        assert.strictEqual(world.calls.length, 0);
    });
    await check('before the Super Bowl is final it waits, and stores no archive', async () => {
        const env = makeEnv();
        world.boards[22][0].status = 'STATUS_SCHEDULED'; delete world.results['2026_22']['a0_h0'];
        assert.strictEqual((await runSeasonArchive(env, AFTER)).waitingFor, 'the Super Bowl');
        assert.strictEqual((await runSeasonArchive(env, AFTER + HOUR)).skipped, 'waiting');
        assert.strictEqual(stored(env), null);
        world = makeWorld();
        await runAll(env, AFTER + 7 * HOUR);
        assert.strictEqual(stored(env).complete, true);
    });

    console.log('\nWhat it holds');
    await check('the whole season, in the shape of a historical file', async () => {
        const env = makeEnv();
        await runAll(env);
        const a = stored(env);
        assert.deepStrictEqual(a.missing, []);
        assert.deepStrictEqual(a.counts, { games: 85, lines: 85, results: 85, picks: 85 * 5 + 72 });
        assert.deepStrictEqual(Object.keys(a.games).map(Number), Array.from({ length: 22 }, (_, i) => i + 1));
        const g = a.games[1][0];
        assert.deepStrictEqual([g.id, g.away, g.home, g.spread, g.favorite, g.day, g.time], [1, 'Bills', 'Dolphins', 3, 'home', 'Wednesday', '8:20 PM ET']);
        assert.deepStrictEqual(a.results[1][1], { awayScore: 20, homeScore: 24, winner: 'home' });
        assert.deepStrictEqual(a.picks[1].Dylan.bills_dolphins, { line: 'home', winner: 'home', blazin: true });
    });
    await check('the Super Bowl after a Pro Bowl week: ESPN has it on 5', async () => {
        const env = makeEnv();
        world.superBowlWeek = 5;
        await runAll(env);
        const a = stored(env);
        assert.deepStrictEqual(a.missing, []);
        assert.deepStrictEqual(a.games[22].map(g => [g.away, g.home]), [['A0', 'H0']]);
    });
    await check('Cowherd: his record at his own number, and his picks kept apart', async () => {
        const env = makeEnv();
        await runAll(env);
        const a = stored(env);
        assert.deepStrictEqual(a.cowherd[1], { wins: 0, losses: 4, pushes: 0 }, '-5 and won by 4');
        assert.strictEqual(a.picks[1].Cowherd, undefined);
        assert.strictEqual(a.cowherdPicks[1].bills_dolphins.frozenSpread, 5);
    });
    await check("the sheet's score wins over ESPN's, and the difference is noted", async () => {
        const env = makeEnv();
        world.results['2026_3'].bills_dolphins = { awayScore: 30, homeScore: 24 };
        await runAll(env);
        assert.strictEqual(stored(env).results[3][1].winner, 'away');
        assert.ok(stored(env).notes.some(n => /Week 3 Bills @ Dolphins/.test(n)));
    });
    await check('a score the sheet never got is ESPN’s; a cancelled game does not hold the season up', async () => {
        const env = makeEnv();
        delete world.results['2026_4'].jets_patriots;
        world.boards[5][0].status = 'STATUS_CANCELED';
        await runAll(env);
        assert.strictEqual(stored(env).results[4][2].homeScore, 24);
        assert.strictEqual(stored(env).games[5].length, 3);
        assert.strictEqual(stored(env).complete, true);
    });
    await check('a pick’em is 0 and a cleared week is empty', async () => {
        const env = makeEnv();
        world.lines['2026_1'].bills_dolphins.spread = 0;
        world.cleared = { '2026_2': { Sean: true } };
        await runAll(env);
        assert.strictEqual(stored(env).games[1][0].spread, 0);
        assert.strictEqual(stored(env).complete, true);
        assert.strictEqual(stored(env).picks[2].Sean, undefined);
    });

    console.log('\nWhat it refuses');
    for (const [what, breakIt, expected] of [
        ['a missing line', w => { w.lines['2026_7'].bills_dolphins.spread = ''; }, /no line for Bills @ Dolphins/],
        ['a missing score', w => { delete w.results['2026_7'].bills_dolphins; w.boards[7][0].status = 'STATUS_POSTPONED'; }, /no score for Bills @ Dolphins/],
        ['a game ESPN left out', w => { w.boards[7].shift(); }, /Bills have 17 regular-season games, not 18/],
        ['a week with no picks', w => { delete w.picks['2026_7']; }, /no picks from anybody/],
        ['a short playoff round', w => { w.boards[20].pop(); }, /3 of 4 playoff games/]
    ]) {
        await check(`${what}: kept, but not complete; complete once it is there`, async () => {
            const env = makeEnv();
            breakIt(world);
            const { now, out } = await runAll(env);
            assert.strictEqual(out.skipped, 'waiting');
            assert.strictEqual(stored(env).complete, false);
            assert.ok(stored(env).missing.some(m => expected.test(m.what)), JSON.stringify(stored(env).missing));
            assert.throws(() => seasonFile(stored(env)), expected, 'and not saved as a file');
            world = makeWorld();
            await runAll(env, now + 7 * HOUR);
            assert.strictEqual(stored(env).complete, true);
        });
    }
    await check('a complete archive is never written again', async () => {
        const env = makeEnv();
        const { now } = await runAll(env);
        const before = env.NOTIFY_STATE.map.get('season:2026');
        world.picks = {}; world.results = {}; world.lines = {};
        await runAll(env, now + 24 * HOUR);
        env.NOTIFY_STATE.map.delete('season-status:2026');   // even with its status lost
        await runAll(env, now + 48 * HOUR);
        assert.strictEqual(env.NOTIFY_STATE.map.get('season:2026'), before);
    });
    await check('an incomplete one is not replaced by a build that holds less', async () => {
        const env = makeEnv();
        world.lines['2026_7'].bills_dolphins.spread = '';
        const { now } = await runAll(env);
        const before = stored(env).counts;
        world.picks = Object.fromEntries(Object.entries(world.picks).slice(0, 5));
        await runAll(env, now + 7 * HOUR);
        assert.deepStrictEqual(stored(env).counts, before);
    });
    await check('the sheet failing stores nothing, and the next run carries on', async () => {
        const env = makeEnv();
        world.sheetDown = true;
        await assert.rejects(runSeasonArchive(env, AFTER), /timed out/);
        assert.strictEqual(env.NOTIFY_STATE.map.size, 0);
        world.sheetDown = false;
        await runAll(env);
        assert.strictEqual(stored(env).complete, true);
    });
    await check('it only reads: no request writes to the sheet', () => {
        const at = SOURCE.indexOf('const FIRST_ARCHIVED_SEASON'), end = SOURCE.indexOf('const PREVIEWS', at);
        assert.ok(at > 0 && end > at);
        assert.ok(!/appsScriptPost|postToSheet|d1WriteSync|\.run\(|expirationTtl/.test(SOURCE.slice(at, end)));
    });

    console.log('\nReading it');
    const ask = (env, q, method = 'GET') => worker.fetch(new Request(`https://w.test/season${q}`, { method }), env, {});
    await check('/season serves it, 404 before there is one, and nothing but GET', async () => {
        const env = makeEnv();
        assert.strictEqual((await ask(env, '?season=2026')).status, 404);
        await runAll(env);
        const r = await ask(env, '?season=2026');
        assert.strictEqual((await r.json()).complete, true);
        assert.strictEqual(r.headers.get('Access-Control-Allow-Origin'), '*');
        assert.strictEqual((await ask(env, '?season=x')).status, 400);
        assert.strictEqual((await ask(env, '?season=2026', 'POST')).status, 405);
    });
    await check('saved as a file, it sets what the site reads', async () => {
        const env = makeEnv();
        await runAll(env);
        const window = {};
        new Function('window', seasonFile(stored(env)))(window);
        const { games, results, picks, cowherd } = stored(env);
        assert.deepStrictEqual(window.SEASON_2026_DATA, { games, results, picks });
        assert.deepStrictEqual(window.COWHERD_2026_RESULTS, cowherd);
    });
    await check('the site asks the worker only when there is no file, and takes only that season', async () => {
        const APP = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8').replace(/\r\n/g, '\n');   // a Windows checkout has CRLF
        const start = APP.indexOf('const FIRST_WORKER_ARCHIVE');
        const src = APP.slice(start, APP.indexOf('\n}\n', start) + 2);
        const site = (answer, window = {}) => ({ window, get: new Function('fetch', 'window', 'console', 'WORKER_PROXY_URL', src + '\nreturn fetchSeasonArchive;')(
            async () => { if (!answer) throw new Error('offline'); return { ok: true, json: async () => answer }; }, window, { warn() {} }, 'https://w.test') });
        const env = makeEnv();
        await runAll(env);
        const good = site(stored(env));
        assert.deepStrictEqual(Object.keys(await good.get(2026)), ['games', 'results', 'picks']);
        assert.ok(good.window.COWHERD_2026_RESULTS[1]);
        assert.strictEqual(await site(stored(env)).get(2027), null, 'another season’s archive');
        assert.strictEqual(await site(stored(env)).get(2025), null, 'a season that is a file');
        assert.strictEqual(await site(null).get(2026), null);
        assert.ok(APP.indexOf('await fetchSeasonArchive(season)') > APP.indexOf('script.onerror = async'), 'after the file');
    });

    fs.unlinkSync(tmp);
    console.log(`\n${failures ? `${failures} of ${total} CHECKS FAILED` : `all ${total} checks passed`}`);
    process.exit(failures ? 1 : 0);
})();
