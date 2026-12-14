#!/usr/bin/env node
/**
 * Which ESPN feed shows a play first, and how far behind the site is.
 *
 * A one-off measurement for the Live tab's "witching hour" work (December
 * 2026): during a game, every few seconds, read the same game from each
 * source below and log the moment each one first shows something new - a
 * score, a down and distance, a spot, a clock. At the end it prints, for each
 * source, how long after the fastest one it showed the same thing.
 *
 *   scoreboard        site.api.espn.com scoreboard, as the worker fetches it
 *   scoreboard-nocache  the same with a cache-busting query
 *   worker            the worker's /espn - what the phones actually get
 *   summary           the game summary (what /espn-live trims)
 *   core              sports.core.api.espn.com: the competition's status,
 *                     situation and both scores (the feed the page already
 *                     reads live odds from; it refuses Cloudflare)
 *
 * Usage (Node 18+, any machine that can reach ESPN):
 *   node scripts/measure-live-feeds.js                 games in progress now, or the next to start
 *   node scripts/measure-live-feeds.js --event 401772... --every 3 --minutes 240
 *   node scripts/measure-live-feeds.js --report live-feeds-<stamp>.jsonl
 *
 * It waits for kickoff if started early, stops when the game is final (or at
 * --minutes), and writes every change to live-feeds-<stamp>.jsonl as it goes,
 * so Ctrl-C loses nothing: run --report on the file afterwards. Reads only;
 * nothing is stored anywhere but that file.
 */

const fs = require('fs');

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const CORE = 'https://sports.core.api.espn.com/v2/sports/football/leagues/nfl';
const WORKER = 'https://nfl-picks-proxy.stfrutledge.workers.dev';
const TIMEOUT_MS = 8000;
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (live-feed timing)', Accept: 'application/json' };

// ---------------------------------------------------------------------------
// Each source reduced to one shape: { clock, period, status, away, home,
// down, distance, spot }. Fields a source does not carry are null and are
// never compared.

function fromScoreboardEvent(event) {
    const comp = event?.competitions?.[0];
    if (!comp) return null;
    const away = comp.competitors.find(c => c.homeAway === 'away');
    const home = comp.competitors.find(c => c.homeAway === 'home');
    const sit = comp.situation || {};
    return {
        status: event.status?.type?.name ?? null,
        period: event.status?.period ?? null,
        clock: event.status?.displayClock ?? null,
        away: num(away?.score),
        home: num(home?.score),
        down: Number.isFinite(sit.down) && sit.down > 0 ? sit.down : null,
        distance: Number.isFinite(sit.distance) ? sit.distance : null,
        spot: sit.possessionText || null
    };
}

function fromScoreboard(data, id) {
    const event = (data?.events || []).find(e => String(e.id) === String(id));
    return event ? fromScoreboardEvent(event) : null;
}

function fromSummary(data) {
    const comp = data?.header?.competitions?.[0];
    if (!comp) return null;
    const away = comp.competitors.find(c => c.homeAway === 'away');
    const home = comp.competitors.find(c => c.homeAway === 'home');
    const sit = data.situation || {};
    // The header may carry no clock and there may be no situation; the
    // latest play of the current drive has both, as of that play.
    const plays = data.drives?.current?.plays || [];
    const play = plays[plays.length - 1];
    const end = play?.end || {};
    const down = Number.isFinite(sit.down) ? sit.down : end.down;
    return {
        status: comp.status?.type?.name ?? null,
        period: comp.status?.period ?? play?.period?.number ?? null,
        clock: comp.status?.displayClock ?? play?.clock?.displayValue ?? null,
        away: num(away?.score),
        home: num(home?.score),
        down: Number.isFinite(down) && down > 0 ? down : null,
        distance: Number.isFinite(sit.distance) ? sit.distance : Number.isFinite(end.distance) ? end.distance : null,
        spot: sit.possessionText || end.possessionText || null
    };
}

function fromCore(status, situation, awayScore, homeScore) {
    if (!status) return null;
    return {
        status: status.type?.name ?? null,
        period: status.period ?? null,
        clock: status.displayClock ?? null,
        away: num(awayScore?.value ?? awayScore?.displayValue),
        home: num(homeScore?.value ?? homeScore?.displayValue),
        down: Number.isFinite(situation?.down) && situation.down > 0 ? situation.down : null,
        distance: Number.isFinite(situation?.distance) ? situation.distance : null,
        // Core's situation has no spot text, only the yard line (from the home goal).
        spot: null,
        yardLine: Number.isFinite(situation?.yardLine) ? situation.yardLine : null
    };
}

function num(v) {
    const n = Number(v);
    return v === undefined || v === null || v === '' || !Number.isFinite(n) ? null : n;
}

// What counts as "something new", each compared on its own so a feed that
// is quick on scores and slow on downs shows as exactly that.
const ASPECTS = {
    score: s => (s.away === null || s.home === null ? null : `${s.away}-${s.home}`),
    down: s => (s.down === null ? null : `${s.down}&${s.distance}`),
    clock: s => (s.clock === null ? null : `Q${s.period} ${s.clock}`),
    status: s => s.status
};

// ---------------------------------------------------------------------------
// Fetching

async function getJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const started = Date.now();
    try {
        const res = await fetch(url, { headers: HEADERS, signal: controller.signal, cache: 'no-store' });
        const text = await res.text();
        const ms = Date.now() - started;
        if (!res.ok) return { error: `HTTP ${res.status}`, ms, bytes: text.length };
        return { data: JSON.parse(text), ms, bytes: text.length, age: res.headers.get('age') };
    } catch (e) {
        return { error: e.name === 'AbortError' ? 'timeout' : e.message, ms: Date.now() - started };
    } finally {
        clearTimeout(timer);
    }
}

/** One round: every source for one game, in parallel. */
async function sample(id, teamIds) {
    const t = Date.now();
    const comp = `${CORE}/events/${id}/competitions/${id}`;
    const [sb, sbn, wk, sm, cs, ci, ca, ch] = await Promise.all([
        getJson(`${SITE}/scoreboard`),
        getJson(`${SITE}/scoreboard?_=${t}`),
        getJson(`${WORKER}/espn`),
        getJson(`${SITE}/summary?event=${id}`),
        getJson(`${comp}/status?_=${t}`),
        getJson(`${comp}/situation?_=${t}`),
        teamIds.away ? getJson(`${comp}/competitors/${teamIds.away}/score?_=${t}`) : { error: 'no team id' },
        teamIds.home ? getJson(`${comp}/competitors/${teamIds.home}/score?_=${t}`) : { error: 'no team id' }
    ]);
    const coreErr = cs.error || ci.error || ca.error || ch.error;
    return {
        scoreboard: wrap(sb, d => fromScoreboard(d, id)),
        'scoreboard-nocache': wrap(sbn, d => fromScoreboard(d, id)),
        worker: wrap(wk, d => fromScoreboard(d, id)),
        summary: wrap(sm, fromSummary),
        core: coreErr && !cs.data
            ? { error: coreErr, ms: Math.max(cs.ms || 0, ci.ms || 0) }
            : {
                state: fromCore(cs.data, ci.data, ca.data, ch.data),
                ms: Math.max(cs.ms, ci.ms || 0, ca.ms || 0, ch.ms || 0),
                bytes: (cs.bytes || 0) + (ci.bytes || 0) + (ca.bytes || 0) + (ch.bytes || 0),
                error: coreErr || undefined
            }
    };
}

function wrap(r, read) {
    if (r.error) return { error: r.error, ms: r.ms };
    let state = null;
    try { state = read(r.data); } catch (e) { return { error: `parse: ${e.message}`, ms: r.ms }; }
    return { state, ms: r.ms, bytes: r.bytes, age: r.age };
}

// ---------------------------------------------------------------------------
// Analysis: for each aspect, every distinct value a source showed and when it
// first showed it; each value's lag is that source's first sighting minus the
// earliest of any source. A value a source never showed (it skipped past it
// between polls) is left out rather than counted.

function analyse(records) {
    const firstSeen = {}; // aspect -> value -> source -> ms
    const perSource = {};
    records.forEach(rec => {
        if (rec.type !== 'sample') return;
        Object.entries(rec.sources).forEach(([source, r]) => {
            const ps = perSource[source] || (perSource[source] = { polls: 0, errors: 0, ms: [], bytes: [] });
            ps.polls++;
            if (r.error) ps.errors++;
            if (Number.isFinite(r.ms)) ps.ms.push(r.ms);
            if (Number.isFinite(r.bytes)) ps.bytes.push(r.bytes);
            if (!r.state) return;
            Object.entries(ASPECTS).forEach(([aspect, key]) => {
                const value = key(r.state);
                if (value === null || value === undefined) return;
                const byValue = firstSeen[aspect] || (firstSeen[aspect] = {});
                const bySource = byValue[value] || (byValue[value] = {});
                if (bySource[source] === undefined) bySource[source] = rec.at;
            });
        });
    });

    // What was already showing when the run began says nothing about speed.
    const firstSample = records.find(r => r.type === 'sample')?.at;
    const lags = {}; // aspect -> source -> [ms]
    const firsts = {}; // aspect -> source -> times it was (joint) first
    Object.entries(firstSeen).forEach(([aspect, byValue]) => {
        Object.values(byValue).forEach(bySource => {
            const times = Object.values(bySource);
            if (times.length < 2) return; // nothing to compare against
            const earliest = Math.min(...times);
            if (earliest === firstSample) return;
            Object.entries(bySource).forEach(([source, at]) => {
                ((lags[aspect] ||= {})[source] ||= []).push(at - earliest);
                if (at === earliest) (firsts[aspect] ||= {})[source] = ((firsts[aspect] ||= {})[source] || 0) + 1;
            });
        });
    });
    return { lags, firsts, perSource };
}

function pct(list, p) {
    if (!list.length) return null;
    const s = [...list].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
}

function report(records) {
    const { lags, firsts, perSource } = analyse(records);
    const sec = ms => (ms === null ? '-' : `${(ms / 1000).toFixed(1)}s`);
    const lines = [];
    const meta = records.find(r => r.type === 'start');
    if (meta) lines.push(`${meta.game} (event ${meta.event}), polled every ${meta.every}s`);
    lines.push('');
    lines.push('Behind the fastest source (median / 90th percentile / times first):');
    Object.keys(ASPECTS).forEach(aspect => {
        if (!lags[aspect]) return;
        lines.push(`  ${aspect}`);
        Object.entries(lags[aspect])
            .sort((a, b) => pct(a[1], 0.5) - pct(b[1], 0.5))
            .forEach(([source, list]) => {
                lines.push(`    ${source.padEnd(20)} ${sec(pct(list, 0.5)).padStart(6)} ${sec(pct(list, 0.9)).padStart(7)}   first ${firsts[aspect]?.[source] || 0} of ${list.length}`);
            });
    });
    lines.push('');
    lines.push('Per request (median round trip, median size, failures):');
    Object.entries(perSource).forEach(([source, s]) => {
        const kb = pct(s.bytes, 0.5);
        lines.push(`  ${source.padEnd(20)} ${sec(pct(s.ms, 0.5)).padStart(6)} ${kb === null ? '-' : `${Math.round(kb / 1024)} KB`.padStart(7)}   ${s.errors}/${s.polls} failed`);
    });
    return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The run

function args(argv) {
    const out = { every: 3, minutes: 240 };
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--event') out.event = argv[++i];
        else if (a === '--every') out.every = Math.max(1, Number(argv[++i]) || 3);
        else if (a === '--minutes') out.minutes = Number(argv[++i]) || 240;
        else if (a === '--report') out.report = argv[++i];
        else if (a === '--out') out.out = argv[++i];
    }
    return out;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The game to watch: the one named, else one in progress, else the next to start. */
async function chooseGame(eventId) {
    const r = await getJson(`${SITE}/scoreboard`);
    if (r.error) throw new Error(`Cannot read ESPN's scoreboard: ${r.error}`);
    const events = r.data.events || [];
    let event = eventId ? events.find(e => String(e.id) === String(eventId)) : null;
    if (!event && eventId) throw new Error(`Event ${eventId} is not on the current scoreboard`);
    if (!event) event = events.find(e => e.status?.type?.state === 'in');
    if (!event) {
        event = events.filter(e => e.status?.type?.state === 'pre')
            .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))[0];
    }
    if (!event) throw new Error('No game in progress or still to come on the current scoreboard');
    const comp = event.competitions[0];
    const team = side => comp.competitors.find(c => c.homeAway === side);
    return {
        id: event.id,
        name: event.name,
        kickoff: Date.parse(event.date),
        teamIds: { away: team('away')?.id, home: team('home')?.id }
    };
}

async function main() {
    const opts = args(process.argv);
    if (opts.report) {
        const records = fs.readFileSync(opts.report, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
        console.log(report(records));
        return;
    }

    const game = await chooseGame(opts.event);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const file = opts.out || `live-feeds-${stamp}.jsonl`;
    const write = rec => fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    console.log(`Watching ${game.name} (event ${game.id}), every ${opts.every}s. Log: ${file}`);

    const wait = game.kickoff - 5 * 60 * 1000 - Date.now();
    if (wait > 0) {
        console.log(`Kickoff ${new Date(game.kickoff).toLocaleString()}; waiting ${Math.round(wait / 60000)} min.`);
        await sleep(wait);
    }

    write({ type: 'start', at: Date.now(), event: game.id, game: game.name, every: opts.every });
    const stopAt = Date.now() + opts.minutes * 60 * 1000;
    const last = {}; // source -> JSON of its last state, to log changes only
    let stopping = false;
    process.on('SIGINT', () => { stopping = true; });

    let finalRounds = 0;
    while (!stopping && Date.now() < stopAt) {
        const at = Date.now();
        const sources = await sample(game.id, game.teamIds);
        // Only what changed goes in the log, plus failures, which matter too.
        const changed = {};
        Object.entries(sources).forEach(([source, r]) => {
            const sig = JSON.stringify(r.state ?? null);
            if (r.error || sig !== last[source]) changed[source] = r;
            if (!r.error) last[source] = sig;
        });
        if (Object.keys(changed).length) {
            write({ type: 'sample', at, sources: changed });
            const s = sources.scoreboard.state || sources.core.state;
            const ids = Object.keys(changed).join(', ');
            if (s) console.log(`${new Date(at).toLocaleTimeString()}  Q${s.period} ${s.clock}  ${s.away}-${s.home}  changed: ${ids}`);
        }
        // A few rounds past final, so the slow sources can catch up to it.
        const done = Object.values(sources).some(r => r.state?.status === 'STATUS_FINAL');
        if (done && ++finalRounds > 40) break;
        await sleep(Math.max(0, opts.every * 1000 - (Date.now() - at)));
    }

    write({ type: 'end', at: Date.now() });
    const records = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    console.log('\n' + report(records));
}

if (require.main === module) {
    main().catch(e => { console.error(e.message); process.exit(1); });
}

module.exports = { sample, chooseGame, fromScoreboard, fromSummary, fromCore, analyse, report, ASPECTS };
