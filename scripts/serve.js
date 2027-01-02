// Serves the site from this folder on http://localhost:8000, for testing a
// change before it goes live: in a browser here, or in the Android app with
// Admin Settings > Load the site from this PC (phone plugged in by USB, then
// `adb reverse tcp:8000 tcp:8000`).
//
// Run with: node scripts/serve.js
//
// localhost never writes picks (LOCAL_READ_ONLY in app.js), so testing here
// can't change anyone's picks. Nor can it change a playoff bracket: those are
// kept here, in memory (see bracket()). Guesses and everything else the worker
// does are real.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 8000;
const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

// /espn-live, answered here by the worker's own trimLiveSummary over ESPN's
// game summary, so Live Game Details can be tried on a real game before the
// worker carrying it is deployed. The site asks here only on localhost.
const ESPN_SUMMARY = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary';
let worker = null;
async function workerCode() {
    if (worker) return worker;
    // The worker is an ES module with no exports for these; a copy that
    // exports them is imported from the temp folder, once.
    const os = require('os');
    const { pathToFileURL } = require('url');
    const copy = path.join(os.tmpdir(), `nfl-picks-serve-worker-${process.pid}.mjs`);
    fs.writeFileSync(copy, fs.readFileSync(path.join(ROOT, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8')
        + '\nexport { trimLiveSummary, handleBracket, fetchBracketStandings, bracketSeeds };\n');
    return worker = await import(pathToFileURL(copy).href);
}

async function espnLive(req, res) {
    const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    const event = new URL(req.url, 'http://localhost').searchParams.get('event') || '';
    if (!/^\d{4,12}$/.test(event)) return send(400, { error: 'Give event=<ESPN event id>' });
    try {
        const { trimLiveSummary } = await workerCode();
        const headers = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' };
        const r = await fetch(`${ESPN_SUMMARY}?event=${event}`, { headers });
        if (!r.ok) return send(502, { error: `ESPN answered ${r.status}` });
        // ESPN's odds feed, for DraftKings' live line, as the worker reads it.
        let coreOdds = null;
        try {
            const o = await fetch(`https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events/${event}/competitions/${event}/odds`, { headers });
            if (o.ok) coreOdds = await o.json();
        } catch { /* the line before kickoff, then */ }
        send(200, trimLiveSummary(await r.json(), coreOdds));
    } catch (error) {
        send(500, { error: error.message });
    }
}

// /bracket, answered by the worker's own code over a store in memory, so a
// bracket filled in here reaches nobody and is gone when this stops. The seeds
// and games are ESPN's, or with ?demo= made up: bracket (to fill in,
// with ESPN's seeds as they stand today),
// bracket-live (the divisional round under way), bracket-done.
const bracketStores = {};
const DEMO_SEEDS = {
    afc: ['Bills', 'Broncos', 'Jaguars', 'Bengals', 'Chiefs', 'Steelers', 'Patriots'],
    nfc: ['49ers', 'Bears', 'Panthers', 'Giants', 'Lions', 'Vikings', 'Seahawks']
};
const DEMO_PICKS = {
    Daniel: ['Broncos Jaguars Chiefs Bears Panthers Lions', 'Bills Broncos 49ers Bears', 'Bills 49ers', 'Bills', 24, 20],
    Dylan: ['Broncos Steelers Bengals Bears Vikings Giants', 'Bills Broncos 49ers Bears', 'Broncos 49ers', '49ers', 17, 27],
    Jason: ['Broncos Steelers Chiefs Bears Vikings Lions', 'Bills Chiefs 49ers Lions', 'Chiefs Lions', 'Chiefs', 31, 28],
    Sean: ['Patriots Jaguars Bengals Bears Panthers Giants', 'Patriots Jaguars 49ers Bears', 'Jaguars Bears', 'Bears', 20, 23],
    Stephen: ['Broncos Steelers Chiefs Seahawks Vikings Lions', 'Bills Broncos 49ers Lions', 'Bills Lions', 'Bills', 27, 23]
};
const DEMO_GAMES = {
    wc: ['Patriots 17 Broncos 24', 'Steelers 20 Jaguars 13', 'Chiefs 27 Bengals 23', 'Seahawks 10 Bears 21', 'Vikings 23 Panthers 16', 'Lions 30 Giants 14'],
    div: ['Steelers 13 Bills 31', 'Chiefs 26 Broncos 20', 'Vikings 17 49ers 24', 'Lions 28 Bears 24'],
    conf: ['Chiefs 21 Bills 27', 'Lions 24 49ers 20'],
    sb: ['Bills 30 Lions 20']
};
// ESPN's seeds as they stand, once per run; the list above if it does not answer.
let seedsToday = null;
async function demoSeeds() {
    if (seedsToday) return seedsToday;
    try {
        const { fetchBracketStandings, bracketSeeds } = await workerCode();
        seedsToday = bracketSeeds(await fetchBracketStandings(2026)).seeds;
    } catch (error) { console.warn('ESPN seeds:', error.message); }
    return seedsToday || DEMO_SEEDS;
}
async function bracketDemo(kind, now) {
    const day = 24 * 60 * 60 * 1000;
    const rounds = { bracket: [], 'bracket-live': ['wc', 'div'], 'bracket-done': ['wc', 'div', 'conf', 'sb'] }[kind];
    const games = Object.fromEntries(rounds.map(round => [round, DEMO_GAMES[round].map((text, i) => {
        const [, away, awayScore, home, homeScore] = text.match(/^(\S+) (\d+) (\S+) (\d+)$/);
        const final = !(kind === 'bracket-live' && round === 'div' && i === 3);   // the last one is still to come
        return { id: `${round}${i}`, away, home, kickoff: now - day, timed: true, final, state: final ? 'post' : 'pre',
            awayScore: final ? +awayScore : 0, homeScore: final ? +homeScore : 0 };
    })]));
    return { seeds: kind === 'bracket' ? await demoSeeds() : DEMO_SEEDS, lock: { at: rounds.length ? now - day : now + 14 * day, exact: true }, games };
}
const SLOTS = ['afc-wc-2', 'afc-wc-3', 'afc-wc-4', 'nfc-wc-2', 'nfc-wc-3', 'nfc-wc-4', 'afc-div-1', 'afc-div-2', 'nfc-div-1', 'nfc-div-2', 'afc-conf', 'nfc-conf', 'sb'];
async function bracketStore(demo) {
    if (bracketStores[demo]) return bracketStores[demo];
    const kept = new Map();
    for (const [picker, [wc, div, conf, sb, afc, nfc]] of demo ? Object.entries(DEMO_PICKS) : []) {
        if (demo === 'bracket' && picker === 'Stephen') continue;      // one left to fill in
        const picks = Object.fromEntries([wc, div, conf, sb].join(' ').split(' ').map((team, i) => [SLOTS[i], team]));
        kept.set(`bracket:2026:${picker}`, JSON.stringify({ picks, score: { afc, nfc }, at: 1 }));
    }
    return bracketStores[demo] = { NOTIFY_STATE: { get: async k => kept.get(k) ?? null, put: async (k, v) => { kept.set(k, v); } } };
}
async function bracket(req, res) {
    try {
        const url = new URL(req.url, 'http://localhost');
        const demo = ['bracket', 'bracket-live', 'bracket-done'].find(d => d === url.searchParams.get('demo')) || '';
        const body = [];
        for await (const part of req) body.push(part);
        const request = new Request(url, { method: req.method, ...(body.length ? { body: Buffer.concat(body) } : {}) });
        const { handleBracket } = await workerCode();
        const env = await bracketStore(demo);
        const answer = demo
            ? await handleBracket(request, url, env, Date.now(), () => bracketDemo(demo, Date.now()))
            : await handleBracket(request, url, env);
        res.writeHead(answer.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(await answer.text());
    } catch (error) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
    }
}

http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/espn-live') return espnLive(req, res);
    if (p === '/bracket') return bracket(req, res);
    if (p === '/' || p.endsWith('.html')) console.log(new Date().toLocaleTimeString(), req.method, req.url, req.headers['user-agent']?.includes('wv') ? '(app)' : '');
    if (p.endsWith('/')) p += 'index.html';
    const file = path.normalize(path.join(ROOT, p));
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(404); return res.end('Not found'); }
        // Never cached: a reload always shows the latest edit.
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
    });
}).listen(PORT, () => console.log(`Serving ${ROOT} on http://localhost:${PORT}`));
