// Live Game Details demo: localhost only, loaded by app.js for ?demo=live.
// Puts one of this week's games in progress with made-up numbers - score,
// clock, situation, drives, plays, stats, win probability, a live line - and
// opens its popup on the Live tab. Nothing here touches picks or the sheet:
// it only writes the live-scores cache (in memory) and the popup's summaries.
(function () {
    const wait = setInterval(() => {
        if (typeof initialLoadComplete === 'undefined' || !initialLoadComplete) return;
        const games = getGamesForWeekAndSeason(currentWeek, currentSeason) || [];
        if (!games.length) return;
        clearInterval(wait);
        start(games);
    }, 500);

    function start(games) {
        // A game with picks on it, so it shows in the Live tab's boxes too.
        // Not one already finished, whose stored result would win over the demo score.
        const results = getResultsForWeekAndSeason(currentWeek, currentSeason) || {};
        const open = g => g.espnId && !getGameResult(g, results) && !getLiveGameStatus(g)?.completed;
        const starred = (blazinGamesForWeek(currentWeek, 'line') || []).map(e => e.game);
        const game = starred.find(open) || games.find(open) || games[games.length - 1];
        if (!game.espnId) game.espnId = 'demo-live';
        const A = game.away, H = game.home;
        const a = getTeamAbbreviation(A), h = getTeamAbbreviation(H);

        // --- The scoreboard entry (what the 30-second poll keeps) ---------
        const entry = {
            espnId: game.espnId,
            homeTeam: game.homeFull || H, awayTeam: game.awayFull || A,
            awayScore: 17, homeScore: 13,
            status: 'STATUS_IN_PROGRESS', statusDetail: '6:42 - 3rd', period: 3, clock: '6:42', completed: false,
            possession: 'home', downDistance: `3rd & 4 at ${a} 38`, shortDownDistance: '3rd & 4', isRedZone: false,
            possessionText: `${a} 38`, yardLine: 62, distance: 4,
            lastPlay: `(Shotgun) J.Hale pass short right to D.Moss to ${a} 38 for 9 yards (T.Grant).`,
            homeWinPct: 0.412, awayTimeouts: 2, homeTimeouts: 3,
            awayQuarters: [7, 7, 3], homeQuarters: [3, 3, 7]
        };
        // ESPN's own entry for the game (if it is on today) makes way for it.
        // A copy each time, so a stream delay's history keeps each play as it was.
        const inject = scores => {
            for (const [k, v] of Object.entries(scores)) {
                if (String(v.espnId) === String(entry.espnId)) delete scores[k];
            }
            scores[`${entry.awayTeam}@${entry.homeTeam}`] = { ...entry };
            return scores;
        };
        // &stall: after 40 seconds every fetch fails, as when the feed is
        // down, so the "scores not updating" notice can be seen.
        const stallAt = /[?&]stall\b/.test(location.search) ? Date.now() + 40000 : Infinity;
        const realFetch = fetchLiveScores;
        const fetchOrStall = async () => {
            if (Date.now() < stallAt) return realFetch();
            liveScoresFetchStartedAt = Date.now();
            liveScoresLastFetchOk = false;
            liveScoresLastFetchAt = Date.now();
            return liveScoresCache;
        };
        // The poll's fresh scoreboard gets the demo game put back in.
        fetchLiveScores = async () => { await fetchOrStall(); inject(liveScoresLatest); applyStreamDelay(); return liveScoresCache; };
        const keep = () => recordLiveSnapshot(inject({ ...liveScoresLatest }));
        keep();

        // --- The summary (what /espn-live would answer) -------------------
        const play = (q, clock, text, extra = {}) => ({
            q, clock, text, type: '', down: '', spot: '', yards: 0, scoring: false, turnover: false, away: 0, home: 0, ...extra
        });
        const drives = [
            { side: 'home', summary: '7 plays, 41 yards, 3:18', result: '', score: false, start: `${h} 21`, q: 3, clock: '10:00', current: true, plays: [
                play(3, '10:00', `D.Okafor right tackle to ${h} 27 for 6 yards (R.Banks).`, { down: '1st & 10', spot: `${h} 21` }),
                play(3, '9:22', `(Shotgun) J.Hale pass short left to K.Brooks to ${h} 35 for 8 yards.`, { down: '2nd & 4', spot: `${h} 27` }),
                play(3, '8:40', `D.Okafor up the middle to ${h} 37 for 2 yards (M.Hayes).`, { down: '1st & 10', spot: `${h} 35` }),
                play(3, '8:01', `(Shotgun) J.Hale pass deep right to D.Moss to ${a} 47 for 16 yards.`, { down: '2nd & 8', spot: `${h} 37` }),
                play(3, '7:25', `D.Okafor left end to ${a} 45 for 2 yards.`, { down: '1st & 10', spot: `${a} 47` }),
                play(3, '7:02', `(Shotgun) J.Hale pass incomplete short middle to K.Brooks.`, { down: '2nd & 8', spot: `${a} 45` }),
                play(3, '6:42', `(Shotgun) J.Hale pass short right to D.Moss to ${a} 38 for 9 yards (T.Grant).`, { down: '3rd & 8', spot: `${a} 45` })
            ] },
            { side: 'away', summary: '9 plays, 62 yards, 4:58', result: 'Field Goal', score: true, start: `${a} 18`, q: 3, clock: '15:00', current: false, plays: [
                play(3, '15:00', `M.Reyes pass short middle to C.Dunn to ${a} 30 for 12 yards.`, { down: '1st & 10', spot: `${a} 18` }),
                play(3, '11:40', `M.Reyes pass incomplete deep left to A.Price.`, { down: '3rd & 6', spot: `${h} 26` }),
                play(3, '11:02', `E.Lindqvist 44 yard field goal is GOOD.`, { scoring: true, away: 17, home: 13 })
            ] },
            { side: 'home', summary: '8 plays, 75 yards, 1:52', result: 'Touchdown', score: true, start: `${h} 25`, q: 2, clock: '1:58', current: false, plays: [
                play(2, '1:58', `(Shotgun) J.Hale pass deep middle to D.Moss to ${a} 40 for 35 yards.`, { down: '1st & 10', spot: `${h} 25` }),
                play(2, '0:06', `J.Hale pass short right to K.Brooks for 8 yards, TOUCHDOWN.`, { scoring: true, away: 14, home: 13 })
            ] },
            { side: 'away', summary: '11 plays, 80 yards, 6:10', result: 'Touchdown', score: true, start: `${a} 20`, q: 2, clock: '8:08', current: false, plays: [
                play(2, '8:08', `T.Ward left guard to ${a} 26 for 6 yards.`, { down: '1st & 10', spot: `${a} 20` }),
                play(2, '2:04', `T.Ward right tackle for 3 yards, TOUCHDOWN.`, { scoring: true, away: 14, home: 6 })
            ] },
            { side: 'home', summary: '4 plays, 12 yards, 2:01', result: 'Interception', score: false, start: `${h} 30`, q: 2, clock: '10:09', current: false, plays: [
                play(2, '10:09', `J.Hale pass short left intended for K.Brooks INTERCEPTED by T.Grant at ${h} 42.`, { turnover: true })
            ] },
            { side: 'away', summary: '3 plays, 4 yards, 1:30', result: 'Punt', score: false, start: `${a} 15`, q: 1, clock: '2:40', current: false, plays: [
                play(1, '2:40', `S.Kerr punts 48 yards to ${h} 33.`)
            ] }
        ];
        const scoring = [
            { side: 'away', q: 1, clock: '9:12', kind: 'Passing Touchdown', text: 'M.Reyes 22 Yd pass to A.Price (E.Lindqvist Kick)', away: 7, home: 0 },
            { side: 'home', q: 1, clock: '4:05', kind: 'Field Goal Good', text: 'R.Molina 38 Yd Field Goal', away: 7, home: 3 },
            { side: 'home', q: 2, clock: '12:11', kind: 'Field Goal Good', text: 'R.Molina 51 Yd Field Goal', away: 7, home: 6 },
            { side: 'away', q: 2, clock: '2:04', kind: 'Rushing Touchdown', text: 'T.Ward 3 Yd Run (E.Lindqvist Kick)', away: 14, home: 6 },
            { side: 'home', q: 2, clock: '0:06', kind: 'Passing Touchdown', text: 'J.Hale 8 Yd pass to K.Brooks (R.Molina Kick)', away: 14, home: 13 },
            { side: 'away', q: 3, clock: '11:02', kind: 'Field Goal Good', text: 'E.Lindqvist 44 Yd Field Goal', away: 17, home: 13 }
        ];
        const stat = (label, away, home) => ({ label, away, home });
        const stats = [
            stat('Total Yards', '298', '251'), stat('Passing', '201', '187'), stat('Rushing', '97', '64'),
            stat('1st Downs', '17', '14'), stat('3rd down efficiency', '5-9', '3-8'), stat('4th down efficiency', '0-0', '1-1'),
            stat('Red Zone (Made-Att)', '2-3', '1-2'), stat('Turnovers', '0', '1'), stat('Sacks-Yards Lost', '1-7', '3-19'),
            stat('Penalties', '4-35', '6-48'), stat('Yards per Play', '5.9', '5.0'), stat('Possession', '21:40', '15:38')
        ];
        const cat = (labels, rows) => ({ labels, rows: rows.map(([name, ...s]) => ({ name, headshot: '', stats: s })) });
        const players = {
            away: {
                passing: cat(['C/ATT', 'YDS', 'AVG', 'TD', 'INT'], [['M. Reyes', '16/24', '201', '8.4', '1', '0']]),
                rushing: cat(['CAR', 'YDS', 'AVG', 'TD', 'LONG'], [['T. Ward', '14', '71', '5.1', '1', '18'], ['M. Reyes', '3', '19', '6.3', '0', '11'], ['J. Ellis', '2', '7', '3.5', '0', '5']]),
                receiving: cat(['REC', 'YDS', 'AVG', 'TD', 'LONG', 'TGTS'], [['A. Price', '5', '78', '15.6', '1', '27', '7'], ['C. Dunn', '4', '52', '13.0', '0', '19', '5'], ['T. Ward', '3', '31', '10.3', '0', '14', '3'], ['L. Ortiz', '2', '22', '11.0', '0', '12', '4']])
            },
            home: {
                passing: cat(['C/ATT', 'YDS', 'AVG', 'TD', 'INT'], [['J. Hale', '15/26', '187', '7.2', '1', '1']]),
                rushing: cat(['CAR', 'YDS', 'AVG', 'TD', 'LONG'], [['D. Okafor', '12', '48', '4.0', '0', '11'], ['J. Hale', '2', '11', '5.5', '0', '8'], ['B. Shaw', '2', '5', '2.5', '0', '4']]),
                receiving: cat(['REC', 'YDS', 'AVG', 'TD', 'LONG', 'TGTS'], [['D. Moss', '6', '96', '16.0', '0', '35', '8'], ['K. Brooks', '5', '51', '10.2', '1', '17', '9'], ['D. Okafor', '2', '24', '12.0', '0', '15', '2'], ['R. Fox', '2', '16', '8.0', '0', '9', '4']])
            }
        };
        // Win probability: a wobbly walk that follows the scoring.
        const probability = [];
        let p = 52;
        for (let t = 0; t <= 2478; t += 22) {
            const jump = scoring.find(s => Math.abs(((s.q - 1) * 900 + 900 - clockSecs(s.clock)) - t) < 11);
            if (jump) p += jump.side === 'home' ? 9 : -11;
            p += (Math.sin(t / 97) + Math.cos(t / 41)) * 1.4;
            p = Math.max(6, Math.min(94, p));
            probability.push([t, Math.round(p * 10) / 10]);
        }
        probability.push([2478, 41.2]);

        // The live line: the board's favourite, a point shorter. Read as the
        // popup draws, since the game's line can land after the demo starts.
        const liveLine = () => {
            const g = gameForDetails(pickKey(game)) || game;
            const board = Number(g.spread) > 0 ? Number(g.spread) : 3.5;
            const total = Number(g.overUnder) > 0 ? Number(g.overUnder) - 3 : 44.5;
            const spread = g.favorite === 'away' ? Math.max(board - 1, 0.5) : -Math.max(board - 1, 0.5);
            // As the game began: the board's own line, with made-up moneylines.
            const kickoff = { spread: g.favorite === 'away' ? board : -board, total: total + 3, awayMoneyline: -135, homeMoneyline: 114 };
            return { provider: 'DraftKings - Live Odds', live: true, details: '', spread, total, awayMoneyline: -115, homeMoneyline: -105, kickoff };
        };
        liveSummaries.set(game.espnId, {
            at: Date.now() + 1e12, // never stale: the demo is not refetched
            data: {
                state: 'in', detail: '6:42 - 3rd', completed: false,
                away: { team: A, score: 17, quarters: [7, 7, 3] },
                home: { team: H, score: 13, quarters: [3, 3, 7] },
                drives, scoring, stats, players, probability,
                get odds() { return liveLine(); }
            }
        });

        // Real faces: each side's passing, rushing and receiving leaders off
        // the worker's /espn-summary, with ESPN's headshots, put in place of
        // the made-up names (in the box score and in the plays alike).
        fetch(`${WORKER_PROXY_URL}/espn-summary?event=${encodeURIComponent(game.espnId)}`)
            .then(r => r.ok ? r.json() : null)
            .then(real => {
                if (!real?.leaders) return;
                const data = liveSummaries.get(game.espnId).data;
                const swaps = [];
                for (const [side, made] of [['away', ['M. Reyes', 'T. Ward', 'A. Price']], ['home', ['J. Hale', 'D. Okafor', 'D. Moss']]]) {
                    const items = real.leaders.find(t => t.team === (side === 'away' ? A : H))?.items || [];
                    const [qb, rb, wr] = ['Passing', 'Rushing', 'Receiving'].map(k => items.find(i => i.label.startsWith(k)));
                    const cats = data.players[side];
                    const face = (row, who) => { if (who) { row.name = who.name; row.headshot = who.headshot; } };
                    face(cats.passing.rows[0], qb);
                    face(cats.rushing.rows[0], rb);
                    face(cats.rushing.rows[1], qb);
                    face(cats.receiving.rows[0], wr);
                    face(cats.receiving.rows[2], rb);
                    // Only rows with a face: the made-up names without one go.
                    cats.rushing.rows = cats.rushing.rows.slice(0, 2);
                    cats.receiving.rows = [cats.receiving.rows[0], cats.receiving.rows[2]];
                    made.forEach((name, i) => {
                        const who = [qb, rb, wr][i];
                        if (who) swaps.push([name.replace('. ', '.'), who.name.replace('. ', '.')]);
                    });
                }
                const swap = text => swaps.reduce((t, [from, to]) => t.split(from).join(to), text);
                data.drives.forEach(d => d.plays.forEach(p => { p.text = swap(p.text); }));
                data.scoring.forEach(p => { p.text = swap(p.text); });
                entry.lastPlay = swap(entry.lastPlay);
                refreshGameDetails();
            })
            .catch(() => { /* the made-up names stay */ });

        // --- The game moving on: a play every 8 seconds --------------------
        // Each step does what a real poll does: the boxes and the popup
        // redraw, the ball slides, the update dots pulse. It loops.
        const start = { ...entry };
        const step = (possession, down, dist, spot, clock, lastPlay, extra = {}) => ({
            possession, distance: dist, clock, statusDetail: `${clock} - 3rd`,
            downDistance: `${down} at ${spot}`, shortDownDistance: down, possessionText: spot,
            yardLine: spotYardsFromAway(game, spot) === null ? 50 : 100 - spotYardsFromAway(game, spot),
            lastPlay, ...extra
        });
        const script = [
            step('home', '1st & 10', 10, `${a} 29`, '6:05', `(Shotgun) J.Hale pass short right to D.Moss to ${a} 29 for 9 yards.`),
            step('home', '2nd & 4', 4, `${a} 23`, '5:31', `D.Okafor right tackle to ${a} 23 for 6 yards (R.Banks).`),
            step('home', '1st & 10', 10, `${a} 12`, '4:52', `(Shotgun) J.Hale pass short left to K.Brooks to ${a} 12 for 11 yards.`),
            step('home', '2nd & Goal', 7, `${a} 7`, '4:15', `D.Okafor up the middle to ${a} 7 for 5 yards.`),
            // A stoppage: the same clock, the timeout as the last play, one fewer left.
            step('home', '2nd & Goal', 7, `${a} 7`, '4:15', `Timeout #2 by ${a} at 04:15.`, { awayTimeouts: 1 }),
            step('away', '1st & 10', 10, `${a} 25`, '4:09', `J.Hale pass short right to D.Moss for 7 yards, TOUCHDOWN. R.Molina extra point is GOOD. Touchback.`, { homeScore: 20, awayTimeouts: 1 }),
            step('away', '2nd & 3', 3, `${a} 32`, '3:35', `T.Ward left guard to ${a} 32 for 7 yards.`, { homeScore: 20, awayTimeouts: 1 }),
            step('away', '1st & 10', 10, `${a} 48`, '2:58', `M.Reyes pass deep left to A.Price to ${a} 48 for 16 yards.`, { homeScore: 20, awayTimeouts: 1 })
        ];
        let at = -1;
        setInterval(() => {
            if (Date.now() >= stallAt) return; // a stalled feed brings no plays
            at = (at + 1) % (script.length + 1);
            Object.assign(entry, at === script.length ? start : { ...start, ...script[at] });
            keep();
            // With ?delay=, the buffer draws it when it comes due.
            if (streamDelayMs()) return;
            renderActiveTab();
            refreshGameDetails();
            pulseLiveUpdate();
        }, 8000);

        setActiveCategory('live');
        setTimeout(() => openGameDetails(pickKey(game), { live: true }), 400);
        console.log(`[demo] Live Game Details: ${A} @ ${H} (made-up numbers)`);
    }

    function clockSecs(clock) {
        const [m, s] = String(clock).split(':').map(Number);
        return m * 60 + s;
    }
})();
