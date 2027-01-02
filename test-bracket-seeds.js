// Tests for the playoff seeds worked out from scores (bracket-seeds.js): every
// place in both conferences, all 16, against ESPN's own final standings for
// 2021 to 2025 (test-fixtures/nfl-seasons.json). Between them those seasons
// need most of the NFL's tie-breakers. 2022 is the one with a cancelled game.
const assert = require('assert');
const { seedsFromGames, NFL_DIVISIONS } = require('./bracket-seeds.js');
const SEASONS = require('./test-fixtures/nfl-seasons.json');

let failures = 0;
function check(name, fn) {
    try { fn(); console.log(`  ok  ${name}`); }
    catch (e) { failures++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}
const parse = text => { const [away, awayScore, home, homeScore] = text.split(' '); return { away, home, awayScore: +awayScore, homeScore: +homeScore }; };

for (const [season, { seeds, games }] of Object.entries(SEASONS)) {
    check(`${season}: both conferences, first to last, as ESPN has them`, () => {
        const order = seedsFromGames(games.map(parse));
        for (const conf of ['afc', 'nfc']) assert.strictEqual(order[conf].join(' '), seeds[conf]);
    });
}
check('the order the games come in changes nothing', () => {
    const games = SEASONS[2024].games.map(parse);
    assert.deepStrictEqual(seedsFromGames([...games].reverse()), seedsFromGames(games));
});
check('at any point of a season it gives 16 different teams, a division winner in each of the first four', () => {
    for (let n = 0; n <= 272; n += 16) {
        const order = seedsFromGames(SEASONS[2025].games.slice(0, n).map(parse));
        for (const conf of ['afc', 'nfc']) {
            assert.strictEqual(new Set(order[conf]).size, 16);
            assert.ok(NFL_DIVISIONS[conf].every(teams => teams.some(t => order[conf].slice(0, 4).includes(t))));
        }
    }
});
process.exit(failures ? 1 : 0);
