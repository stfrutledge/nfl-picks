// Serves the site from this folder on http://localhost:8000, for testing a
// change before it goes live: in a browser here, or in the Android app with
// Admin Settings > Load the site from this PC (phone plugged in by USB, then
// `adb reverse tcp:8000 tcp:8000`).
//
// Run with: node scripts/serve.js
//
// localhost never writes picks (LOCAL_READ_ONLY in app.js), so testing here
// can't change anyone's picks. Guesses and everything the worker does are real.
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
let trimLiveSummary = null;
async function espnLive(req, res) {
    const send = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    };
    const event = new URL(req.url, 'http://localhost').searchParams.get('event') || '';
    if (!/^\d{4,12}$/.test(event)) return send(400, { error: 'Give event=<ESPN event id>' });
    try {
        if (!trimLiveSummary) {
            // The worker is an ES module with no exports for this; a copy
            // that exports it is imported from the temp folder, once.
            const os = require('os');
            const { pathToFileURL } = require('url');
            const copy = path.join(os.tmpdir(), `nfl-picks-serve-worker-${process.pid}.mjs`);
            fs.writeFileSync(copy, fs.readFileSync(path.join(ROOT, 'cloudflare-worker', 'nfl-picks-proxy.js'), 'utf8')
                + '\nexport { trimLiveSummary };\n');
            ({ trimLiveSummary } = await import(pathToFileURL(copy).href));
        }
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

http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p === '/espn-live') return espnLive(req, res);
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
