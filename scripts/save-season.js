#!/usr/bin/env node
// Save a finished season from the worker's archive as historical-<year>.js, the
// copy that lives in GitHub:
//
//   node scripts/save-season.js 2026
//
// (In a Claude cloud session, put NODE_USE_ENV_PROXY=1 before it.)
//
// Refuses a season the worker has not finished archiving, and never writes over
// a file that is there: the site reads the file before the worker's copy, and
// an existing one may hold corrections.
const fs = require('fs');
const path = require('path');

const WORKER = 'https://nfl-picks-proxy.stfrutledge.workers.dev';

/** The file's text for an archive. Throws on one that is not complete. */
function seasonFile(archive) {
    const { season, games, results, picks, cowherd, cowherdPicks, counts, notes } = archive;
    if (!Number.isInteger(season)) throw new Error('Not a season archive');
    if (!archive.complete) {
        throw new Error(`${season} is not complete:\n${(archive.missing || []).map(m => `  week ${m.week ?? '-'}: ${m.what}`).join('\n')}`);
    }
    return `// Historical NFL Picks Data - ${season} Season
// Saved by scripts/save-season.js from the worker's archive, built ${archive.builtAt}.
// ${counts.games} games, ${counts.lines} lines, ${counts.results} scores, ${counts.picks} picks (Cowherd's included).
${(notes || []).map(n => `// ${n.replace(/\s+/g, ' ')}\n`).join('')}
const SEASON_${season}_DATA = ${JSON.stringify({ games, results, picks }, null, 2)};

// Cowherd's ${season} Blazin' 5: his record by week, which is what the site reads,
// and the picks behind it.
const COWHERD_${season}_RESULTS = ${JSON.stringify(cowherd, null, 2)};
const COWHERD_${season}_PICKS = ${JSON.stringify(cowherdPicks, null, 2)};

// Make available for dynamic loading
if (typeof window !== 'undefined') {
    window.SEASON_${season}_DATA = SEASON_${season}_DATA;
    window.COWHERD_${season}_RESULTS = COWHERD_${season}_RESULTS;
    window.COWHERD_${season}_PICKS = COWHERD_${season}_PICKS;
}
`;
}

async function main(season) {
    if (!/^\d{4}$/.test(season || '')) throw new Error('Usage: node scripts/save-season.js <year>');
    const file = path.join(__dirname, '..', `historical-${season}.js`);
    if (fs.existsSync(file)) throw new Error(`historical-${season}.js is already there; not written over`);
    const response = await fetch(`${WORKER}/season?season=${season}`);
    const archive = await response.json();
    if (!response.ok) throw new Error(`${archive.error || response.status} ${JSON.stringify(archive.status ?? '')}`);
    if (archive.season !== Number(season)) throw new Error(`The worker sent ${archive.season}`);
    fs.writeFileSync(file, seasonFile(archive), { flag: 'wx' });
    console.log(`historical-${season}.js written:`, archive.counts);
    if (archive.notes?.length) console.log(archive.notes.join('\n'));
}

if (require.main === module) main(process.argv[2]).catch(error => { console.error(error.message); process.exit(1); });
module.exports = { seasonFile };
