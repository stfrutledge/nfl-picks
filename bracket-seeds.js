// ---------------------------------------------------------------------------
// The playoff seeds worked out from the season's scores, by the NFL's own
// tie-breakers, so the bracket can move with the games being played: ESPN's
// standings wait for a final score. The seeds brackets are filled in against
// are always ESPN's (bracketSeeds in the worker), never these.
//
// A game is { home, away, homeScore, awayScore }. Only games that count are
// passed in. test-bracket-seeds.js checks the order against ESPN's own final
// seeds for the last five seasons.
// ---------------------------------------------------------------------------

const NFL_DIVISIONS = {
    afc: [['Bills', 'Dolphins', 'Jets', 'Patriots'], ['Bengals', 'Browns', 'Ravens', 'Steelers'],
        ['Colts', 'Jaguars', 'Texans', 'Titans'], ['Broncos', 'Chargers', 'Chiefs', 'Raiders']],
    nfc: [['Commanders', 'Cowboys', 'Eagles', 'Giants'], ['Bears', 'Lions', 'Packers', 'Vikings'],
        ['Buccaneers', 'Falcons', 'Panthers', 'Saints'], ['49ers', 'Cardinals', 'Rams', 'Seahawks']]
};

/** { afc: [1 seed, ..., last], nfc }, as the standings are with these games. */
function seedsFromGames(games) {
    const place = {};
    for (const [conf, divisions] of Object.entries(NFL_DIVISIONS)) {
        divisions.forEach((teams, i) => teams.forEach(team => { place[team] = { conf, division: conf + i }; }));
    }
    const played = Object.fromEntries(Object.keys(place).map(team => [team, []]));
    for (const g of games) {
        if (!played[g.home] || !played[g.away]) continue;
        played[g.home].push({ opponent: g.away, by: g.homeScore - g.awayScore, scored: g.homeScore, allowed: g.awayScore });
        played[g.away].push({ opponent: g.home, by: g.awayScore - g.homeScore, scored: g.awayScore, allowed: g.homeScore });
    }

    // A record as a win percentage, or null with nothing played. Rounded, so
    // two equal records always compare equal.
    const pct = list => list.length === 0 ? null
        : Math.round(1e9 * list.reduce((n, g) => n + (g.by > 0 ? 1 : g.by === 0 ? 0.5 : 0), 0) / list.length) / 1e9;
    const overall = Object.fromEntries(Object.keys(played).map(t => [t, pct(played[t]) ?? 0]));
    const sum = (list, value) => list.reduce((n, g) => n + value(g), 0);
    const opponentsPct = list => pct(list.flatMap(g => played[g.opponent]));
    const inConf = team => played[team].filter(g => place[g.opponent].conf === place[team].conf);
    const inDivision = team => played[team].filter(g => place[g.opponent].division === place[team].division);

    // Points scored and points allowed, each ranked among these teams, added up: lower is better.
    const pointsRank = teams => {
        const scored = t => sum(played[t], g => g.scored), allowed = t => sum(played[t], g => g.allowed);
        return Object.fromEntries(teams.map(t => [t, -(teams.filter(o => scored(o) > scored(t)).length + teams.filter(o => allowed(o) < allowed(t)).length)]));
    };
    const all = Object.keys(place);
    const confRank = { ...pointsRank(all.filter(t => place[t].conf === 'afc')), ...pointsRank(all.filter(t => place[t].conf === 'nfc')) };
    const leagueRank = pointsRank(all);

    const common = tied => {
        const shared = tied.map(t => new Set(played[t].map(g => g.opponent))).reduce((a, b) => new Set([...a].filter(x => b.has(x))));
        return t => played[t].filter(g => shared.has(g.opponent));
    };
    const among = tied => t => played[t].filter(g => tied.includes(g.opponent));
    const strength = [
        () => t => opponentsPct(played[t].filter(g => g.by > 0)) ?? 0,      // of victory
        () => t => opponentsPct(played[t]) ?? 0,                            // of schedule
        () => t => confRank[t],
        () => t => leagueRank[t]
    ];
    const divisionSteps = [
        tied => t => pct(among(tied)(t)),
        () => t => pct(inDivision(t)),
        tied => t => pct(common(tied)(t)),
        () => t => pct(inConf(t)),
        ...strength,
        tied => t => sum(common(tied)(t), g => g.by),
        () => t => sum(played[t], g => g.by)
    ];
    const wildCardSteps = [
        tied => {
            const met = among(tied);
            if (tied.length === 2) return t => pct(met(t));
            // Three or more: only a team that beat, or lost to, every other.
            const swept = (t, won) => tied.every(o => o === t || (g => g.length > 0 && g.every(x => won ? x.by > 0 : x.by < 0))(met(t).filter(x => x.opponent === o)));
            return t => swept(t, true) ? 1 : swept(t, false) ? -1 : 0;
        },
        () => t => pct(inConf(t)),
        // At least four common games each, or the step is skipped.
        tied => { const shared = common(tied); return t => tied.every(x => shared(x).length >= 4) ? pct(shared(t)) : 0; },
        ...strength,
        () => t => sum(inConf(t), g => g.by),
        () => t => sum(played[t], g => g.by)
    ];

    /** The one team the steps leave. Whenever a step drops somebody, the rest start again from the first. */
    const first = (tied, steps) => {
        for (let i = 0; tied.length > 1 && i < steps.length; i++) {
            const value = steps[i](tied), values = tied.map(value);
            if (values.includes(null)) continue;
            const best = Math.max(...values), left = tied.filter((t, j) => values[j] === best);
            if (left.length < tied.length) { tied = left; i = -1; }
        }
        return [...tied].sort()[0];      // the NFL tosses a coin here
    };
    const ranked = (teams, pick) => {
        const left = [...teams], order = [];
        while (left.length > 0) {
            const top = Math.max(...left.map(t => overall[t]));
            const next = pick(left.filter(t => overall[t] === top));
            order.push(next);
            left.splice(left.indexOf(next), 1);
        }
        return order;
    };

    return Object.fromEntries(Object.entries(NFL_DIVISIONS).map(([conf, divisions]) => {
        const orders = divisions.map(teams => ranked(teams, tied => first(tied, divisionSteps)));
        const winners = ranked(orders.map(o => o[0]), tied => first(tied, wildCardSteps));
        // Only the best left of each division is in a wild card tie.
        const rest = ranked(orders.flatMap(o => o.slice(1)), tied =>
            first(tied.filter(t => !orders.some(o => o.includes(t) && tied.some(x => o.includes(x) && o.indexOf(x) < o.indexOf(t)))), wildCardSteps));
        return [conf, [...winners, ...rest]];
    }));
}

if (typeof module !== 'undefined') module.exports = { seedsFromGames, NFL_DIVISIONS };
