/**
 * NFL Picks Dashboard - Main Application
 */

// Cloudflare Worker Proxy URL - handles all external API calls (Odds API, Google Sheets, sync)
// Deploy nfl-picks-proxy.js to Cloudflare Workers and set this URL
const WORKER_PROXY_URL = 'https://nfl-picks-proxy.stfrutledge.workers.dev';
// Localhost never writes picks, cleared flags, spreads or results to the
// live store: a pick made while testing, or a save left queued in this
// browser, would replace the real one. Guesses still save. To test a real
// save locally, run localStorage.setItem('nfl_local_writes', '1') and reload.
// This PC, or this PC seen from a phone on the home network (a private
// address): the local server, never the live site.
const LOCAL_HOST_PATTERN = /^(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
const IS_LOCALHOST = typeof location !== 'undefined' && LOCAL_HOST_PATTERN.test(location.hostname);
const LOCAL_READ_ONLY = IS_LOCALHOST
    && (() => { try { return localStorage.getItem('nfl_local_writes') !== '1'; } catch { return true; } })();
let localReadOnlyNoted = false;
function localReadOnlyNote() {
    if (localReadOnlyNoted) return;
    localReadOnlyNoted = true;
    console.info('[local] read-only: picks are not saved from localhost');
}

// Google Apps Script URL (legacy - now proxied through worker)
// Not fetched directly - every call goes through WORKER_PROXY_URL/sync, and the
// worker holds the live URL in its own APPS_SCRIPT_URL env var. This is the
// flag for "is the Backup sheet configured at all", and a record of which
// deployment the worker should be pointed at. Keep the two in step: a stale
// value here is invisible until somebody trusts it.
const APPS_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbw1xNy3GxkpU3PIviAJJd7BiCUUTUt7lf_9GWAOI5yXaWxv-9VJDQLUl8-3rL-oc-5f/exec';

// Track pending syncs to avoid duplicate requests
let pendingSyncTimeout = null;
// Wait this long after the last change before syncing. Long enough that a
// quick run of clicks is one write rather than one per pick; short enough
// that little is outstanding at any moment. flushPendingSync() covers the tab
// being closed or backgrounded inside the window.
//
// 5s from September 2026, when every save waited on the sheet and each sync
// added rows to it. Since the D1 switch (Nov 2026) the phone is answered by
// D1 and the sheet upserts, so 1.5s. The cost is more rows in D1's append-only
// log (about 16 per sync), which the picked-at read scans in full - watch
// daily rows_read.
const SYNC_DEBOUNCE_MS = 1500;

let dashboardData = null;
let currentCategory = 'make-picks';
let currentSubcategory = null; // Will be set after CURRENT_NFL_WEEK is calculated
let currentPicker = localStorage.getItem('selectedPicker') || null;
let currentWeek = null; // Will be set to CURRENT_NFL_WEEK after it's calculated
let allPicks = {}; // Store picks for all pickers: { week: { picker: { gameId: { line: 'away'|'home', winner: 'away'|'home' } } } }
let clearedPicks = {}; // Track intentionally cleared picks: { week: { picker: true } } - loaded from season-scoped storage below
let backupFetchedThisSession = false; // Only fetch all picks from backup once per session
let resultsFetchedThisSession = false; // Only fetch results from backup once per session
let initialLoadComplete = false; // Track whether initial data load is complete

// Season configuration
// Automatically determine current season based on date (switches on July 1st)
function calculateCurrentSeason() {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth(); // 0-indexed, so July = 6
    // If July (6) or later, use current year; otherwise use previous year
    return month >= 6 ? year : year - 1;
}
const CURRENT_SEASON = calculateCurrentSeason();
let currentSeason = CURRENT_SEASON;
// Generate available seasons from current season back to 2016
const AVAILABLE_SEASONS = Array.from(
    { length: CURRENT_SEASON - 2016 + 1 },
    (_, i) => CURRENT_SEASON - i
);

// --- Automatic offseason reset (rolls over every July 1st) -----------------
// Everything below is scoped to CURRENT_SEASON, so a new season automatically
// starts from a clean slate:
// - localStorage keys change with the season, leaving old picks behind
// - a historical-data.js snapshot from a previous season is emptied in place
// - Google Sheet backup rows are season-prefixed, so old rows are ignored

// Season-scoped localStorage keys
const PICKS_STORAGE_KEY = `nflPicks_${CURRENT_SEASON}`;
const CLEARED_PICKS_KEY = `clearedPicks_${CURRENT_SEASON}`;
clearedPicks = JSON.parse(localStorage.getItem(CLEARED_PICKS_KEY) || '{}');

// If historical-data.js holds a previous season's snapshot (or an untagged one),
// empty it in place so stale games/results/picks never leak into a new season.
if (typeof HISTORICAL_GAMES !== 'undefined' &&
    (typeof HISTORICAL_DATA_SEASON === 'undefined' || HISTORICAL_DATA_SEASON !== CURRENT_SEASON)) {
    console.log('[Season] Clearing stale historical-data.js snapshot from a previous season');
    for (const week in HISTORICAL_GAMES) delete HISTORICAL_GAMES[week];
    if (typeof HISTORICAL_RESULTS !== 'undefined') {
        for (const week in HISTORICAL_RESULTS) delete HISTORICAL_RESULTS[week];
    }
    if (typeof HISTORICAL_PICKS !== 'undefined') {
        for (const week in HISTORICAL_PICKS) delete HISTORICAL_PICKS[week];
    }
}

// The Google Sheet backup keeps rows forever and has no season column, so week
// keys written from 2026 on are prefixed with the season (e.g. "2026_5").
// Un-prefixed numeric weeks in the sheet are 2025-season rows and are ignored.
function toSheetWeek(week) {
    return `${CURRENT_SEASON}_${week}`;
}
// Returns the local week number, or null if the row belongs to another season.
function fromSheetWeek(sheetWeek) {
    const match = String(sheetWeek).match(/^(\d{4})_(\d+)$/);
    if (!match) return null;
    return parseInt(match[1]) === CURRENT_SEASON ? parseInt(match[2]) : null;
}

// Get pickers available for a given season (Jason and Daniel started in 2023, Dylan stopped after 2019)
// The season Jason and Daniel joined. From here on every picker has played
// every season, which is what makes a net-wins total a fair comparison.
const EXPANSION_SEASON = 2023;

function getPickersForSeason(season) {
    if (season <= 2019) {
        return ['Stephen', 'Sean', 'Dylan'];
    }
    if (season < EXPANSION_SEASON) {
        return PICKERS.filter(p => p !== 'Jason' && p !== 'Daniel');
    }
    return PICKERS;
}

// Season data storage - keyed by season year
// The current season uses NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK, allPicks directly
// Historical seasons loaded on-demand from historical-YYYY.js files
let seasonData = {};
let seasonDataLoading = {}; // Track which seasons are currently being loaded

// Lazy-loaded script tracking
let historical2024Loaded = false;
let historical2024Loading = null; // Promise for loading in progress

// Track if spreads are still loading in background
let spreadsLoading = true;

// Whether the standings on screen are still filling in.
//
// They are computed from picks + results + every played week's schedule and
// lines, and none of that is cached locally - results deliberately so, since
// they change too often for a stored copy to be trusted. The first paint is
// therefore a real calculation over a partial dataset: the records climb for
// a few seconds as the background loads land. The table stays up, because a
// partial record is still worth reading and hiding it only makes the wait
// longer, but it is marked so nobody takes an in-progress number as final.
// Cleared once the background block in loadFromGoogleSheets() settles.
let standingsProvisional = true;

// Available weeks (1-18 for regular season)
const TOTAL_WEEKS = 18;

// Playoff week configuration
const PLAYOFF_WEEKS = {
    19: { name: 'Wild Card', shortName: 'WC', espnWeek: 1 },
    20: { name: 'Divisional', shortName: 'DIV', espnWeek: 2 },
    21: { name: 'Conference Championships', shortName: 'CONF', espnWeek: 3 },
    // Where to look first: ESPN has it on 4, or on 5 in a season with a Pro
    // Bowl week before it. fetchNFLSchedule checks (superBowlEspnWeek).
    22: { name: 'Super Bowl', shortName: 'SB', espnWeek: 4 }
};
const FIRST_PLAYOFF_WEEK = 19;
const LAST_PLAYOFF_WEEK = 22;

/**
 * Check if a week is a playoff week
 */
function isPlayoffWeek(week) {
    return week >= FIRST_PLAYOFF_WEEK && week <= LAST_PLAYOFF_WEEK;
}

/**
 * Get display name for a week (e.g., "5" or "Wild Card")
 */
function getWeekDisplayName(week) {
    if (isPlayoffWeek(week)) {
        return PLAYOFF_WEEKS[week].name;
    }
    return week;
}

/**
 * Get full title for a week (e.g., "Week 5 Picks" or "Wild Card Week Picks")
 */
function getWeekTitle(week, suffix = 'Picks') {
    if (isPlayoffWeek(week)) {
        return `${PLAYOFF_WEEKS[week].name} Week ${suffix}`;
    }
    return `Week ${week} ${suffix}`;
}

/**
 * Get Labor Day (first Monday of September) for a given year
 */
function getLaborDay(year) {
    // Start at September 1st
    const sept1 = new Date(year, 8, 1); // Month is 0-indexed, so 8 = September
    // Find the first Monday (day 1)
    const dayOfWeek = sept1.getDay();
    const daysUntilMonday = dayOfWeek === 0 ? 1 : (dayOfWeek === 1 ? 0 : 8 - dayOfWeek);
    return new Date(year, 8, 1 + daysUntilMonday);
}

/** `days` after `date`, at the same local time - a DST change cannot shift it. */
function addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
}

/**
 * Where each part of a season starts, at local midnight on a Tuesday.
 *
 * Week 1 starts the Tuesday after Labor Day, and every week after it - the
 * playoffs included - is the next Tuesday on. The one exception is the bye
 * before the Super Bowl, which makes week 22 two weeks long.
 *
 * The playoff weeks are counted from the season start, not pinned to dates.
 * Until October 2026 they were fixed at the 2025-26 calendar (Wild Card Jan
 * 10, Super Bowl window ending Feb 9), which was a week early for 2026: Labor
 * Day fell a week later, so week 18 Sunday computed as week 19 and locked
 * before kickoff, as did the Wild Card and Conference games, and the window
 * closed before the Super Bowl was played.
 */
function getSeasonDates(seasonYear) {
    const seasonStart = addDays(getLaborDay(seasonYear), 1);
    const weekStart = week => addDays(seasonStart, (week - 1) * 7);
    return {
        seasonStart,
        wildCardStart: weekStart(19),
        divisionalStart: weekStart(20),
        conferenceStart: weekStart(21),
        superBowlStart: weekStart(22)
    };
}

/** The calendar day it is in New York at `now`, as a local midnight like getSeasonDates' days. */
function easternCalendarDay(now) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York', year: 'numeric', month: 'numeric', day: 'numeric'
    }).formatToParts(now);
    const get = type => Number(parts.find(p => p.type === type).value);
    return new Date(get('year'), get('month') - 1, get('day'));
}

/**
 * The NFL week `now` falls in: 1 before the season, 22 from the Super Bowl
 * week on.
 *
 * Counted in calendar days rather than milliseconds. Dividing elapsed time by
 * a week's worth of ms counts from midnight in September, so once the clocks
 * go back in November the week turned at 11pm Monday - during Monday Night
 * Football.
 *
 * The day is the day in New York, not on the phone's clock: in Ireland local
 * midnight is 7pm ET, so the week turned during Monday Night Football there
 * and the Live tab went with it (reported November 2026, Bills at Vikings).
 * Every week's last game is a US Monday night, so ET midnight is after it.
 */
function calculateCurrentNFLWeek(now = new Date(), season = CURRENT_SEASON) {
    const dates = getSeasonDates(season);
    const today = easternCalendarDay(now);
    if (today < dates.seasonStart) return 1;

    if (today >= dates.superBowlStart) return 22;
    if (today >= dates.conferenceStart) return 21;
    if (today >= dates.divisionalStart) return 20;
    if (today >= dates.wildCardStart) return 19;

    const days = Math.round((today - dates.seasonStart) / (24 * 60 * 60 * 1000));
    return Math.min(Math.floor(days / 7) + 1, TOTAL_WEEKS);
}

const CURRENT_NFL_WEEK = calculateCurrentNFLWeek();

/**
 * Whether the playoffs have started, which is what gates the Playoffs tab.
 *
 * Out of season CURRENT_NFL_WEEK is week 1 of the coming season, so this is
 * false all summer rather than lingering true from last January.
 */
function isPlayoffsUnderway() {
    return CURRENT_NFL_WEEK >= FIRST_PLAYOFF_WEEK && CURRENT_NFL_WEEK <= LAST_PLAYOFF_WEEK;
}

// Default standings view. Note > rather than >=: Wild Card week still opens on
// the season standings, and only the divisional round onwards defaults to the
// playoff view. isPlayoffsUnderway() is the wider test, used for the tab itself.
currentSubcategory = CURRENT_NFL_WEEK > FIRST_PLAYOFF_WEEK ? 'playoffs' : 'blazin';

// Team name aliases (CSV name -> standard name)
const TEAM_NAME_MAP = {
    'Buccs': 'Buccaneers',
    'Bucs': 'Buccaneers',
    'TB': 'Buccaneers',
    'NYJ': 'Jets',
    'JAX': 'Jaguars',
    'CLE': 'Browns',
    'CHI': 'Bears',
    'BUF': 'Bills',
    'NE': 'Patriots',
    'BAL': 'Ravens',
    'CIN': 'Bengals',
    'ARI': 'Cardinals',
    'HOU': 'Texans',
    'LV': 'Raiders',
    'PHI': 'Eagles',
    'LAC': 'Chargers',
    'KC': 'Chiefs',
    'WSH': 'Commanders',
    'NYG': 'Giants',
    'IND': 'Colts',
    'SEA': 'Seahawks',
    'TEN': 'Titans',
    'SF': '49ers',
    'GB': 'Packers',
    'DEN': 'Broncos',
    'DET': 'Lions',
    'LAR': 'Rams',
    'CAR': 'Panthers',
    'NO': 'Saints',
    'MIN': 'Vikings',
    'DAL': 'Cowboys',
    'MIA': 'Dolphins',
    'PIT': 'Steelers',
    'ATL': 'Falcons'
};

// Team abbreviations for fallback display when logos fail to load
const TEAM_ABBREVIATIONS = {
    'Falcons': 'ATL', 'Buccaneers': 'TB', 'Jets': 'NYJ', 'Jaguars': 'JAX',
    'Browns': 'CLE', 'Bears': 'CHI', 'Bills': 'BUF', 'Patriots': 'NE',
    'Ravens': 'BAL', 'Bengals': 'CIN', 'Cardinals': 'ARI', 'Texans': 'HOU',
    'Raiders': 'LV', 'Eagles': 'PHI', 'Chargers': 'LAC', 'Chiefs': 'KC',
    'Commanders': 'WSH', 'Giants': 'NYG', 'Colts': 'IND', 'Seahawks': 'SEA',
    'Titans': 'TEN', '49ers': 'SF', 'Packers': 'GB', 'Broncos': 'DEN',
    'Lions': 'DET', 'Rams': 'LAR', 'Panthers': 'CAR', 'Saints': 'NO',
    'Vikings': 'MIN', 'Cowboys': 'DAL', 'Dolphins': 'MIA', 'Steelers': 'PIT'
};

// Team colors for fallback display
const TEAM_COLORS = {
    'Falcons': '#A71930', 'Buccaneers': '#D50A0A', 'Jets': '#125740', 'Jaguars': '#006778',
    'Browns': '#311D00', 'Bears': '#0B162A', 'Bills': '#00338D', 'Patriots': '#002244',
    'Ravens': '#241773', 'Bengals': '#FB4F14', 'Cardinals': '#97233F', 'Texans': '#03202F',
    'Raiders': '#000000', 'Eagles': '#004C54', 'Chargers': '#0080C6', 'Chiefs': '#E31837',
    'Commanders': '#5A1414', 'Giants': '#0B2265', 'Colts': '#002C5F', 'Seahawks': '#002244',
    'Titans': '#0C2340', '49ers': '#AA0000', 'Packers': '#203731', 'Broncos': '#FB4F14',
    'Lions': '#0076B6', 'Rams': '#003594', 'Panthers': '#0085CA', 'Saints': '#D3BC8D',
    'Vikings': '#4F2683', 'Cowboys': '#003594', 'Dolphins': '#008E97', 'Steelers': '#FFB612'
};

// Helper to get team logo URL (handles aliases)
function getTeamLogo(teamName) {
    const normalized = TEAM_NAME_MAP[teamName] || teamName;
    return TEAM_LOGOS[normalized] || '';
}

/**
 * The logo for a black background (the Game Details and Guess the Lines
 * headers): ESPN's "500-dark" set, where a dark mark such as the Giants'
 * navy "ny" is redrawn to show. Through ESPN's resizer at 128px, since the
 * originals run to 500 KB (the Raiders'); about 2-7 KB each.
 */
function getTeamLogoOnDark(teamName) {
    const logo = getTeamLogo(teamName);
    const path = logo.match(/^https:\/\/a\.espncdn\.com(\/i\/teamlogos\/nfl\/)500(\/[a-z]+\.png)$/);
    if (!path) return logo;
    return `https://a.espncdn.com/combiner/i?img=${path[1]}500-dark${path[2]}&h=128&w=128`;
}

/** A dark-background logo that fails: the normal logo, then the usual fallback. */
function handleDarkLogoError(img, teamName) {
    const plain = getTeamLogo(teamName);
    if (plain && img.getAttribute('src') !== plain) {
        img.onerror = () => handleLogoError(img, teamName);
        img.src = plain;
        return;
    }
    handleLogoError(img, teamName);
}

// Helper to get team abbreviation for fallback
function getTeamAbbreviation(teamName) {
    const normalized = TEAM_NAME_MAP[teamName] || teamName;
    return TEAM_ABBREVIATIONS[normalized] || teamName.substring(0, 3).toUpperCase();
}

// Helper to get team color for fallback
function getTeamColor(teamName) {
    const normalized = TEAM_NAME_MAP[teamName] || teamName;
    return TEAM_COLORS[normalized] || '#666666';
}

// Format moneyline with + or - prefix
function formatMoneyline(ml) {
    if (ml === null || ml === undefined) return 'N/A';
    return ml > 0 ? `+${ml}` : `${ml}`;
}

// Handle logo load error - show abbreviation fallback
function handleLogoError(img, teamName) {
    const abbrev = getTeamAbbreviation(teamName);
    const color = getTeamColor(teamName);
    const fallback = document.createElement('span');
    fallback.className = 'team-logo-fallback';
    fallback.textContent = abbrev;
    fallback.style.backgroundColor = color;
    fallback.setAttribute('title', teamName);
    img.replaceWith(fallback);
}

// Toggle compact card expansion
function toggleCompactCard(card) {
    card.classList.toggle('expanded');
}

// Toggle full card expansion (shows hidden stats like Worst Week)
function toggleFullCard(card) {
    card.classList.toggle('expanded');
    const expandedStats = card.querySelectorAll('.expanded-stat');
    expandedStats.forEach(stat => stat.classList.toggle('hidden'));
}

// NFL Team Logos (ESPN CDN)
const TEAM_LOGOS = {
    'Falcons': 'https://a.espncdn.com/i/teamlogos/nfl/500/atl.png',
    'Buccaneers': 'https://a.espncdn.com/i/teamlogos/nfl/500/tb.png',
    'Jets': 'https://a.espncdn.com/i/teamlogos/nfl/500/nyj.png',
    'Jaguars': 'https://a.espncdn.com/i/teamlogos/nfl/500/jax.png',
    'Browns': 'https://a.espncdn.com/i/teamlogos/nfl/500/cle.png',
    'Bears': 'https://a.espncdn.com/i/teamlogos/nfl/500/chi.png',
    'Bills': 'https://a.espncdn.com/i/teamlogos/nfl/500/buf.png',
    'Patriots': 'https://a.espncdn.com/i/teamlogos/nfl/500/ne.png',
    'Ravens': 'https://a.espncdn.com/i/teamlogos/nfl/500/bal.png',
    'Bengals': 'https://a.espncdn.com/i/teamlogos/nfl/500/cin.png',
    'Cardinals': 'https://a.espncdn.com/i/teamlogos/nfl/500/ari.png',
    'Texans': 'https://a.espncdn.com/i/teamlogos/nfl/500/hou.png',
    'Raiders': 'https://a.espncdn.com/i/teamlogos/nfl/500/lv.png',
    'Eagles': 'https://a.espncdn.com/i/teamlogos/nfl/500/phi.png',
    'Chargers': 'https://a.espncdn.com/i/teamlogos/nfl/500/lac.png',
    'Chiefs': 'https://a.espncdn.com/i/teamlogos/nfl/500/kc.png',
    'Commanders': 'https://a.espncdn.com/i/teamlogos/nfl/500/wsh.png',
    'Giants': 'https://a.espncdn.com/i/teamlogos/nfl/500/nyg.png',
    'Colts': 'https://a.espncdn.com/i/teamlogos/nfl/500/ind.png',
    'Seahawks': 'https://a.espncdn.com/i/teamlogos/nfl/500/sea.png',
    'Titans': 'https://a.espncdn.com/i/teamlogos/nfl/500/ten.png',
    '49ers': 'https://a.espncdn.com/i/teamlogos/nfl/500/sf.png',
    'Packers': 'https://a.espncdn.com/i/teamlogos/nfl/500/gb.png',
    'Broncos': 'https://a.espncdn.com/i/teamlogos/nfl/500/den.png',
    'Lions': 'https://a.espncdn.com/i/teamlogos/nfl/500/det.png',
    'Rams': 'https://a.espncdn.com/i/teamlogos/nfl/500/lar.png',
    'Panthers': 'https://a.espncdn.com/i/teamlogos/nfl/500/car.png',
    'Saints': 'https://a.espncdn.com/i/teamlogos/nfl/500/no.png',
    'Vikings': 'https://a.espncdn.com/i/teamlogos/nfl/500/min.png',
    'Cowboys': 'https://a.espncdn.com/i/teamlogos/nfl/500/dal.png',
    'Dolphins': 'https://a.espncdn.com/i/teamlogos/nfl/500/mia.png',
    'Steelers': 'https://a.espncdn.com/i/teamlogos/nfl/500/pit.png'
};

// Fallback spreads for games - used when the Odds API doesn't return data (e.g., completed games).
// Weeks can be hardcoded here during the season; anything added belongs to
// HARDCODED_DATA_SEASON (below) and is cleared automatically once the season
// rolls over each July 1st.
const FALLBACK_SPREADS = {};

// NFL Games by Week - populated dynamically from the ESPN API.
// Weeks can be hardcoded here as an in-season fallback; when adding games,
// update HARDCODED_DATA_SEASON below to the season they belong to.
const NFL_GAMES_BY_WEEK = {};

// Season that any hardcoded FALLBACK_SPREADS / NFL_GAMES_BY_WEEK entries above
// belong to. If it isn't the current season the entries are stale leftovers,
// so they are cleared in place (part of the automatic July 1st offseason reset).
const HARDCODED_DATA_SEASON = 2026;
if (HARDCODED_DATA_SEASON !== CURRENT_SEASON) {
    console.log('[Season] Clearing stale hardcoded games/spreads from a previous season');
    for (const week in NFL_GAMES_BY_WEEK) delete NFL_GAMES_BY_WEEK[week];
    for (const week in FALLBACK_SPREADS) delete FALLBACK_SPREADS[week];
}

// Immediately merge historical games if available (historical-data.js loads before app.js)
if (typeof HISTORICAL_GAMES !== 'undefined') {
    for (const week in HISTORICAL_GAMES) {
        if (!NFL_GAMES_BY_WEEK[week] || NFL_GAMES_BY_WEEK[week].length === 0) {
            NFL_GAMES_BY_WEEK[week] = HISTORICAL_GAMES[week];
        }
    }
    console.log('Historical games merged into NFL_GAMES_BY_WEEK');
}

/**
 * Check if a game is locked (past week, kickoff time has passed, or game is final)
 * @param {object} game - The game object
 * @param {number} week - The week number (optional, defaults to currentWeek)
 */
function isGameLocked(game, week = null) {
    const checkWeek = week !== null ? week : currentWeek;

    // All games from previous weeks are locked (historical data)
    if (checkWeek < CURRENT_NFL_WEEK) {
        return true;
    }

    // Check kickoff time first - if game hasn't started, it can't be locked
    // (this prevents false positives from stale live data)
    if (game.kickoff) {
        const kickoffTime = new Date(game.kickoff);
        const now = new Date();
        if (now < kickoffTime) {
            return false; // Game hasn't started yet, definitely not locked
        }
    }

    // Check if game has a stored result (completed game)
    const weekResults = getResultsForWeek(checkWeek);
    if (weekResults && weekResults[game.id]) {
        return true;
    }

    // Check if game is final from live scores
    const liveData = getLiveGameStatus(game);
    if (liveData && (liveData.status === 'STATUS_FINAL' || liveData.completed)) {
        return true;
    }

    // Kickoff time has passed (checked above), so game is locked
    if (game.kickoff) {
        return true;
    }

    return false;
}

// Live scores cache (populated from ESPN API)
let liveScoresCache = {};
let liveScoresRefreshTimer = null;
// Which run of the poll is current. Starting and stopping both move it on, so
// a run left behind - its fetch still in flight when the tab changed - sees it
// has been replaced and ends instead of queuing a second loop beside the new one.
let liveScoresPollRun = 0;
// Whether the last scoreboard fetch worked. An empty cache means "nothing to
// watch" only when it did; after a failure it means "not known yet".
let liveScoresLastFetchOk = true;
// When the last scoreboard fetch finished, worked or not (0 = never).
let liveScoresLastFetchAt = 0;

// ---------------------------------------------------------------------------
// Stream delay (December 2026, the owner's ask; the Android app's Settings >
// Stream delay, 1.21+, so app only). Someone watching on a stream is a
// minute or two behind the broadcast, and the site would spoil each score
// before they see it. With a delay set, every scoreboard fetched is kept
// (liveScoresHistory) and shown only once it is that old: liveScoresCache,
// which everything reads, is the snapshot from `delay` ago, and
// liveScoresLatest is the newest, which only the poll's own decisions read.
//
// Opening the page mid-game there is nothing that old yet, so until there is
// (streamCatchingUp) a game under way is held: neither score nor result
// shown, "Catching up" for its clock. And a result already in the Results
// sheet is not shown while the delayed scoreboard still has the game going.
// The history is also kept on the device (STREAM_HISTORY_KEY), so a reload or
// reopening the app within a few minutes does not start that wait again.
// The popup's plays and stats are delayed the same way (liveSummaryData).
// ---------------------------------------------------------------------------
const STREAM_DELAY_MAX_S = 600;
const STREAM_HOLD_STATUS = 'STATUS_STREAM_HOLD';
let liveScoresLatest = {};
const liveScoresHistory = [];
let streamCatchingUp = false;
// The delay liveScoresCache was last put in place with (applyStreamDelay).
// getGameResult and getLiveGameStatus read this, never streamDelayMs(): in the
// app that is a blocking call into native code, and one tap on the popup's
// Picks tab made 23,680 of them (December 2026).
let streamDelayApplied = 0;
const STREAM_HISTORY_KEY = 'nfl_stream_history';

/** The delay in ms: the app's setting, in seconds up to 10 minutes (any number since Sync, 1.23+); 0 in a browser. */
function streamDelayMs() {
    let seconds = 0;
    try {
        seconds = Number(window.NFLPicksApp?.streamDelay?.()) || 0;
    } catch { /* an app older than 1.21 */ }
    // ?delay=90 tries it in a browser, on the local server only.
    if (IS_LOCALHOST && typeof URLSearchParams === 'function') {
        const asked = Number(new URLSearchParams(location.search || '').get('delay'));
        if (asked > 0) seconds = asked;
    }
    return Math.max(0, Math.min(STREAM_DELAY_MAX_S, Math.round(seconds))) * 1000;
}

/** Keep a fresh scoreboard, and show it now or once it is the delay old. */
function recordLiveSnapshot(scores, at = Date.now()) {
    liveScoresLatest = scores;
    liveScoresHistory.push({ at, scores });
    const oldest = at - STREAM_DELAY_MAX_S * 1000 - 60000;
    while (liveScoresHistory.length > 1 && liveScoresHistory[1].at <= oldest) liveScoresHistory.shift();
    applyStreamDelay(at);
    const delay = streamDelayMs();
    if (delay) setTimeout(streamDelayTick, delay + 50);
    // Kept with no delay set too, in the app: a sync (appStreamSync) reads it.
    if (streamHistoryIsDemo() || !(delay || window.NFLPicksApp)) return;
    try {
        localStorage.setItem(STREAM_HISTORY_KEY, JSON.stringify(liveScoresHistory));
    } catch { /* storage full: a reload waits out the delay, as it used to */ }
}

/** The local server's made-up game must not be kept for a real visit. */
function streamHistoryIsDemo() {
    return IS_LOCALHOST && /[?&]demo=/.test(location.search || '');
}

/**
 * As the page loads: the scoreboards the last visit kept, where recent enough
 * to matter, each still waiting out the delay from when it was fetched.
 */
function restoreStreamHistory(now = Date.now()) {
    if (!streamDelayMs() && !window.NFLPicksApp) return;
    if (!streamHistoryIsDemo()) {
        try {
            const kept = JSON.parse(localStorage.getItem(STREAM_HISTORY_KEY) || '[]');
            liveScoresHistory.push(...kept.filter(h => h && h.scores && h.at <= now
                && h.at > now - STREAM_DELAY_MAX_S * 1000 - 60000));
        } catch { /* unreadable: start afresh */ }
    }
    applyStreamDelay(now);
    scheduleStreamTicks(now);
}

/** A redraw for each scoreboard on hand still waiting out the delay. */
function scheduleStreamTicks(now = Date.now()) {
    if (!streamDelayApplied) return;
    for (const { at } of liveScoresHistory) {
        if (at + streamDelayApplied > now) setTimeout(streamDelayTick, at + streamDelayApplied - now + 50);
    }
}

// ---------------------------------------------------------------------------
// Sync to my stream (the app's Settings > Stream delay, 1.23+; December 2026,
// the owner's idea). The viewer types a game clock and taps Now as their
// stream reaches it; the delay is how long ago the app was sent that clock.
// A clock, not a play: a list of plays would give away the ones to come. The
// app calls these two on the page behind Settings and stores the answer itself.
// ---------------------------------------------------------------------------
const STREAM_SYNC_POLL_MS = 10000;
// Two scoreboards further apart than this say too little about the time between.
const STREAM_SYNC_MAX_GAP_MS = 60000;
let streamSyncFetching = false;

/** Fetch the scoreboard now if the last is old: closer together, a sync is more exact. */
function streamSyncFetch(now = Date.now()) {
    if (streamSyncFetching || now - liveScoresLastFetchAt < STREAM_SYNC_POLL_MS) return;
    streamSyncFetching = true;
    fetchLiveScores().finally(() => { streamSyncFetching = false; });
}

/** The games under way, for Settings to offer. Asked every few seconds while its sync is open. */
function appStreamSyncGames() {
    streamSyncFetch();
    return {
        loaded: Object.keys(liveScoresLatest).length > 0,
        games: Object.values(liveScoresLatest)
            .filter(e => LIVE_IN_PROGRESS_STATUSES.includes(e.status))
            .map(e => ({ id: String(e.espnId), name: `${e.awayTeam} @ ${e.homeTeam}` }))
    };
}

/**
 * The delay of a stream that showed `clock` ("2:06") of `period` at `pressedAt`.
 * `{ ok, seconds, message }`, or `{ wait: true }` when the scoreboard has not
 * got there yet and the next one may.
 *
 * The clock reached the app between two scoreboards: the first at or past it,
 * and the one before. It cannot have run faster than time, so it was no
 * earlier than the one before plus the clock run since; that earliest moment is
 * used, as a delay a few seconds long spoils nothing and a short one does.
 */
function appStreamSync(espnId, period, clock, pressedAt) {
    const target = liveGameSeconds(period, clock);
    const seen = liveScoresHistory
        .map(({ at, scores }) => ({ at, entry: Object.values(scores).find(e => String(e.espnId) === String(espnId)) }))
        .filter(h => h.entry)
        .map(({ at, entry }) => ({ at, secs: entry.completed ? Infinity : liveGameSeconds(entry.period, entry.clock) }));
    const i = seen.findIndex(h => h.secs >= target);
    if (i === -1) {
        streamSyncFetch();
        return { wait: true };
    }
    if (i === 0) {
        return { ok: false, message: 'The app hasn\u2019t been following the game long enough to measure that. Keep this open for a minute or two, then try a new time.' };
    }
    const before = seen[i - 1];
    const reached = Math.min(seen[i].at, before.at + (target - before.secs) * 1000);
    if (seen[i].at - reached > STREAM_SYNC_MAX_GAP_MS) {
        return { ok: false, message: 'The app was closed when the game got to that time, so it can\u2019t tell. Try a new time.' };
    }
    const seconds = Math.max(0, Math.ceil((pressedAt - reached) / 1000));
    if (seconds > STREAM_DELAY_MAX_S) {
        return { ok: false, message: 'That comes to more than 10 minutes, the longest delay there is. Check the quarter and the clock.' };
    }
    return { ok: true, seconds };
}

/** The scoreboard as the viewer should see it at `now`. */
function delayedLiveScores(now = Date.now()) {
    const delay = streamDelayMs();
    if (!delay) return { scores: liveScoresLatest, catchingUp: false };
    let shown = null;
    for (const snapshot of liveScoresHistory) if (snapshot.at <= now - delay) shown = snapshot;
    return shown ? { scores: shown.scores, catchingUp: false } : { scores: {}, catchingUp: liveScoresHistory.length > 0 };
}

/** Put the delayed scoreboard in place; true when that changed what is shown. */
function applyStreamDelay(now = Date.now()) {
    streamDelayApplied = streamDelayMs();
    const view = delayedLiveScores(now);
    const changed = view.scores !== liveScoresCache || view.catchingUp !== streamCatchingUp;
    liveScoresCache = view.scores;
    streamCatchingUp = view.catchingUp;
    return changed;
}

/** A delayed snapshot coming due: draw it as the poll would. */
function streamDelayTick() {
    if (!applyStreamDelay() || !initialLoadComplete) return;
    renderActiveTab();
    refreshGameDetails();
    pulseLiveUpdate();
}

/** The app's Settings changed the delay: show the scoreboard as of the new one. */
function appStreamDelayChanged() {
    const was = streamDelayApplied;
    const changed = applyStreamDelay();
    if (streamDelayApplied !== was) scheduleStreamTicks();
    if (changed && initialLoadComplete) {
        renderActiveTab();
        refreshGameDetails();
    }
}

/**
 * While catching up, a game the newest scoreboard has under way (or over
 * within the last few hours) is held: it may have changed in the gap.
 */
function streamHoldsGame(game) {
    if (!streamDelayApplied) return false;
    // Before the first scoreboard lands, the schedule's own score is as new
    // as one, and would give the game away just the same.
    const noneYet = Object.keys(liveScoresLatest).length === 0;
    if (!streamCatchingUp && !noneYet) return false;
    const real = noneYet ? game : liveEntryIn(liveScoresLatest, game);
    if (!real || !real.status || real.status === 'STATUS_SCHEDULED') return false;
    const kickoff = Date.parse(game.kickoff);
    return !(real.completed && Number.isFinite(kickoff) && Date.now() - kickoff > 6 * 60 * 60 * 1000);
}

/**
 * Whether a stored result must wait: a delay is set, and the game is on the
 * scoreboard but not over as the viewer sees it (still going, or held).
 */
function streamHidesResult(game) {
    if (!streamDelayApplied) return false;
    const shown = liveEntryIn(liveScoresCache, game);
    if (shown) return !(shown.status === 'STATUS_FINAL' || shown.completed);
    return streamHoldsGame(game);
}

/** The delay in words: "30 sec", "2 min", "1 min 30 sec". */
function streamDelayText() {
    const seconds = streamDelayApplied / 1000;
    const min = Math.floor(seconds / 60), sec = seconds % 60;
    return [min ? `${min} min` : '', sec ? `${sec} sec` : ''].filter(Boolean).join(' ');
}

restoreStreamHistory();

/**
 * Fetch live scores from ESPN API
 */
async function fetchLiveScores() {
    try {
        const response = await fetchEspnScoreboard();
        const data = await response.json();

        const scores = {};

        if (data.events) {
            data.events.forEach(event => {
                const { key, entry } = liveEntryFromEvent(event);
                scores[key] = entry;
            });
        }

        recordLiveSnapshot(scores);
        liveScoresLastFetchOk = true;
        liveScoresLastFetchAt = Date.now();
        return liveScoresCache;
    } catch (error) {
        console.error('Error fetching live scores:', error);
        liveScoresLastFetchOk = false;
        liveScoresLastFetchAt = Date.now();
        return liveScoresCache; // Return cached data on error
    }
}

/**
 * One ESPN scoreboard event, reduced to what this app keeps.
 *
 * Pulled out of the fetch so the shape ESPN hands over can be tested without
 * one - it is the only place the feed's layout is known, and the only place a
 * change in it would show up.
 */
function liveEntryFromEvent(event) {
    const competition = event.competitions[0];
    const competitors = competition.competitors;
    const homeTeam = competitors.find(c => c.homeAway === 'home');
    const awayTeam = competitors.find(c => c.homeAway === 'away');
    const status = event.status;
    const situation = competition.situation || {};

    // Possession arrives as a team id, which is meaningless anywhere else in
    // the app. Resolved to a side here, once.
    const possessionId = situation.possession;
    const possession = possessionId === undefined ? null
        : possessionId === homeTeam.team.id ? 'home'
        : possessionId === awayTeam.team.id ? 'away' : null;

    return {
        // Keyed by team names, which is how a game is matched back to it when
        // there is no id to match on.
        key: `${awayTeam.team.displayName}@${homeTeam.team.displayName}`,
        entry: {
            // The exact game. Team names alone cannot tell two meetings of the
            // same pair apart, and ESPN's scoreboard only ever carries the
            // current week - so a division rematch could otherwise put a live
            // score on the earlier fixture.
            espnId: event.id,
            homeTeam: homeTeam.team.displayName,
            awayTeam: awayTeam.team.displayName,
            homeScore: parseInt(homeTeam.score) || 0,
            awayScore: parseInt(awayTeam.score) || 0,
            status: status.type.name, // STATUS_SCHEDULED, STATUS_IN_PROGRESS, STATUS_FINAL, etc.
            // ESPN's own short form, which already reads correctly in every
            // state: "11:37 - 3rd", "Halftime", "Final". Worth preferring to
            // anything hand-built from clock and period.
            statusDetail: status.type.shortDetail || status.type.detail,
            period: status.period,
            clock: status.displayClock,
            completed: status.type.completed,
            // Absent between drives and at the half, which is why the row
            // that shows them is dropped rather than left stale.
            possession,
            downDistance: situation.downDistanceText || '',
            shortDownDistance: situation.shortDownDistanceText || '',
            isRedZone: Boolean(situation.isRedZone),
            // For the Live Game Details popup: the ball's spot ("KC 35"),
            // the last play and the win probability after it (home's, 0-1),
            // each team's timeouts, and the points by quarter.
            possessionText: situation.possessionText || '',
            // ESPN counts the yard line from the home team's goal line.
            yardLine: Number.isFinite(situation.yardLine) ? situation.yardLine : null,
            distance: Number.isFinite(situation.distance) ? situation.distance : null,
            lastPlay: situation.lastPlay?.text || '',
            homeWinPct: typeof situation.lastPlay?.probability?.homeWinPercentage === 'number'
                ? situation.lastPlay.probability.homeWinPercentage : null,
            awayTimeouts: Number.isFinite(situation.awayTimeouts) ? situation.awayTimeouts : null,
            homeTimeouts: Number.isFinite(situation.homeTimeouts) ? situation.homeTimeouts : null,
            awayQuarters: (awayTeam.linescores || []).map(l => Number(l.value ?? l.displayValue) || 0),
            homeQuarters: (homeTeam.linescores || []).map(l => Number(l.value ?? l.displayValue) || 0)
        }
    };
}

/**
 * Get live score info for a specific game
 * First checks if game object has embedded status/scores (from ESPN schedule fetch),
 * then falls back to live scores cache
 */
/**
 * The live state of a game: score, status, clock.
 *
 * The cache first, because it is refreshed every couple of minutes while the
 * status embedded in a game is a snapshot from whenever the schedule was
 * fetched. Preferring the snapshot meant a score froze the moment a game
 * kicked off and only moved again on a page reload - the poll was updating a
 * cache that nothing read.
 *
 * The snapshot is still the fallback, which is what covers a week the
 * scoreboard is not currently carrying.
 */
function getLiveGameStatus(game) {
    const cached = liveCacheEntry(game);
    if (cached) return cached;

    // A stream delay: a game held while catching up shows no score, and one
    // on the scoreboard never falls back to the schedule's own (newer) snapshot.
    if (streamHoldsGame(game)) {
        return {
            homeTeam: game.homeFull || game.home, awayTeam: game.awayFull || game.away,
            homeScore: 0, awayScore: 0, status: STREAM_HOLD_STATUS, statusDetail: 'Catching up',
            completed: false, held: true
        };
    }
    if (streamDelayApplied && liveEntryIn(liveScoresLatest, game)) return null;

    if (game.status && game.status !== 'STATUS_SCHEDULED') {
        return {
            homeTeam: game.homeFull || game.home,
            awayTeam: game.awayFull || game.away,
            homeScore: game.homeScore || 0,
            awayScore: game.awayScore || 0,
            status: game.status,
            // Kept when the snapshot has them, so a label built from this one
            // can still say "5:00 Q3" before the first poll lands.
            period: game.period,
            clock: game.clock,
            completed: game.completed || game.status === 'STATUS_FINAL'
        };
    }

    return null;
}

/**
 * The live-scores cache entry for a game, as fresh as the last poll.
 *
 * By ESPN id where the game has one, since team names cannot tell two meetings
 * of the same pair apart and the scoreboard only carries the current week.
 * Names are the fallback, for a game the schedule never matched to an event.
 */
function liveCacheEntry(game) {
    return liveEntryIn(liveScoresCache, game);
}

/** A game's entry in a scoreboard (the shown one, or the newest). */
function liveEntryIn(scoreboard, game) {
    if (!game) return null;
    const entries = Object.values(scoreboard || {});

    if (game.espnId) {
        const byId = entries.find(e => e.espnId && String(e.espnId) === String(game.espnId));
        // A game with an id that the scoreboard is not carrying is not this
        // week's, and must not fall through to matching on names.
        return byId || null;
    }

    const awayName = game.away;
    const homeName = game.home;
    for (const scoreData of entries) {
        if ((scoreData.homeTeam.includes(homeName) || homeName.includes(scoreData.homeTeam.split(' ').pop())) &&
            (scoreData.awayTeam.includes(awayName) || awayName.includes(scoreData.awayTeam.split(' ').pop()))) {
            return scoreData;
        }
    }

    return null;
}

/**
 * ESPN Schedule API
 * Fetches game schedule for any NFL week
 */
const ESPN_SCHEDULE_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

/**
 * ESPN's NFL scoreboard - a week's schedule with `query` ("?seasontype=2&week=4
 * &dates=2026"), or the live scoreboard without one.
 *
 * Through the worker's /espn first. From early October 2026 ESPN stopped
 * sending browsers the Access-Control-Allow-Origin header, so a direct fetch
 * from the page failed every time - no schedules, no live scores - and the
 * standings stopped at the weeks a device had already cached. The worker is
 * not a browser, gets the data, and adds the header. ESPN direct is kept as
 * the fallback, for the day the worker is down and ESPN has fixed itself.
 */
async function fetchEspnScoreboard(query = '') {
    try {
        const viaWorker = await fetchWithTimeout(`${WORKER_PROXY_URL}/espn${query}`);
        if (viaWorker.ok) return viaWorker;
        console.warn(`[ESPN] Worker answered ${viaWorker.status}, trying ESPN directly`);
    } catch (e) {
        console.warn(`[ESPN] Worker unreachable (${e.message}), trying ESPN directly`);
    }
    return fetchWithTimeout(`${ESPN_SCHEDULE_URL}${query}`);
}

/**
 * A fetch that gives up after `ms`. A phone that puts the app away mid-fetch
 * can leave the request hanging for minutes when it comes back, and the live
 * poll waits on it before queuing the next one, so the scores sat frozen.
 */
const ESPN_FETCH_TIMEOUT_MS = 15000;
async function fetchWithTimeout(url, ms = ESPN_FETCH_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}
const SCHEDULE_CACHE_KEY = 'nfl_schedule_cache';
const SCHEDULE_CACHE_VERSION = 13; // Increment to invalidate all caches (v8 stores a missing line as null, not 0; v9 adds records, opening line, roof and forecast for Game Details; v10 the opening total; v11 every network and the venue country, and no longer ESPN's undated opening line; v12 DraftKings' moneylines; v13 briefly held ESPN's venue id, for a stadium photo since removed)
const SCHEDULE_CACHE_DURATION = 2 * 60 * 60 * 1000; // 2 hours in milliseconds
const PLAYOFF_CACHE_DURATION = 30 * 60 * 1000; // 30 minutes for playoffs (schedules may update)

/**
 * Validate that cached game data has the expected structure including full ESPN data
 */
function isValidGameData(data) {
    if (!Array.isArray(data) || data.length === 0) return false;
    // Check that at least the first game has required fields including ESPN metadata
    const game = data[0];
    return game && typeof game.id !== 'undefined' && game.away && game.home && game.day && game.kickoff;
}

/**
 * Get cached schedule from localStorage
 */
function getCachedSchedule(week) {
    try {
        const cached = localStorage.getItem(`${SCHEDULE_CACHE_KEY}_${CURRENT_SEASON}_week${week}`);
        if (!cached) return null;

        const parsed = JSON.parse(cached);
        const { timestamp, data, version } = parsed;

        // Invalidate old cache versions
        if (version !== SCHEDULE_CACHE_VERSION) {
            console.log(`[ESPN] Cache version mismatch for week ${week}, invalidating`);
            localStorage.removeItem(`${SCHEDULE_CACHE_KEY}_${CURRENT_SEASON}_week${week}`);
            return null;
        }
        const age = Date.now() - timestamp;

        // Use shorter cache duration for playoff weeks
        const maxAge = isPlayoffWeek(week) ? PLAYOFF_CACHE_DURATION : SCHEDULE_CACHE_DURATION;

        if (age < maxAge) {
            // Validate data structure - treat invalid data as cache miss
            if (!isValidGameData(data)) {
                console.log(`[ESPN] Invalid/empty cache data for week ${week}, treating as cache miss`);
                localStorage.removeItem(`${SCHEDULE_CACHE_KEY}_${CURRENT_SEASON}_week${week}`);
                return null;
            }
            const minsAgo = (age / (1000 * 60)).toFixed(0);
            console.log(`[ESPN] Using cached schedule for week ${week} (${minsAgo} mins old, ${data.length} games)`);
            return orderCachedGames(data);
        }

        // Expired, but KEPT. It is only a miss for now: a fresh fetch replaces
        // it, and if that fetch fails, staleCachedSchedule() serves it. This
        // used to delete it here, before the fetch - so when ESPN failed the
        // fallback found nothing and the week came back empty. That is how the
        // October 2026 ESPN outage blanked weeks on a phone that had them.
        console.log(`[ESPN] Schedule cache expired for week ${week}, refreshing`);
        return null;
    } catch (e) {
        console.warn('[ESPN] Error reading schedule cache:', e);
        return null;
    }
}

/**
 * A cached week's games in kickoff order, with ids and ET days recomputed - the
 * same shape a fresh fetch produces.
 */
function orderCachedGames(data) {
    data.sort((a, b) => {
        const timeA = a.kickoff ? new Date(a.kickoff).getTime() : 0;
        const timeB = b.kickoff ? new Date(b.kickoff).getTime() : 0;
        return timeA - timeB;
    });
    data.forEach((game, index) => {
        game.id = index + 1;
        if (game.kickoff) game.day = getDayName(new Date(game.kickoff));
    });
    return data;
}

/**
 * The cached schedule for a week however old it is, for when ESPN cannot be
 * reached. Still only a current-version, valid copy: an old cache version can
 * hold the pre-null `spread: 0` placeholders, which would read as pick'ems.
 */
function staleCachedSchedule(week) {
    try {
        const cached = localStorage.getItem(`${SCHEDULE_CACHE_KEY}_${CURRENT_SEASON}_week${week}`);
        if (!cached) return null;
        const { data, version, timestamp } = JSON.parse(cached);
        if (version !== SCHEDULE_CACHE_VERSION || !isValidGameData(data)) return null;
        const hours = ((Date.now() - timestamp) / (60 * 60 * 1000)).toFixed(1);
        console.log(`[ESPN] Using stale cached schedule for week ${week} (${hours}h old) - ESPN unreachable`);
        return orderCachedGames(data);
    } catch (e) {
        return null;
    }
}

/**
 * Save schedule to localStorage cache
 */
function cacheSchedule(week, data) {
    // Validate data before caching
    if (!isValidGameData(data)) {
        console.log(`[ESPN] Not caching invalid/empty schedule for week ${week}`);
        return;
    }
    try {
        localStorage.setItem(`${SCHEDULE_CACHE_KEY}_${CURRENT_SEASON}_week${week}`, JSON.stringify({
            version: SCHEDULE_CACHE_VERSION,
            timestamp: Date.now(),
            data: data
        }));
        console.log(`[ESPN] Schedule cached for week ${week} (${data.length} games, v${SCHEDULE_CACHE_VERSION})`);
    } catch (e) {
        console.warn('[ESPN] Error caching schedule:', e);
    }
}

/**
 * Clean up old/corrupt schedule caches on startup
 * Removes caches with wrong version or invalid data
 */
function cleanupScheduleCaches() {
    try {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(SCHEDULE_CACHE_KEY)) {
                try {
                    const cached = JSON.parse(localStorage.getItem(key));
                    // Remove if wrong version or invalid data
                    if (!cached.version || cached.version !== SCHEDULE_CACHE_VERSION || !isValidGameData(cached.data)) {
                        keysToRemove.push(key);
                    }
                } catch (e) {
                    keysToRemove.push(key); // Remove corrupt entries
                }
            }
        }
        if (keysToRemove.length > 0) {
            keysToRemove.forEach(key => localStorage.removeItem(key));
            console.log(`[ESPN] Cleaned up ${keysToRemove.length} old/corrupt cache entries`);
        }
    } catch (e) {
        console.warn('[ESPN] Error during cache cleanup:', e);
    }
}

// Run cache cleanup on load
cleanupScheduleCaches();

/**
 * Format day name from date in ET timezone
 */
function getDayName(date) {
    return date.toLocaleDateString('en-US', {
        weekday: 'long',
        timeZone: 'America/New_York'
    });
}

/**
 * Format time in ET
 */
function formatGameTime(dateString) {
    const date = new Date(dateString);
    return date.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZone: 'America/New_York'
    }) + ' ET';
}

// The time zones kickoffs can be drawn in, chosen in the Android app's Settings
// (1.17+) and read through window.NFLPicksApp.timeZone(), as the °F/°C setting
// is. A browser, or an older app, shows ET. Only what is drawn changes:
// game.day and game.time stay in ET, because the primetime check and the
// week's days are read off them. Keep the ids in step with TimeZones.kt.
const TIME_ZONES = [
    { id: 'America/New_York', label: 'ET', name: 'Eastern' },
    // Ireland and the US change their clocks on different weekends; the zone
    // ids carry each one's rules, so nothing here adds a fixed offset.
    { id: 'Europe/Dublin', label: 'IRL', name: 'Ireland' }
];
function displayTimeZone() {
    let id = null;
    try {
        id = window.NFLPicksApp?.timeZone?.();
    } catch (e) { /* an app older than 1.17 */ }
    return TIME_ZONES.find(zone => zone.id === id) || TIME_ZONES[0];
}

function kickoffDate(game) {
    const at = game.kickoff ? new Date(game.kickoff) : null;
    return at && !Number.isNaN(at.getTime()) ? at : null;
}

/** A game's kickoff time as drawn, "1:00 PM ET" or "10:00 AM PT". */
function displayGameTime(game) {
    const zone = displayTimeZone();
    const at = kickoffDate(game);
    if (!at || (zone === TIME_ZONES[0] && game.time)) return game.time || '';
    return at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: zone.id })
        + ' ' + zone.label;
}

/** A game's kickoff day as drawn, "Sunday": a late game can be Monday in Europe. */
function displayGameDay(game) {
    const zone = displayTimeZone();
    const at = kickoffDate(game);
    if (!at || (zone === TIME_ZONES[0] && game.day)) return game.day || '';
    return at.toLocaleDateString('en-US', { weekday: 'long', timeZone: zone.id });
}

/**
 * Extract team nickname from full team name
 * e.g., "Kansas City Chiefs" -> "Chiefs"
 */
function getTeamNickname(fullName) {
    // Handle special cases
    const specialCases = {
        'Washington Commanders': 'Commanders',
        'New York Giants': 'Giants',
        'New York Jets': 'Jets',
        'Los Angeles Rams': 'Rams',
        'Los Angeles Chargers': 'Chargers',
        'Las Vegas Raiders': 'Raiders',
        'New England Patriots': 'Patriots',
        'New Orleans Saints': 'Saints',
        'Green Bay Packers': 'Packers',
        'Kansas City Chiefs': 'Chiefs',
        'San Francisco 49ers': '49ers',
        'Tampa Bay Buccaneers': 'Buccaneers'
    };

    if (specialCases[fullName]) {
        return specialCases[fullName];
    }

    // Default: take the last word
    const parts = fullName.split(' ');
    return parts[parts.length - 1];
}

/**
 * Fetch NFL schedule from ESPN for a specific week
 */
/** A competitor's records off the scoreboard: { total, home, road }, e.g. "6-0". */
/** DraftKings' current moneyline for a side off the scoreboard's odds (-170, +142); null with none. */
function espnMoneyline(competition, side) {
    const text = String(competition?.odds?.[0]?.moneyline?.[side]?.close?.odds ?? '').trim().toUpperCase();
    if (text === 'EVEN') return 100;
    const n = parseInt(text.replace(/^\+/, ''), 10);
    return Number.isFinite(n) ? n : null;
}

/**
 * DraftKings' current spread and total off the scoreboard, in the sheet's
 * shape: { spread: 3.5, favorite: 'away', overUnder: 47.5 }, or null with no
 * line. The same reading as the worker's espnOdds + sheetLine, which is what
 * writes the Spreads tab, so the two agree but for one cron run.
 */
function espnLine(competition) {
    const odds = competition?.odds?.[0];
    const raw = String(odds?.pointSpread?.away?.close?.line ?? '').trim().toUpperCase();
    if (!raw) return null;
    const away = raw === 'PK' || raw === 'EVEN' ? 0 : parseFloat(raw);
    if (!Number.isFinite(away)) return null;
    const total = parseFloat(String(odds?.total?.over?.close?.line ?? '').replace(/^[ou]/i, ''));
    return {
        spread: Math.abs(away),
        favorite: away < 0 ? 'away' : 'home',   // a pick'em keeps a side, as the sheet's do
        overUnder: Number.isFinite(total) && total > 0 ? total : null
    };
}

// Weeks whose lines have been read from the sheet in this page's life. Until
// then this device's saved copy is only as fresh as its last visit.
const sheetLinesRead = new Set();

/**
 * Before the sheet's lines for a week have been read, a game still to kick
 * off shows ESPN's current DraftKings line rather than this device's saved
 * copy. The page paints before the sheet read (it takes 2-5s), and the saved
 * copy is whatever the line was on the last visit: 49ers -12.5 opened a page
 * in week 15 of 2026 and turned into -10.5 a few seconds later. The sheet's
 * line still takes over when it lands (applySavedSpreads); this only decides
 * what is on screen until then. Kicked-off games and past weeks are left to
 * the sheet, since a game is graded at the line it kicked off at.
 */
function takeEspnLineBeforeSheet(game, week) {
    if (sheetLinesRead.has(String(week))) return false;
    if (!game.espnLine || !hasUsableLine(game.espnLine.spread)) return false;
    if (!lineStillOpen(game, week)) return false;
    game.spread = game.espnLine.spread;
    game.favorite = game.espnLine.favorite;
    if (game.espnLine.overUnder) game.overUnder = game.espnLine.overUnder;
    return true;
}

function espnRecords(competitor) {
    const out = {};
    for (const r of competitor?.records || []) {
        if (['total', 'home', 'road'].includes(r.type) && r.summary) out[r.type] = r.summary;
    }
    return Object.keys(out).length ? out : null;
}

/**
 * The playoff week ESPN has the Super Bowl on, off any of its scoreboards: 5
 * through the 2025 season, with the Pro Bowl on 4, and 4 in 2026, which has no
 * Pro Bowl week. Every reply carries the season's calendar, which names its
 * weeks, teams known or not; then the game's own headline ("Super Bowl LXI");
 * then 5. The worker has the same function: keep them in step.
 */
function superBowlEspnWeek(data) {
    const playoffs = (data?.leagues?.[0]?.calendar || []).find(c => String(c?.value) === '3');
    const named = (playoffs?.entries || []).find(e => /super bowl/i.test(e.label || ''));
    if (Number(named?.value)) return Number(named.value);
    const headlines = (data?.events || []).flatMap(e => e.competitions?.[0]?.notes || []).map(n => n.headline || '');
    return (headlines.some(h => /super bowl/i.test(h)) && Number(data.week?.number)) || 5;
}

async function fetchNFLSchedule(week, forceRefresh = false) {
    // Check cache first unless force refresh
    // Empty arrays are treated as cache misses - always try fresh fetch
    if (!forceRefresh) {
        const cached = getCachedSchedule(week);
        if (cached && cached.length > 0) {
            return cached;
        }
        if (cached && cached.length === 0) {
            console.log(`[ESPN] Empty cache for week ${week}, attempting fresh fetch`);
        }
    }

    try {
        let url;
        if (isPlayoffWeek(week)) {
            const playoffInfo = PLAYOFF_WEEKS[week];
            url = `?seasontype=3&week=${playoffInfo.espnWeek}&dates=${CURRENT_SEASON}`;
            console.log(`[ESPN] Fetching playoff schedule for ${playoffInfo.name}...`);
        } else {
            url = `?seasontype=2&week=${week}&dates=${CURRENT_SEASON}`;
            console.log(`[ESPN] Fetching schedule for week ${week}...`);
        }
        const fetchWeek = async query => {
            const response = await fetchEspnScoreboard(query);
            if (!response.ok) {
                throw new Error(`ESPN API error: ${response.status}`);
            }
            return response.json();
        };
        let data = await fetchWeek(url);
        if (Number(week) === LAST_PLAYOFF_WEEK && superBowlEspnWeek(data) !== PLAYOFF_WEEKS[week].espnWeek) {
            data = await fetchWeek(`?seasontype=3&week=${superBowlEspnWeek(data)}&dates=${CURRENT_SEASON}`);
        }
        const games = [];

        console.log(`[ESPN] Raw response for week ${week}:`, data.events?.length || 0, 'events');

        if (data.events) {
            let gameIndex = 0;
            data.events.forEach((event) => {
                console.log(`[ESPN] Event: "${event.name}", Date: ${event.date}, ID: ${event.id}`);
                const competition = event.competitions[0];
                const competitors = competition.competitors;

                // Skip events that aren't actual NFL games (e.g., Pro Bowl, NFL Experience)
                // Real games have exactly 2 competitors with valid team IDs
                if (!competitors || competitors.length !== 2) {
                    console.log(`[ESPN] Skipping non-game event: ${event.name}`);
                    return;
                }

                const homeTeam = competitors.find(c => c.homeAway === 'home');
                const awayTeam = competitors.find(c => c.homeAway === 'away');

                // Skip if teams don't look like real NFL teams
                if (!homeTeam?.team?.displayName || !awayTeam?.team?.displayName) {
                    console.log(`[ESPN] Skipping event with invalid teams: ${event.name}`);
                    return;
                }

                // Skip Pro Bowl and other exhibition games
                const eventName = (event.name || '').toLowerCase();
                if (eventName.includes('pro bowl') || eventName.includes('experience') ||
                    eventName.includes('skills') || eventName.includes('flag')) {
                    console.log(`[ESPN] Skipping exhibition event: ${event.name}`);
                    return;
                }

                const venue = competition.venue;
                const gameDate = new Date(event.date);

                // Extract game status and scores
                const status = event.status?.type?.name || 'STATUS_SCHEDULED';
                const completed = event.status?.type?.completed || false;
                const homeScore = parseInt(homeTeam.score) || 0;
                const awayScore = parseInt(awayTeam.score) || 0;

                games.push({
                    id: ++gameIndex,
                    espnId: event.id,
                    away: getTeamNickname(awayTeam.team.displayName),
                    home: getTeamNickname(homeTeam.team.displayName),
                    awayFull: awayTeam.team.displayName,
                    homeFull: homeTeam.team.displayName,
                    // No line yet. This MUST NOT be 0: a real pick'em is 0, and
                    // a placeholder that looks like one is scored as a pick'em
                    // rather than skipped - which silently grades a line pick
                    // straight up. hasUsableLine() is what tells them apart.
                    spread: null,
                    favorite: null,
                    day: getDayName(gameDate),
                    time: formatGameTime(event.date),
                    kickoff: event.date,
                    location: venue?.address ? [venue.address.city, venue.address.state].filter(Boolean).join(', ') : '',
                    stadium: venue?.fullName || '',
                    // Kept for the forecast of a game abroad, which ESPN does not
                    // give: "Saint-Denis" alone finds Réunion first.
                    country: venue?.address?.country || '',
                    broadcast: competition.broadcasts?.[0]?.names?.[0] || '',
                    // Every network carrying it, for Game Details' logos: a Monday
                    // night game is often ESPN and ABC together.
                    networks: [...new Set((competition.broadcasts || []).flatMap(b => b.names || []))],
                    // For Game Details: records and the forecast. ESPN gives a
                    // forecast for indoor games too, so the roof is kept with it.
                    // Not ESPN's opening line: it has no time, and the group's
                    // open is Sunday night's (the worker's /lines).
                    records: { away: espnRecords(awayTeam), home: espnRecords(homeTeam) },
                    // DraftKings' moneylines, which phones no longer fetch from the
                    // Odds API now the worker keeps the sheet's lines (Game Details).
                    awayMoneyline: espnMoneyline(competition, 'away'),
                    homeMoneyline: espnMoneyline(competition, 'home'),
                    // Shown until the sheet's lines are read, for a game still
                    // to kick off (takeEspnLineBeforeSheet). Never graded.
                    espnLine: espnLine(competition),
                    indoor: venue?.indoor === true,
                    weather: event.weather?.displayValue
                        ? { text: event.weather.displayValue, temp: event.weather.temperature ?? null }
                        : null,
                    // Game status and scores from ESPN
                    status: status,
                    // The quarter and clock too: a card drawn before the first
                    // live poll lands reads its badge off this snapshot.
                    period: event.status?.period,
                    clock: event.status?.displayClock,
                    completed: completed,
                    homeScore: homeScore,
                    awayScore: awayScore
                });
            });
        }

        console.log(`[ESPN] Fetched ${games.length} games for week ${week}`);

        // Cache the results
        cacheSchedule(week, games);

        return games;
    } catch (error) {
        console.error(`[ESPN] Error fetching schedule for week ${week}:`, error);
        // The last good copy, however old, rather than an empty week.
        return staleCachedSchedule(week);
    }
}

/**
 * Load schedule for a week, merging ESPN data with existing spreads
 */
async function loadWeekSchedule(week, forceRefresh = false, skipSpreadsLoad = false) {
    // Pull this week's lines from the sheet before the games are built, so the
    // spread-application below has something to apply.
    //
    // This used to run for PLAYOFF weeks only. Every past regular-season week
    // therefore had no line source but this device's localStorage, because
    // prefetchAndSaveSpreads() only ever covers the current week and the next
    // one - so a phone that was not here in week 1 scored week 1 with no lines
    // at all, and graded every line pick straight up.
    //
    // Callers that load the spreads themselves pass skipSpreadsLoad.
    if (!skipSpreadsLoad) {
        await loadSpreadsFromGoogleSheets(week);
    }

    // For playoff weeks, fetch from ESPN
    if (isPlayoffWeek(week)) {
        const savedSpreads = getSavedSpreads();
        const weekStr = String(week);

        // Helper to apply saved spreads and fallback spreads to playoff games
        const applySpreadsToGames = (gameList) => {
            if (!gameList) return;
            const weekNum = parseInt(week); // Ensure numeric key for FALLBACK_SPREADS lookup
            gameList.forEach(game => {
                const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;

                if (takeEspnLineBeforeSheet(game, week)) return;

                // Only apply if the game has no usable line of its own
                if (!hasUsableSpread(game)) {
                    // Try saved spreads first (from localStorage - uses string keys)
                    if (savedSpreads[week] && savedSpreads[week][key]) {
                        game.spread = savedSpreads[week][key].spread;
                        game.favorite = savedSpreads[week][key].favorite;
                        if (savedSpreads[week][key].overUnder) {
                            game.overUnder = savedSpreads[week][key].overUnder;
                        }
                        console.log(`[Schedule] Applied saved spread for ${game.away} @ ${game.home}: ${game.spread}`);
                    }
                    // Fall back to hardcoded fallback spreads (uses numeric keys)
                    else if (FALLBACK_SPREADS[weekNum] && FALLBACK_SPREADS[weekNum][key]) {
                        game.spread = FALLBACK_SPREADS[weekNum][key].spread;
                        game.favorite = FALLBACK_SPREADS[weekNum][key].favorite;
                        if (FALLBACK_SPREADS[weekNum][key].overUnder) {
                            game.overUnder = FALLBACK_SPREADS[weekNum][key].overUnder;
                        }
                        console.log(`[Schedule] Applied fallback spread for ${game.away} @ ${game.home}: ${game.spread}`);
                    }
                }
                // Apply O/U if missing
                if (!game.overUnder || game.overUnder === 0) {
                    if (savedSpreads[week] && savedSpreads[week][key] && savedSpreads[week][key].overUnder) {
                        game.overUnder = savedSpreads[week][key].overUnder;
                    } else if (FALLBACK_SPREADS[weekNum] && FALLBACK_SPREADS[weekNum][key] && FALLBACK_SPREADS[weekNum][key].overUnder) {
                        game.overUnder = FALLBACK_SPREADS[weekNum][key].overUnder;
                    }
                }
            });
        };

        // Fetch ESPN games first
        const espnGames = await fetchNFLSchedule(week, forceRefresh);
        const normalizeTeam = (name) => TEAM_NAME_MAP[name] || name;

        // Check if we have historical games for this playoff week (preserves pick ID mapping)
        const historicalGames = HISTORICAL_GAMES && (HISTORICAL_GAMES[week] || HISTORICAL_GAMES[weekStr]);

        if (espnGames && espnGames.length > 0) {
            let mergedGames = [];
            const usedEspnIndices = new Set();

            // First, add historical games with ESPN data merged in (preserving IDs)
            if (historicalGames && historicalGames.length > 0) {
                historicalGames.forEach(histGame => {
                    const histAway = normalizeTeam(histGame.away).toLowerCase();
                    const histHome = normalizeTeam(histGame.home).toLowerCase();
                    const espnIndex = espnGames.findIndex(eg =>
                        eg.away.toLowerCase() === histAway && eg.home.toLowerCase() === histHome
                    );

                    if (espnIndex !== -1) {
                        const espnMatch = espnGames[espnIndex];
                        usedEspnIndices.add(espnIndex);
                        // Merge ESPN data (scores, status, times) with historical data (ID, spread)
                        mergedGames.push({
                            ...histGame,
                            espnId: espnMatch.espnId,
                            day: espnMatch.day || histGame.day,
                            time: espnMatch.time || histGame.time,
                            kickoff: espnMatch.kickoff || histGame.kickoff,
                            location: espnMatch.location || histGame.location,
                            stadium: espnMatch.stadium || histGame.stadium,
                            country: espnMatch.country,
                            broadcast: espnMatch.broadcast,
                            networks: espnMatch.networks,
                            records: espnMatch.records,
                            awayMoneyline: espnMatch.awayMoneyline,
                            homeMoneyline: espnMatch.homeMoneyline,
                            indoor: espnMatch.indoor,
                            weather: espnMatch.weather,
                            status: espnMatch.status,
                            period: espnMatch.period,
                            clock: espnMatch.clock,
                            completed: espnMatch.completed,
                            homeScore: espnMatch.homeScore,
                            awayScore: espnMatch.awayScore
                        });
                    } else {
                        mergedGames.push(histGame);
                    }
                });
            }

            // Then, add any ESPN games that weren't in historical data (upcoming games)
            // These get IDs starting after the last historical game ID
            const nextId = historicalGames ? historicalGames.length + 1 : 1;
            espnGames.forEach((espnGame, index) => {
                if (!usedEspnIndices.has(index)) {
                    mergedGames.push({
                        ...espnGame,
                        id: nextId + (mergedGames.length - (historicalGames ? historicalGames.length : 0))
                    });
                }
            });

            // Sort by kickoff time to keep games in chronological order
            mergedGames.sort((a, b) => {
                const timeA = a.kickoff ? new Date(a.kickoff).getTime() : 0;
                const timeB = b.kickoff ? new Date(b.kickoff).getTime() : 0;
                return timeA - timeB;
            });

            applySpreadsToGames(mergedGames);
            NFL_GAMES_BY_WEEK[week] = mergedGames;
            console.log(`[Schedule] Merged ${mergedGames.length} ${getWeekDisplayName(week)} games (${historicalGames ? historicalGames.length : 0} historical + ${mergedGames.length - (historicalGames ? historicalGames.length : 0)} ESPN)`);
            return mergedGames;
        } else if (historicalGames && historicalGames.length > 0) {
            // No ESPN data, use historical games only
            applySpreadsToGames(historicalGames);
            NFL_GAMES_BY_WEEK[week] = historicalGames;
            console.log(`[Schedule] Using ${historicalGames.length} historical ${getWeekDisplayName(week)} games (no ESPN data)`);
            return historicalGames;
        }

        // No historical or ESPN data available
        NFL_GAMES_BY_WEEK[week] = [];
        console.warn(`[Schedule] No games found for ${getWeekDisplayName(week)}`);
        return NFL_GAMES_BY_WEEK[week];
    }

    // For current/future regular season weeks, use cached Google Sheets games if available
    // For historical weeks, always merge with ESPN to get full game info (status, location, etc.)
    if (!forceRefresh && week >= CURRENT_NFL_WEEK && NFL_GAMES_BY_WEEK[week] && NFL_GAMES_BY_WEEK[week].length > 0) {
        console.log(`[Schedule] Using existing games for week ${week} (${NFL_GAMES_BY_WEEK[week].length} games)`);
        return NFL_GAMES_BY_WEEK[week];
    }

    // For historical weeks, merge ESPN data with historical IDs
    // ESPN provides full game info (status, location, scores) but historical data has correct IDs for picks
    if (week < CURRENT_NFL_WEEK && HISTORICAL_GAMES && HISTORICAL_GAMES[week]) {
        const historicalGames = HISTORICAL_GAMES[week];
        const espnGames = await fetchNFLSchedule(week, forceRefresh);

        if (espnGames && espnGames.length > 0) {
            // Get saved spreads for fallback
            const savedSpreads = getSavedSpreads();
            // Helper to normalize team names using TEAM_NAME_MAP
            const normalizeTeam = (name) => TEAM_NAME_MAP[name] || name;
            // Match ESPN games to historical games by team names and merge
            const mergedGames = historicalGames.map(histGame => {
                // Normalize historical team names for comparison
                const histAway = normalizeTeam(histGame.away).toLowerCase();
                const histHome = normalizeTeam(histGame.home).toLowerCase();
                // Find matching ESPN game by normalized team names
                const espnMatch = espnGames.find(eg =>
                    eg.away.toLowerCase() === histAway && eg.home.toLowerCase() === histHome
                );

                if (espnMatch) {
                    const key = `${histGame.away.toLowerCase()}_${histGame.home.toLowerCase()}`;
                    // Use saved spread if historical spread is missing
                    let spread = hasUsableLine(histGame.spread) ? histGame.spread : espnMatch.spread;
                    let favorite = hasUsableLine(histGame.spread) ? histGame.favorite : espnMatch.favorite;
                    if (!hasUsableLine(spread) && savedSpreads[week] && savedSpreads[week][key]) {
                        spread = savedSpreads[week][key].spread;
                        favorite = savedSpreads[week][key].favorite;
                    }
                    // Merge: use historical ID, best available spread, ESPN for everything else
                    return {
                        ...espnMatch,
                        id: histGame.id,
                        spread: spread,
                        favorite: favorite
                    };
                }
                // If no ESPN match, use historical data with defaults
                return {
                    ...histGame,
                    status: 'final',
                    awayScore: HISTORICAL_RESULTS[week]?.[histGame.id]?.awayScore || 0,
                    homeScore: HISTORICAL_RESULTS[week]?.[histGame.id]?.homeScore || 0
                };
            });

            NFL_GAMES_BY_WEEK[week] = mergedGames;
            console.log(`[Schedule] Merged ESPN data with historical IDs for week ${week}`);
            return mergedGames;
        }

        // Fallback: use historical data with status/scores added
        const gamesWithStatus = historicalGames.map(game => ({
            ...game,
            status: 'final',
            awayScore: HISTORICAL_RESULTS[week]?.[game.id]?.awayScore || 0,
            homeScore: HISTORICAL_RESULTS[week]?.[game.id]?.homeScore || 0
        }));
        NFL_GAMES_BY_WEEK[week] = gamesWithStatus;
        console.log(`[Schedule] Using historical data for week ${week} (ESPN unavailable)`);
        return gamesWithStatus;
    }

    // Save existing hardcoded spreads before fetching ESPN data
    const existingGames = NFL_GAMES_BY_WEEK[week] || [];
    const existingSpreads = {};
    existingGames.forEach(game => {
        // Create a key based on team matchup
        const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;
        if (hasUsableLine(game.spread)) {
            existingSpreads[key] = { spread: game.spread, favorite: game.favorite };
        }
    });

    // Fetch fresh schedule from ESPN
    const espnGames = await fetchNFLSchedule(week, forceRefresh);

    if (espnGames && espnGames.length > 0) {
        // Merge existing spreads into ESPN data
        // Get saved spreads once for efficiency
        const savedSpreads = getSavedSpreads();
        espnGames.forEach(game => {
            const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;
            // ESPN's current line beats anything this device kept, until the
            // sheet has been read.
            if (takeEspnLineBeforeSheet(game, week)) return;
            if (existingSpreads[key]) {
                game.spread = existingSpreads[key].spread;
                game.favorite = existingSpreads[key].favorite;
                console.log(`[Schedule] Preserved spread for ${game.away} @ ${game.home}: ${game.spread}`);
            }
            // Apply saved spreads for games still without a line (from previous API fetches)
            if (!hasUsableSpread(game) && hasUsableLine(savedSpreads[week]?.[key]?.spread)) {
                game.spread = savedSpreads[week][key].spread;
                game.favorite = savedSpreads[week][key].favorite;
                if (savedSpreads[week][key].overUnder) {
                    game.overUnder = savedSpreads[week][key].overUnder;
                }
                console.log(`[Schedule] Applied saved spread for ${game.away} @ ${game.home}: ${game.spread}`);
            }
            // Apply hardcoded fallback spreads for games still without a line (use parseInt for numeric key lookup)
            const weekNum = parseInt(week);
            if (!hasUsableSpread(game) && FALLBACK_SPREADS[weekNum] && FALLBACK_SPREADS[weekNum][key]) {
                game.spread = FALLBACK_SPREADS[weekNum][key].spread;
                game.favorite = FALLBACK_SPREADS[weekNum][key].favorite;
                console.log(`[Schedule] Applied fallback spread for ${game.away} @ ${game.home}: ${game.spread}`);
            }
        });
        // Sort games by kickoff time
        espnGames.sort((a, b) => {
            const timeA = a.kickoff ? new Date(a.kickoff).getTime() : 0;
            const timeB = b.kickoff ? new Date(b.kickoff).getTime() : 0;
            return timeA - timeB;
        });
        // Reassign IDs after sorting to maintain sequential order
        espnGames.forEach((game, index) => {
            game.id = index + 1;
        });
        NFL_GAMES_BY_WEEK[week] = espnGames;
        // Re-cache with sorted order
        cacheSchedule(week, espnGames);
        console.log(`[Schedule] Loaded ${espnGames.length} games for week ${week} from ESPN (sorted by kickoff)`);
    } else if (!NFL_GAMES_BY_WEEK[week]) {
        // Fallback to empty array if no data available
        NFL_GAMES_BY_WEEK[week] = [];
        console.warn(`[Schedule] No games found for week ${week}`);
    }

    // Migrate any stored picks to matchup keys now that games are available
    migrateWeekPicksToMatchupKeys(week);

    return NFL_GAMES_BY_WEEK[week];
}

/**
 * Migrate stored picks from numeric IDs to matchup keys for a specific week
 * This ensures picks remain matched to the correct games regardless of data source
 */
function migrateWeekPicksToMatchupKeys(week) {
    const weekGames = NFL_GAMES_BY_WEEK[week];
    if (!weekGames || weekGames.length === 0) return;

    const weekPicks = allPicks[week];
    if (!weekPicks) return;

    let converted = 0;
    const orphans = [];

    for (const picker in weekPicks) {
        const rekeyed = rekeyPicksByMatchup(weekPicks[picker], weekGames);
        if (rekeyed.converted > 0) {
            allPicks[week][picker] = rekeyed.picks;
            converted += rekeyed.converted;
        }
        rekeyed.orphans.forEach(key => orphans.push(`${picker}:${key}`));
    }

    // Orphans are kept, not dropped - but they are a symptom (a stale key, or a
    // schedule that changed under stored picks), so make them visible.
    if (orphans.length > 0) {
        console.warn(`[Picks] Week ${week}: ${orphans.length} pick key(s) match no game this week:`, orphans);
    }

    if (converted > 0) {
        console.warn(`[Picks] Week ${week}: converted ${converted} legacy game-id pick key(s) to matchup keys`);
        savePicksToStorage(false, true); // Save without toast, skip sync
    }
}

/**
 * Odds API cache configuration
 * Note: API key is stored in Cloudflare Worker environment variables
 */
const ODDS_CACHE_KEY = 'nfl_odds_cache';
const ODDS_CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours in milliseconds
const SAVED_SPREADS_KEY = `nfl_saved_spreads_${CURRENT_SEASON}`; // Permanent storage for spreads, season-scoped (used for completed games)

// Last seen Odds API quota, for the admin readout. The worker paces its own
// cache against this, so the display is a window onto that rather than
// something anyone needs to act on.
let apiQuota = { remaining: null, used: null, window: null };

function recordApiQuota(remaining, used, cacheWindow) {
    if (remaining !== null && remaining !== undefined) apiQuota.remaining = Number(remaining);
    if (used !== null && used !== undefined) apiQuota.used = Number(used);
    if (cacheWindow) apiQuota.window = cacheWindow;
    renderApiQuota();
}

function renderApiQuota() {
    const el = document.getElementById('api-quota');
    if (!el || apiQuota.remaining === null) return;

    const total = apiQuota.remaining + (apiQuota.used || 0);
    const low = apiQuota.remaining < 100;
    el.textContent = `Odds API: ${apiQuota.remaining} left${total ? ` of ${total}` : ''}`;
    el.title = apiQuota.window
        ? `Refreshing every ${apiQuota.window}`
        : 'Odds API credits left this month';
    el.classList.toggle('low', low);
}

/**
 * Get cached odds from localStorage
 */
function getCachedOdds() {
    try {
        const cached = localStorage.getItem(ODDS_CACHE_KEY);
        if (!cached) return null;

        const { timestamp, data } = JSON.parse(cached);
        const age = Date.now() - timestamp;

        if (age < ODDS_CACHE_DURATION) {
            const hoursAgo = (age / (1000 * 60 * 60)).toFixed(1);
            console.log(`[Odds API] Using cached odds (${hoursAgo} hours old)`);
            return data;
        }

        console.log('[Odds API] Cache expired, will fetch fresh data');
        return null;
    } catch (e) {
        console.warn('[Odds API] Error reading cache:', e);
        return null;
    }
}

/**
 * Save odds to localStorage cache
 */
function cacheOdds(data) {
    try {
        localStorage.setItem(ODDS_CACHE_KEY, JSON.stringify({
            timestamp: Date.now(),
            data: data
        }));
        console.log('[Odds API] Odds cached for 24 hours');
    } catch (e) {
        console.warn('[Odds API] Error caching odds:', e);
    }
}

/**
 * Get saved spreads from localStorage (permanent storage for completed games)
 * Returns object: { week: { 'away_home': { spread, favorite, overUnder } } }
 */
function getSavedSpreads() {
    try {
        const saved = localStorage.getItem(SAVED_SPREADS_KEY);
        return saved ? JSON.parse(saved) : {};
    } catch (e) {
        console.warn('[Spreads] Error reading saved spreads:', e);
        return {};
    }
}

/**
 * Save a spread to localStorage (permanent storage)
 * This is called when we get spreads from the API, so they're preserved after games complete
 */
function saveSpread(week, awayTeam, homeTeam, spread, favorite, overUnder = null) {
    try {
        const saved = getSavedSpreads();
        if (!saved[week]) saved[week] = {};

        const key = `${awayTeam.toLowerCase()}_${homeTeam.toLowerCase()}`;
        saved[week][key] = { spread, favorite };
        if (overUnder !== null) {
            saved[week][key].overUnder = overUnder;
        }

        localStorage.setItem(SAVED_SPREADS_KEY, JSON.stringify(saved));
    } catch (e) {
        console.warn('[Spreads] Error saving spread:', e);
    }
}

/**
 * True while a game's line can still legitimately change: it is in the current
 * week or later and its kickoff is known and still ahead. Once a game has
 * kicked off its line is fixed for grading, and a game whose kickoff we do not
 * know is left alone rather than guessed at.
 */
function lineStillOpen(game, week) {
    if (parseInt(week) < CURRENT_NFL_WEEK) return false;
    if (!game.kickoff) return false;
    return new Date(game.kickoff) > new Date();
}

/**
 * True while a game should show the sheet's line over the one it holds: any
 * game of the current week or later whose kickoff is known, started or not.
 * Nothing writes a kicked-off game's line to the sheet (spreadsStillOpen, and
 * the worker's /sync), so after kickoff the sheet holds the line it kicked off
 * at, or an admin's correction of it, and that is what it is graded at.
 */
function lineFollowsSheet(game, week) {
    if (parseInt(week) < CURRENT_NFL_WEEK) return false;
    return Boolean(game.kickoff);
}

/**
 * Apply saved spreads to the games in memory.
 *
 * A game with no line takes the saved one - that is how a completed game keeps
 * showing the spread it was played at. A game that has NOT kicked off also
 * takes the saved one when it differs: the saved bucket is refreshed from the
 * shared sheet, so it is as fresh as the last device to hit the Odds API,
 * whereas the game object may be carrying whatever this device stored a week
 * ago. Seahawks -10 (the lookahead line before Darnold's injury) sat on one
 * screen through a whole Sunday of everyone else seeing -3.5 because this only
 * ever filled in a blank.
 *
 * A game of this week that has kicked off follows the sheet too
 * (lineFollowsSheet), since nothing writes its line there after kickoff; that
 * is how a corrected line reaches every screen. A past week keeps its lines.
 */
function applySavedSpreads() {
    const saved = getSavedSpreads();
    let appliedCount = 0;

    Object.entries(NFL_GAMES_BY_WEEK).forEach(([week, games]) => {
        if (!games) return;

        games.forEach(game => {
            const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;

            // The sheet has not been read (yet, or it failed): ESPN's current
            // line stands rather than this device's copy from its last visit.
            if (takeEspnLineBeforeSheet(game, week)) return;

            // If game has a spread but we don't have it saved, save it now (preserves spreads before games complete)
            if (hasUsableLine(game.spread) && (!saved[week] || !saved[week][key])) {
                saveSpread(week, game.away, game.home, game.spread, game.favorite, game.overUnder);
                console.log(`[Spreads] Auto-saved spread for ${game.away} @ ${game.home}: ${game.spread}`);
            }

            // A blank sheet cell reads as '', which is not a line and must not
            // be copied onto the game.
            const savedLine = saved[week]?.[key];
            if (!hasUsableLine(savedLine?.spread)) return;

            const differs = Number(savedLine.spread) !== Number(game.spread)
                || savedLine.favorite !== game.favorite;
            const takeSaved = !hasUsableSpread(game)
                || (differs && lineFollowsSheet(game, week));
            // The total by the same rule, on its own: it moves without the
            // spread, and since the worker keeps the sheet's lines current a
            // total that only filled a blank would leave an open page on the
            // number it loaded with.
            const savedTotal = Number(savedLine.overUnder);
            const takeTotal = savedTotal > 0 && (!(Number(game.overUnder) > 0)
                || (savedTotal !== Number(game.overUnder) && lineFollowsSheet(game, week)));
            if (takeTotal) game.overUnder = savedTotal;
            if (!takeSaved) return;

            game.spread = savedLine.spread;
            game.favorite = savedLine.favorite;
            appliedCount++;
            console.log(`[Spreads] Applied saved spread for ${game.away} @ ${game.home}: ${game.spread}`);
        });
    });

    if (appliedCount > 0) {
        console.log(`[Spreads] Applied ${appliedCount} saved spreads`);
    }
}

/**
 * Check if today is an NFL game day (Thursday, Saturday, Sunday, Monday)
 * Games typically occur on these days during the season
 */
function isNFLGameDay() {
    const day = new Date().getDay();
    // 0 = Sunday, 1 = Monday, 4 = Thursday, 5 = Friday (holiday weeks), 6 = Saturday
    // Friday added for holiday week games (e.g., day after Christmas)
    return day === 0 || day === 1 || day === 4 || day === 5 || day === 6;
}

/**
 * Fetch current NFL odds from The Odds API via worker proxy
 * Fetches spreads, moneyline (h2h), and totals (over/under)
 * Uses DraftKings as the primary source
 */
async function fetchNFLOdds(forceRefresh = false) {
    // Returns { games, fresh } or null. `fresh` is true only when the lines came
    // from the worker on this call; false means this device's own localStorage
    // copy, which may be up to a day old and must never be pushed to the sheet.
    // Check cache first unless force refresh
    if (!forceRefresh) {
        const cached = getCachedOdds();
        if (cached) return { games: cached, fresh: false };
    }

    try {
        console.log('[Odds API] Fetching odds via worker proxy...');
        // Past the browser's HTTP cache: the worker's cached responses carry a
        // max-age of hours, so a forced refresh would otherwise reread this
        // device's own copy without reaching the worker at all. The worker's
        // edge cache still answers, so this spends no credits.
        const response = await fetch(`${WORKER_PROXY_URL}/odds`, { cache: 'no-cache' });

        if (!response.ok) {
            throw new Error(`Odds API error: ${response.status}`);
        }

        const games = await response.json();

        // Log remaining API requests from headers
        const remaining = response.headers.get('x-requests-remaining');
        const used = response.headers.get('x-requests-used');
        if (remaining) {
            console.log(`[Odds API] Requests used: ${used}, remaining: ${remaining}`);
        }
        // The worker forwards these on cache hits too, so this stays current
        // without costing a call. It also reports the window its pacer chose.
        recordApiQuota(remaining, used, response.headers.get('X-Cache-Duration'));

        console.log(`[Odds API] Fetched odds for ${games.length} games`);

        // Cache the results
        cacheOdds(games);

        return { games, fresh: true };
    } catch (error) {
        console.warn('[Odds API] Fetch failed:', error.message);

        // Try stale cache on error
        const staleCache = localStorage.getItem(ODDS_CACHE_KEY);
        if (staleCache) {
            console.log('[Odds API] Using stale cache due to fetch error');
            return { games: JSON.parse(staleCache).data, fresh: false };
        }
        return null;
    }
}

/**
 * Check if current week has hardcoded fallback spreads
 */
function hasHardcodedSpreads(week) {
    const games = NFL_GAMES_BY_WEEK[week];
    if (!games || games.length === 0) return false;
    // Check if at least one game carries a usable line
    return games.some(g => hasUsableLine(g.spread));
}

/**
 * Update NFL_GAMES_BY_WEEK with odds from The Odds API
 * Includes spreads, moneyline (h2h), and totals (over/under)
 *
 * Hybrid approach to conserve API calls:
 * - Game days: Fetch fresh odds from API
 * - Non-game days with cached odds: Use cached data (no API call)
 * - Non-game days with fallback spreads: Use fallbacks (no API call)
 * - Non-game days without cache or fallbacks: Fetch from API (first playoff load)
 *
 * This ensures playoff weeks also conserve API calls after the first fetch.
 *
 * @param {boolean} forceRefresh - If true, bypass cache and fetch fresh data
 * @returns {Promise<boolean>} true only when lines FROM THE WORKER were applied
 *   on this call. Every fallback - this device's cached odds, hardcoded
 *   spreads - applies what it can and returns false, because those numbers
 *   may be a day old and the caller must not push them to the shared sheet.
 *   The admin refresh button and prefetchAndSaveSpreads both gate on it.
 */
async function updateOddsFromAPI(forceRefresh = false) {
    const cached = getCachedOdds();
    const isGameDay = isNFLGameDay();
    const hasFallbackSpreads = hasHardcodedSpreads(currentWeek);
    const isPlayoff = isPlayoffWeek(currentWeek);

    // Hybrid logic to conserve API calls on non-game days:
    // 1. If we have valid cached odds → use them (works for both regular season and playoffs)
    // 2. If we have fallback spreads → use them (regular season only)
    // 3. Otherwise → need to fetch from API
    if (!forceRefresh && !isGameDay) {
        // Priority 1: Use cached odds if available (applies to playoffs too)
        if (cached) {
            console.log(`[Odds API] Non-game day - using cached odds${isPlayoff ? ' (playoff week)' : ''}`);
            applyOddsData(cached);
            return false;
        }
        // Priority 2: Use fallback spreads for regular season
        if (hasFallbackSpreads) {
            console.log('[Odds API] Non-game day with fallback spreads - skipping API call');
            return false;
        }
        // No cache and no fallbacks - need to fetch (first load of playoff week)
        console.log(`[Odds API] Non-game day but no cached odds${isPlayoff ? ' for playoff week' : ''} - fetching from API`);
    }

    // Fetch odds from API (will use cache if valid)
    const fetched = await fetchNFLOdds(forceRefresh);
    if (!fetched) {
        console.warn('[Odds API] Could not fetch odds');
        // Fall back to cached data or hardcoded spreads
        if (cached) {
            console.log('[Odds API] API failed, using stale cached odds');
            applyOddsData(cached);
        } else if (hasFallbackSpreads) {
            console.log('[Odds API] API failed, using hardcoded fallback spreads');
        }
        return false;
    }

    applyOddsData(fetched.games);
    if (!fetched.fresh) {
        console.log('[Odds API] Applied this device\'s cached odds - not fresh, not for syncing');
    }
    return fetched.fresh;
}

/**
 * Apply odds data to NFL_GAMES_BY_WEEK
 */
function applyOddsData(oddsData) {

    let updatedCount = 0;

    // Process each game from the API
    oddsData.forEach(game => {
        const homeTeam = game.home_team;
        const awayTeam = game.away_team;

        // Find bookmaker (prefer DraftKings, fallback to FanDuel)
        const bookmaker = game.bookmakers?.find(b => b.key === 'draftkings') ||
                          game.bookmakers?.find(b => b.key === 'fanduel');

        if (!bookmaker) return;

        // Extract spread data
        const spreadsMarket = bookmaker.markets?.find(m => m.key === 'spreads');
        let spread = null;
        let favorite = null;
        if (spreadsMarket) {
            const homeOutcome = spreadsMarket.outcomes?.find(o => o.name === homeTeam);
            if (homeOutcome) {
                const homeSpread = homeOutcome.point;
                spread = Math.abs(homeSpread);
                favorite = homeSpread < 0 ? 'home' : 'away';
            }
        }

        // Extract moneyline data
        const h2hMarket = bookmaker.markets?.find(m => m.key === 'h2h');
        let homeMoneyline = null;
        let awayMoneyline = null;
        if (h2hMarket) {
            const homeOutcome = h2hMarket.outcomes?.find(o => o.name === homeTeam);
            const awayOutcome = h2hMarket.outcomes?.find(o => o.name === awayTeam);
            if (homeOutcome) homeMoneyline = homeOutcome.price;
            if (awayOutcome) awayMoneyline = awayOutcome.price;
        }

        // Extract totals (over/under) data
        const totalsMarket = bookmaker.markets?.find(m => m.key === 'totals');
        let overUnder = null;
        if (totalsMarket) {
            const overOutcome = totalsMarket.outcomes?.find(o => o.name === 'Over');
            if (overOutcome) {
                overUnder = overOutcome.point;
            }
        }

        // Match to our games by team name
        for (const week in NFL_GAMES_BY_WEEK) {
            const weekGames = NFL_GAMES_BY_WEEK[week];
            if (!weekGames || weekGames.length === 0) continue;

            for (const weekGame of weekGames) {
                // Match by full team name or nickname
                const homeTeamLower = homeTeam.toLowerCase();
                const awayTeamLower = awayTeam.toLowerCase();
                const gameHomeLower = weekGame.home.toLowerCase();
                const gameAwayLower = weekGame.away.toLowerCase();
                const gameHomeFullLower = (weekGame.homeFull || weekGame.home).toLowerCase();
                const gameAwayFullLower = (weekGame.awayFull || weekGame.away).toLowerCase();

                // Check if home teams match
                const homeMatch = homeTeamLower === gameHomeFullLower ||
                                  homeTeamLower.includes(gameHomeLower) ||
                                  gameHomeLower.includes(homeTeamLower.split(' ').pop());

                // Check if away teams match
                const awayMatch = awayTeamLower === gameAwayFullLower ||
                                  awayTeamLower.includes(gameAwayLower) ||
                                  gameAwayLower.includes(awayTeamLower.split(' ').pop());

                if (homeMatch && awayMatch) {
                    // NEVER update spreads for games that have already started
                    // Once a game begins, the line is locked for pick evaluation
                    const weekNum = parseInt(week);
                    const gameHasStarted = weekNum < CURRENT_NFL_WEEK ||
                        (weekGame.kickoff && new Date(weekGame.kickoff) <= new Date());

                    if (gameHasStarted) {
                        // Game has started - only update moneylines for display
                        // Spreads and over/under are locked for pick evaluation
                        if (homeMoneyline !== null) weekGame.homeMoneyline = homeMoneyline;
                        if (awayMoneyline !== null) weekGame.awayMoneyline = awayMoneyline;
                        // Skip spread and over/under updates - lines are locked
                        break;
                    }

                    // Game hasn't started - safe to update all odds data
                    if (spread !== null) {
                        weekGame.spread = spread;
                        weekGame.favorite = favorite;
                        // Save spread permanently so it's preserved after the game completes
                        saveSpread(week, weekGame.away, weekGame.home, spread, favorite, overUnder);
                    }
                    if (homeMoneyline !== null) weekGame.homeMoneyline = homeMoneyline;
                    if (awayMoneyline !== null) weekGame.awayMoneyline = awayMoneyline;
                    if (overUnder !== null) weekGame.overUnder = overUnder;
                    updatedCount++;
                    break;
                }
            }
        }
    });

    // Debug: log matching details
    console.log('[Odds API] API games:', oddsData.map(g => `${g.away_team} @ ${g.home_team}`));
    console.log('[Odds API] Local games by week:', Object.entries(NFL_GAMES_BY_WEEK).map(([w, games]) =>
        `Week ${w}: ${games?.length || 0} games - ${games?.slice(0, 2).map(g => `${g.away} @ ${g.home}`).join(', ') || 'none'}`
    ));

    // Debug: log unmatched games from the API
    if (updatedCount === 0) {
        console.log('[Odds API] No games matched! First few API games:', oddsData.slice(0, 3).map(g => `${g.away_team} @ ${g.home_team}`));
        console.log('[Odds API] First few local games:', Object.values(NFL_GAMES_BY_WEEK).flat().slice(0, 3).map(g => `${g.away} @ ${g.home} (${g.awayFull || 'no full'} @ ${g.homeFull || 'no full'})`));
    }

    console.log(`[Odds API] Applied odds to ${updatedCount} games`);

    // First, apply saved spreads (from previous API fetches) for completed games
    applySavedSpreads();

    // Then apply fallback spreads for any games still at 0 (e.g., games never fetched from API)
    Object.entries(NFL_GAMES_BY_WEEK).forEach(([week, games]) => {
        const weekNum = parseInt(week); // Convert to number for FALLBACK_SPREADS lookup
        if (!games || !FALLBACK_SPREADS[weekNum]) return;
        games.forEach(game => {
            if (!hasUsableSpread(game)) {
                const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;
                if (FALLBACK_SPREADS[weekNum][key]) {
                    game.spread = FALLBACK_SPREADS[weekNum][key].spread;
                    game.favorite = FALLBACK_SPREADS[weekNum][key].favorite;
                    console.log(`[Odds API] Applied fallback spread for ${game.away} @ ${game.home}: ${game.spread}`);
                }
            }
        });
    });

    // Debug: log what weeks have games loaded
    console.log('[Odds API] Weeks with games:', Object.keys(NFL_GAMES_BY_WEEK).filter(w => NFL_GAMES_BY_WEEK[w]?.length > 0));

    // Re-cache schedules with updated spreads so they persist
    Object.entries(NFL_GAMES_BY_WEEK).forEach(([week, games]) => {
        if (games && games.length > 0) {
            // Only re-cache if any game has a spread (to preserve the data)
            const hasSpread = games.some(g => hasUsableLine(g.spread));
            if (hasSpread) {
                cacheSchedule(parseInt(week), games);
            }
        }
    });

    // Re-render if we're on the picks tab
    if (currentCategory === 'make-picks') {
        renderGames();
    }

    return true;
}

// Keep old function name for backwards compatibility
async function updateSpreadsFromAPI(forceRefresh = false) {
    return updateOddsFromAPI(forceRefresh);
}

/**
 * What the Refresh Spreads button does, without the toasts: fetch the lines,
 * share them through the sheet, redraw. Returns { ok, message } so the app's
 * Admin Settings can report the result where it was asked for.
 */
async function refreshSpreadsNow() {
    const success = await updateSpreadsFromAPI(true); // Force refresh
    if (success) {
        // Sync to Google Sheets so other users get the updated spreads
        await syncSpreadsToGoogleSheets();
        renderGames(); // Re-render to show new spreads
        return { ok: true, message: 'Spreads updated and synced!' };
    }
    // Still render - saved spreads should be applied
    renderGames();
    return { ok: false, message: 'Could not fetch odds. Using saved/fallback spreads.' };
}

// How long to wait between live-score fetches.
//
// Two rates, because shouldPollLiveScores() stays true on nothing but
// scheduled games - which is most of the week. Half a minute is right while
// something is being played and wasteful when the only thing to catch is a
// kickoff.
const LIVE_REFRESH_PLAYING_MS = 30000;
const LIVE_REFRESH_WAITING_MS = 120000;

/** True while any game is actually being played. */
function anyGameInProgress() {
    // The newest scoreboard: how often to fetch does not wait for a stream delay.
    return Object.values(liveScoresLatest)
        .some(scoreData => LIVE_IN_PROGRESS_STATUSES.includes(scoreData.status));
}

/** How long to wait before the next fetch. */
function liveRefreshDelay() {
    return anyGameInProgress() ? LIVE_REFRESH_PLAYING_MS : LIVE_REFRESH_WAITING_MS;
}

/**
 * Check if we should keep polling for live scores
 * Returns true if any games are in progress OR scheduled (not yet final)
 */
function shouldPollLiveScores() {
    const scores = Object.values(liveScoresLatest);
    // Nothing cached because the fetch failed is not "no games": a page whose
    // first fetch failed used to stop here and never poll again, its scores
    // frozen until somebody changed tab. Keep trying instead.
    if (scores.length === 0) return !liveScoresLastFetchOk;

    for (const scoreData of scores) {
        // Keep polling if any game is in progress (a delay included - it
        // resumes, and the resumption is exactly what the poll is for)
        if (LIVE_IN_PROGRESS_STATUSES.includes(scoreData.status)) {
            return true;
        }
        // Also keep polling if games are scheduled (to catch when they start)
        if (scoreData.status === 'STATUS_SCHEDULED') {
            return true;
        }
    }
    // All games are final - no need to poll
    return false;
}

/** Start polling with a fetch now, replacing any poll already running. */
function startLiveScoresRefresh() {
    stopLiveScoresRefresh();
    pollLiveScores(liveScoresPollRun, true);
}

// Back on screen this long after the last fetch: fetch again straight away.
const LIVE_RESUME_STALE_MS = 10000;

/**
 * The page is back on screen. A phone freezes timers while the app is away,
 * so the queued fetch can fire late and one caught mid-request can hang; the
 * scores used to sit as they were until that ran out. Restarting the poll
 * fetches now and leaves any hung run behind (it is no longer current).
 *
 * @returns {boolean} whether a fetch was started
 */
function refreshLiveScoresIfStale(now = Date.now()) {
    if (!initialLoadComplete) return false;
    if (currentCategory !== 'make-picks' && currentCategory !== 'live') return false;
    if (now - liveScoresLastFetchAt < LIVE_RESUME_STALE_MS) return false;
    startLiveScoresRefresh();
    return true;
}

/**
 * Check if all games in a week are completed
 */
function areAllGamesCompleted(week) {
    const games = NFL_GAMES_BY_WEEK[week];
    if (!games || games.length === 0) return false;

    return games.every(gameHasFinished);
}

/** Whether one game is over, by the schedule's own status or the live scores. */
function gameHasFinished(game) {
    // Check embedded status from ESPN schedule data
    if (game.status === 'STATUS_FINAL' || game.completed) return true;
    // Check live scores cache
    const liveData = getLiveGameStatus(game);
    return Boolean(liveData && (liveData.status === 'STATUS_FINAL' || liveData.completed));
}

/**
 * Check if current week's games are all complete and advance to next week if so
 * Returns true if we advanced to the next week
 */
async function checkAndAdvanceWeekIfNeeded() {
    const games = NFL_GAMES_BY_WEEK[currentWeek];
    if (!games || games.length === 0) return false;

    const allComplete = areAllGamesCompleted(currentWeek);
    if (!allComplete) return false;

    // All games are complete - check if next week is available
    const nextWeek = currentWeek + 1;
    if (nextWeek > LAST_PLAYOFF_WEEK) return false; // Season is over

    console.log(`[Auto-advance] All ${getWeekDisplayName(currentWeek)} games are complete, advancing to ${getWeekDisplayName(nextWeek)}`);

    // Load next week's schedule
    await loadWeekSchedule(nextWeek, true); // Force refresh to get latest data

    // Only advance if next week actually has games
    if (NFL_GAMES_BY_WEEK[nextWeek] && NFL_GAMES_BY_WEEK[nextWeek].length > 0) {
        currentWeek = nextWeek;
        setupWeekButtons();
        updateWeekUI();
        return true;
    }

    return false;
}

/**
 * Proactively fetch and save spreads for upcoming weeks
 * This ensures spreads are captured before games start
 * Falls back to Google Sheets backup if spreads are missing locally
 */
/** True when two instants fall on the same calendar day in this device's timezone. */
function sameLocalDay(a, b) {
    return a.getFullYear() === b.getFullYear() &&
           a.getMonth() === b.getMonth() &&
           a.getDate() === b.getDate();
}

// How stale the sheet's lines may get on a day with a game still to kick off.
// The worker's own cache floor is 2h, so asking more often than that is wasted.
const GAME_DAY_REFRESH_MS = 3 * 60 * 60 * 1000;

/**
 * Should this load spend an Odds API fetch on the current week?
 *
 * Once a day used to be the whole rule - the first visitor refreshes, everyone
 * else reads the sheet. Cheap, but a Wednesday injury did not reach anyone
 * until Thursday's first visitor, and Sunday's number was whatever the morning
 * caught. So on a day when a current-week game is still to kick off, refresh
 * once the sheet is more than GAME_DAY_REFRESH_MS old; otherwise stay daily.
 *
 * "Game day" is read off the week's own kickoffs rather than a fixed list of
 * weekdays, so Saturday slates, holiday Fridays and playoff weekends count and
 * a quiet Thursday does not. A game that has already kicked off does not count
 * either: its line is fixed, so there is nothing left to catch.
 *
 * Cost at this rate: roughly 15 fetches a week, ~200 credits a month of the
 * 500. The worker's pacer still backstops it if that ever runs hot.
 */
function spreadsNeedRefresh(lastUpdated, games, now = new Date()) {
    if (!lastUpdated) return true;
    const updated = new Date(lastUpdated);
    if (isNaN(updated.getTime())) return true;

    const lineStillToCatch = (games || []).some(g => {
        if (!g.kickoff) return false;
        const kickoff = new Date(g.kickoff);
        return kickoff > now && sameLocalDay(kickoff, now);
    });
    if (lineStillToCatch) return now - updated > GAME_DAY_REFRESH_MS;
    return !sameLocalDay(updated, now);
}

async function prefetchAndSaveSpreads() {
    console.warn(`[Prefetch] === STARTING prefetchAndSaveSpreads, currentWeek=${currentWeek} ===`);
    const weeksToCheck = [currentWeek];

    // Also check next week if it exists
    if (currentWeek < LAST_PLAYOFF_WEEK) {
        weeksToCheck.push(currentWeek + 1);
    }

    // Load schedules in parallel for weeks that need them
    const schedulePromises = weeksToCheck
        .filter(week => !NFL_GAMES_BY_WEEK[week] || NFL_GAMES_BY_WEEK[week].length === 0)
        .map(week => {
            console.log(`[Prefetch] Loading schedule for week ${week}...`);
            // Spreads are loaded for every week in this list just below.
            return loadWeekSchedule(week, false, true);
        });

    if (schedulePromises.length > 0) {
        await Promise.all(schedulePromises);
    }

    // Load spreads from Google Sheets in parallel for all weeks
    console.log(`[Prefetch] Loading spreads from Google Sheets for weeks: ${weeksToCheck.join(', ')}...`);
    const spreadResults = await Promise.all(
        weeksToCheck.map(async (week) => {
            const games = NFL_GAMES_BY_WEEK[week];
            if (!games || games.length === 0) {
                return { week, sheetResult: null, games: [] };
            }
            const sheetResult = await loadSpreadsFromGoogleSheets(week);
            return { week, sheetResult, games };
        })
    );

    // Apply saved spreads once after all loads complete
    let saved = getSavedSpreads();
    applySavedSpreads();

    // Determine if we need Odds API refresh based on results
    let needsOddsApiRefresh = false;

    for (const { week, sheetResult, games } of spreadResults) {
        if (!games || games.length === 0) continue;

        const weekNum = parseInt(week);

        // For current week: daily, or every few hours on a day with a game to come
        if (weekNum === CURRENT_NFL_WEEK && !needsOddsApiRefresh) {
            const lastUpdated = sheetResult?.lastUpdated;
            if (spreadsNeedRefresh(lastUpdated, games)) {
                console.log(`[Prefetch] Week ${week} spreads last updated: ${lastUpdated || 'never'} - refreshing`);
                needsOddsApiRefresh = true;
            } else {
                console.log(`[Prefetch] Week ${week} spreads are recent enough (${lastUpdated})`);
            }
        }

        // Check if we have spreads saved for all games in this week
        let missingSpreadGames = games.filter(game => {
            const key = `${game.away.toLowerCase()}_${game.home.toLowerCase()}`;
            const hasSaved = hasUsableLine(saved[week]?.[key]?.spread);
            const hasGame = hasUsableLine(game.spread);
            return !hasSaved && !hasGame;
        });

        // Only trigger API refresh for missing spreads in the CURRENT week
        if (missingSpreadGames.length > 0) {
            if (weekNum === CURRENT_NFL_WEEK) {
                console.log(`[Prefetch] Week ${week} has ${missingSpreadGames.length} games missing spreads - will fetch from API`);
                needsOddsApiRefresh = true;
            } else {
                console.log(`[Prefetch] Week ${week} has ${missingSpreadGames.length} games missing spreads (future week - skipping API fetch)`);
            }
        } else {
            console.log(`[Prefetch] Week ${week} spreads are complete`);
        }
    }

    // If we need fresh spreads (sheet too old, or lines missing), call Odds API
    if (needsOddsApiRefresh) {
        console.log(`[Prefetch] Fetching fresh spreads from Odds API...`);
        const fresh = await updateOddsFromAPI(true);
        // Push to the sheet ONLY when the lines actually came from the worker,
        // so later visitors read them instead of fetching again. On a failed
        // fetch the local bucket still holds whatever this device stored last
        // time - a week-old lookahead line, say - and pushing that would
        // overwrite the sheet's fresher numbers for everyone.
        if (fresh) {
            await syncSpreadsToGoogleSheets();
        } else {
            console.warn('[Prefetch] Odds refresh returned no fresh lines - not syncing spreads to the sheet');
        }
        applySavedSpreads();
    }

    // Re-cache schedules with updated spreads
    for (const week of weeksToCheck) {
        if (NFL_GAMES_BY_WEEK[week] && NFL_GAMES_BY_WEEK[week].length > 0) {
            cacheSchedule(week, NFL_GAMES_BY_WEEK[week]);
        }
    }
}

/**
 * Preload next week's games when current week is complete
 * This helps ensure playoff weeks transition smoothly
 */
async function preloadNextWeekIfAvailable() {
    const nextWeek = currentWeek + 1;
    // Allow preloading up to LAST_PLAYOFF_WEEK (don't limit to CURRENT_NFL_WEEK)
    const maxWeek = LAST_PLAYOFF_WEEK;

    // Don't preload beyond max week
    if (nextWeek > maxWeek) return;

    // Check if we already have games for next week
    if (NFL_GAMES_BY_WEEK[nextWeek] && NFL_GAMES_BY_WEEK[nextWeek].length > 0) {
        console.log(`[Preload] Next week ${nextWeek} already has ${NFL_GAMES_BY_WEEK[nextWeek].length} games`);
        // Load spreads from Google Sheets
        await loadSpreadsFromGoogleSheets(nextWeek);
        applySavedSpreads();
        return;
    }

    console.log(`[Preload] Loading games for ${getWeekDisplayName(nextWeek)}...`);
    await loadWeekSchedule(nextWeek);

    // Load spreads from Google Sheets
    await loadSpreadsFromGoogleSheets(nextWeek);
    applySavedSpreads();

    // Update the week dropdown to show the new week if not already there
    setupWeekButtons();
    console.log(`[Preload] ${getWeekDisplayName(nextWeek)} is now available`);
}

/**
 * Queue the next live-scores fetch.
 *
 * A timeout that reschedules itself rather than a fixed interval, for two
 * reasons: the rate depends on whether anything is being played, which can
 * change between fetches; and at half a minute a slow fetch would otherwise
 * overlap the one behind it.
 */
function scheduleLiveScoresRefresh(run) {
    clearTimeout(liveScoresRefreshTimer);
    liveScoresRefreshTimer = setTimeout(() => pollLiveScores(run, false), liveRefreshDelay());
}

/**
 * One fetch of the scores, then the next one queued - as long as `run` is
 * still the current poll. A fetch takes a moment, and a tab change in that
 * moment stops this run and may start another; either way this one must not
 * queue anything, or two loops end up polling side by side and `stop` can
 * reach neither.
 */
async function pollLiveScores(run, first) {
    // Anything in here can throw - a failed fetch, a sync that times out
    // - and a timeout that reschedules itself only at the end would then
    // never fire again, stopping the afternoon's updates dead. An interval
    // would have survived it by firing again regardless, so the rescheduling
    // goes in a finally.
    let done = false;
    try {
        await fetchLiveScores();
        if (run !== liveScoresPollRun) return;

        // The first fetch can land before the page has finished loading, and
        // the load draws the page itself once the odds are in.
        if (!first || initialLoadComplete) renderActiveTab();
        // A page left open moves to Live at a busy day's first kickoff, and
        // back to Make Picks when its last game ends.
        if (initialLoadComplete) applyDefaultTab();
        // An open Live Game Details follows the game on the same beat.
        refreshLiveGameDetails();
        preloadDelayedSummaries();
        // With a stream delay, the pulse waits for the snapshot to be shown.
        if (liveScoresLastFetchOk && !streamDelayMs()) pulseLiveUpdate();

        // Sync any newly final games to Google Sheets
        await syncResultsToGoogleSheets(currentWeek, 'ESPN');

        // Stop polling when all games are final
        if (!shouldPollLiveScores()) {
            console.log('All games final - stopping live refresh');
            done = true;
            if (run === liveScoresPollRun) stopLiveScoresRefresh();

            // Check if next week's games are available and preload them
            if (!first) await preloadNextWeekIfAvailable();
        }
    } catch (error) {
        console.error('[Live] Refresh failed, will try again:', error);
    } finally {
        if (!done && run === liveScoresPollRun) scheduleLiveScoresRefresh(run);
    }
}

/**
 * Stop live scores refresh. Moving the run on also ends a fetch that is in
 * flight: it finds it is no longer current and queues nothing.
 */
function stopLiveScoresRefresh() {
    liveScoresPollRun++;
    if (liveScoresRefreshTimer) {
        clearTimeout(liveScoresRefreshTimer);
        liveScoresRefreshTimer = null;
    }
}

// Game Results by Week - Update as games finish
// Format: { week: { gameId: { winner: 'away'|'home', awayScore: X, homeScore: Y } } }
const NFL_RESULTS_BY_WEEK = {
    // Example for week 15:
    // 15: {
    //     1: { winner: 'home', awayScore: 17, homeScore: 24 }
    // }
};

// Merge historical results if available
if (typeof HISTORICAL_RESULTS !== 'undefined') {
    for (const week in HISTORICAL_RESULTS) {
        if (!NFL_RESULTS_BY_WEEK[week]) {
            NFL_RESULTS_BY_WEEK[week] = HISTORICAL_RESULTS[week];
        }
    }
    console.log('Historical results merged into NFL_RESULTS_BY_WEEK');
}

// Helper function to get games for current week (season-aware)
function getGamesForWeek(week) {
    // If viewing a historical season, get data from seasonData
    if (typeof currentSeason !== 'undefined' && currentSeason !== CURRENT_SEASON && seasonData[currentSeason]) {
        const data = seasonData[currentSeason];
        return data.games[week] || data.games[String(week)] || [];
    }
    // Current season uses live data
    return NFL_GAMES_BY_WEEK[week] || NFL_GAMES_BY_WEEK[String(week)] || [];
}

// Helper function to get results for current week (season-aware)
function getResultsForWeek(week) {
    // If viewing a historical season, get data from seasonData
    if (typeof currentSeason !== 'undefined' && currentSeason !== CURRENT_SEASON && seasonData[currentSeason]) {
        const data = seasonData[currentSeason];
        return data.results[week] || data.results[String(week)] || {};
    }
    // Current season uses live data
    return NFL_RESULTS_BY_WEEK[week] || NFL_RESULTS_BY_WEEK[String(week)] || {};
}

// Helper function to get all picks for a week (season-aware)
function getPicksForWeek(week) {
    // If viewing a historical season, get data from seasonData
    if (typeof currentSeason !== 'undefined' && currentSeason !== CURRENT_SEASON && seasonData[currentSeason]) {
        const data = seasonData[currentSeason];
        return data.picks[week] || data.picks[String(week)] || {};
    }
    // Current season uses live data
    return allPicks[week] || allPicks[String(week)] || {};
}

// --- Pick keys -------------------------------------------------------------
// Picks are keyed by matchup ("away_home") rather than by game.id, because game
// ids are positional: loadWeekSchedule reassigns them (id = index + 1) after
// sorting by kickoff, and they differ between the ESPN, Google Sheets and
// historical-YYYY.js sources. A matchup key means the same thing everywhere.
//
// The season is deliberately NOT part of the key. Every store that holds picks
// is already season-scoped one level up, so 2025 and 2026 keys can never meet:
//   - localStorage:  nflPicks_<season> / clearedPicks_<season>
//   - Google Sheet:  the Week column is season-prefixed ("2026_5", see toSheetWeek)
//   - historical:    getSeasonData(season), loaded from a per-season file
// Within a season the week is part of the path, and division rematches flip
// home/away, so a repeated matchup still gets a distinct key.

// TEAM_NAME_MAP re-keyed by lowercase alias, so a name that has already been
// lowercased (e.g. read back out of a stored key) still normalizes.
const TEAM_ALIAS_LOWER = Object.fromEntries(
    Object.entries(TEAM_NAME_MAP).map(([alias, name]) => [alias.toLowerCase(), name.toLowerCase()])
);

// Normalize a team name so aliases and relocations map to one canonical form
// ("Buccs"/"Bucs"/"TB" -> "buccaneers"). Without this a rename would orphan
// every pick on that team.
function normalizeTeamName(name) {
    if (!name) return '';
    const trimmed = String(name).trim();
    const canonical = TEAM_NAME_MAP[trimmed] || TEAM_ALIAS_LOWER[trimmed.toLowerCase()] || trimmed;
    return canonical.toLowerCase();
}

// Re-normalize a key that was built elsewhere. The Apps Script backup composes
// "away_home" from the raw team-name columns without going through
// TEAM_NAME_MAP, so keys coming back from the sheet are normalized on ingest to
// stop the client and server drifting apart on aliases.
// Keys that are not "a_b" (e.g. a legacy numeric id) are returned untouched and
// converted later by rekeyPicksByMatchup().
function normalizePickKey(rawKey) {
    const parts = String(rawKey).split('_');
    if (parts.length !== 2) return String(rawKey);
    return `${normalizeTeamName(parts[0])}_${normalizeTeamName(parts[1])}`;
}

// The one place a pick key is constructed. Everything that reads or writes a
// pick must go through this.
function pickKey(game) {
    if (!game) return '';
    return `${normalizeTeamName(game.away)}_${normalizeTeamName(game.home)}`;
}

// Look up a picker's picks for a game. Matchup key only - no game-id fallback,
// since a positional id would silently attribute picks to whichever game landed
// in that slot. Legacy id-keyed data is converted up front by
// rekeyPicksByMatchup(), not tolerated here.
function getPicksForGame(pickerPicks, game) {
    if (!pickerPicks) return {};
    return pickerPicks[pickKey(game)] || {};
}

/**
 * One picker's pick for one game, from the two places a pick can be.
 *
 * What is stored locally wins over what came back from the sheet: the local
 * copy is this device's own edit, the cache is what the backup held when it was
 * last read. The two are merged rather than chosen between, so a pick split
 * across them - a line here, the Blazin' star there - comes back whole.
 */
function pickFromSources(game, localPicks, cachedPicks) {
    return {
        ...getPicksForGame(cachedPicks, game),
        ...getPicksForGame(localPicks, game)
    };
}

/**
 * Convert one picker's picks for a week from game-id keys to matchup keys.
 *
 * Idempotent: keys that are already valid matchup keys for this week pass
 * through untouched. Fields are merged rather than overwritten, so a game that
 * ended up split across two keys (e.g. {line,winner} under "rams_seahawks" and
 * {blazin:true} under "1") is reunited instead of losing one half.
 *
 * Keys that match neither a game id nor a matchup in this week are kept as-is
 * and reported as orphans - dropping them would lose picks silently.
 *
 * @returns {{picks: object, converted: number, orphans: string[]}}
 */
function rekeyPicksByMatchup(pickerPicks, weekGames) {
    const result = { picks: {}, converted: 0, orphans: [] };
    if (!pickerPicks) return result;
    if (!weekGames || weekGames.length === 0) {
        result.picks = pickerPicks;
        return result;
    }

    const idToKey = {};
    const validKeys = new Set();
    weekGames.forEach(game => {
        const key = pickKey(game);
        idToKey[String(game.id)] = key;
        validKeys.add(key);
    });

    // Integer-like keys iterate first in JS, so legacy id-keyed entries are
    // merged in before the matchup-keyed ones and lose any field conflict.
    for (const storedKey of Object.keys(pickerPicks)) {
        const pick = pickerPicks[storedKey];
        let target;

        if (validKeys.has(storedKey)) {
            target = storedKey;
        } else if (idToKey[storedKey]) {
            target = idToKey[storedKey];
            result.converted++;
        } else {
            target = storedKey;
            result.orphans.push(storedKey);
        }

        result.picks[target] = { ...(result.picks[target] || {}), ...pick };
    }

    return result;
}

/**
 * The picks a picker has for a week as the UI sees them: the Google Sheets
 * cache with local picks layered on top (local wins).
 *
 * renderGames and updateBlazinStarStates MUST read picks through this. When
 * they read different views, a star renders enabled and then disables itself
 * on the next click - the Blazin' 5 "works for a moment" bug.
 */
function getPickerPicksForWeek(week = currentWeek, picker = currentPicker) {
    const weekStr = String(week);
    const seasonPicks = getPicksForWeekAndSeason(week, currentSeason) || {};
    const localPicks = seasonPicks[picker] || {};
    const cachedPicks = weeklyPicksCache[week]?.picks?.[picker]
        || weeklyPicksCache[weekStr]?.picks?.[picker] || {};
    return { ...cachedPicks, ...localPicks };
}

/**
 * Count a picker's Blazin' 5 picks for a week, for the 5-pick cap.
 *
 * Counted over the week's full schedule rather than Object.values(picks): a
 * stale orphan key would inflate the count and disable every star, and the
 * card filter (all/upcoming/completed) must not change the cap either.
 */
function countBlazinPicks(week = currentWeek, picker = currentPicker) {
    if (isPlayoffWeek(week)) return 0;
    const picks = getPickerPicksForWeek(week, picker);
    return getGamesForWeekAndSeason(week, currentSeason)
        .reduce((n, game) => n + (getPicksForGame(picks, game).blazin ? 1 : 0), 0);
}

// Season-aware helper functions

/**
 * Check if viewing a historical (non-current) season
 */
function isHistoricalSeason() {
    return currentSeason !== CURRENT_SEASON;
}

/**
 * Get games for a specific week and season
 * @param {number} week - Week number
 * @param {number} season - Season year (defaults to currentSeason)
 */
function getGamesForWeekAndSeason(week, season = currentSeason) {
    season = Number(season);
    if (season === CURRENT_SEASON) {
        return getGamesForWeek(week);
    }
    const data = getSeasonData(season);
    if (!data || !data.games) return [];
    return data.games[week] || data.games[String(week)] || [];
}

/**
 * Get results for a specific week and season
 * @param {number} week - Week number
 * @param {number} season - Season year (defaults to currentSeason)
 */
function getResultsForWeekAndSeason(week, season = currentSeason) {
    season = Number(season);
    if (season === CURRENT_SEASON) {
        return getResultsForWeek(week);
    }
    const data = getSeasonData(season);
    if (!data || !data.results) return {};
    return data.results[week] || data.results[String(week)] || {};
}

/**
 * Get picks for a specific week and season
 * @param {number} week - Week number
 * @param {number} season - Season year (defaults to currentSeason)
 */
function getPicksForWeekAndSeason(week, season = currentSeason) {
    season = Number(season);
    if (season === CURRENT_SEASON) {
        return allPicks[week] || allPicks[String(week)] || {};
    }
    const data = getSeasonData(season);
    if (!data || !data.picks) return {};
    return data.picks[week] || data.picks[String(week)] || {};
}

/**
 * Get the maximum week number for a season
 * Historical seasons have all weeks complete; current season uses CURRENT_NFL_WEEK
 * @param {number} season - Season year (defaults to currentSeason)
 */
function getMaxWeekForSeason(season = currentSeason) {
    if (season === CURRENT_SEASON) {
        return CURRENT_NFL_WEEK;
    }
    // Historical seasons are complete - return 22 (includes playoffs) or check actual data
    const data = getSeasonData(season);
    if (data && data.games) {
        const weeks = Object.keys(data.games).map(Number).filter(n => !isNaN(n));
        return weeks.length > 0 ? Math.max(...weeks) : LAST_PLAYOFF_WEEK;
    }
    return LAST_PLAYOFF_WEEK;
}

/**
 * Historical season files (historical-YYYY.js) key their picks by game id.
 * Convert them to matchup keys once, at load time, so that every consumer can
 * read picks the same way regardless of which season is being viewed.
 * Results stay id-keyed - they are always read alongside the same games array
 * they were generated with.
 */
function normalizeSeasonPicks(data, season) {
    if (!data || !data.picks || !data.games || data.__pickKeysNormalized) return data;

    let converted = 0;
    const orphans = [];

    for (const weekKey of Object.keys(data.picks)) {
        const weekGames = data.games[weekKey] || data.games[String(weekKey)] || [];
        if (weekGames.length === 0) continue;

        for (const picker of Object.keys(data.picks[weekKey])) {
            const rekeyed = rekeyPicksByMatchup(data.picks[weekKey][picker], weekGames);
            data.picks[weekKey][picker] = rekeyed.picks;
            converted += rekeyed.converted;
            rekeyed.orphans.forEach(key => orphans.push(`wk${weekKey} ${picker}:${key}`));
        }
    }

    data.__pickKeysNormalized = true;
    if (orphans.length > 0) {
        console.warn(`[Picks] ${season}: ${orphans.length} pick key(s) match no game that week:`, orphans.slice(0, 20));
    }
    console.log(`[Picks] ${season}: converted ${converted} pick key(s) to matchup keys`);
    return data;
}

/**
 * Load season data (lazy loading for historical seasons)
 * @param {number} season - Season year to load
 * @returns {Promise<object|null>} - Season data or null if load failed
 */
/**
 * The current season, presented in the same shape as a historical archive.
 *
 * There is no historical-<CURRENT_SEASON>.js: the live season lives in
 * NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK and allPicks until it is archived at
 * the end of the year. Without this, History offered the current season in its
 * dropdown and then failed to load it, because loadSeasonData went looking for
 * an archive file that will not exist until the season is over.
 *
 * Only `games` is really needed - it builds the week list - since every read
 * after that goes through the season-aware getters, which already return live
 * data for CURRENT_SEASON. The rest is included so the object is honest about
 * what it represents.
 *
 * Built fresh each call rather than cached: it changes as picks and results
 * come in, and a cached copy would quietly go stale mid-season.
 */
/**
 * Season data for reading, whichever season it is.
 *
 * seasonData only ever holds ARCHIVED seasons - loadSeasonData fills it from
 * historical-<year>.js. The season in progress has no archive, so anything
 * that reached into seasonData directly found nothing for it and rendered an
 * empty state: that is why History showed "No data available" for the current
 * season even once it loaded.
 *
 * Read through this rather than getSeasonData(season). The only place that should
 * touch the map directly is loadSeasonData, which owns it.
 */
function getSeasonData(season) {
    const year = Number(season);
    if (year === CURRENT_SEASON) return buildCurrentSeasonView();
    return seasonData[year];
}

function buildCurrentSeasonView() {
    const games = {};
    const results = {};
    const picks = {};

    for (let week = 1; week <= LAST_PLAYOFF_WEEK; week++) {
        const weekGames = NFL_GAMES_BY_WEEK[week];
        if (!weekGames || weekGames.length === 0) continue;

        games[week] = weekGames;
        if (NFL_RESULTS_BY_WEEK[week]) results[week] = NFL_RESULTS_BY_WEEK[week];
        if (allPicks[week]) picks[week] = allPicks[week];
    }

    return { games, results, picks, season: CURRENT_SEASON, isLive: true };
}

// Seasons before this are historical-<year>.js files only.
const FIRST_WORKER_ARCHIVE = 2026;

/**
 * A finished season from the worker's own archive (GET /season), in the shape
 * of a historical-<year>.js: used when there is no such file, so a file added
 * to the repo wins, corrections in it included. Null when there is none.
 */
async function fetchSeasonArchive(season) {
    if (season < FIRST_WORKER_ARCHIVE) return null;
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/season?season=${season}`);
        if (!response.ok) return null;
        const archive = await response.json();
        if (!archive?.games || !archive.results || !archive.picks || Number(archive.season) !== season) return null;
        if (!archive.complete) console.warn(`[Season] The ${season} archive is still missing:`, archive.missing);
        if (archive.cowherd && Object.keys(archive.cowherd).length > 0) {
            window[`COWHERD_${season}_RESULTS`] = archive.cowherd;
        }
        return { games: archive.games, results: archive.results, picks: archive.picks };
    } catch (error) {
        console.warn(`[Season] The ${season} archive could not be read:`, error.message);
        return null;
    }
}

async function loadSeasonData(rawSeason, { quiet = false } = {}) {
    // Season values come off <select> elements, so they arrive as strings as
    // often as numbers, and '2026' === 2026 is false. Coerce once here rather
    // than trust every caller: getting this wrong sent the current season to
    // the archive loader, which 404ed on a historical-<year>.js that will not
    // exist until the season is over.
    const season = Number(rawSeason);
    if (!Number.isFinite(season)) {
        console.error(`[Season] Not a season: ${rawSeason}`);
        return null;
    }

    // The season in progress has no archive file - assemble it from the live
    // data instead. Deliberately before the seasonData cache check, so it is
    // never served stale.
    if (season === CURRENT_SEASON) {
        return buildCurrentSeasonView();
    }

    // Already loaded into seasonData
    if (seasonData[season]) {
        return seasonData[season];
    }

    // Check if data is already available on window (from historical-data.js loaded at startup)
    const dataKey = `SEASON_${season}_DATA`;
    if (window[dataKey]) {
        seasonData[season] = normalizeSeasonPicks(window[dataKey], season);
        console.log(`Using pre-loaded ${season} season data`);
        return seasonData[season];
    }

    // Already loading - wait for it
    if (seasonDataLoading[season]) {
        return seasonDataLoading[season];
    }

    // Show loading indicator. Not for a background probe: the standings do not
    // wait on it, so a full-screen overlay for a column would be a lie about
    // what is blocking - and hiding it again would pull an overlay somebody
    // else put up.
    const releaseLoadingState = () => { if (!quiet) hideLoadingState(); };
    if (!quiet) showLoadingState(`Loading ${season} season...`);

    // Create loading promise
    seasonDataLoading[season] = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `historical-${season}.js`;

        script.onload = () => {
            // Access the loaded data (file sets window.SEASON_XXXX_DATA)
            const dataKey = `SEASON_${season}_DATA`;
            if (window[dataKey]) {
                seasonData[season] = normalizeSeasonPicks(window[dataKey], season);
                console.log(`Loaded ${season} season data`);
                releaseLoadingState();
                resolve(seasonData[season]);
            } else {
                console.error(`${dataKey} not found after loading script`);
                releaseLoadingState();
                reject(new Error(`Season data not found`));
            }
            delete seasonDataLoading[season];
        };

        script.onerror = async () => {
            // No file: the worker archives each season after its Super Bowl.
            const archived = await fetchSeasonArchive(season);
            if (archived) {
                seasonData[season] = normalizeSeasonPicks(archived, season);
                releaseLoadingState();
                delete seasonDataLoading[season];
                resolve(seasonData[season]);
                return;
            }
            // quiet: a background probe, not something anybody asked for, and
            // shouting about a missing archive on every page load would train
            // people to ignore the toast.
            const msg = `historical-${season}.js did not load - the season is not archived yet`;
            if (quiet) console.log(`[Season] ${msg}`); else console.error(msg);
            releaseLoadingState();
            if (!quiet) showToast(`Failed to load ${season} season data`, 'error');
            delete seasonDataLoading[season];
            reject(new Error(`Failed to load season data`));
        };

        document.head.appendChild(script);
    });

    try {
        return await seasonDataLoading[season];
    } catch (error) {
        return null;
    }
}

// DOM Elements
const dashboard = document.getElementById('dashboard');
const leaderboard = document.getElementById('leaderboard');
const tabs = document.querySelectorAll('.tab');
// The Standings strip's buttons only. The Live tab has a strip of the same
// class; catching its buttons here would hand them to setActiveSubcategory
// with no subcategory and toggle their highlight from the wrong tab.
const subtabs = document.querySelectorAll('#standings-subtabs .subtab');
const standingsSubtabs = document.getElementById('standings-subtabs');
const liveSubtabs = document.getElementById('live-subtabs');

// Initialize picks storage for all weeks and pickers
function initializePicksStorage() {
    for (let week = 1; week <= TOTAL_WEEKS; week++) {
        if (!allPicks[week]) {
            allPicks[week] = {};
        }
        PICKERS.forEach(picker => {
            if (!allPicks[week][picker]) {
                allPicks[week][picker] = {};
            }
        });
    }
}
initializePicksStorage();

// (game-id -> matchup key conversion now lives in rekeyPicksByMatchup, above)

// Merge historical picks if available (from historical-data.js)
if (typeof HISTORICAL_PICKS !== 'undefined') {
    for (const week in HISTORICAL_PICKS) {
        if (!allPicks[week]) {
            allPicks[week] = {};
        }

        // Get historical games for this week to enable ID-to-matchup-key conversion
        const weekGames = (typeof HISTORICAL_GAMES !== 'undefined') ? HISTORICAL_GAMES[week] : null;

        for (const picker in HISTORICAL_PICKS[week]) {
            // For playoff weeks (19+), always use historical data (overrides localStorage)
            // For regular season, only merge if picker has no picks
            const weekNum = parseInt(week);
            if (weekNum >= 19 || !allPicks[week][picker] || Object.keys(allPicks[week][picker]).length === 0) {
                // Migrate numeric IDs to matchup keys for portability
                allPicks[week][picker] = rekeyPicksByMatchup(HISTORICAL_PICKS[week][picker], weekGames).picks;
            }
        }
    }
    console.log('Historical picks merged into allPicks (with matchup key migration)');
}

/**
 * Initialize the application
 */
function init() {
    // Initialize currentWeek with calculated value
    currentWeek = CURRENT_NFL_WEEK;

    // Show the current season in the header and tab title
    // (index.html only has an empty placeholder, so the year can never go stale)
    const seasonDisplay = document.getElementById('season-display');
    if (seasonDisplay) {
        seasonDisplay.textContent = CURRENT_SEASON;
    }
    document.title = `NFL Picks Dashboard - ${CURRENT_SEASON} Season`;

    // Fill the week headings ("Week 1 Picks" etc.) - index.html defaults them to "--"
    // and loadCSVData no longer runs when the legacy stats workbook is stale.
    const picksWeekNum = document.getElementById('picks-week-num');
    if (picksWeekNum) {
        picksWeekNum.textContent = getWeekTitle(currentWeek, 'Picks');
    }

    // Note: Historical data (games, results, picks) is merged immediately when app.js loads
    // See the merge blocks after NFL_GAMES_BY_WEEK, NFL_RESULTS_BY_WEEK, and initializePicksStorage()

    setupTabs();
    setupSeasonDropdown();
    setupWeekButtons();
    setupPickerButtons();
    setupPicksActions();
    setupDarkMode();
    setupAppSettingsButton();
    setupConfirmModal();
    setupRetryButton();
    initCollapsibleSections();
    setupConsolidatedTabs();
    setupPullToRefresh();
    setupTeamRecordsDropdown();
    setupBlazinTeamRecordsDropdown();
    setupHistoryBlazinRecords();
    setupPatternFilters();
    syncPickerDropdowns(false);
    setupPlayoffComparisonControls();
    setupGuessTab();
    trackTabsHeight();
    loadPicksFromStorage();

    // Show loading state
    showLoadingState();

    // Load data from Google Sheets
    loadFromGoogleSheets();

    // Its own worker reads, nothing from the sheet: puts the tab up when a week is open.
    startGuessTheLines();
    startBracket();
}

/**
 * The header's gear, shown only inside the Android app, which puts a bridge on
 * the page as window.NFLPicksApp. The app's Settings hold the phone's picker
 * (the page opens as them) and its notifications.
 */
function setupAppSettingsButton() {
    const button = document.getElementById('app-settings-btn');
    const app = window.NFLPicksApp;
    if (!button || !app || typeof app.openSettings !== 'function') return;
    button.classList.remove('hidden');
    button.addEventListener('click', () => app.openSettings());

    // An app with the admin tools in its Settings takes the admin actions off
    // the bottom of the picks. Asked rather than assumed, so a browser and an
    // older app that lacks them both keep the buttons.
    if (typeof app.hasAdminTools === 'function' && app.hasAdminTools()) {
        document.body.classList.add('app-admin-tools');
    }
}

/**
 * Where a tapped notification lands, called by the Android app (1.12+):
 * Blazin' 5 results open Standings on the Blazin' 5 table for the week the
 * results are about (Individual Weeks), a pick reminder opens Make Picks on
 * its week. A cold start is still loading when the app calls, so this waits
 * for the first load to finish.
 */
async function openFromApp(target, week) {
    for (let i = 0; !initialLoadComplete && i < 150; i++) {
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    tabChosenByReader = true;
    if (target === 'standings-blazin') {
        // A week with no results yet is not in the dropdown, and
        // populateStandingsWeeks() falls back to the latest one that is.
        standingsScope = 'week';
        const w = Number(week);
        standingsWeek = w >= 1 ? w : (currentWeek || null);
        await setActiveCategory('standings');
        await setActiveSubcategory('blazin');
        // Draws the week table and syncs the toggle, whatever tab it came from.
        setStandingsScope('week');
    } else if (target === 'make-picks') {
        await setActiveCategory('make-picks');
        const w = Number(week);
        if (w >= 1 && w !== currentWeek && w <= getMaxNavigableWeek()) await setCurrentWeek(w);
    }
}

/**
 * The app's Settings changed the time zone (1.17+): redraw what is on screen,
 * whose kickoff times were drawn in the old one. renderGames redraws an open
 * Game Details popup too.
 */
function appTimeZoneChanged() {
    renderActiveTab();
}

/**
 * Whether the app's Settings keeps a tab up all the time, whatever its
 * schedule (1.18+): 'alwaysShowLive' or 'alwaysShowGuess'. False in a
 * browser and in an older app, which have no such setting.
 */
function appAlwaysShows(setting) {
    try {
        return window.NFLPicksApp?.[setting]?.() === true;
    } catch {
        return false;
    }
}

/** The app's Settings changed which tabs are always up (1.18+): put them up or take them down now. */
function appTabSettingsChanged() {
    updateLiveTabVisibility();
    updateGuessTabVisibility();
}

/**
 * Run one of the admin actions the app's Settings moved off the picks.
 *
 * An app that can take the answer (adminResult, app 1.5+) stays in Admin
 * Settings while this runs behind it, and is told how it went - so the result
 * shows where it was asked for. An older app closed Settings to come here, so
 * for it the page's own buttons are clicked and their toasts do the telling.
 */
async function runAppAdminAction(action) {
    const app = window.NFLPicksApp;
    if (!app || typeof app.adminResult !== 'function') {
        const id = { 'refresh-spreads': 'refresh-spreads-btn', 'export-picks': 'export-all-picks-btn' }[action];
        if (id) document.getElementById(id)?.click();
        return;
    }

    let result;
    try {
        if (action === 'refresh-spreads') {
            result = await refreshSpreadsNow();
        } else if (action === 'export-picks') {
            const text = exportAllPicksText();
            if (text === null) {
                result = { ok: false, message: 'No games available for this week.' };
            } else {
                app.copy(text);
                result = { ok: true, message: `${getWeekTitle(currentWeek, '').trim()} picks copied. Paste them into WhatsApp.` };
            }
        } else {
            return;
        }
    } catch (e) {
        result = { ok: false, message: e?.message || 'Something went wrong.' };
    }
    app.adminResult(action, result.ok, result.message, appAdminInfo());
}

/** The admin actions' state for the app's Settings: the Odds API credits line. */
function appAdminInfo() {
    return document.getElementById('api-quota')?.textContent || '';
}

/**
 * Whether the phone or computer itself is set to dark. The Android app says so
 * itself (phoneDark, 1.22+): its WebView always answers "light" to
 * prefers-color-scheme, because the app's own window theme is a light one.
 */
function deviceIsDark() {
    try {
        const dark = window.NFLPicksApp?.phoneDark?.();
        if (typeof dark === 'boolean') return dark;
    } catch { /* the media query, then */ }
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Draw the page in the saved theme ('dark' or 'light'), or the device's own with none saved. */
function applyTheme() {
    const saved = localStorage.getItem('theme');
    const dark = saved === 'dark' || (saved !== 'light' && deviceIsDark());
    const root = document.documentElement;
    if (dark === (root.getAttribute('data-theme') === 'dark')) return;
    if (dark) root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');

    // Re-render the open tab's charts with the new colours. Only the
    // Standings tab draws the dashboard: on History it un-hid the
    // Standings sections inside the History tab, and switching back did
    // not hide them again (the owner's catch, December 2026).
    if (!initialLoadComplete) return;
    if (currentCategory === 'standings' && (dashboardData || usingComputedStandings())) {
        renderDashboard();
    } else if (currentCategory === 'history') {
        renderHistoryNetChart();
    }
}

/**
 * The app's Settings chose a theme, or the phone switched between light and
 * dark (1.22+). takeTheme hands over a choice once - 'system', 'light' or
 * 'dark', else '' - so the header's toggle can still change it afterwards.
 * The app's start script takes it instead when no page was open to be told.
 */
function appThemeChanged() {
    try {
        const theme = window.NFLPicksApp?.takeTheme?.();
        if (theme === 'system') localStorage.removeItem('theme');
        else if (theme === 'dark' || theme === 'light') localStorage.setItem('theme', theme);
    } catch { /* keep the theme there is */ }
    applyTheme();
}

/**
 * Setup dark mode toggle
 */
function setupDarkMode() {
    const toggle = document.getElementById('dark-mode-toggle');
    if (!toggle) return;

    applyTheme();
    // With no theme saved, an open page follows the device as it changes.
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);

    toggle.addEventListener('click', () => {
        const newTheme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        localStorage.setItem('theme', newTheme);
        applyTheme();
        showToast(newTheme === 'dark' ? 'Dark mode enabled' : 'Light mode enabled');
    });
}

/**
 * Setup week selection dropdown
 */
function setupWeekButtons() {
    const weekDropdown = document.getElementById('week-dropdown');
    if (!weekDropdown) return;

    let optionsHtml = '';
    // Use getMaxNavigableWeek if available (it accounts for completed weeks)
    const effectiveWeek = typeof getMaxNavigableWeek === 'function'
        ? getMaxNavigableWeek()
        : Math.min(CURRENT_NFL_WEEK, LAST_PLAYOFF_WEEK);

    // Playoffs section (if we're in or past playoffs)
    if (effectiveWeek >= FIRST_PLAYOFF_WEEK) {
        optionsHtml += '<optgroup label="Playoffs">';
        for (let week = effectiveWeek; week >= FIRST_PLAYOFF_WEEK; week--) {
            const selected = week === currentWeek ? 'selected' : '';
            optionsHtml += `<option value="${week}" ${selected}>${PLAYOFF_WEEKS[week].name}</option>`;
        }
        optionsHtml += '</optgroup>';
    }

    // Regular Season section
    optionsHtml += '<optgroup label="Regular Season">';
    const maxRegularWeek = Math.min(effectiveWeek, TOTAL_WEEKS);
    for (let week = maxRegularWeek; week >= 1; week--) {
        const selected = week === currentWeek ? 'selected' : '';
        optionsHtml += `<option value="${week}" ${selected}>Week ${week}</option>`;
    }
    optionsHtml += '</optgroup>';

    weekDropdown.innerHTML = optionsHtml;

    // Add change handler
    weekDropdown.addEventListener('change', (e) => {
        const week = parseInt(e.target.value);
        setCurrentWeek(week);
    });
}

/** Up to here the tabs are the bar along the bottom (styles.css). */
const PHONE_MENU = '(max-width: 768px)';

/**
 * The seasons to choose from. On a phone History is part of Standings (the
 * owner's ask, January 2027: six buttons were too many), so the titles of both
 * pages are one dropdown: this season, then Lifetime and the seasons before.
 * On a computer History has its tab, and its own list with this season in it.
 */
function fillSeasonDropdowns() {
    const history = document.getElementById('history-season-dropdown');
    const standings = document.getElementById('standings-season-dropdown');
    if (!history || AVAILABLE_SEASONS.length === 0) return;
    const phone = !!window.matchMedia?.(PHONE_MENU).matches;
    const chosen = history.value || 'lifetime';
    const seasons = AVAILABLE_SEASONS.filter(season => !phone || Number(season) !== CURRENT_SEASON);
    const html = (phone ? '<option value="standings">This Season</option>' : '')
        + '<option value="lifetime">Lifetime</option>'
        + seasons.map(season => `<option value="${season}">${season}</option>`).join('');
    history.innerHTML = html;
    if (standings) standings.innerHTML = html;

    const kept = chosen === 'lifetime' || seasons.some(season => String(season) === chosen);
    history.value = kept ? chosen : 'lifetime';
    // Turned to a phone's width while on this season's History.
    if (!kept && currentCategory === 'history') setActiveCategory('standings');
}

/**
 * Setup season dropdown
 */
function setupSeasonDropdown() {
    // Show/hide History tab based on available historical seasons
    const historyTab = document.getElementById('history-tab');
    const hasHistoricalSeasons = AVAILABLE_SEASONS.length > 0;

    if (historyTab) {
        historyTab.style.display = hasHistoricalSeasons ? '' : 'none';
    }

    // The Playoffs standings tab only means anything once there are playoff
    // games to score, so it stays hidden for the regular season.
    const playoffsSubtab = document.getElementById('playoffs-subtab');
    if (playoffsSubtab) {
        playoffsSubtab.style.display = isPlayoffsUnderway() ? '' : 'none';
    }

    // Setup history section dropdowns
    const historySeasonDropdown = document.getElementById('history-season-dropdown');
    if (historySeasonDropdown && hasHistoricalSeasons) {
        // "Lifetime" is selected by default: History opens on the all-time view.
        fillSeasonDropdowns();
        window.matchMedia?.(PHONE_MENU).addEventListener?.('change', fillSeasonDropdowns);
        let shown = 'lifetime';

        document.getElementById('standings-season-dropdown')?.addEventListener('change', (e) => {
            shown = historySeasonDropdown.value = e.target.value;
            e.target.value = 'standings';
            tabChosenByReader = true;
            setActiveCategory('history');
        });

        historySeasonDropdown.addEventListener('change', async (e) => {
            const value = e.target.value;
            if (value === 'standings') {
                e.target.value = shown;
                tabChosenByReader = true;
                setActiveCategory('standings');
                return;
            }
            shown = value;
            if (value === 'lifetime') {
                await loadLifetimeHistory();
            } else {
                const season = parseInt(value);
                await loadHistorySeason(season);
            }
        });
    }

    document.getElementById('history-span-select')
        ?.addEventListener('change', e => setHistoryLifetimeSpan(e.target.value));
    document.querySelectorAll('[data-history-category]').forEach(btn => {
        btn.addEventListener('click', () => setHistoryCategory(btn.dataset.historyCategory));
    });
    setupHistoryNetChart();

    // Lifetime's season range. The end that was moved wins: taking "from" past
    // "to" drags "to" along with it, rather than refusing the change.
    document.getElementById('history-lifetime-from')?.addEventListener('change', (e) => {
        setHistoryLifetimeRange(Number(e.target.value), historyLifetimeRange().to, 'from');
        loadLifetimeHistory();
    });
    document.getElementById('history-lifetime-to')?.addEventListener('change', (e) => {
        setHistoryLifetimeRange(historyLifetimeRange().from, Number(e.target.value), 'to');
        loadLifetimeHistory();
    });

    const historyWeekDropdown = document.getElementById('history-week-dropdown');
    if (historyWeekDropdown) {
        historyWeekDropdown.addEventListener('change', (e) => {
            const week = parseInt(e.target.value);
            renderHistoryWeek(week);
            updateHistoryWeekDisplay(week);
        });
    }

    // Standings scope: the season so far, or one week of it.
    document.getElementById('history-scope-select')
        ?.addEventListener('change', e => chooseHistoryWeeks(e.target.value));
    document.getElementById('history-scope-prev-btn')
        ?.addEventListener('click', () => stepHistoryWeek(-1));
    document.getElementById('history-scope-next-btn')
        ?.addEventListener('click', () => stepHistoryWeek(1));

    // History picker dropdown
    const historyPickerDropdown = document.getElementById('history-picker-dropdown');
    if (historyPickerDropdown) {
        historyPickerDropdown.addEventListener('change', () => {
            const weekDropdown = document.getElementById('history-week-dropdown');
            const week = weekDropdown ? parseInt(weekDropdown.value) : 1;
            renderHistoryWeek(week);
        });
    }

    // History week navigation buttons
    const historyPrevWeekBtn = document.getElementById('history-prev-week-btn');
    const historyNextWeekBtn = document.getElementById('history-next-week-btn');
    if (historyPrevWeekBtn && historyWeekDropdown) {
        historyPrevWeekBtn.addEventListener('click', () => {
            const currentIdx = historyWeekDropdown.selectedIndex;
            if (currentIdx > 0) {
                historyWeekDropdown.selectedIndex = currentIdx - 1;
                const week = parseInt(historyWeekDropdown.value);
                renderHistoryWeek(week);
                updateHistoryWeekDisplay(week);
            }
        });
    }
    if (historyNextWeekBtn && historyWeekDropdown) {
        historyNextWeekBtn.addEventListener('click', () => {
            const currentIdx = historyWeekDropdown.selectedIndex;
            if (currentIdx < historyWeekDropdown.options.length - 1) {
                historyWeekDropdown.selectedIndex = currentIdx + 1;
                const week = parseInt(historyWeekDropdown.value);
                renderHistoryWeek(week);
                updateHistoryWeekDisplay(week);
            }
        });
    }

    // History picker navigation buttons
    const historyPrevPickerBtn = document.getElementById('history-prev-picker-btn');
    const historyNextPickerBtn = document.getElementById('history-next-picker-btn');
    if (historyPrevPickerBtn && historyPickerDropdown) {
        historyPrevPickerBtn.addEventListener('click', () => {
            const currentIdx = historyPickerDropdown.selectedIndex;
            if (currentIdx > 0) {
                historyPickerDropdown.selectedIndex = currentIdx - 1;
                const weekDropdown = document.getElementById('history-week-dropdown');
                const week = weekDropdown ? parseInt(weekDropdown.value) : 1;
                renderHistoryWeek(week);
            }
        });
    }
    if (historyNextPickerBtn && historyPickerDropdown) {
        historyNextPickerBtn.addEventListener('click', () => {
            const currentIdx = historyPickerDropdown.selectedIndex;
            if (currentIdx < historyPickerDropdown.options.length - 1) {
                historyPickerDropdown.selectedIndex = currentIdx + 1;
                const weekDropdown = document.getElementById('history-week-dropdown');
                const week = weekDropdown ? parseInt(weekDropdown.value) : 1;
                renderHistoryWeek(week);
            }
        });
    }
}

/**
 * Update the history week display header
 */
function updateHistoryWeekDisplay(week) {
    const weekDisplay = document.getElementById('history-week-display');

    if (weekDisplay) {
        if (isPlayoffWeek(week)) {
            weekDisplay.textContent = PLAYOFF_WEEKS[week].name;
        } else {
            weekDisplay.textContent = `Week ${week}`;
        }
    }
}

// --- Record Book ---------------------------------------------------------------
//
// The bottom of the History tab (December 2026, the owner's ask): the group's
// all-time records - streaks, weeks, seasons, single picks, teams - every
// season on hand, the same whichever season is chosen above. Each record
// shows its holder, then every other picker's own best below it, so a
// record reads against where the rest stand ("how many winning seasons does
// the second-placed person have").
//
// Everything is graded by gradedPicks, the standings' own loop, so a record
// cannot disagree with a table. Cowherd is left out: before 2026 his picks
// are not archived, only his weekly record.
//
// **A streak only counts what is certain** (the owner's rule): games that
// kick off at the same moment cannot be put in order, so a kickoff window
// with a pick of the other kind in it ends a streak and adds nothing to the
// next one. Stephen's 2022 Blazin' 5 slide is 12 this way; in schedule order
// it read 14, because a win and a loss shared the 1 PM window at each end.
// The archives carry every game's kickoff from ESPN for that (2016-2025,
// added December 2026); a game with none is its own moment, in schedule
// order. Pushes neither extend nor end a streak.

const RECORD_BOOK_SEASON_MIN = 100;      // decided line picks for a season to count
const RECORD_BOOK_B5_SEASON_MIN = 40;    // decided Blazin' 5 picks for a season to count

/** When a graded pick's game kicked off, in ms: games at one kickoff share it. */
function recordBookMoment(game, season, week) {
    const t = Date.parse(game?.kickoff);
    if (Number.isFinite(t)) return t;
    return Date.UTC(Number(season), 8, 1) + week * 7 * 864e5 + (Number(game?.id) || 0) * 60e3;
}

/** Every graded pick of the five pickers, every season on hand, oldest first. */
function recordBookRows() {
    const rows = [];
    for (const season of [...AVAILABLE_SEASONS].sort((a, b) => a - b)) {
        if (season !== CURRENT_SEASON && !getSeasonData(season)) continue;
        for (const row of gradedPicks(1, LAST_PLAYOFF_WEEK, { pickers: PICKERS, season })) {
            if (!row.lineOutcome && !row.straightUp) continue;
            rows.push({ ...row, season, moment: recordBookMoment(row.game, season, row.week) });
        }
    }
    return rows.sort((a, b) => a.moment - b.moment || (Number(a.game.id) || 0) - (Number(b.game.id) || 0));
}

/**
 * Every run of `want` in items ({ moment, outcome, row }, oldest first),
 * counting a kickoff window only when every decided pick in it is `want`
 * (see above): [{ value, first, last, active }], oldest first. `active` is
 * the run still going at the end.
 */
function certainRuns(items, want) {
    const runs = [];
    let run = [];
    const close = () => {
        if (run.length) runs.push({ value: run.length, first: run[0].row, last: run[run.length - 1].row, active: false });
        run = [];
    };
    for (let i = 0; i < items.length;) {
        let j = i;
        while (j < items.length && items[j].moment === items[i].moment) j++;
        const window = items.slice(i, j).filter(x => x.outcome && x.outcome !== 'pushes');
        if (window.length) {
            if (window.every(x => x.outcome === want)) run = run.concat(window);
            else close();
        }
        i = j;
    }
    const going = run.length > 0;
    close();
    if (going) runs[runs.length - 1].active = true;
    return runs;
}

/**
 * The longest of certainRuns. Two runs of the same length: the later one is
 * shown, so a run still going that equals a picker's best says so (the
 * owner's catch, December 2026: Stephen's 2023-2025 Blazin' 5 seasons were
 * hidden behind his 2019-2021). The week and season runs in recordBookData
 * follow the same rule.
 */
function certainStreak(items, want) {
    const runs = certainRuns(items, want);
    const best = runs.reduce((b, r) => (!b || r.value >= b.value ? r : b), null);
    return best || { value: 0, first: null, last: null, active: false };
}

/** A week as the Insights cards write it: "Wk 9", or a playoff round's name. */
function recordBookWeekName(week) {
    return isPlayoffWeek(week) ? historyWeekName(week) : `Wk ${week}`;
}

/** "2023 Wk 9", "2025 Divisional Round". */
function recordBookWeek(season, week) {
    return `${season} ${recordBookWeekName(week)}`;
}

/** A streak's span: "2023 Wk 9 to Wk 10", "2017 Wk 3 to 2018 Wk 9", "2023 Wk 1". */
function recordBookSpan(first, last) {
    if (!first) return '';
    if (first.season === last.season && first.week === last.week) return recordBookWeek(first.season, first.week);
    if (first.season === last.season) return `${recordBookWeek(first.season, first.week)} to ${recordBookWeekName(last.week)}`;
    return `${recordBookWeek(first.season, first.week)} to ${recordBookWeek(last.season, last.week)}`;
}

/** Points a line pick beat the number by: positive covered, negative missed. */
function recordBookCoverMargin(row) {
    const spread = Number(row.line?.spread);
    const homeLine = row.line?.favorite === 'home' ? -spread : spread;
    const homeCover = (row.result.homeScore - row.result.awayScore) + homeLine;
    return row.pick.line === 'home' ? homeCover : -homeCover;
}

/** The team a pick took on the line, with its number: "Titans -1.5", "Bills +3", "Jets PK". */
function recordBookLinePick(row) {
    const team = row.pick.line === 'home' ? row.game.home : row.game.away;
    const spread = Number(row.line?.spread);
    if (!spread) return `${team} PK`;
    return `${team} ${row.pick.line === row.line.favorite ? '-' : '+'}${spread}`;
}

/** "Texans 57, Titans 14": the winner first. */
function recordBookScore(row) {
    const { awayScore: a, homeScore: h } = row.result;
    const away = `${row.game.away} ${a}`, home = `${row.game.home} ${h}`;
    return h >= a ? `${home}, ${away}` : `${away}, ${home}`;
}

// How many places the All-time view lists on each card.
const RECORD_BOOK_TOP = 5;

/**
 * Entries -> ranked, best first, ties sharing a place. Equal values fall to
 * `tiebreak` (lower first), then the more recent first (`recency`), which is
 * what puts a run still going ahead of an equal one from years ago.
 */
function recordBookRank(entries, lowerIsBetter = false) {
    const live = entries.filter(e => e && e.value !== null && e.value !== undefined);
    const sign = lowerIsBetter ? 1 : -1;
    live.sort((a, b) => sign * (a.value - b.value) || (a.tiebreak ?? 0) - (b.tiebreak ?? 0) || (b.recency ?? 0) - (a.recency ?? 0));
    // Sorted, so a place is where its value first appears. Counting the better
    // entries for each one instead rescanned the list every time: seconds on
    // opening History, with thousands of losing picks in the worst-pick card.
    let place = 1;
    return live.map((e, i) => {
        if (i && e.value !== live[i - 1].value) place = i + 1;
        return { ...e, place };
    });
}

/**
 * A record's two rankings from every performance it counts (December 2026,
 * the owner's ask): `ranked`, each picker's own best (the default, "Best
 * each"), and `top`, the best RECORD_BOOK_TOP performances whoever had them,
 * so one picker can hold several places ("All-time"). One sort serves both,
 * so they cannot disagree about who is ahead.
 */
function recordBookBoth(entries, lowerIsBetter = false) {
    const all = recordBookRank(entries, lowerIsBetter);
    const seen = new Set();
    const best = all.filter(e => !seen.has(e.picker) && seen.add(e.picker));
    return { ranked: recordBookRank(best, lowerIsBetter), top: recordBookRank(all.slice(0, RECORD_BOOK_TOP), lowerIsBetter) };
}

/**
 * Every record, from recordBookRows(): [{ key, group, records: [{ title,
 * sub, bad, ranked, top } or { id, title, sub, bad, variants: [{ key,
 * label, ranked, top }] }] }]. `ranked` and `top` are lists of { picker,
 * value, display, detail, active, place }.
 */
function recordBookData(rows, pickers = PICKERS) {
    const byPicker = Object.fromEntries(pickers.map(p => [p, rows.filter(r => r.picker === p)]));
    const items = (list, key, filter = () => true) => list.filter(filter).map(r => ({ moment: r.moment, outcome: r[key], row: r }));
    const isB5 = r => r.pick.blazin && r.lineOutcome;
    // Runs over a list in order: `test` keeps a run going, `follows` (when
    // given) says two neighbours are back to back. The last is marked
    // active when it reaches the end of the list.
    const runsOf = (list, test, follows = () => true) => {
        const runs = [];
        let run = [];
        for (const x of list) {
            if (test(x) && (!run.length || follows(run[run.length - 1], x))) run.push(x);
            else { if (run.length) runs.push({ items: run, active: false }); run = test(x) ? [x] : []; }
        }
        if (run.length) runs.push({ items: run, active: run[run.length - 1] === list[list.length - 1] });
        return runs;
    };

    const streak = (title, key, want, filter) => ({
        title, unit: 'picks',
        ...recordBookBoth(pickers.flatMap(picker => certainRuns(items(byPicker[picker], key, filter), want).map(run => ({
            picker, value: run.value, display: String(run.value), detail: recordBookSpan(run.first, run.last),
            active: run.active, recency: run.last.moment
        }))))
    });

    // Weeks: line, straight-up and Blazin' 5 records per picker per week.
    const weeks = {};
    for (const r of rows) {
        const w = weeks[`${r.picker}|${r.season}|${r.week}`] ||= { picker: r.picker, season: r.season, week: r.week,
            line: { wins: 0, losses: 0, pushes: 0 }, su: { wins: 0, losses: 0, pushes: 0 }, b5: { wins: 0, losses: 0, pushes: 0 } };
        if (r.lineOutcome) w.line[r.lineOutcome]++;
        if (r.straightUp) w.su[r.straightUp]++;
        if (isB5(r)) w.b5[r.lineOutcome]++;
    }
    const weekList = Object.values(weeks).sort((a, b) => a.season - b.season || a.week - b.week);
    const weekWhen = w => w.season * 100 + w.week;
    const rec = x => `${x.wins}-${x.losses}${x.pushes ? '-' + x.pushes : ''}`;
    const bestWeek = (title, key, worst = false) => ({
        title, unit: 'record',
        ...recordBookBoth(weekList.filter(w => w[key].wins + w[key].losses > 0).map(w => ({
            picker: w.picker, value: w[key].wins - w[key].losses, tiebreak: worst ? -w[key].losses : -w[key].wins,
            recency: weekWhen(w), display: rec(w[key]), detail: recordBookWeek(w.season, w.week)
        })), worst)
    });
    // Only weeks with all five Blazin' 5 picks graded: the archive is short of
    // stars in a few weeks (Dylan's 2022 weeks 6, 7 and 10 hold 1, 4 and 0),
    // and a partial week neither makes nor breaks a run of weeks.
    const b5Weeks = picker => weekList.filter(w => w.picker === picker && w.b5.wins + w.b5.losses + w.b5.pushes === 5);
    // A count a picker: there is nothing to rank twice, so All-time shows the same list.
    const perPicker = entries => { const ranked = recordBookRank(entries); return { ranked, top: ranked }; };
    const b5Count = (title, test) => ({
        title, unit: 'weeks',
        ...perPicker(pickers.map(picker => {
            const hits = b5Weeks(picker).filter(w => test(w.b5));
            const last = hits[hits.length - 1];
            return { picker, value: hits.length, display: String(hits.length), recency: last ? weekWhen(last) : 0,
                detail: last ? `Last: ${recordBookWeek(last.season, last.week)}` : '' };
        }))
    });
    const weekRun = (title, test) => ({
        title, unit: 'weeks',
        ...recordBookBoth(pickers.flatMap(picker => runsOf(b5Weeks(picker), w => test(w.b5)).map(run => {
            const first = run.items[0], last = run.items[run.items.length - 1];
            return { picker, value: run.items.length, display: String(run.items.length), active: run.active,
                recency: weekWhen(last), detail: recordBookSpan(first, last) };
        })))
    });

    // Seasons: regular season only, finished seasons only.
    const seasons = {};
    for (const r of rows) {
        if (r.week > 18 || r.season >= CURRENT_SEASON) continue;
        const s = seasons[`${r.picker}|${r.season}`] ||= { picker: r.picker, season: r.season,
            line: { wins: 0, losses: 0, pushes: 0 }, b5: { wins: 0, losses: 0, pushes: 0 } };
        if (r.lineOutcome) s.line[r.lineOutcome]++;
        if (isB5(r)) s.b5[r.lineOutcome]++;
    }
    const seasonList = Object.values(seasons).sort((a, b) => a.season - b.season);
    const pctOf = x => x.wins / (x.wins + x.losses);
    const pctText = x => `${(pctOf(x) * 100).toFixed(1)}%`;
    // Ranked on the percentage to two decimals: two seasons equal at two
    // decimals share a place, and any that read the same at one decimal show
    // two, so the order can be seen (the owner's rule, December 2026: Daniel's
    // 2024 57.52% over Stephen's 2017 57.50%, both "57.5%").
    const twoDecimalsWhereNeeded = list => {
        const clashes = list.filter(e => list.some(o => o !== e && o.display === e.display));
        return list.map(e => (clashes.includes(e) ? { ...e, display: `${(e.value * 100).toFixed(2)}%` } : e));
    };
    const seasonPct = (key, min, worst = false) => {
        const both = recordBookBoth(seasonList.filter(s => s[key].wins + s[key].losses >= min).map(s => ({
            picker: s.picker, value: Math.round(pctOf(s[key]) * 10000) / 10000, recency: s.season,
            display: pctText(s[key]), detail: `${s.season} · ${rec(s[key])}`
        })), worst);
        return { ranked: twoDecimalsWhereNeeded(both.ranked), top: twoDecimalsWhereNeeded(both.top) };
    };
    // Seasons over .500 back to back, on Blazin' 5 or every line pick (the
    // owner's switch; straight up is left out, as nearly every season is
    // over .500 picking winners). A run reaching the last finished season is
    // still going.
    const seasonRun = (key, min) => recordBookBoth(pickers.flatMap(picker => {
        const mine = seasonList.filter(s => s.picker === picker && s[key].wins + s[key].losses >= min);
        return runsOf(mine, s => pctOf(s[key]) > 0.5, (a, b) => b.season === a.season + 1).map(run => {
            const first = run.items[0], last = run.items[run.items.length - 1];
            return { picker, value: run.items.length, display: String(run.items.length), recency: last.season,
                active: run.active && last.season === CURRENT_SEASON - 1,
                detail: run.items.length === 1 ? `${first.season}` : `${first.season} to ${last.season}` };
        });
    }));
    const winningSeasons = {
        id: 'winning-seasons', title: 'Winning seasons in a row', unit: 'seasons',
        variants: [
            { key: 'b5', label: 'Blazin\u2019 5', ...seasonRun('b5', RECORD_BOOK_B5_SEASON_MIN) },
            { key: 'line', label: 'Line Picks', ...seasonRun('line', RECORD_BOOK_SEASON_MIN) }
        ]
    };

    // Single picks.
    const linePicks = list => list.filter(r => r.lineOutcome && hasUsableLine(r.line?.spread));
    // A single pick's game, for the card's scoreboard and rows: the side
    // taken, how it reads ("Titans -1.5", "Bengals to win"), the score.
    const pickGame = (r, side, text) => ({
        side, text, blazin: !!r.pick.blazin, team: side === 'home' ? r.game.home : r.game.away,
        away: r.game.away, home: r.game.home, awayScore: r.result.awayScore, homeScore: r.result.homeScore,
        when: recordBookWeek(r.season, r.week), key: `${r.season}|${r.week}|${r.game.away}|${r.game.home}`
    });
    // Worst line pick, on Blazin' 5 or every line pick (the owner's switch).
    const worstOf = filter => recordBookBoth(pickers.flatMap(picker => linePicks(byPicker[picker])
        .filter(r => r.lineOutcome === 'losses' && filter(r)).map(r => ({
            picker, value: -recordBookCoverMargin(r), display: String(-recordBookCoverMargin(r)), recency: r.moment,
            detail: `${recordBookLinePick(r)}${r.pick.blazin ? ' (Blazin\u2019 5)' : ''} · ${recordBookScore(r)} · ${recordBookWeek(r.season, r.week)}`,
            game: pickGame(r, r.pick.line, recordBookLinePick(r))
        }))));
    const worstPick = {
        id: 'worst-pick', kind: 'pick', title: 'Worst line pick', unit: 'points missed by',
        variants: [
            { key: 'b5', label: 'Blazin\u2019 5', ...worstOf(r => r.pick.blazin) },
            { key: 'line', label: 'Line Picks', ...worstOf(() => true) }
        ]
    };
    // Line picks decided by half a point, won (covered by 0.5) or lost (missed by 0.5).
    const halfPoint = (title, outcome) => ({
        title, unit: 'picks',
        ...perPicker(pickers.map(picker => {
            const n = linePicks(byPicker[picker]).filter(r => r.lineOutcome === outcome
                && recordBookCoverMargin(r) === (outcome === 'wins' ? 0.5 : -0.5)).length;
            return { picker, value: n, display: String(n), detail: '' };
        }))
    });
    // Biggest upset called (the owner's switch): an underdog taken on the
    // line and picked to win - starred (Blazin' 5) or any (ATS) - that won the
    // game outright. The number is the spread. A Straight Up pill was there
    // briefly and dropped (December 2026, the owner's call): picking a dog to
    // win and taking it on the line went together in every case, so it
    // showed the same list as ATS.
    const winnerSide = r => (r.result.homeScore > r.result.awayScore ? 'home' : r.result.awayScore > r.result.homeScore ? 'away' : null);
    const dogText = (r, side) => `${side === 'home' ? r.game.home : r.game.away} +${r.line.spread}`;
    const upsetOf = (test, sideOf, textOf) => recordBookBoth(pickers.flatMap(picker => byPicker[picker]
        .filter(r => Number(r.line?.spread) > 0 && test(r))
        .map(r => ({
            picker, value: Number(r.line.spread), display: `+${r.line.spread}`, recency: r.moment,
            detail: `${textOf(r)} · ${recordBookScore(r)} · ${recordBookWeek(r.season, r.week)}`,
            game: pickGame(r, sideOf(r), textOf(r))
        }))));
    // The dog taken on the line AND picked to win: taking the points alone is
    // not calling the upset (the owner's catch: Stephen's 2020 Jets +17, with
    // the Rams picked to win, was listed as his upset).
    const lineDogWon = r => r.lineOutcome && r.pick.line && r.pick.line !== r.line.favorite
        && r.pick.winner === r.pick.line && winnerSide(r) === r.pick.line;
    const upset = {
        id: 'upset', kind: 'pick', title: 'Biggest upset called', unit: 'point underdog',
        variants: [
            { key: 'b5', label: 'Blazin\u2019 5', ...upsetOf(r => r.pick.blazin && lineDogWon(r), r => r.pick.line, r => dogText(r, r.pick.line)) },
            { key: 'line', label: 'Line Picks', ...upsetOf(lineDogWon, r => r.pick.line, r => dogText(r, r.pick.line)) }
        ]
    };

    // Teams: the same team taken on the line, covering (or not) time after time.
    // Names are normalised first: the archives call the Buccaneers "Buccs" in
    // some seasons, which split their picks into two teams and cut runs short.
    const teamRun = (title, want) => ({
        id: `team-${want}`, kind: 'team', title, unit: 'picks',
        ...recordBookBoth(pickers.flatMap(picker => {
            const byTeam = {};
            for (const r of linePicks(byPicker[picker])) {
                const name = r.pick.line === 'home' ? r.game.home : r.game.away;
                (byTeam[TEAM_NAME_MAP[name] || name] ||= []).push(r);
            }
            return Object.entries(byTeam).flatMap(([team, picks]) =>
                certainRuns(picks.map(r => ({ moment: r.moment, outcome: r.lineOutcome, row: r })), want).map(run => ({
                    picker, value: run.value, display: String(run.value), active: run.active, recency: run.last.moment,
                    team, span: recordBookSpan(run.first, run.last),
                    detail: `The ${team} · ${recordBookSpan(run.first, run.last)}`
                })));
        }))
    });

    // `sub` is the card's subtitle; `bad` marks a record nobody wants, whose
    // holder is red rather than green (as the 0-5 card's is).
    const as = (record, sub, bad = false) => ({ ...record, sub, bad });
    return [
        // Blazin' 5 first, then line picks, then straight up (the owner's order, December 2026).
        { key: 'streaks', group: 'Streaks', records: [
            as(streak('Blazin\u2019 5 picks won in a row', 'lineOutcome', 'wins', isB5), 'Starred picks'),
            as(streak('Blazin\u2019 5 picks lost in a row', 'lineOutcome', 'losses', isB5), 'Starred picks', true),
            as(streak('Line picks won in a row', 'lineOutcome', 'wins'), 'Every line pick'),
            as(streak('Line picks lost in a row', 'lineOutcome', 'losses'), 'Every line pick', true),
            as(streak('Straight-up picks won in a row', 'straightUp', 'wins'), 'Winners picked'),
            as(streak('Straight-up picks lost in a row', 'straightUp', 'losses'), 'Winners picked', true)
        ] },
        { key: 'weeks', group: 'Weeks', records: [
            as(bestWeek('Best line-pick week', 'line'), 'Most wins over losses in one week'),
            as(bestWeek('Worst line-pick week', 'line', true), 'Most losses over wins in one week', true),
            as(bestWeek('Best straight-up week', 'su'), 'Most winners picked in one week'),
            as(b5Count('5-0 Blazin\u2019 5 weeks', x => x.wins === 5 && !x.losses && !x.pushes), 'All seasons, with the last one'),
            as(b5Count('0-5 Blazin\u2019 5 weeks', x => x.losses === 5 && !x.wins && !x.pushes), 'All seasons, with the last one', true),
            as(weekRun('Winning Blazin\u2019 5 weeks in a row', x => x.wins > x.losses), 'More wins than losses, week after week'),
            as(weekRun('Losing Blazin\u2019 5 weeks in a row', x => x.losses > x.wins), 'More losses than wins, week after week', true)
        ] },
        { key: 'seasons', group: 'Seasons', records: [
            as(winningSeasons, 'Over .500 for the season, back to back'),
            // Best and worst season: one card each with the Blazin' 5 / ATS switch,
            // as Winning seasons has (the owner's ask: three cards, not five).
            as({ id: 'best-season', title: 'Best season', unit: '%', variants: [
                { key: 'b5', label: 'Blazin\u2019 5', ...seasonPct('b5', RECORD_BOOK_B5_SEASON_MIN) },
                { key: 'line', label: 'Line Picks', ...seasonPct('line', RECORD_BOOK_SEASON_MIN) }
            ] }, 'Regular season, win %'),
            as({ id: 'worst-season', title: 'Worst season', unit: '%', variants: [
                { key: 'b5', label: 'Blazin\u2019 5', ...seasonPct('b5', RECORD_BOOK_B5_SEASON_MIN, true) },
                { key: 'line', label: 'Line Picks', ...seasonPct('line', RECORD_BOOK_SEASON_MIN, true) }
            ] }, 'Regular season, win %', true)
        ] },
        // The team runs joined Picks in December 2026 (the owner's ask: four
        // groups rather than five, so the switch's pills could be bigger).
        { key: 'picks', group: 'Picks', records: [
            as(worstPick, 'Missed the number by the most points', true),
            as(upset, 'Biggest underdog picked to win, and did'),
            as(halfPoint('Won by half a point', 'wins'), 'Line picks that covered by half a point'),
            as(halfPoint('Lost by half a point', 'losses'), 'Line picks lost by half a point', true),
            as(teamRun('Covers in a row with one team', 'wins'), 'Same team taken, covering every time'),
            as(teamRun('Losses in a row with one team', 'losses'), 'Same team taken, losing every time', true)
        ] }
    ];
}

/**
 * One record as a card (the owner's pick of four rounds of mockups, "G+",
 * December 2026): the title and a line on what it counts, then the holder on
 * a black strip - a small "Record" kicker, the name and when, the record in
 * large green (red on a record nobody wants), "Still going" when it is, the
 * navy underline of the game cards; a tie gives each holder a line of their
 * own. Everyone else follows one line each: place, name, when, number. The
 * black is kept to the strip on purpose - the owner judged full black
 * headers too much next to the rest of the site.
 */
function recordBookCardHtml(record) {
    // A record with variants (Winning seasons: Blazin' 5 or ATS) carries its
    // own small switch, and shows the variant chosen.
    const variant = record.variants
        ? record.variants.find(v => v.key === recordBookVariant[record.id]) || record.variants[0]
        : null;
    // Best each (each picker's own best) or All-time (the top performances, a picker as often as they earned it).
    const source = variant || record;
    const ranked = recordBookScope === 'all' ? source.top : source.ranked;
    if (!ranked.length) return '';
    const toggle = variant ? `
                <div class="scope-toggle record-card-toggle" role="group" aria-label="${record.title}">${record.variants.map(v => `
                    <button type="button" class="subtab${v === variant ? ' active' : ''}"
                        onclick="setRecordBookVariant('${record.id}', '${v.key}')">${v.label}</button>`).join('')}
                </div>` : '';
    const going = '<span class="record-going">Still going</span>';
    const holders = ranked.filter(e => e.place === 1).map(e => `
                <div class="record-holder">
                    <span class="record-holder-who">
                        <span class="record-holder-name">${e.picker}</span>${e.active ? going : ''}
                        ${e.detail ? `<span class="record-holder-when">${e.detail}</span>` : ''}
                    </span>
                    <span class="record-holder-value${String(e.display).length > 3 ? ' long' : ''}">${e.display}</span>
                </div>`).join('');
    const rows = ranked.filter(e => e.place !== 1).map(e => `
            <div class="record-line"${e.detail ? ` title="${e.detail.replace(/"/g, '&quot;')}"` : ''}>
                <span class="record-line-place">${e.place}</span>
                <span class="record-line-name">${e.picker}${e.active ? '<span class="record-line-going" title="Still going"></span>' : ''}</span>
                <span class="record-line-when">${e.detail || ''}</span>
                <span class="record-line-value">${e.display}</span>
            </div>`).join('');
    if (record.kind === 'pick') return recordBookPickCardHtml(record, ranked, toggle);
    if (record.kind === 'team') return recordBookTeamCardHtml(record, ranked, toggle);
    return `
        <div class="insight-card record-card${record.bad ? ' bad' : ''}">
            <div class="insight-header record-card-header">
                <div>
                    <span class="insight-title">${record.title}</span>
                    <p class="insight-subtitle">${record.sub}</p>
                </div>${toggle}
            </div>
            <div class="record-strip">
                <div class="record-kicker">Record</div>${holders}
            </div>
            ${rows ? `<div class="record-lines">${rows}</div>` : ''}
        </div>`;
}

/**
 * A single-pick record (Worst line pick, Biggest upset called), the owner's
 * mix of two mockups, December 2026: the holder's game as a small scoreboard
 * on the black strip - both teams with their logos and scores, the side taken
 * marked, the pick as a chip with its week - then everyone else on two lines
 * each: the team taken (logo, a gold star for a Blazin' 5), then the final
 * and the week. A tie on one game shares one board; on different games each
 * gets its own.
 */
function recordBookPickCardHtml(record, ranked, toggle) {
    const star = g => (g.blazin ? ' <span class="record-star" title="Blazin\u2019 5">\u2605</span>' : '');
    const finalScore = g => (g.homeScore >= g.awayScore
        ? `${g.home} ${g.homeScore}, ${g.away} ${g.awayScore}` : `${g.away} ${g.awayScore}, ${g.home} ${g.homeScore}`);
    const team = (g, side) => {
        const name = side === 'home' ? g.home : g.away;
        const taken = g.side === side;
        return `<div class="record-board-team${taken ? ' taken' : ''}">
                        <img class="record-board-logo" src="${getTeamLogoOnDark(name)}" alt="" onerror="handleDarkLogoError(this, '${name}')">
                        <span class="record-board-name">${name}${taken ? '<span class="record-board-mark">\u25C0</span>' : ''}</span>
                        <span class="record-board-score">${side === 'home' ? g.homeScore : g.awayScore}</span>
                    </div>`;
    };
    const top = ranked.filter(e => e.place === 1 && e.game);
    const boards = [...new Map(top.map(e => [e.game.key, e.game])).values()].map(g => `
            <div class="record-strip record-board">
                <div class="record-kicker">Record \u00b7 ${top.filter(e => e.game.key === g.key).map(e => e.picker).join(', ')}</div>
                <div class="record-board-main">
                    <div class="record-board-teams">${team(g, 'away')}${team(g, 'home')}</div>
                    <span class="record-holder-value${String(top[0].display).length > 3 ? ' long' : ''}">${top[0].display}</span>
                </div>
                <div class="record-board-foot"><span class="record-chip">${g.text}${star(g)}</span><span class="record-holder-when">${g.when}</span></div>
            </div>`).join('');
    const rows = ranked.filter(e => e.place !== 1 && e.game).map(e => `
            <div class="record-pickline">
                <span class="record-line-place">${e.place}</span>
                <span class="record-pickline-main">
                    <span class="record-line-name">${e.picker}</span>
                    <span class="record-pickline-pick"><img class="record-pickline-logo" src="${getTeamLogo(e.game.team)}" alt="" onerror="this.remove()"><b>${e.game.text}</b>${star(e.game)}</span>
                    <span class="record-pickline-game">${finalScore(e.game)} \u00b7 <span class="record-nowrap">${e.game.when}</span></span>
                </span>
                <span class="record-line-value">${e.display}</span>
            </div>`).join('');
    return `
        <div class="insight-card record-card${record.bad ? ' bad' : ''}">
            <div class="insight-header record-card-header">
                <div>
                    <span class="insight-title">${record.title}</span>
                    <p class="insight-subtitle">${record.sub}</p>
                </div>${toggle}
            </div>
            ${boards}
            ${rows ? `<div class="record-lines">${rows}</div>` : ''}
        </div>`;
}

/**
 * A one-team run (Covers / Losses in a row with one team), built like the
 * single-pick card (the owner's ask, December 2026): on the black strip the
 * holder's team, its logo and name large, the run's span, the number; then
 * everyone else on two lines - the name, then the team (logo and name) and
 * the span. A tie gives each holder a block of their own.
 */
function recordBookTeamCardHtml(record, ranked, toggle) {
    const going = '<span class="record-going">Still going</span>';
    const holders = ranked.filter(e => e.place === 1).map(e => `
            <div class="record-strip record-board">
                <div class="record-kicker">Record \u00b7 ${e.picker}</div>
                <div class="record-board-main">
                    <div class="record-team">
                        <img class="record-team-logo" src="${getTeamLogoOnDark(e.team)}" alt="" onerror="handleDarkLogoError(this, '${e.team}')">
                        <span class="record-team-text">
                            <span class="record-team-name">${e.team}</span>${e.active ? going : ''}
                            <span class="record-holder-when">${e.span.split(' to ').map(p => `<span class="record-nowrap">${p}</span>`).join(' to ')}</span>
                        </span>
                    </div>
                    <span class="record-holder-value">${e.display}</span>
                </div>
            </div>`).join('');
    const rows = ranked.filter(e => e.place !== 1).map(e => `
            <div class="record-pickline">
                <span class="record-line-place">${e.place}</span>
                <span class="record-pickline-main">
                    <span class="record-line-name">${e.picker}${e.active ? '<span class="record-line-going" title="Still going"></span>' : ''}</span>
                    <span class="record-pickline-pick"><img class="record-pickline-logo" src="${getTeamLogo(e.team)}" alt="" onerror="this.remove()"><b>${e.team}</b></span>
                    <span class="record-pickline-game">${e.span}</span>
                </span>
                <span class="record-line-value">${e.display}</span>
            </div>`).join('');
    return `
        <div class="insight-card record-card${record.bad ? ' bad' : ''}">
            <div class="insight-header record-card-header">
                <div>
                    <span class="insight-title">${record.title}</span>
                    <p class="insight-subtitle">${record.sub}</p>
                </div>${toggle}
            </div>
            ${holders}
            ${rows ? `<div class="record-lines">${rows}</div>` : ''}
        </div>`;
}

/** The chosen group's cards: one group at a time, picked with the switch in the header. */
function recordBookHtml(groups, key = recordBookGroup) {
    const group = groups.find(g => g.key === key) || groups[0];
    return `<div class="insights-grid record-grid">${group.records.map(recordBookCardHtml).join('')}</div>`;
}

let recordBookDrawn = '';
let recordBookArchivesAsked = false;
let recordBookArchivesDone = false;
// Which group the switch shows (the owner's ask: a pill switch between
// Streaks, Weeks, Seasons, Picks and Teams). Module state, so the History
// tab's redraws as data lands keep it.
let recordBookGroup = 'streaks';

/**
 * Records & Analysis on History opens with its tables cut to their first few
 * rows (December 2026, the owner's ask: the section was very big); the
 * button under them shows them whole and back. The state is the section's own
 * class: the section is never redrawn, only its tables' bodies.
 */
function toggleHistoryRecordsExpanded() {
    const section = document.getElementById('history-blazin-section');
    const button = document.getElementById('history-records-expand');
    if (!section || !button) return;
    const collapsed = section.classList.toggle('collapsed');
    button.textContent = collapsed ? 'Show all' : 'Show less';
    button.setAttribute('aria-expanded', String(!collapsed));
}

/** The switch in the Record Book's header. */
function setRecordBookGroup(key) {
    recordBookGroup = key;
    renderRecordBook();
}

// The Record Book's view (December 2026, the owner's ask): 'best', each
// picker's own best - the default - or 'all', the top performances whoever
// had them, one picker as many times as they earned it.
let recordBookScope = 'best';

function setRecordBookScope(scope) {
    recordBookScope = scope;
    renderRecordBook();
}

/**
 * The seasons the Record Book counts: Lifetime's span, or every season while
 * one season is chosen. A run going into the span is counted from its first
 * season only.
 */
function recordBookSeasons() {
    return historySelectedSeason() ? AVAILABLE_SEASONS : historyLifetimeSeasons();
}

// A card's own switch, by record id -> variant key (Winning seasons: 'b5' or 'line').
const recordBookVariant = {};

function setRecordBookVariant(id, key) {
    recordBookVariant[id] = key;
    renderRecordBook();
}

/**
 * Draw the Record Book. The archives load on first sight, as the 5-0 card's
 * do; until then it says so, and a redraw that would change nothing is
 * skipped (the History tab redraws whenever data lands).
 */
function renderRecordBook() {
    const body = document.getElementById('history-record-book-body');
    if (!body) return;
    document.querySelectorAll('[data-record-group]').forEach(b =>
        b.classList.toggle('active', b.dataset.recordGroup === recordBookGroup));
    const scopeSelect = document.getElementById('record-book-scope');
    if (scopeSelect) scopeSelect.value = recordBookScope;
    const seasons = recordBookSeasons().map(Number);
    const kicker = document.getElementById('record-book-seasons');
    if (kicker) kicker.textContent = seasons.length === AVAILABLE_SEASONS.length ? 'All Seasons' : historyLifetimeTitle();
    const missing = AVAILABLE_SEASONS.filter(s => s !== CURRENT_SEASON && !getSeasonData(s));
    if (missing.length && !recordBookArchivesAsked) {
        recordBookArchivesAsked = true;
        ensureArchivesLoaded().then(() => { recordBookArchivesDone = true; renderRecordBook(); });
    }
    let html;
    if (missing.length && !recordBookArchivesDone) {
        html = '<p class="record-book-note">Loading every season&hellip;</p>';
    } else {
        const rows = recordBookRows().filter(r => seasons.includes(Number(r.season)));
        html = recordBookHtml(recordBookData(rows))
            + (missing.length ? `<p class="record-book-note">${missing.length} season${missing.length === 1 ? '' : 's'} could not be loaded, so ${missing.length === 1 ? 'it is' : 'they are'} not counted.</p>` : '');
    }
    if (html === recordBookDrawn) return;
    body.innerHTML = html;
    recordBookDrawn = html;
}

/**
 * Load and display a historical season
 */
async function loadHistorySeason(season) {
    const data = await loadSeasonData(season);
    if (!data) {
        showToast(`Failed to load ${season} season data`, 'error');
        return;
    }

    // Show week section (may have been hidden by Lifetime view)
    const historySection = document.getElementById('history-section');
    if (historySection) {
        const picksHeader = historySection.querySelector('.picks-header');
        const selectionRow = historySection.querySelector('.selection-row');
        const historyContent = document.getElementById('history-content');
        if (picksHeader) picksHeader.style.display = '';
        if (selectionRow) selectionRow.style.display = '';
        if (historyContent) historyContent.style.display = '';
    }

    // Populate week dropdown
    const weekDropdown = document.getElementById('history-week-dropdown');
    if (weekDropdown && data.games) {
        const weeks = Object.keys(data.games).map(Number).filter(n => !isNaN(n)).sort((a, b) => a - b);
        let optionsHtml = '';

        // Regular season weeks
        const regularWeeks = weeks.filter(w => w <= TOTAL_WEEKS);
        if (regularWeeks.length > 0) {
            optionsHtml += '<optgroup label="Regular Season">';
            regularWeeks.forEach(week => {
                optionsHtml += `<option value="${week}">Week ${week}</option>`;
            });
            optionsHtml += '</optgroup>';
        }

        // Playoff weeks
        const playoffWeeks = weeks.filter(w => w > TOTAL_WEEKS);
        if (playoffWeeks.length > 0) {
            optionsHtml += '<optgroup label="Playoffs">';
            playoffWeeks.forEach(week => {
                const name = PLAYOFF_WEEKS[week]?.name || `Week ${week}`;
                optionsHtml += `<option value="${week}">${name}</option>`;
            });
            optionsHtml += '</optgroup>';
        }

        weekDropdown.innerHTML = optionsHtml;
    }

    // Update picker dropdowns based on season (Jason/Daniel started in 2023)
    const seasonPickers = getPickersForSeason(season);

    const pickerDropdown = document.getElementById('history-picker-dropdown');
    if (pickerDropdown) {
        const currentSelection = pickerDropdown.value;
        pickerDropdown.innerHTML = seasonPickers.map(p =>
            `<option value="${p}"${p === currentSelection ? ' selected' : ''}>${p}</option>`
        ).join('');
        // If current selection is not available, select first picker
        if (!seasonPickers.includes(currentSelection)) {
            pickerDropdown.value = seasonPickers[0];
        }
    }

    // Update Blazin' 5 records picker dropdown
    const blazinPickerDropdown = document.getElementById('history-blazin-picker');
    if (blazinPickerDropdown) {
        const wanted = historyRecordsPickerFor(blazinPickerDropdown.value, seasonPickers);
        // Include "All" option at the beginning (excludes Cowherd in calculations)
        const allOption = `<option value="All"${wanted === 'All' ? ' selected' : ''}>All Pickers</option>`;
        blazinPickerDropdown.innerHTML = allOption + seasonPickers.map(p =>
            `<option value="${p}"${p === wanted ? ' selected' : ''}>${p}</option>`
        ).join('');
        blazinPickerDropdown.value = wanted;
    }

    // Render first week by default and update display
    renderHistoryWeek(1);
    updateHistoryWeekDisplay(1);

    // Season standings table, at whichever scope the reader had it on.
    // The scope and week live in module state rather than in the controls,
    // so the live-season refresh that comes back through here keeps them.
    populateHistoryStandingsWeeks(season);
    updateHistoryScopeControls(season);
    renderHistoryStandingsTable(season);

    // Render Blazin' 5 records tables
    renderHistoryBlazinTeamRecords();
    renderHistoryBlazinSpreadRecords();
    renderRecordBook();
}

// The seasons Lifetime spans. Null is an open end - the first or the latest
// season - so the default follows AVAILABLE_SEASONS rather than freezing the
// list as it stood when the page loaded.
let historyLifetimeFrom = null;
let historyLifetimeTo = null;
// Whether the Span dropdown is on Custom, which shows From and To.
let historyLifetimeCustom = false;

/** Lifetime's range, open ends resolved, plus the bounds it can move between. */
function historyLifetimeRange() {
    const min = Math.min(...AVAILABLE_SEASONS);
    const max = Math.max(...AVAILABLE_SEASONS);
    return { from: historyLifetimeFrom ?? min, to: historyLifetimeTo ?? max, min, max };
}

/**
 * Set Lifetime's range. Each end is held to the seasons there are, and if the
 * two cross, the end that was moved (`moved`, 'from' or 'to') keeps its value
 * and the other follows it.
 */
function setHistoryLifetimeRange(from, to, moved = 'from') {
    const { min, max } = historyLifetimeRange();
    const clamp = s => Math.min(max, Math.max(min, Number.isFinite(s) ? s : min));
    from = clamp(from);
    to = clamp(to);
    if (from > to) {
        if (moved === 'to') from = to;
        else to = from;
    }
    // Back to open at the bounds, so the full range stays "Lifetime".
    historyLifetimeFrom = from === min ? null : from;
    historyLifetimeTo = to === max ? null : to;
    populateHistoryLifetimeRange();
}

/** The seasons in Lifetime's range, newest first like AVAILABLE_SEASONS. */
function historyLifetimeSeasons() {
    const { from, to } = historyLifetimeRange();
    return AVAILABLE_SEASONS.filter(season => season >= from && season <= to);
}

/** "Lifetime" for every season, else the span: "2021", "2019–2023". */
function historyLifetimeTitle() {
    const { from, to, min, max } = historyLifetimeRange();
    if (from === min && to === max) return 'Lifetime';
    return from === to ? String(from) : `${from}–${to}`;
}

/** Fill the From/To dropdowns, oldest first, with the range selected. */
function populateHistoryLifetimeRange() {
    const { from, to } = historyLifetimeRange();
    const seasons = [...AVAILABLE_SEASONS].sort((a, b) => a - b);
    const options = selected => seasons.map(season =>
        `<option value="${season}"${season === selected ? ' selected' : ''}>${season}</option>`
    ).join('');
    const fromDropdown = document.getElementById('history-lifetime-from');
    const toDropdown = document.getElementById('history-lifetime-to');
    if (fromDropdown) fromDropdown.innerHTML = options(from);
    if (toDropdown) toDropdown.innerHTML = options(to);
}

/**
 * Load and display lifetime history: every season combined, or the ones in
 * the From/To range.
 */
async function loadLifetimeHistory() {
    populateHistoryLifetimeRange();
    const seasons = historyLifetimeSeasons();
    // The loading skeleton only when an archive is still to load: flashing it
    // on every switch (All Seasons / Since Expansion, the From / To range)
    // made the page jump, though the data was already there (the owner's
    // catch, December 2026).
    const missing = seasons.some(season => Number(season) !== CURRENT_SEASON && !getSeasonData(season));
    if (missing) showLoadingState('Loading lifetime data...');
    await Promise.all(seasons.map(season => loadSeasonData(season)));
    if (missing) hideLoadingState();

    // Hide week-by-week section for lifetime view
    const historySection = document.getElementById('history-section');
    if (historySection) {
        const picksHeader = historySection.querySelector('.picks-header');
        const selectionRow = historySection.querySelector('.selection-row');
        const historyContent = document.getElementById('history-content');
        if (picksHeader) picksHeader.style.display = 'none';
        if (selectionRow) selectionRow.style.display = 'none';
        if (historyContent) historyContent.style.display = 'none';
    }
    updateHistoryScopeControls(null);

    // Update picker dropdown to include every picker in the range
    const allPickers = new Set();
    seasons.forEach(season => {
        getPickersForSeason(season).forEach(p => allPickers.add(p));
    });
    const sortedPickers = Array.from(allPickers).sort();

    // Update Blazin' 5 records picker dropdown
    const blazinPickerDropdown = document.getElementById('history-blazin-picker');
    if (blazinPickerDropdown) {
        const wanted = historyRecordsPickerFor(blazinPickerDropdown.value, sortedPickers);
        const allOption = `<option value="All"${wanted === 'All' ? ' selected' : ''}>All Pickers</option>`;
        blazinPickerDropdown.innerHTML = allOption + sortedPickers.map(p =>
            `<option value="${p}"${p === wanted ? ' selected' : ''}>${p}</option>`
        ).join('');
        blazinPickerDropdown.value = wanted;
    }

    // Render lifetime standings table
    renderLifetimeStandingsTable();

    // Render Blazin' 5 records tables (they will detect lifetime mode from dropdown)
    renderHistoryBlazinTeamRecords();
    renderHistoryBlazinSpreadRecords();
    renderRecordBook();
}

/**
 * Render standings table aggregated across the seasons in Lifetime's range
 */
function renderLifetimeStandingsTable() {
    const tbody = document.getElementById('history-standings-table-body');
    const titleSpan = document.getElementById('history-standings-title');
    const scopeLabel = document.getElementById('history-standings-scope-label');
    if (!tbody) return;

    if (titleSpan) {
        titleSpan.textContent = historyLifetimeTitle();
    }
    // "Lifetime Standings", "2019–2023 Standings": a span of seasons is not
    // a "Season", and a single season's scope label may still be showing.
    if (scopeLabel) {
        scopeLabel.textContent = '';
    }

    const stats = historyStatsAcrossSeasons(historyLifetimeSeasons());
    tbody.innerHTML = historyStandingsRowsHtml(sortHistoryStandings(Object.values(stats)));
    markHistoryDefaultSort();
    renderHistoryNetChart();
}

/**
 * Every picker's History record summed over the given seasons: Lifetime's
 * table is the season tables added up, so the two cannot disagree.
 */
function historyStatsAcrossSeasons(seasons) {
    const total = {};
    seasons.forEach(season => {
        const seasonStats = historyStandingsStats(season);
        if (!seasonStats) return;
        Object.values(seasonStats).forEach(stats => {
            const sum = total[stats.name] || (total[stats.name] = { name: stats.name });
            Object.keys(stats).forEach(key => {
                if (key !== 'name') sum[key] = (sum[key] || 0) + stats[key];
            });
        });
    });
    return total;
}

/**
 * The History table's order: win % in the page's category, then wins.
 * Whoever has no picks in it (Cowherd outside Blazin' 5) goes last.
 */
function sortHistoryStandings(statsList) {
    const { wins, losses } = historyCategoryInfo();
    const pct = s => {
        const decided = s[wins] + s[losses];
        return decided > 0 ? s[wins] / decided : -1;
    };
    return [...statsList].sort((a, b) => (pct(b) - pct(a)) || (b[wins] - a[wins]));
}

/** "+82", "−1", "0": a net count with its sign, minus as a real minus. */
function signedCount(n) {
    if (n > 0) return `+${n}`;
    if (n < 0) return `−${Math.abs(n)}`;
    return '0';
}

/**
 * One category's cell on the History table: the win percentage, the record
 * under it and the net wins under that, stacked so three categories fit a
 * phone in four columns; a wide screen lays the three side by side under the
 * header's labels. A category with no picks is a lone dash.
 */
function historyRecordCell(wins, losses, pushes, best = {}) {
    if (wins + losses + pushes === 0) {
        return `<td class="history-cell divider-left" data-sort-pct="" data-sort-wins="" data-sort-net=""><span class="pct history-plain">-</span></td>`;
    }
    const decided = wins + losses;
    // null, not 0, when there is nothing to average: an all-push record
    // is not a total loss.
    const pct = decided > 0 ? (wins / decided) * 100 : null;
    const net = wins - losses;
    // Colour only what stands out (the owner's tidy-up, December 2026): the
    // best in the column green, under .500 (or below zero net) red, the rest
    // plain - nearly everyone is over .500 lifetime, so green on every cell
    // said nothing.
    const pctClass = pct !== null && pct === best.pct ? 'history-best' : pct !== null && pct < 50 ? 'history-under' : 'history-plain';
    const netClass = net === best.net ? 'history-best' : net < 0 ? 'history-under' : 'history-plain';
    return `
                <td class="history-cell divider-left" data-sort-pct="${pct ?? ''}" data-sort-wins="${wins}" data-sort-net="${net}">
                    <div class="history-cell-body">
                        <span class="history-pct ${pctClass}">${pct === null ? '-' : pct.toFixed(1) + '%'}</span>
                        <span class="history-record">${wins}-${losses}${pushes > 0 ? `-${pushes}` : ''}</span>
                        <span class="history-net ${netClass}">${signedCount(net)}<span class="history-net-word"> net</span></span>
                    </div>
                </td>`;
}

/** The best win % and net in one category among the rows, for historyRecordCell's green. */
function historyCategoryBest(rows, winsKey, lossesKey) {
    const decided = rows.filter(s => (s[winsKey] || 0) + (s[lossesKey] || 0) > 0);
    if (!decided.length) return {};
    return {
        pct: Math.max(...decided.map(s => (s[winsKey] / (s[winsKey] + s[lossesKey])) * 100)),
        net: Math.max(...decided.map(s => s[winsKey] - s[lossesKey]))
    };
}

/**
 * The History table's rows, for a season, a week or Lifetime alike. No place
 * numbers, as on Standings: the order and the tint say it.
 */
function historyStandingsRowsHtml(sorted) {
    const best = {
        line: historyCategoryBest(sorted, 'lineWins', 'lineLosses'),
        blazin: historyCategoryBest(sorted, 'blazinWins', 'blazinLosses'),
        su: historyCategoryBest(sorted, 'suWins', 'suLosses')
    };
    return sorted.map((stats, index) => `
            <tr class="${index === 0 ? 'leader' : ''}" data-picker="${stats.name}">
                <td class="picker-name">${stats.name}</td>
                ${historyRecordCell(stats.lineWins, stats.lineLosses, stats.linePushes, best.line)}
                ${historyRecordCell(stats.blazinWins, stats.blazinLosses, stats.blazinPushes, best.blazin)}
                ${historyRecordCell(stats.suWins, stats.suLosses, stats.suPushes || 0, best.su)}
            </tr>
        `).join('');
}

/**
 * Mark the page's category as the column the table is sorted by, wiring the
 * header clicks the first time either table is drawn.
 */
function markHistoryDefaultSort() {
    const table = document.getElementById('history-standings-table');
    if (!table) return;
    if (!table._sortInitialized) {
        setupHistoryTableSorting(table);
        table._sortInitialized = true;
    }
    table.querySelectorAll('.sort-asc, .sort-desc').forEach(el => el.classList.remove('sort-asc', 'sort-desc'));
    // The columns are in HISTORY_CATEGORIES' order, after the picker's.
    const column = HISTORY_CATEGORIES.indexOf(historyCategoryInfo()) + 1;
    table.dataset.sortCol = String(column);
    table.dataset.sortKey = 'pct';
    const th = table.querySelectorAll('thead th')[column];
    if (!th) return;
    th.classList.add('sort-desc');
    th.querySelector('[data-sort-key="pct"]')?.classList.add('sort-desc');
}

// ===== LIFETIME: ALL SEASONS OR SINCE EXPANSION =====

/** Which of the two Lifetime spans is on, or null for any other range. */
function historyLifetimeSpan() {
    const { from, to, min, max } = historyLifetimeRange();
    if (to !== max) return null;
    if (from === min) return 'all';
    if (from === EXPANSION_SEASON) return 'expansion';
    return null;
}

/**
 * The Span dropdown: every season, from the season everyone played, or
 * Custom, which keeps the span as it is and puts up From and To to change it.
 */
function setHistoryLifetimeSpan(span) {
    historyLifetimeCustom = span === 'custom';
    if (historyLifetimeCustom) {
        updateHistoryScopeControls(null);
        return;
    }
    const { min, max } = historyLifetimeRange();
    setHistoryLifetimeRange(span === 'expansion' ? EXPANSION_SEASON : min, max, 'from');
    loadLifetimeHistory();
}

// ===== THE PAGE'S CATEGORY =====
//
// Blazin' 5, Line Picks or Straight Up: one switch at the top of History
// drives the table's order, the net wins chart and Records & Analysis (the
// owner's one-page template, December 2026; the chart and the records each
// had their own). Module state, so a live refresh of the tab keeps it.
const HISTORY_CATEGORIES = [
    { key: 'line', label: 'Line Picks', wins: 'lineWins', losses: 'lineLosses' },
    { key: 'blazin', label: "Blazin' 5", wins: 'blazinWins', losses: 'blazinLosses' },
    { key: 'su', label: 'Straight Up', wins: 'suWins', losses: 'suLosses' }
];
let historyCategory = 'blazin';

function historyCategoryInfo(key = historyCategory) {
    return HISTORY_CATEGORIES.find(c => c.key === key) || HISTORY_CATEGORIES[1];
}

function setHistoryCategory(category) {
    if (!HISTORY_CATEGORIES.some(c => c.key === category)) return;
    historyCategory = category;
    document.querySelectorAll('[data-history-category]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.historyCategory === category);
    });
    // The cards it reaches say which one they are on.
    document.querySelectorAll('[data-history-category-label]').forEach(el => {
        el.textContent = historyCategoryInfo().label;
    });
    // Each table draws the net wins chart with it.
    const season = historySelectedSeason();
    if (season) renderHistoryStandingsTable(season);
    else renderLifetimeStandingsTable();
    renderHistoryBlazinTeamRecords();
    renderHistoryBlazinSpreadRecords();
}

// ===== NET WINS OVER TIME =====
//
// Lifetime's chart: each picker's net wins (wins minus losses) added up season
// by season, from the same season tables as the standings above. Within a
// season everyone makes about the same number of picks, so each step of a line
// is a fair comparison even when the totals are over different spans.

// Outside the render, so the live History refresh keeps the season the reader
// last hovered.
let historyNetSeason = null;   // null: the latest season in range
let historyNetHidden = new Set();   // pickers switched off the chart

/**
 * Each picker's season-by-season net in one category over the given seasons:
 * { picker: [{ season, net, total }] }, oldest first. A season with no
 * decided picks is left out, so a picker's line starts where they did.
 */
function historyNetSeries(seasons, categoryKey) {
    const category = historyCategoryInfo(categoryKey);
    const series = {};
    [...seasons].sort((a, b) => a - b).forEach(season => {
        const seasonStats = historyStandingsStats(season);
        if (!seasonStats) return;
        Object.values(seasonStats).forEach(stats => {
            const wins = stats[category.wins] || 0;
            const losses = stats[category.losses] || 0;
            if (wins + losses === 0) return;
            const points = series[stats.name] || (series[stats.name] = []);
            const before = points.length ? points[points.length - 1].total : 0;
            points.push({ season, net: wins - losses, total: before + wins - losses });
        });
    });
    return series;
}

/**
 * The chart's labels and each picker's running total per season, null where
 * they had not started. A picker who joined inside the range starts from 0 at
 * the season before, so their line begins where everyone else's 0 is.
 */
function historyNetChartData(seasons, categoryKey) {
    const series = historyNetSeries(seasons, categoryKey);
    // Only seasons somebody has a result in. The season in progress has none
    // until the picks backup lands, and drawing it then repeated last
    // season's totals as if it had been played level.
    const played = new Set(Object.values(series).flatMap(points => points.map(p => p.season)));
    const ordered = [...seasons].sort((a, b) => a - b).filter(season => played.has(season));
    const lines = {};
    Object.keys(series).sort().forEach(picker => {
        const points = series[picker];
        const firstSeason = points[0].season;
        lines[picker] = ordered.map(season => {
            const pt = points.find(p => p.season === season);
            if (pt) return { total: pt.total, net: pt.net };
            if (season === firstSeason - 1) return { total: 0, net: null };
            const before = points.filter(p => p.season < season);
            return before.length ? { total: before[before.length - 1].total, net: 0 } : null;
        });
    });
    return { labels: ordered.map(String), lines };
}

/**
 * The season table beside the chart: each picker's net that season and their
 * running total to the end of it, best total first. Whoever had not started
 * yet reads "Not yet"; the season a newcomer starts from 0 has no net of its own.
 */
function historyNetReadoutHtml({ labels, lines }, index) {
    const colors = typeof CHART_COLORS !== 'undefined' ? CHART_COLORS : {};
    const season = labels[index];
    const rows = Object.keys(lines).map(picker => ({ picker, pt: lines[picker][index] }))
        .sort((a, b) => (b.pt ? b.pt.total : -Infinity) - (a.pt ? a.pt.total : -Infinity))
        .map(({ picker, pt }) => {
            const net = pt ? pt.net : null;
            const netClass = net > 0 ? 'positive' : net < 0 ? 'negative' : '';
            return `<tr>
                <td class="picker-name"><span class="net-key" style="background:${colors[picker] || '#6b7280'}"></span>${picker}</td>
                <td class="history-net ${netClass}">${net === null ? '–' : signedCount(net)}</td>
                <td class="net-total">${pt ? signedCount(pt.total) : 'Not yet'}</td>
            </tr>`;
        }).join('');
    const title = Number(season) === CURRENT_SEASON ? `${season} (so far)` : season;
    return `
        <div class="net-readout-head">${title}</div>
        <table class="standings-table net-readout-table">
            <thead><tr><th>Picker</th><th>Season</th><th>Total</th></tr></thead>
            <tbody>${rows}</tbody>
        </table>`;
}

/**
 * The picker buttons above the chart, one a picker with their line colour.
 * They are the chart's legend and its filter in one: a button pressed in is
 * on the chart and in the season table, one let out is off both.
 */
function historyNetPickerButtonsHtml(pickers) {
    const colors = typeof CHART_COLORS !== 'undefined' ? CHART_COLORS : {};
    return pickers.map(picker => {
        const shown = !historyNetHidden.has(picker);
        return `<button type="button" class="net-picker-chip${shown ? ' active' : ''}" data-net-picker="${picker}" aria-pressed="${shown}">
            <span class="net-key" style="--key:${colors[picker] || '#6b7280'}"></span>${picker}
        </button>`;
    }).join('');
}

/** The chart's data with the pickers switched off taken out. */
function historyNetVisibleData(data) {
    const lines = {};
    Object.keys(data.lines).forEach(picker => {
        if (!historyNetHidden.has(picker)) lines[picker] = data.lines[picker];
    });
    return { labels: data.labels, lines };
}

/** Draw the chart for Lifetime's seasons, or hide it on a single season. */
function renderHistoryNetChart() {
    const section = document.getElementById('history-net-section');
    if (!section) return;
    const lifetime = document.getElementById('history-season-dropdown')?.value === 'lifetime';
    const seasons = historyLifetimeSeasons();
    section.classList.toggle('hidden', !lifetime || seasons.length < 2);
    if (!lifetime || seasons.length < 2) return;

    const all = historyNetChartData(seasons, historyCategory);
    const buttons = document.getElementById('history-net-pickers');
    if (buttons) buttons.innerHTML = historyNetPickerButtonsHtml(Object.keys(all.lines));
    const data = historyNetVisibleData(all);
    // The season last hovered, or the latest once it is out of range.
    const at = data.labels.indexOf(String(historyNetSeason));
    const selected = at >= 0 ? at : data.labels.length - 1;
    const readout = document.getElementById('history-net-readout');
    if (readout) readout.innerHTML = historyNetReadoutHtml(data, selected);
    if (typeof renderNetWinsChart !== 'function') return;
    renderNetWinsChart(data, {
        selected,
        onSeason: index => {
            historyNetSeason = Number(data.labels[index]);
            if (readout) readout.innerHTML = historyNetReadoutHtml(data, index);
        }
    });
}

function setupHistoryNetChart() {
    // One listener for the picker buttons, which are redrawn with the chart.
    document.getElementById('history-net-pickers')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-net-picker]');
        if (!btn) return;
        const picker = btn.dataset.netPicker;
        if (historyNetHidden.has(picker)) {
            historyNetHidden.delete(picker);
        } else {
            // Never an empty chart: the last one on stays on.
            const shown = [...document.querySelectorAll('[data-net-picker]')]
                .filter(b => !historyNetHidden.has(b.dataset.netPicker));
            if (shown.length <= 1) return;
            historyNetHidden.add(picker);
        }
        renderHistoryNetChart();
    });
}

/**
 * Render historical data for a specific week - matches Make Picks layout exactly
 */
function renderHistoryWeek(week) {
    const content = document.getElementById('history-content');
    if (!content) return;

    const seasonDropdown = document.getElementById('history-season-dropdown');
    const pickerDropdown = document.getElementById('history-picker-dropdown');
    const season = seasonDropdown ? parseInt(seasonDropdown.value) : null;
    const selectedPicker = pickerDropdown ? pickerDropdown.value : PICKERS[0];

    if (!season || !getSeasonData(season)) {
        content.innerHTML = '<p class="no-data-message">No historical data available.</p>';
        return;
    }

    const data = getSeasonData(season);
    const games = data.games[week] || data.games[String(week)] || [];
    const results = data.results[week] || data.results[String(week)] || {};
    const allPicks = data.picks[week] || data.picks[String(week)] || {};
    const pickerPicks = allPicks[selectedPicker] || {};

    if (games.length === 0) {
        content.innerHTML = '<p class="no-data-message">No games data for this week.</p>';
        return;
    }

    // Render game cards matching the Make Picks layout exactly
    content.innerHTML = games.map(game => {
        const gameIdStr = String(game.id);
        const gamePick = getPicksForGame(pickerPicks, game);
        const linePick = gamePick.line;
        const winnerPick = gamePick.winner;
        const isBlazin = gamePick.blazin || false;

        const result = results[game.id] || results[gameIdStr];
        const gameComplete = !!result;

        const spreadMissing = !hasUsableSpread(game);
        const awaySpreadDisplay = signedSpreadDisplay(game, 'away');
        const homeSpreadDisplay = signedSpreadDisplay(game, 'home');
        const awaySpreadWithParens = spreadMissing ? '' : `(${awaySpreadDisplay})`;
        const homeSpreadWithParens = spreadMissing ? '' : `(${homeSpreadDisplay})`;
        // A locked pick is shown at the number it was graded at, as on Make Picks.
        const pickLineGame = { ...game, ...lineForPick(game, gamePick) };
        const awayPickSpread = signedSpreadDisplay(pickLineGame, 'away');
        const homePickSpread = signedSpreadDisplay(pickLineGame, 'home');

        // Calculate pick results
        let lineAwayResult = '', lineHomeResult = '', winnerAwayResult = '', winnerHomeResult = '';
        if (gameComplete && result) {
            const atsWinner = atsWinnerForPick(game, gamePick, result);
            // Line pick results
            if (linePick === 'away' && atsWinner) {
                lineAwayResult = atsWinner === 'push' ? 'push' : (atsWinner === 'away' ? 'correct' : 'incorrect');
            }
            if (linePick === 'home' && atsWinner) {
                lineHomeResult = atsWinner === 'push' ? 'push' : (atsWinner === 'home' ? 'correct' : 'incorrect');
            }
            // Winner pick results
            if (winnerPick === 'away') winnerAwayResult = straightUpResultClass('away', result);
            if (winnerPick === 'home') winnerHomeResult = straightUpResultClass('home', result);
        }

        // Build final score display
        let gameStatusDisplay = '';
        if (gameComplete && result) {
            const awayWon = result.awayScore > result.homeScore;
            const homeWon = result.homeScore > result.awayScore;
            gameStatusDisplay = `
                <div class="game-final-score">
                    <span class="final-score-team ${awayWon ? 'winner' : ''}">
                        <span class="final-team-name">${game.away}</span>
                        <span class="final-team-score">${result.awayScore}</span>
                    </span>
                    <span class="final-score-divider">-</span>
                    <span class="final-score-team ${homeWon ? 'winner' : ''}">
                        <span class="final-team-score">${result.homeScore}</span>
                        <span class="final-team-name">${game.home}</span>
                    </span>
                </div>`;
        }

        const cardClasses = [
            'game-card',
            (linePick && winnerPick) ? 'has-pick' : ((linePick || winnerPick) ? 'has-partial-pick' : ''),
            'game-locked',
            gameComplete ? 'game-final' : ''
        ].filter(Boolean).join(' ');

        // Status badge
        const statusBadge = gameComplete
            ? '<span class="status-badge final">FINAL</span>'
            : '<span class="locked-badge">LOCKED</span>';

        return `
            <div class="${cardClasses}" data-game-id="${game.id}">
                <div class="game-header">
                    <span class="game-time">${displayGameTime(game)}</span>
                    ${statusBadge}
                    <span class="game-day">${displayGameDay(game)}</span>
                </div>
                ${gameStatusDisplay}

                <div class="game-matchup-line">
                    <span class="away-team">
                        <img src="${getTeamLogo(game.away)}" alt="${game.away} logo" class="team-logo" onerror="handleLogoError(this, '${game.away}')">
                        ${game.away} ${awaySpreadWithParens}
                    </span>
                    <span class="at-symbol">@</span>
                    <span class="home-team">
                        <img src="${getTeamLogo(game.home)}" alt="${game.home} logo" class="team-logo" onerror="handleLogoError(this, '${game.home}')">
                        ${game.home} ${homeSpreadWithParens}
                    </span>
                </div>

                <div class="picks-row">
                    <div class="pick-type">
                        <span class="pick-label">Line Pick (ATS)</span>
                        <div class="pick-options">
                            <button class="pick-btn ${linePick === 'away' ? 'selected' : ''} ${lineAwayResult}" disabled>
                                ${game.away} ${awayPickSpread}
                            </button>
                            <button class="pick-btn ${linePick === 'home' ? 'selected' : ''} ${lineHomeResult}" disabled>
                                ${game.home} ${homePickSpread}
                            </button>
                        </div>
                    </div>
                    <div class="pick-type">
                        <span class="pick-label">Straight Up (Winner)</span>
                        <div class="pick-options">
                            <button class="pick-btn ${winnerPick === 'away' ? 'selected' : ''} ${winnerAwayResult}" disabled>
                                ${game.away}
                            </button>
                            <button class="pick-btn ${winnerPick === 'home' ? 'selected' : ''} ${winnerHomeResult}" disabled>
                                ${game.home}
                            </button>
                        </div>
                    </div>
                </div>

                <div class="game-footer">
                    <div class="game-location">
                        <span class="location-city">${game.location || ''}</span>
                        <span class="location-stadium">${game.stadium || ''}</span>
                    </div>
                    <button class="blazin-star ${isBlazin ? 'active' : ''}" disabled title="${isBlazin ? 'Blazin\' 5 Pick' : ''}">
                        <span class="blazin-label">B5</span>${isBlazin ? '★' : '☆'}
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

// What the History standings table covers: 'season' is every week of the
// chosen season so far, 'week' is the one week in historyStandingsWeek.
// Module state, not read back off the controls, so the live-season refresh
// (which rebuilds the controls through loadHistorySeason) keeps the reader
// where they were.
let historyStandingsScope = 'season';
let historyStandingsWeek = null;

/** The season the History tab is on, or null for Lifetime. */
function historySelectedSeason() {
    const value = document.getElementById('history-season-dropdown')?.value;
    const season = Number(value);
    return value && !isNaN(season) ? season : null;
}

/**
 * The weeks of a season that have anything to stand on: at least one result.
 * A week of games still to be played has a row of dashes and nothing else,
 * which is not worth a place in the list.
 */
function historyStandingsWeeks(season) {
    const data = getSeasonData(season);
    if (!data) return [];
    const results = data.results || {};
    return Object.keys(data.games || {})
        .map(Number)
        .filter(week => !isNaN(week)
            && Object.keys(results[week] || results[String(week)] || {}).length > 0)
        .sort((a, b) => a - b);
}

/**
 * Settle which week the table is on, for a season. The chosen week is kept
 * where the season still has it; otherwise the latest week, which for the
 * season in progress is the one just played.
 */
function populateHistoryStandingsWeeks(season) {
    const weeks = historyStandingsWeeks(season);
    if (!weeks.includes(historyStandingsWeek)) {
        historyStandingsWeek = weeks.length ? weeks[weeks.length - 1] : null;
    }
}

/** "Week 3", or the round's name in the playoffs. */
function historyWeekName(week) {
    return isPlayoffWeek(week) ? PLAYOFF_WEEKS[week].name : `Week ${week}`;
}

/**
 * The dropdown that goes with the season chosen. Lifetime (null) has the
 * Span, with From and To while it is on Custom; a season has Show: "Season to
 * Date" while it is being played, "Full Season" once it is over, or one of
 * its weeks, with the arrows.
 */
function updateHistoryScopeControls(season) {
    const toggle = (id, hidden) => document.getElementById(id)?.classList.toggle('hidden', hidden);
    toggle('history-lifetime-span', !!season);
    toggle('history-lifetime-range', !historyLifetimeCustom);
    const span = document.getElementById('history-span-select');
    if (span) span.value = historyLifetimeCustom ? 'custom' : historyLifetimeSpan() || 'custom';

    toggle('history-scope', !season);
    if (!season) return;
    const weeks = historyStandingsWeeks(season);
    const onWeek = historyStandingsScope === 'week';
    const dropdown = document.getElementById('history-scope-select');
    if (dropdown) {
        const html = `<option value="season">${Number(season) === CURRENT_SEASON ? 'Season to Date' : 'Full Season'}</option>`
            + (weeks.length ? `<optgroup label="One week">${[...weeks].reverse().map(week =>
                `<option value="${week}">${historyWeekName(week)}</option>`).join('')}</optgroup>` : '');
        // Only when it has changed: a live season redraws this, and rewriting
        // an open dropdown closes it under the reader.
        if (dropdown.innerHTML !== html) dropdown.innerHTML = html;
        dropdown.value = onWeek && historyStandingsWeek !== null ? String(historyStandingsWeek) : 'season';
    }
    toggle('history-week-arrows', !onWeek);
    const at = weeks.indexOf(historyStandingsWeek);
    const prev = document.getElementById('history-scope-prev-btn');
    if (prev) prev.disabled = at <= 0;
    const next = document.getElementById('history-scope-next-btn');
    if (next) next.disabled = at < 0 || at >= weeks.length - 1;
}

/** The "Show" dropdown's choice: 'season' or a week's number. */
function chooseHistoryWeeks(value) {
    const week = parseInt(value);
    if (week >= 1) historyStandingsWeek = week;
    setHistoryStandingsScope(week >= 1 ? 'week' : 'season');
}

/** One played week back (-1) or forward (+1), as on Standings. */
function stepHistoryWeek(delta) {
    const weeks = historyStandingsWeeks(historySelectedSeason());
    const at = weeks.indexOf(historyStandingsWeek);
    const to = weeks[at + delta];
    if (at >= 0 && to !== undefined) chooseHistoryWeeks(to);
}

/** Switch the standings table between the season and one week of it. */
function setHistoryStandingsScope(scope) {
    if (scope !== 'season' && scope !== 'week') return;
    historyStandingsScope = scope;
    const season = historySelectedSeason();
    updateHistoryScopeControls(season);
    if (season) renderHistoryStandingsTable(season);
}

/**
 * Each picker's ATS, Blazin' 5 and straight-up record for a season - or,
 * given a week, for that week alone. The one pass behind the History
 * standings table at either scope, so the two can never disagree.
 *
 * Cowherd is scored from his own weekly record. The 2022 and earlier
 * archives hold his as a season aggregate with no weeks in it, so there he
 * is on the season table and absent from any week's.
 */
function historyStandingsStats(season, week = null) {
    const data = getSeasonData(season);
    if (!data) return null;
    const games = data.games || {};
    const results = data.results || {};
    const picks = data.picks || {};

    // Get pickers for this season (Jason/Daniel started in 2023)
    const seasonPickers = getPickersForSeason(season);

    // Calculate stats for each picker
    const pickerStats = {};
    seasonPickers.forEach(picker => {
        pickerStats[picker] = {
            name: picker,
            lineWins: 0, lineLosses: 0, linePushes: 0,
            suWins: 0, suLosses: 0, suPushes: 0,
            blazinWins: 0, blazinLosses: 0, blazinPushes: 0,
            totalWins: 0, totalLosses: 0, totalPushes: 0
        };
    });

    // Iterate through the weeks in scope
    const weekKeys = week === null ? Object.keys(games) : [String(week)];
    weekKeys.forEach(weekKey => {
        const weekNum = parseInt(weekKey);
        if (isNaN(weekNum)) return;

        const weekGames = games[weekKey] || [];
        const weekResults = results[weekKey] || results[String(weekKey)] || {};
        const weekPicks = picks[weekKey] || picks[String(weekKey)] || {};

        weekGames.forEach(game => {
            const gameResult = weekResults[game.id] || weekResults[String(game.id)];
            if (!gameResult) return; // Skip games without results

            seasonPickers.forEach(picker => {
                const pickerWeekPicks = weekPicks[picker] || {};
                const gamePick = getPicksForGame(pickerWeekPicks, game);
                const stats = pickerStats[picker];
                // Per picker, not per game: each is graded at their own
                // line, which a locked pick carries its own copy of.
                const atsWinner = atsWinnerForPick(game, gamePick, gameResult);

                // Line pick (ATS)
                if (gamePick.line && atsWinner) {
                    if (atsWinner === 'push') {
                        stats.linePushes++;
                        stats.totalPushes++;
                    } else if (atsWinner === gamePick.line) {
                        stats.lineWins++;
                        stats.totalWins++;
                    } else {
                        stats.lineLosses++;
                        stats.totalLosses++;
                    }

                    // Blazin' 5 tracking
                    if (gamePick.blazin) {
                        if (atsWinner === 'push') {
                            stats.blazinPushes++;
                        } else if (atsWinner === gamePick.line) {
                            stats.blazinWins++;
                        } else {
                            stats.blazinLosses++;
                        }
                    }
                }

                // Winner pick (Straight Up)
                const straightUp = straightUpOutcome(gamePick.winner, gameResult);
                if (straightUp === 'wins') {
                    stats.suWins++;
                    stats.totalWins++;
                } else if (straightUp === 'losses') {
                    stats.suLosses++;
                    stats.totalLosses++;
                } else if (straightUp === 'pushes') {
                    stats.suPushes++;
                    stats.totalPushes++;
                }
            });
        });
    });

    // Cowherd has a Blazin' 5 record and nothing else, whether it comes from
    // the season's archive or, for the season in progress, from the picks
    // entered so far.
    const cowherdWeekly = cowherdWeeklyResults(season);
    const cowherdTotal = week === null
        ? totalCowherdRecord(cowherdWeekly)
        : (cowherdWeekly && !cowherdWeekly.aggregate && cowherdWeekly[week]) || emptyRecord();
    if (cowherdTotal.wins + cowherdTotal.losses + cowherdTotal.pushes > 0) {
        pickerStats[COWHERD] = {
            name: COWHERD,
            lineWins: 0, lineLosses: 0, linePushes: 0,
            suWins: 0, suLosses: 0, suPushes: 0,
            blazinWins: cowherdTotal.wins || 0,
            blazinLosses: cowherdTotal.losses || 0,
            blazinPushes: cowherdTotal.pushes || 0,
            totalWins: 0, totalLosses: 0, totalPushes: 0
        };
    }

    return pickerStats;
}

/**
 * Render the History standings table: the season's totals, or one week's
 * when the scope toggle is on Individual Weeks.
 */
function renderHistoryStandingsTable(season) {
    const tbody = document.getElementById('history-standings-table-body');
    const titleSpan = document.getElementById('history-standings-title');
    const scopeLabel = document.getElementById('history-standings-scope-label');
    if (!tbody) return;
    renderHistoryNetChart();

    const week = historyStandingsScope === 'week' ? historyStandingsWeek : null;

    if (titleSpan) {
        titleSpan.textContent = season;
    }
    if (scopeLabel) {
        scopeLabel.textContent = week === null ? 'Season' : historyWeekName(week);
    }

    const pickerStats = historyStandingsStats(season, week);
    if (!pickerStats) {
        tbody.innerHTML = '<tr><td colspan="4" class="no-data">No data available</td></tr>';
        return;
    }
    if (historyStandingsScope === 'week' && week === null) {
        tbody.innerHTML = '<tr><td colspan="4" class="no-data">No weeks played yet</td></tr>';
        return;
    }

    tbody.innerHTML = historyStandingsRowsHtml(sortHistoryStandings(Object.values(pickerStats)));
    markHistoryDefaultSort();
}

/**
 * Sorting for the History standings table. A category header sorts by its
 * win %; on a wide screen its Win % / Record / Net labels each sort by their
 * own number (`data-sort-key`), Record by wins. The first click puts the best
 * first, the next turns it round; Picker sorts A to Z first.
 */
function setupHistoryTableSorting(table) {
    const headers = table.querySelectorAll('thead th');
    headers.forEach(th => {
        th.style.cursor = 'pointer';
        th.title = 'Click to sort';
    });
    table.querySelector('thead')?.addEventListener('click', (e) => {
        const th = e.target.closest('th');
        if (!th) return;
        // The header itself is its Win % (the only sort a phone shows).
        const keyBtn = e.target.closest('[data-sort-key]') || th.querySelector('[data-sort-key="pct"]');
        sortHistoryTable(table, th.cellIndex, keyBtn ? keyBtn.dataset.sortKey : 'pct', keyBtn || th);
    });
}

/** Sort the rows by one column and key, and mark what is sorted. */
function sortHistoryTable(table, index, key, marker) {
    const tbody = table.querySelector('tbody');
    const rows = Array.from(tbody.querySelectorAll('tr'));
    // Clicking what is already sorted turns it round.
    const flip = marker.classList.contains(index === 0 ? 'sort-asc' : 'sort-desc');
    const descending = index === 0 ? flip : !flip;

    table.querySelectorAll('.sort-asc, .sort-desc').forEach(el => el.classList.remove('sort-asc', 'sort-desc'));
    const dir = descending ? 'sort-desc' : 'sort-asc';
    marker.classList.add(dir);
    const th = table.querySelectorAll('thead th')[index];
    if (th && th !== marker) th.classList.add(dir);

    // What is sorted, for the column's tint (styles.css, the History table).
    table.dataset.sortCol = String(index);
    table.dataset.sortKey = key;

    const attr = 'sort' + key.charAt(0).toUpperCase() + key.slice(1);
    rows.sort((a, b) => {
        if (index === 0) {
            const order = (a.dataset.picker || '').localeCompare(b.dataset.picker || '');
            return descending ? -order : order;
        }
        // A category with no picks sorts last whichever way round.
        const aVal = parseFloat(a.cells[index].dataset[attr]);
        const bVal = parseFloat(b.cells[index].dataset[attr]);
        if (isNaN(aVal) || isNaN(bVal)) return (isNaN(aVal) ? 1 : 0) - (isNaN(bVal) ? 1 : 0);
        return descending ? bVal - aVal : aVal - bVal;
    });

    rows.forEach((row, i) => {
        row.classList.toggle('leader', i === 0);
        tbody.appendChild(row);
    });
}

/**
 * Set current season and reload data
 * @param {number} season - Season year to switch to
 */
async function setCurrentSeason(season) {
    if (season === currentSeason) return;

    const previousSeason = currentSeason;
    currentSeason = season;

    // Update season display in header
    const seasonDisplay = document.getElementById('season-display');
    if (seasonDisplay) {
        seasonDisplay.textContent = season;
    }

    // Update dropdown selection
    const seasonDropdown = document.getElementById('season-dropdown');
    if (seasonDropdown) {
        seasonDropdown.value = season;
    }

    // Load season data (lazy loading for historical seasons)
    if (isHistoricalSeason()) {
        const data = await loadSeasonData(season);
        if (!data) {
            // Failed to load - revert
            currentSeason = previousSeason;
            if (seasonDropdown) seasonDropdown.value = previousSeason;
            if (seasonDisplay) seasonDisplay.textContent = previousSeason;
            return;
        }
    }

    // Update week to appropriate default
    if (isHistoricalSeason()) {
        // Historical season: start at week 1 (or keep current if valid)
        const maxWeek = getMaxWeekForSeason(season);
        if (currentWeek > maxWeek) {
            currentWeek = 1;
        }
    } else {
        // Current season: go to current NFL week
        currentWeek = CURRENT_NFL_WEEK;
    }

    // Rebuild week dropdown for the season
    setupWeekButtonsForSeason(season);

    // Update read-only state
    updateSeasonReadOnlyState();

    // Refresh the UI
    updateWeekUI();

    // Re-render dashboard if on standings tab
    if (currentCategory === 'standings') {
        renderDashboard();
    }

    console.log(`Switched to ${season} season`);
}

/**
 * Setup week buttons for a specific season
 * @param {number} season - Season year
 */
function setupWeekButtonsForSeason(season) {
    const weekDropdown = document.getElementById('week-dropdown');
    if (!weekDropdown) return;

    let optionsHtml = '';

    if (isHistoricalSeason()) {
        // Historical season: show all weeks with data
        const maxWeek = getMaxWeekForSeason(season);

        // Playoffs section
        if (maxWeek >= FIRST_PLAYOFF_WEEK) {
            optionsHtml += '<optgroup label="Playoffs">';
            for (let week = Math.min(maxWeek, LAST_PLAYOFF_WEEK); week >= FIRST_PLAYOFF_WEEK; week--) {
                const games = getGamesForWeekAndSeason(week, season);
                if (games.length > 0) {
                    const selected = week === currentWeek ? 'selected' : '';
                    optionsHtml += `<option value="${week}" ${selected}>${PLAYOFF_WEEKS[week].name}</option>`;
                }
            }
            optionsHtml += '</optgroup>';
        }

        // Regular Season section
        optionsHtml += '<optgroup label="Regular Season">';
        for (let week = TOTAL_WEEKS; week >= 1; week--) {
            const games = getGamesForWeekAndSeason(week, season);
            if (games.length > 0) {
                const selected = week === currentWeek ? 'selected' : '';
                optionsHtml += `<option value="${week}" ${selected}>Week ${week}</option>`;
            }
        }
        optionsHtml += '</optgroup>';
    } else {
        // Current season: use existing logic
        const effectiveWeek = typeof getMaxNavigableWeek === 'function'
            ? getMaxNavigableWeek()
            : Math.min(CURRENT_NFL_WEEK, LAST_PLAYOFF_WEEK);

        // Playoffs section (if we're in or past playoffs)
        if (effectiveWeek >= FIRST_PLAYOFF_WEEK) {
            optionsHtml += '<optgroup label="Playoffs">';
            for (let week = effectiveWeek; week >= FIRST_PLAYOFF_WEEK; week--) {
                const selected = week === currentWeek ? 'selected' : '';
                optionsHtml += `<option value="${week}" ${selected}>${PLAYOFF_WEEKS[week].name}</option>`;
            }
            optionsHtml += '</optgroup>';
        }

        // Regular Season section
        optionsHtml += '<optgroup label="Regular Season">';
        const maxRegularWeek = Math.min(effectiveWeek, TOTAL_WEEKS);
        for (let week = maxRegularWeek; week >= 1; week--) {
            const selected = week === currentWeek ? 'selected' : '';
            optionsHtml += `<option value="${week}" ${selected}>Week ${week}</option>`;
        }
        optionsHtml += '</optgroup>';
    }

    weekDropdown.innerHTML = optionsHtml;
}

/**
 * Update the read-only state based on current season
 */
function updateSeasonReadOnlyState() {
    const makePicksSection = document.getElementById('make-picks-section');
    const historicalBanner = document.getElementById('historical-season-banner');
    const bannerSeasonYear = document.getElementById('banner-season-year');

    if (isHistoricalSeason()) {
        // Add read-only class
        if (makePicksSection) {
            makePicksSection.classList.add('season-readonly');
        }
        // Show historical banner
        if (historicalBanner) {
            historicalBanner.classList.remove('hidden');
        }
        if (bannerSeasonYear) {
            bannerSeasonYear.textContent = currentSeason;
        }
    } else {
        // Remove read-only class
        if (makePicksSection) {
            makePicksSection.classList.remove('season-readonly');
        }
        // Hide historical banner
        if (historicalBanner) {
            historicalBanner.classList.add('hidden');
        }
    }
}

/**
 * Set current week and fetch data if needed
 */
async function setCurrentWeek(week) {
    currentWeek = week;

    // Update dropdown
    const weekDropdown = document.getElementById('week-dropdown');
    if (weekDropdown) {
        weekDropdown.value = week;
    }

    // Update header with correct week name (e.g., "Wild Card Week Picks" for playoff weeks)
    const picksWeekNum = document.getElementById('picks-week-num');
    if (picksWeekNum) {
        picksWeekNum.textContent = getWeekTitle(week, 'Picks');
    }

    // Show loading indicator
    const loadingIndicator = document.getElementById('week-loading');
    if (loadingIndicator) {
        loadingIndicator.classList.remove('hidden');
    }

    // Fetch week data if we have a GID for it and it's not cached
    // (skipped when the workbook belongs to a previous season)
    if (LEGACY_SHEETS_SEASON === CURRENT_SEASON && WEEK_SHEET_GIDS[week] && !weeklyPicksCache[week]) {
        const weekUrl = `${GOOGLE_SHEETS_BASE_URL}&gid=${WEEK_SHEET_GIDS[week]}`;
        const CORS_PROXIES = [
            '', // Try direct first
            'https://corsproxy.io/?',
            'https://api.allorigins.win/raw?url='
        ];

        for (const proxy of CORS_PROXIES) {
            try {
                const url = proxy ? proxy + encodeURIComponent(weekUrl) : weekUrl;

                // Add 10 second timeout to prevent hanging on slow proxies
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 10000);

                const response = await fetch(url, { method: 'GET', signal: controller.signal });
                clearTimeout(timeoutId);

                if (!response.ok) continue;

                const csvText = await response.text();
                if (csvText.includes('<!DOCTYPE') || csvText.length < 50) continue;

                const weekData = parseWeeklyPicksCSV(csvText, week);
                weeklyPicksCache[week] = weekData;

                // DISABLED: Pick data now comes from historical-data.js
                // if (weekData.picks) {
                //     allPicks[week] = weekData.picks;
                // }
                if (weekData.games && weekData.games.length > 0) {
                    NFL_GAMES_BY_WEEK[week] = weekData.games;
                }
                if (weekData.results) {
                    NFL_RESULTS_BY_WEEK[week] = weekData.results;
                }

                console.log(`Loaded week ${week} data` + (proxy ? ' via proxy' : ' directly'));
                break;
            } catch (err) {
                // Try next proxy
            }
        }
    }

    // Load schedule from ESPN for current/future weeks, playoffs, and historical weeks missing full game info
    const existingGames = NFL_GAMES_BY_WEEK[week];
    const hasIncompleteData = existingGames && existingGames.length > 0 && !existingGames[0].day;
    const needsScheduleFetch = week >= CURRENT_NFL_WEEK ||
                               isPlayoffWeek(week) ||
                               !existingGames ||
                               existingGames.length === 0 ||
                               hasIncompleteData;

    if (needsScheduleFetch) {
        await loadWeekSchedule(week);

        // For playoff weeks, also refresh odds to get O/U lines
        if (isPlayoffWeek(week)) {
            await updateOddsFromAPI(false); // Use cache if fresh, otherwise fetch
        }
    }

    // Load picks from Google Sheets backup if localStorage is empty for this week
    await loadAllPicksFromBackup();

    // Hide loading indicator
    if (loadingIndicator) {
        loadingIndicator.classList.add('hidden');
    }

    // Update navigation buttons

    // Re-render
    renderGames();
    renderSuperBowlSummary();
}


/**
 * Setup category tab switching
 */
function setupTabs() {
    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            const category = tab.dataset.category;
            tabChosenByReader = true;
            setActiveCategory(category);
        });
    });

    // Setup subtab clicks for standings
    subtabs.forEach(subtab => {
        subtab.addEventListener('click', () => {
            const subcategory = subtab.dataset.subcategory;
            setActiveSubcategory(subcategory);
        });
    });

    // And for the Live tab's strip
    document.querySelectorAll('#live-subtabs .subtab').forEach(subtab => {
        subtab.addEventListener('click', () => {
            setLiveSubcategory(subtab.dataset.liveSubcategory);
        });
    });

    // Standings table scope: the season so far, one week, or a range of weeks.
    document.getElementById('standings-scope-select')
        ?.addEventListener('change', e => chooseStandingsWeeks(e.target.value));
    // The Live tab's table: the season to date, or this week on its own.
    document.getElementById('live-scope-select')
        ?.addEventListener('change', e => setLiveScope(e.target.value));
    document.getElementById('standings-prev-week-btn')
        ?.addEventListener('click', () => stepStandingsWeek(-1));
    document.getElementById('standings-next-week-btn')
        ?.addEventListener('click', () => stepStandingsWeek(1));
    setupTrendPhone();
    document.getElementById('standings-phone-body')
        ?.addEventListener('click', e => {
            const name = e.target.closest('tr[data-phone-picker]')?.dataset.phonePicker;
            if (name) toggleStandingsPhoneDetail(name);
        });
    // Week Range: the two ends.
    document.getElementById('standings-range-from')
        ?.addEventListener('change', e => setStandingsRangeEnd('from', e.target.value));
    document.getElementById('standings-range-to')
        ?.addEventListener('change', e => setStandingsRangeEnd('to', e.target.value));
}

/**
 * Set active subcategory within standings
 */
async function setActiveSubcategory(subcategory) {
    currentSubcategory = subcategory;

    // Update subtab styling
    subtabs.forEach(subtab => {
        subtab.classList.toggle('active', subtab.dataset.subcategory === subcategory);
    });
    updateStandingsScopeControls();

    // For playoffs tab, show loading state while data loads
    if (subcategory === 'playoffs') {
        // Immediately hide current content and show loading
        const leaderboard = document.getElementById('leaderboard');
        const performanceSection = document.getElementById('performance-insights-section');
        const recordsSection = document.getElementById('records-analysis-section');
        const playoffStandingsSection = document.getElementById('playoff-standings-section');
        const playoffComparisonSection = document.getElementById('playoff-comparison-section');
        const tabLoadingEl = document.getElementById('tab-loading');

        // Hide all content sections
        leaderboard?.classList.add('hidden');
        performanceSection?.classList.add('hidden');
        recordsSection?.classList.add('hidden');
        playoffStandingsSection?.classList.add('hidden');
        playoffComparisonSection?.classList.add('hidden');

        // Show loading message
        if (tabLoadingEl) {
            tabLoadingEl.classList.remove('hidden');
        }

        // Load playoff data
        await loadAllPlayoffSchedules();

        // Check if user switched away from standings tab during async load
        if (currentCategory !== 'standings') {
            // User navigated away, don't show standings content
            if (tabLoadingEl) {
                tabLoadingEl.classList.add('hidden');
            }
            return;
        }

        // Hide loading message
        if (tabLoadingEl) {
            tabLoadingEl.classList.add('hidden');
        }

        // Show leaderboard again for the render
        leaderboard?.classList.remove('hidden');
    }

    // Check again before rendering (in case of fast tab switches)
    if (currentCategory !== 'standings') {
        return;
    }

    // Re-render dashboard with new subcategory
    renderDashboard();
}

// Track if playoff schedules have been loaded this session
let playoffSchedulesLoaded = false;

/**
 * Load schedules for all playoff weeks
 * Only fetches from ESPN if games are missing scores (for completed games)
 */
async function loadAllPlayoffSchedules() {
    const weeksToLoad = [];

    for (let week = FIRST_PLAYOFF_WEEK; week <= LAST_PLAYOFF_WEEK; week++) {
        const games = getGamesForWeek(week);

        // Always fetch if no games for this week (e.g., Super Bowl not yet available)
        if (!games || games.length === 0) {
            weeksToLoad.push(week);
            continue;
        }

        // Skip if already loaded this session and we have games
        if (playoffSchedulesLoaded) {
            continue;
        }

        // Check if we need to fetch: games without scores/status for completed games
        const needsFetch = games.some(game => {
            // If game has a status indicating it's complete but no scores, we need to fetch
            const isComplete = game.status === 'STATUS_FINAL' || game.status === 'final' || game.completed;
            const hasScores = (game.homeScore !== undefined && game.homeScore !== 0) ||
                             (game.awayScore !== undefined && game.awayScore !== 0);
            // Also fetch if game should be complete (kickoff in the past) but we don't have status
            const kickoffPassed = game.kickoff && new Date(game.kickoff) < new Date();
            const missingStatus = kickoffPassed && !game.status;
            // For historical games without status/kickoff, always fetch to get ESPN data
            const isHistoricalWithoutStatus = !game.status && !game.kickoff;

            return (isComplete && !hasScores) || missingStatus || isHistoricalWithoutStatus;
        });

        if (needsFetch) {
            weeksToLoad.push(week);
        }
    }

    if (weeksToLoad.length > 0) {
        const loadPromises = weeksToLoad.map(async (week) => {
            console.log(`[Playoffs] Loading schedule for week ${week}...`);
            await loadWeekSchedule(week, false);
        });

        await Promise.all(loadPromises);
        console.log(`[Playoffs] Loaded ${weeksToLoad.length} playoff week schedules`);
    } else {
        console.log(`[Playoffs] All playoff schedules already loaded with scores`);
    }

    // Mark as loaded for this session
    playoffSchedulesLoaded = true;
}

/**
 * Every other picker dropdown that follows the Make Picks selection.
 * history-blazin-picker joined them in December 2026 (the owner's ask: it
 * opened on "All" and should open on the site's picker); "All" is still
 * there to choose.
 */
const LINKED_PICKER_DROPDOWNS = [
    'team-records-picker',
    'blazin-records-picker',
    'patterns-picker-filter',
    'history-picker-dropdown',
    'history-blazin-picker'
];

/**
 * History's Records & Analysis picker as its options are rebuilt for a
 * season: what the reader chose there, if they have and it is in the season;
 * otherwise the site's picker when they are in it; otherwise "All".
 */
let historyRecordsPickerChosen = false;
function historyRecordsPickerFor(current, pickers) {
    const valid = p => p === 'All' || pickers.includes(p);
    if (historyRecordsPickerChosen && valid(current)) return current;
    if (currentPicker && pickers.includes(currentPicker)) return currentPicker;
    return valid(current) ? current : 'All';
}

/**
 * Point the Records & Analysis / History picker dropdowns at whoever is
 * selected in Make Picks, so the whole page is showing the same player.
 * @param {boolean} render - fire each dropdown's change handler to redraw its panel
 */
function syncPickerDropdowns(render = true) {
    if (!currentPicker) return;

    LINKED_PICKER_DROPDOWNS.forEach(id => {
        if (id === 'patterns-picker-filter') populatePatternsPickerOptions();
        const dropdown = document.getElementById(id);
        if (!dropdown) return;
        // Pre-2023 seasons have no Jason/Daniel, so the option may not exist
        const hasPicker = Array.from(dropdown.options).some(o => o.value === currentPicker);
        if (!hasPicker || dropdown.value === currentPicker) return;
        dropdown.value = currentPicker;
        if (render) dropdown.dispatchEvent(new Event('change'));
    });
}

/**
 * Setup picker selection dropdown
 */
function setupPickerButtons() {
    const pickerDropdown = document.getElementById('picker-dropdown');
    if (!pickerDropdown) return;

    // Set initial value (empty string for null picker shows "- Choose Picker -")
    pickerDropdown.value = currentPicker || '';

    // Update picks-disabled class based on picker selection
    updatePicksDisabledState();

    // Show/hide admin-only buttons based on picker
    updateAdminButtons();

    pickerDropdown.addEventListener('change', (e) => {
        const newValue = e.target.value;
        currentPicker = newValue || null;
        if (currentPicker) {
            localStorage.setItem('selectedPicker', currentPicker);
        } else {
            localStorage.removeItem('selectedPicker');
        }
        // Update picks-disabled class
        updatePicksDisabledState();
        // Show/hide admin-only buttons based on picker
        updateAdminButtons();
        // Re-render games with current picker's selections
        renderGames();
        renderSuperBowlSummary();
        syncPickerDropdowns();
        loadGuessTheLines();
        bracketPickerChanged();
    });
}

/**
 * Update picks-disabled state based on whether a picker is selected
 */
function updatePicksDisabledState() {
    const makePicksSection = document.getElementById('make-picks-section');
    if (makePicksSection) {
        if (!currentPicker) {
            makePicksSection.classList.add('picks-disabled');
        } else {
            makePicksSection.classList.remove('picks-disabled');
        }
    }
}

/**
 * Show/hide admin-only buttons based on current picker
 */
function updateAdminButtons() {
    const adminButtons = document.querySelectorAll('.admin-only');
    adminButtons.forEach(btn => {
        if (currentPicker === 'Stephen') {
            btn.classList.remove('hidden');
        } else {
            btn.classList.add('hidden');
        }
    });

    // Hide/show the picker-specific action buttons based on picker selection.
    ['clear-picks-btn', 'freeze-all-btn-mobile'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) btn.style.display = currentPicker ? '' : 'none';
    });
}

/**
 * Setup picks action buttons
 */
function setupPicksActions() {
    document.getElementById('clear-picks-btn')?.addEventListener('click', clearCurrentPickerPicks);
    document.getElementById('freeze-all-btn')?.addEventListener('click', freezeAllCompleteGames);

    // A longer debounce means more can be outstanding when someone closes the
    // tab or switches away, and unsynced picks would be overwritten by the
    // backup on the next load. visibilitychange is the reliable hook for this;
    // beforeunload cannot be trusted to complete a fetch.
    //
    // Coming back is the other half: a resumed page still holds the picks it
    // opened with, so pick up anything the others have made since.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingSync({ keepalive: true });
        } else {
            if (reloadIfWeekTurned()) return;
            refreshLiveScoresIfStale();
            refreshPicksIfStale();
            refreshBettingSplitsIfStale();
        }
    });
    // A page restored from the back/forward cache is resumed, not reloaded.
    window.addEventListener('pageshow', event => {
        if (!event.persisted) return;
        if (reloadIfWeekTurned()) return;
        refreshLiveScoresIfStale();
        refreshPicksIfStale();
    });
    document.getElementById('freeze-all-btn-mobile')?.addEventListener('click', freezeAllCompleteGames);

    // Cowherd's Blazin' 5, admin only. Delegated because the rows are redrawn
    // from storage on every week change.
    document.getElementById('cowherd-save-btn')?.addEventListener('click', saveCowherdPanel);
    document.getElementById('cowherd-clear-btn')?.addEventListener('click', () => {
        requestConfirmation(
            `Clear Cowherd's picks for ${isPlayoffWeek(currentWeek) ? getWeekDisplayName(currentWeek) : `week ${currentWeek}`}?`,
            'They can be entered again at any time.',
            { confirmLabel: 'Clear' },
            () => {
                saveCowherdPicks(currentWeek, []);
                renderCowherdPanel();
                showToast('Cleared Cowherd\u2019s picks for this week');
            });
    });
    document.getElementById('cowherd-rows')?.addEventListener('change', handleCowherdRowChange);
    document.getElementById('reset-all-picks-btn')?.addEventListener('click', resetAllPicks);
    document.getElementById('copy-picks-btn')?.addEventListener('click', copyPicksToClipboard);

    // Refresh spreads button (admin only - at bottom of picks section)
    document.getElementById('refresh-spreads-btn')?.addEventListener('click', async () => {
        showToast('Refreshing spreads from API...');
        const result = await refreshSpreadsNow();
        showToast(result.message, result.ok ? 'success' : 'warning');
    });

    // Export all picks button (admin only)
    document.getElementById('export-all-picks-btn')?.addEventListener('click', exportAllPicksToClipboard);
}

// The Live tab's "Kickoff in 1h 24m" (nextGamesHeadingHtml), ticked in place
// once a second between redraws.
let countdownInterval = null;

/** Time left, in the two largest units: "2d 4h", "3h 12m", "12m 05s", "45s". */
function countdownText(ms) {
    const total = Math.floor(ms / 1000);
    const days = Math.floor(total / 86400);
    const hours = Math.floor(total / 3600) % 24;
    const minutes = Math.floor(total / 60) % 60;
    const seconds = total % 60;
    if (days) return `${days}d ${hours}h`;
    if (hours) return `${hours}h ${minutes}m`;
    if (minutes) return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
    return `${seconds}s`;
}

/** What the countdown says. The kickoff passes a little before ESPN has the game under way. */
function kickoffCountdownHtml(kickoff) {
    const left = Date.parse(kickoff) - Date.now();
    return left >= 1000
        ? `Kickoff in <strong>${countdownText(left)}</strong>`
        : '<strong>Kicking off now</strong>';
}

/** Redraw the countdown on the page; with none left, the timer stops itself. */
function updateKickoffCountdown() {
    const els = document.querySelectorAll('.next-kickoff[data-kickoff]');
    if (els.length === 0) {
        clearInterval(countdownInterval);
        countdownInterval = null;
        return;
    }
    els.forEach(el => { el.innerHTML = kickoffCountdownHtml(el.dataset.kickoff); });
}

function startKickoffCountdown() {
    if (!countdownInterval) countdownInterval = setInterval(updateKickoffCountdown, 1000);
}


/**
 * Load CSV data from text content
 */
function loadCSVData(csvText) {
    dashboardData = parseNFLPicksCSV(csvText);

    // Update week info (if element exists)
    const currentWeekEl = document.getElementById('current-week');
    if (currentWeekEl) {
        currentWeekEl.textContent = `Week ${dashboardData.currentWeek}`;
    }

    // Update picks week number
    const picksWeekNum = document.getElementById('picks-week-num');
    if (picksWeekNum) {
        picksWeekNum.textContent = getWeekTitle(currentWeek, 'Picks');
    }

    // Note: hideLoadingState() is now called after schedule/odds load in loadFromGoogleSheets()
    setActiveCategory(currentCategory);
}

// Google Sheets base URL and sheet IDs
// The main sheet (gid=0) has overall stats, each week has its own tab
// LEGACY_SHEETS_SEASON tags which season this workbook tracks. When it isn't the
// current season, the workbook is not loaded (part of the automatic July 1st
// offseason reset). When the new season's workbook is ready, update the URL,
// the WEEK_SHEET_GIDS, and this tag together.
const LEGACY_SHEETS_SEASON = 2025;
const GOOGLE_SHEETS_BASE_URL = 'https://docs.google.com/spreadsheets/d/1JuftzmWWIlquN1oKrFqPNaGjMu9ysdnCHqCDj9lYzfE/export?format=csv';
const GOOGLE_SHEETS_CSV_URL = GOOGLE_SHEETS_BASE_URL + '&gid=0';

// Sheet GIDs for each week tab
const WEEK_SHEET_GIDS = {
    1: '1734615654',
    2: '1689030244',
    3: '1682701664',
    4: '64532151',
    5: '1746053715',
    6: '198483855',
    7: '1162901378',
    8: '2082913151',
    9: '1101281524',
    10: '238951705',
    11: '323147745',
    12: '1165295828',
    13: '1809558420',
    14: '1764593710',
    15: '1886857596',
    16: '1562551321',
    17: '1473362295',
    18: '2065335001'
};

// Cache for loaded week data
const weeklyPicksCache = {};

/**
 * Load data from published Google Sheet via worker proxy
 */
async function loadFromGoogleSheets() {
    console.log('Fetching from Google Sheets...');
    const loadStart = performance.now();
    updateLoadingProgress(15, 'Connecting to data source...');

    try {
        let stepStart;
        if (LEGACY_SHEETS_SEASON === CURRENT_SEASON) {
            updateLoadingProgress(25, 'Fetching dashboard data...');

            // Use worker proxy to avoid CORS issues
            const proxyUrl = `${WORKER_PROXY_URL}/sheets?url=${encodeURIComponent(GOOGLE_SHEETS_CSV_URL)}`;

            // Add 15 second timeout
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 15000);

            stepStart = performance.now();
            const response = await fetch(proxyUrl, { method: 'GET', signal: controller.signal });
            clearTimeout(timeoutId);
            console.log(`[Timing] Main CSV fetch: ${(performance.now() - stepStart).toFixed(0)}ms`);

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            updateLoadingProgress(50, 'Processing data...');
            const csvText = await response.text();

            // Validate we got actual CSV data (not an error page)
            if (csvText.includes('<!DOCTYPE') || csvText.length < 100) {
                throw new Error('Invalid response');
            }

            updateLoadingProgress(70, 'Preparing charts...');
            stepStart = performance.now();
            loadCSVData(csvText);
            console.log(`[Timing] CSV parsing: ${(performance.now() - stepStart).toFixed(0)}ms`);
        } else {
            // The stats workbook belongs to a previous season - start the new season
            // with empty dashboard data instead of last season's numbers.
            console.log(`[Season] Skipping legacy stats workbook (tagged ${LEGACY_SHEETS_SEASON}, current season is ${CURRENT_SEASON})`);
            updateLoadingProgress(70, 'Preparing charts...');
        }

        // Load only ESPN schedule on critical path (picks already loaded from localStorage)
        // Skip spreads load for faster startup - will load in background
        updateLoadingProgress(85, 'Loading schedule...');
        stepStart = performance.now();
        await loadWeekSchedule(currentWeek, true, true); // skipSpreadsLoad=true
        console.log(`[Timing] ESPN schedule: ${(performance.now() - stepStart).toFixed(0)}ms`);

        // Check if all games in current week are complete and advance if needed
        const advanced = await checkAndAdvanceWeekIfNeeded();
        if (advanced) {
            console.log(`[Init] Advanced to ${getWeekDisplayName(currentWeek)}`);
        }

        // Mark initial load as complete before rendering
        initialLoadComplete = true;
        console.log(`[Timing] === TOTAL LOAD TIME: ${(performance.now() - loadStart).toFixed(0)}ms ===`);

        // Sunday afternoon opens on the Live tab.
        applyDefaultTab();

        // Re-render after schedule and odds are loaded
        renderActiveTab();

        // Now hide loading state after all data is loaded
        hideLoadingState();

        // Live Game Details with made-up numbers, on the local server only.
        if (IS_LOCALHOST && new URLSearchParams(location.search).get('demo') === 'live') {
            const demo = document.createElement('script');
            demo.src = 'demo-live.js';
            document.body.appendChild(demo);
        }

        // Background load remaining data (non-blocking)
        setTimeout(async () => {
            const bgStart = performance.now();

            // Load all background data in parallel
            console.log('[Background] Syncing all background data...');
            // Season standings are computed from picks + results once the
            // legacy stats workbook is out of date, which needs every played
            // week's schedule, not just the one on screen.
            const schedulesReady = LEGACY_SHEETS_SEASON !== CURRENT_SEASON
                ? preloadSeasonSchedules()
                : Promise.resolve();
            const resultsReady = loadAllResultsFromBackup();
            // Betting splits for the pick cards: not awaited, nothing waits on them.
            startBettingSplits();

            // A result is filed against a game, so the standings need both: the
            // sheet's rows AND the schedules to hang them on.
            const standingsReady = Promise.all([schedulesReady, resultsReady])
                .then(() => {
                    applyPendingSheetResults();
                    renderActiveTab();
                });

            // Writing down what ESPN knows and the sheet does not. Deliberately
            // NOT awaited with the rest, and deliberately chained AFTER the
            // results load rather than beside it:
            //
            //   - beside it, the schedule preload won the race on every load,
            //     so backfill read an empty NFL_RESULTS_BY_WEEK, concluded the
            //     sheet held nothing, and rewrote a week of results that were
            //     already there. saveResults() writes a row at a time, so that
            //     was ~30s in one request, on every single page load.
            //   - awaited, that request also held up the final render, which is
            //     what made a cold load take half a minute to settle.
            //
            // It is a write-out: nothing on screen is waiting for it.
            standingsReady
                .then(() => backfillResults())
                .catch(err => console.error('[Results] Backfill failed:', err));

            // .catch, not a bare await: one failed background load used to
            // reject the whole block and skip everything below it, leaving
            // spreadsLoading true for the rest of the session - and the
            // standings marked provisional for ever. The numbers are as good
            // as they are going to get either way, so finish the pass.
            await Promise.all([
                loadAllPicksFromBackup(),
                loadAllWeeklyDataForBlazin(),
                // Year Chg is a delta against last season, and getSeasonData()
                // is synchronous - so the archive has to be in before the
                // standings render or the column silently stays blank.
                loadPriorSeasonForComparison(),
                standingsReady,
                prefetchAndSaveSpreads()
            ]).catch(err => {
                console.error('[Background] A background load failed:', err);
            });

            console.log(`[Background] All data synced: ${(performance.now() - bgStart).toFixed(0)}ms`);

            // preloadSeasonSchedules() and prefetchAndSaveSpreads() run
            // concurrently above, and the first REPLACES the game objects the
            // second writes lines onto. Landing in that order left past weeks
            // holding no line, which is why a record could differ between two
            // loads of the same page. Re-apply once here, when both are done,
            // so the last render is the same whichever order they finished in.
            applySavedSpreads();

            // Mark spreads as loaded and re-render once. Line picks cannot be
            // scored without spreads, so the standings and the as-is table
            // have to be recomputed now that they are in.
            spreadsLoading = false;
            // Everything the standings are computed from is in, so the numbers
            // stop moving here - drop the marking before the last render.
            standingsProvisional = false;
            updateProvisionalIndicator();
            renderActiveTab();
        }, 100);

    } catch (err) {
        console.error('Failed to load data from Google Sheets:', err.message);
        showErrorState('Unable to load picks data. Please check your internet connection and try again.');
    }
}

/**
 * Set active category and re-render
 */
async function setActiveCategory(category) {
    currentCategory = category;

    // Reset scroll position to top when switching tabs to prevent rendering artifacts
    window.scrollTo(0, 0);

    // Update tabs
    tabs.forEach(tab => {
        tab.classList.toggle('active', tab.dataset.category === category);
        // On a phone History is inside Standings, so that is the button lit.
        tab.classList.toggle('active-within', tab.dataset.category === 'standings' && category === 'history');
    });

    // Get all content sections
    const makePicksSection = document.getElementById('make-picks-section');
    const performanceInsightsSection = document.getElementById('performance-insights-section');
    const recordsAnalysisSection = document.getElementById('records-analysis-section');
    const historySection = document.getElementById('history-section');
    const liveSection = document.getElementById('live-section');
    const guessSection = document.getElementById('guess-section');
    const bracketSection = document.getElementById('bracket-section');
    const playoffStandingsSection = document.getElementById('playoff-standings-section');
    const playoffComparisonSection = document.getElementById('playoff-comparison-section');
    const tabLoading = document.getElementById('tab-loading');

    // FIRST: Hide ALL sections to ensure clean slate
    standingsSubtabs?.classList.add('hidden');
    liveSubtabs?.classList.add('hidden');
    leaderboard?.classList.add('hidden');
    makePicksSection?.classList.add('hidden');
    performanceInsightsSection?.classList.add('hidden');
    recordsAnalysisSection?.classList.add('hidden');
    historySection?.classList.add('hidden');
    liveSection?.classList.add('hidden');
    guessSection?.classList.add('hidden');
    bracketSection?.classList.add('hidden');
    playoffStandingsSection?.classList.add('hidden');
    playoffComparisonSection?.classList.add('hidden');
    tabLoading?.classList.add('hidden');

    // Destroy chart instances to prevent memory leaks (for any tab switch)
    if (typeof destroyAllCharts === 'function') {
        destroyAllCharts();
    }

    // Live scores drive the pick cards, the Live tab and, for a viewer with a
    // stream delay, which results the bracket may show, so the refresh stops
    // only when none of them is on screen.
    if (category !== 'make-picks' && category !== 'live' && category !== 'bracket') {
        stopLiveScoresRefresh();
    }

    // THEN: Show only sections needed for the selected category
    if (category === 'make-picks') {
        makePicksSection?.classList.remove('hidden');
        startLiveScoresRefresh();
        renderSuperBowlSummary();
    } else if (category === 'live') {
        liveSubtabs?.classList.remove('hidden');
        liveSection?.classList.remove('hidden');
        renderLiveTab();
        startLiveScoresRefresh();
    } else if (category === 'guess') {
        guessSection?.classList.remove('hidden');
        renderGuessTab();
    } else if (category === 'bracket') {
        bracketSection?.classList.remove('hidden');
        renderBracket();
        loadBracket();
        startLiveScoresRefresh();
    } else if (category === 'standings') {
        standingsSubtabs?.classList.remove('hidden');
        // Use the default subcategory (playoffs after Wild Card week is complete)
        setActiveSubcategory(currentSubcategory);
    } else if (category === 'history') {
        historySection?.classList.remove('hidden');
        // Lifetime by default; after that, whichever season was last chosen,
        // so a trip to another tab does not throw the reader back to the start.
        if (AVAILABLE_SEASONS.length > 0) {
            const historySeasonDropdown = document.getElementById('history-season-dropdown');
            const value = historySeasonDropdown?.value || 'lifetime';
            if (value === 'lifetime') {
                if (historySeasonDropdown) historySeasonDropdown.value = 'lifetime';
                loadLifetimeHistory();
            } else {
                loadHistorySeason(Number(value));
            }
        }
    }

    // renderDashboard() only runs for Standings, so leaving the tab needs its
    // own call to take the marking off the body.
    updateProvisionalIndicator();
}

/**
 * Setup consolidated section tabs
 */
function setupConsolidatedTabs() {
    document.querySelectorAll('.consolidated-tabs').forEach(tabContainer => {
        tabContainer.querySelectorAll('.consolidated-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                const panelId = tab.dataset.panel;
                const section = tab.closest('.consolidated-section');

                // Update active tab
                tabContainer.querySelectorAll('.consolidated-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');

                // Update active panel
                section.querySelectorAll('.consolidated-panel').forEach(panel => {
                    panel.classList.toggle('active', panel.id === panelId);
                });

                // And the dropdowns that belong to it, on the card's title line
                section.querySelectorAll('[data-for-panel]').forEach(control => {
                    control.classList.toggle('hidden', control.dataset.forPanel !== panelId);
                });
            });
        });
    });
}

/**
 * Calculate combined playoff stats (Line + SU + O/U) for weeks 19-22
 */
/**
 * Final results for a week that ESPN knows about but the backup sheet does not.
 *
 * Keyed by matchup, which is how the Results sheet stores them.
 */
function unstoredResultsForWeek(week) {
    const games = getGamesForWeekAndSeason(week, currentSeason);
    if (!games || games.length === 0) return {};

    const stored = getResultsForWeekAndSeason(week, currentSeason) || {};
    const pending = {};

    for (const game of games) {
        if (stored[game.id] || stored[String(game.id)]) continue; // already durable
        // Pass no stored results: we are looking for what ESPN has and the
        // sheet is still missing.
        const result = getGameResult(game, null);
        if (!result) continue;
        pending[pickKey(game)] = {
            awayScore: result.awayScore,
            homeScore: result.homeScore
        };
    }

    return pending;
}

/**
 * Write one week's results to the backup sheet, and mirror them into
 * NFL_RESULTS_BY_WEEK so the rest of the session treats them as stored.
 *
 * @returns {number} how many results were persisted
 */
async function postResultsToSheet(week, results, source) {
    if (LOCAL_READ_ONLY) return 0;
    const count = Object.keys(results).length;
    if (count === 0) return 0;

    const payload = { week: toSheetWeek(week), results: results, source: source };

    try {
        const response = await fetch(`${WORKER_PROXY_URL}/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const result = await response.json();

        if (!result.success) {
            console.error(`[Results] Week ${week} save failed:`, result.error);
            return 0;
        }

        // Mirror locally so this session stops treating them as missing. On a
        // failure we deliberately do NOT mirror, so the next pass retries.
        if (!NFL_RESULTS_BY_WEEK[week]) NFL_RESULTS_BY_WEEK[week] = {};
        const games = getGamesForWeekAndSeason(week, currentSeason) || [];
        for (const [gameKey, data] of Object.entries(results)) {
            const game = games.find(g => pickKey(g) === gameKey);
            if (!game) continue;
            NFL_RESULTS_BY_WEEK[week][game.id] = {
                winner: winnerFromScore(data.awayScore, data.homeScore),
                awayScore: data.awayScore,
                homeScore: data.homeScore
            };
        }

        console.log(`[Results] Week ${week}: persisted ${count} result(s)`);
        return count;
    } catch (error) {
        console.error(`[Results] Week ${week} save failed:`, error);
        return 0;
    }
}

/**
 * Persist every final result the sheet is missing, across the whole season.
 *
 * The sheet is the record we keep; ESPN is just where scores arrive. Syncing
 * only the current week (the old behaviour) meant a week nobody had open while
 * its games finished was never written down at all, and the data was then gone
 * for good the moment ESPN stopped serving it.
 *
 * saveResults() upserts on week + matchup, so re-running this is harmless and
 * the Results sheet stays at one row per game.
 */
async function backfillResults(source = 'ESPN') {
    if (!APPS_SCRIPT_URL) return 0;

    // Every week, not a range derived from CURRENT_NFL_WEEK: if that is ever
    // wrong or lagging, a finished week would be skipped and its scores lost
    // when ESPN stops serving them. A week with no loaded schedule, or no
    // finished games, yields nothing and costs nothing.
    let persisted = 0;
    for (let week = 1; week <= LAST_PLAYOFF_WEEK; week++) {
        persisted += await postResultsToSheet(week, unstoredResultsForWeek(week), source);
    }

    if (persisted > 0) {
        console.log(`[Results] Backfilled ${persisted} result(s) to the backup sheet`);
    }
    return persisted;
}

/**
 * Who won on the scoreboard: 'home', 'away', or 'tie' when level.
 *
 * The one place a winner is read off a score. The copies this replaced each
 * gave a level game to one side - home in one, away in the rest - so a tie was
 * a straight-up win for whoever took that side and a loss for everyone else.
 */
function winnerFromScore(awayScore, homeScore) {
    const away = Number(awayScore), home = Number(homeScore);
    if (home > away) return 'home';
    if (away > home) return 'away';
    return 'tie';
}

/**
 * Grade a straight-up pick: 'wins', 'losses' or 'pushes', or null when there is
 * nothing to grade yet.
 *
 * A tie is a push for both sides, which is how the Apps Script grades it. It is
 * read off the score rather than the stored winner, because the archives hold a
 * level game three ways: 'away' (2018-19), null (2020-22) and 'tie' (2025).
 *
 * A game level while it is still being played is null, not a push: it has no
 * leader yet. Until September 2026 a 0-0 kickoff scored every straight-up pick
 * on it as a loss on the Live tab.
 */
function straightUpOutcome(side, result) {
    if (!side || !result) return null;
    const scored = [result.awayScore, result.homeScore]
        .every(s => s !== null && s !== undefined && s !== '' && !isNaN(Number(s)));
    const winner = scored ? winnerFromScore(result.awayScore, result.homeScore) : result.winner;
    if (winner === 'tie') return result.provisional ? null : 'pushes';
    if (winner !== 'home' && winner !== 'away') return null;
    return side === winner ? 'wins' : 'losses';
}

/** A straight-up outcome as a game card's button class. */
function straightUpResultClass(side, result) {
    return { wins: 'correct', losses: 'incorrect', pushes: 'push' }[straightUpOutcome(side, result)] || '';
}

/**
 * The result for a game, from the best source available.
 *
 * The Results sheet is the source of truth. ESPN is an upstream we do not
 * control - it can go down, rate-limit us, or drop past seasons - so a score
 * seen there is only real once it has been written to the sheet. backfillResults()
 * does that writing; this function reads:
 *   1. a stored result (the Results sheet, loaded into NFL_RESULTS_BY_WEEK)
 *   2. the live-scores cache - current week, a game that just went final
 *   3. the ESPN fields loadWeekSchedule merges onto the game itself
 *
 * (2) and (3) exist only to cover the gap between a game going final and the
 * backfill persisting it. They are never the long-term record: anything they
 * surface is written to the sheet on the same pass.
 *
 * @returns {{winner: string, awayScore: number, homeScore: number}|null}
 */
function getGameResult(game, weekResults) {
    // Not before a stream delay has shown the game end.
    if (streamHidesResult(game)) return null;
    const stored = weekResults && (weekResults[game.id] || weekResults[String(game.id)]);
    if (stored) return stored;

    const live = getLiveGameStatus(game);
    if (live && (live.status === 'STATUS_FINAL' || live.completed)) {
        return {
            winner: winnerFromScore(live.awayScore, live.homeScore),
            awayScore: live.awayScore,
            homeScore: live.homeScore
        };
    }

    const finished = game.completed || game.status === 'STATUS_FINAL' || game.status === 'final';
    if (finished && (game.awayScore > 0 || game.homeScore > 0)) {
        return {
            winner: winnerFromScore(game.awayScore, game.homeScore),
            awayScore: game.awayScore,
            homeScore: game.homeScore
        };
    }

    return null;
}

/**
 * Whether a game carries a spread we can actually score a line pick against.
 *
 * Spreads load asynchronously (prefetchAndSaveSpreads, and the Spreads sheet),
 * so a current-season game can be rendered before its spread exists. Scoring
 * anyway makes the ATS comparison return 'push' for every game, which reads as
 * "the maths is broken" rather than "the data has not arrived".
 */
function hasUsableSpread(game) {
    return hasUsableLine(game?.spread);
}

/**
 * Whether a spread value can actually be scored against.
 *
 * Empty string must not slip through: Number('') is 0, which would be scored
 * as a pick em. A real 0 spread IS valid, so this cannot just test truthiness
 * either.
 */
function hasUsableLine(raw) {
    if (raw === null || raw === undefined || raw === '') return false;
    return Number.isFinite(Number(raw));
}

// --- Frozen lines ----------------------------------------------------------
// A pick rides the line by default: it stores a side ('home'/'away'), never a
// number, so it is graded against whatever the spread is when it is scored. A
// player may instead FREEZE a game, which snapshots the current line onto the
// pick and makes that game final - see freezeGame().
//
// "Frozen" is not "locked": locked means the game has kicked off and nobody can
// edit it (isGameLocked). Frozen is a choice made before kickoff.

/**
 * The line a pick is graded against: its own frozen number if it has one,
 * otherwise the game's current line.
 */
function lineForPick(game, pick) {
    if (pick && pick.frozenAt) {
        return {
            spread: pick.frozenSpread,
            favorite: pick.frozenFavorite,
            overUnder: pick.frozenOverUnder,
            frozen: true
        };
    }
    return {
        spread: game?.spread,
        favorite: game?.favorite,
        overUnder: game?.overUnder,
        frozen: false
    };
}

/**
 * Which side covered for one picker, honouring a frozen line. Returns null when
 * the line cannot be scored yet, so callers skip rather than record a false push.
 */
function atsWinnerForPick(game, pick, result) {
    const line = lineForPick(game, pick);
    if (!hasUsableLine(line.spread)) return null;
    return calculateATSWinnerFrom(Number(line.spread), line.favorite, result);
}

/** True when a pick has been frozen at its own line. */
function isPickFrozen(pick) {
    return Boolean(pick && pick.frozenAt);
}

// --- Unlocking (admin only) ------------------------------------------------
// A lock is final for players, but a pick locked under the wrong picker - the
// phone had someone else selected - has to be undoable, so the app's Admin
// Settings (appLockedPicks / appUnlockPicks) can put a locked pick back to
// riding the line.
//
// The sheet is the hard part. foldPickRow gives a frozen row precedence over
// any later row without a freeze, so a plain unlocked row would lose to the
// lock it is meant to undo and the lock would come back on the next load. An
// unlocked pick therefore writes UNLOCK_MARKER + time into the Frozen At
// column: a non-blank cell, so the row is in the same class as the lock and
// beats it on timestamp. The marker rides on every later row for that game
// (pick.unlockedAt) so later edits beat the marker row in turn.
//
// The current Apps Script reads the marker as an unlock and treats the rows
// after it as ordinary ones; an older deployment hands it back as a freeze,
// and fromSheetPick() turns it back into an unlock on the way in.
const UNLOCK_MARKER = 'unlocked ';

function isUnlockMarker(value) {
    return typeof value === 'string' && value.startsWith(UNLOCK_MARKER);
}

/** A pick as read from the sheet, with an unlock marker turned back into an unlock. */
function fromSheetPick(pick) {
    if (!pick || !isUnlockMarker(pick.frozenAt)) return pick;
    const { frozenAt, frozenSpread, frozenFavorite, frozenOverUnder, ...rest } = pick;
    return { ...rest, unlockedAt: frozenAt.slice(UNLOCK_MARKER.length) };
}

/** What a pick writes into the sheet's Frozen At column. */
function frozenCellForPick(pick) {
    if (pick.frozenAt) return pick.frozenAt;
    if (pick.unlockedAt) return UNLOCK_MARKER + pick.unlockedAt;
    return '';
}

/**
 * Put a locked pick back to riding the line. The picks themselves are kept;
 * only the frozen line goes, so it is graded at the current line again.
 */
function applyUnfreeze(game, week, picker) {
    const pick = { ...getPicksForGame(getPickerPicksForWeek(week, picker), game) };
    delete pick.frozenAt;
    delete pick.frozenSpread;
    delete pick.frozenFavorite;
    delete pick.frozenOverUnder;
    pick.unlockedAt = new Date().toISOString();

    if (!allPicks[week]) allPicks[week] = {};
    if (!allPicks[week][picker]) allPicks[week][picker] = {};
    allPicks[week][picker][pickKey(game)] = pick;

    return pick;
}

const MAX_BLAZIN_PICKS = 5;

/**
 * Whether a card carries every pick it needs before it can be frozen.
 *
 * Same definition as checkAllPicksComplete - line + winner - plus the O/U pick,
 * which only exists in the playoffs (the card renders the O/U picker when
 * isPlayoff, and the Blazin' star otherwise).
 *
 * The Blazin' star is deliberately NOT required: it is capped at five a week, so
 * most cards will never carry one. The star is protected by
 * blazinReachableAfterFreezing() instead.
 */
function isCardComplete(game, pick, week = currentWeek) {
    if (!pick || !pick.line || !pick.winner) return false;
    if (isPlayoffWeek(week) && hasUsableLine(game?.overUnder) && !pick.overUnder) return false;
    return true;
}

/**
 * How many Blazin' picks a picker could still end the week with, if the games
 * in `alsoFreezing` were frozen right now.
 *
 * Freezing a card freezes its star along with everything else, so freezing an
 * unstarred game permanently removes it as a candidate. Without this check a
 * picker could freeze their way down to two of five and only find out later.
 * Games are counted as candidates whether or not they currently hold a line
 * pick, since one can still be added before kickoff.
 */
function blazinReachableAfterFreezing(alsoFreezing = [], week = currentWeek, picker = currentPicker) {
    if (isPlayoffWeek(week)) return MAX_BLAZIN_PICKS; // no Blazin' 5 in the playoffs

    const picks = getPickerPicksForWeek(week, picker);
    const freezing = new Set(alsoFreezing);
    const used = countBlazinPicks(week, picker);

    const openCandidates = getGamesForWeekAndSeason(week, currentSeason).filter(game => {
        const pick = getPicksForGame(picks, game);
        if (pick.blazin) return false;            // already counted in `used`
        if (isPickFrozen(pick)) return false;     // frozen, so can never be starred
        if (freezing.has(pickKey(game))) return false; // about to be frozen
        if (isGameLocked(game, week)) return false;
        return true;
    }).length;

    return used + openCandidates;
}

/**
 * Whether one game can be frozen right now, and why not if it cannot.
 *
 * @returns {{canFreeze: boolean, reason: string}}
 */
function freezeEligibility(game, week = currentWeek, picker = currentPicker) {
    const pick = getPicksForGame(getPickerPicksForWeek(week, picker), game);

    if (isPickFrozen(pick)) {
        return { canFreeze: false, reason: 'Pick is already locked' };
    }
    if (isGameLocked(game, week)) {
        return { canFreeze: false, reason: 'Game has already started' };
    }
    if (!isCardComplete(game, pick, week)) {
        return { canFreeze: false, reason: 'Make all picks for this game first' };
    }
    // Freezing at a missing spread would store undefined and score as a push
    // for ever - the failure mode fixed in 5a31244.
    if (!hasUsableSpread(game)) {
        return { canFreeze: false, reason: 'No line available to lock yet' };
    }
    if (blazinReachableAfterFreezing([pickKey(game)], week, picker) < MAX_BLAZIN_PICKS) {
        return {
            canFreeze: false,
            reason: `Locking this would leave you unable to make ${MAX_BLAZIN_PICKS} Blazin' picks`
        };
    }
    return { canFreeze: true, reason: '' };
}

/** Every game this picker could freeze right now. */
function freezableGames(week = currentWeek, picker = currentPicker) {
    return getGamesForWeekAndSeason(week, currentSeason)
        .filter(game => freezeEligibility(game, week, picker).canFreeze);
}

/**
 * One side's number as it appears on a game card: "+3.5", "-7", "PK", or ''
 * when there is no line to show.
 *
 * A pick'em is 0, which is a real line and prints as PK. A game whose line has
 * not loaded carries null and prints as nothing - the two used to be the same
 * value and a pick'em therefore rendered blank.
 */
function signedSpreadDisplay(game, side) {
    if (!hasUsableSpread(game)) return '';
    const spread = Number(game.spread);
    if (spread === 0) return 'PK';
    return game.favorite === side ? `-${spread}` : `+${spread}`;
}

/** A line as a player reads it: "Seahawks -3", "Pick'em". Names the favourite. */
function describeLine(game) {
    const spread = Number(game?.spread);
    if (!hasUsableSpread(game)) return 'no line';
    if (spread === 0) return "Pick'em";
    const favourite = game.favorite === 'home' ? game.home : game.away;
    return `${favourite} -${spread}`;
}

/**
 * The same line read from one side of it: "Buccaneers +3.5" rather than
 * "Bengals -3.5".
 *
 * Anywhere we are describing somebody's PICK - locking it, the tooltip on a
 * locked badge - it has to be their own team
 * and their own number. describeLine() names the favourite, which is the same
 * line seen from the other side of the table and reads as the wrong pick.
 * Falls back to the favourite when there is no side to read it from.
 */
function describeLineForSide(game, side, pick = null) {
    if (!side) return describeLine(game);
    // A pick frozen at its own number is described at that number, not the
    // board's - the same rule lineForPick() scores by.
    if (pick) game = { ...game, ...lineForPick(game, pick) };
    if (!hasUsableSpread(game)) return 'no line';
    const spread = Number(game.spread);
    const team = side === 'home' ? game.home : game.away;
    if (spread === 0) return `${team} Pick'em`;
    return `${team} ${game.favorite === side ? '-' : '+'}${spread}`;
}

/**
 * Write the current line onto a pick, making it frozen.
 *
 * Reads through the merged view (sheet cache + local) so a pick that only
 * exists in the backup is materialised into allPicks rather than lost, then
 * writes the whole object back to allPicks, which is what gets synced.
 */
function applyFreeze(game, week = currentWeek, picker = currentPicker) {
    const frozen = { ...getPicksForGame(getPickerPicksForWeek(week, picker), game) };

    frozen.frozenSpread = Number(game.spread);
    frozen.frozenFavorite = game.favorite;
    if (hasUsableLine(game.overUnder)) {
        frozen.frozenOverUnder = Number(game.overUnder);
        // totalLine is the field that actually reaches the backup sheet, so
        // write the frozen total there too or it is lost on the next reload.
        frozen.totalLine = Number(game.overUnder);
    }
    frozen.frozenAt = new Date().toISOString();

    if (!allPicks[week]) allPicks[week] = {};
    if (!allPicks[week][picker]) allPicks[week][picker] = {};
    allPicks[week][picker][pickKey(game)] = frozen;

    return frozen;
}

/**
 * The running Blazin' 5 count above the games list.
 *
 * The stars sit one per game card, so by the time a picker is near the bottom
 * of the week they have no way of knowing how many they have already spent
 * without scrolling back up - the cap only announces itself once the sixth
 * star is already disabled. This shows the tally the whole way down.
 *
 * Reads the count fresh each call rather than tracking it, so it cannot drift
 * from the picks: see getPickerPicksForWeek.
 *
 * The bar is a reminder, so once all five are placed it has nothing left to
 * say and stops being sticky (.released) - but not instantly. The picker has
 * just placed the fifth star, usually well down the page, and the bar is the
 * confirmation that they are done; yanking it out of view at that moment
 * reads as a glitch. So the fifth star holds it for BLAZIN_COMPLETE_HOLD_MS
 * (noteBlazinCompleted), after which a timer lets it go. A week that is
 * already complete when it comes on screen - a page load, switching to a
 * picker who finished earlier - is released straight away: nobody just did
 * anything that needs confirming.
 */
const BLAZIN_COMPLETE_HOLD_MS = 60 * 1000;
let blazinCompletedAt = null;   // when the fifth star was placed on this device
let blazinCompletedFor = null;  // `${week}|${picker}` it was placed for
let blazinReleaseTimer = null;

/** Call when a star click has just made the current picker's week complete. */
function noteBlazinCompleted(now = Date.now()) {
    blazinCompletedAt = now;
    blazinCompletedFor = `${currentWeek}|${currentPicker}`;
}

function blazinHoldRemaining(now = Date.now()) {
    if (blazinCompletedAt === null) return 0;
    if (blazinCompletedFor !== `${currentWeek}|${currentPicker}`) return 0;
    return Math.max(0, BLAZIN_COMPLETE_HOLD_MS - (now - blazinCompletedAt));
}

function updateBlazinProgress(now = Date.now()) {
    const bar = document.getElementById('blazin-progress');
    if (!bar) return;

    clearTimeout(blazinReleaseTimer);
    blazinReleaseTimer = null;

    // Nothing to count without a picker, and there is no Blazin' 5 in the playoffs.
    if (!currentPicker || isPlayoffWeek(currentWeek)) {
        bar.classList.add('hidden');
        return;
    }

    const used = countBlazinPicks(currentWeek, currentPicker);
    const left = blazinRemaining(currentWeek, currentPicker);
    const complete = left === 0;

    bar.classList.remove('hidden');
    bar.classList.toggle('complete', complete);

    if (!complete) {
        // A star came back out: the reminder is live again, and whatever
        // completion was noted no longer describes this week.
        if (blazinCompletedFor === `${currentWeek}|${currentPicker}`) {
            blazinCompletedAt = null;
            blazinCompletedFor = null;
        }
        bar.classList.remove('released');
    } else {
        const hold = blazinHoldRemaining(now);
        bar.classList.toggle('released', hold === 0);
        if (hold > 0) {
            blazinReleaseTimer = setTimeout(() => updateBlazinProgress(), hold);
        }
    }

    const pips = document.getElementById('blazin-progress-pips');
    if (pips) {
        pips.innerHTML = Array.from({ length: MAX_BLAZIN_PICKS }, (_, i) =>
            `<span class="blazin-pip${i < used ? ' filled' : ''}">${i < used ? '★' : '☆'}</span>`
        ).join('');
    }

    const count = document.getElementById('blazin-progress-count');
    if (count) {
        count.textContent = left === 0
            ? `All ${MAX_BLAZIN_PICKS} picked`
            : `${used} of ${MAX_BLAZIN_PICKS} picked · ${left} to go`;
    }
}

/** Blazin' picks still to be allocated this week. */
function blazinRemaining(week = currentWeek, picker = currentPicker) {
    if (isPlayoffWeek(week)) return 0;
    return Math.max(0, MAX_BLAZIN_PICKS - countBlazinPicks(week, picker));
}

/**
 * Freeze one game at its current line, after confirming. Irreversible.
 */
function freezeGameByKey(key) {
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return false;
    }
    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return false;
    }

    const game = getGamesForWeek(currentWeek).find(g => pickKey(g) === key);
    if (!game) return false;

    const { canFreeze, reason } = freezeEligibility(game);
    if (!canFreeze) {
        showToast(reason, 'warning');
        return false;
    }

    const pick = getPicksForGame(getPickerPicksForWeek(currentWeek, currentPicker), game);
    const line = describeLineForSide(game, pick.line);
    const remaining = blazinRemaining();
    const starWarning = remaining > 0
        ? ` You still have ${remaining} Blazin' 5 pick${remaining === 1 ? '' : 's'} to make,`
          + ' and locking this game locks its star too.'
        : '';

    // The picker is named because the likeliest mistake is locking the wrong
    // person's card - a shared device with someone else still selected.
    return requestConfirmation(
        `Lock ${currentPicker}'s pick: ${game.away} @ ${game.home} at ${line}?`,
        'These picks become final: you will not be able to change them, and you ' +
        'will be graded at this line however it moves.' + starWarning,
        { confirmLabel: 'Lock Pick', dontShowKey: 'lockPick' },
        () => {
            applyFreeze(game);
            savePicksToStorage(true, false, currentWeek, currentPicker, [key]);
            renderGames();
            renderSuperBowlSummary();
            showToast(`Locked at ${line}`);
        });
}

/**
 * Freeze every complete game for the week, leaving incomplete ones riding.
 *
 * Blocked until all five Blazin' picks are allocated: this is the action most
 * likely to strand a picker at two of five, since it freezes everything at once.
 */
function freezeAllCompleteGames() {
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return false;
    }
    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return false;
    }

    const week = currentWeek;
    const remaining = blazinRemaining(week, currentPicker);
    if (remaining > 0) {
        const used = countBlazinPicks(week, currentPicker);
        showToast(
            `Make all ${MAX_BLAZIN_PICKS} Blazin' picks first - you have ${used}. ` +
            'Locking the week would lock the stars too.', 'warning');
        return false;
    }

    const picks = getPickerPicksForWeek(week, currentPicker);
    const open = getGamesForWeekAndSeason(week, currentSeason).filter(game =>
        !isGameLocked(game, week) && !isPickFrozen(getPicksForGame(picks, game)));
    const ready = open.filter(game => freezeEligibility(game, week, currentPicker).canFreeze);
    const notReady = open.length - ready.length;

    if (ready.length === 0) {
        showToast(notReady > 0
            ? `No complete games to lock - ${notReady} still need picks`
            : 'Nothing left to lock', 'warning');
        return false;
    }

    const who = currentPicker;
    const summary = notReady > 0
        ? `Lock ${ready.length} of ${who}'s completed pick${ready.length === 1 ? '' : 's'}? ` +
          `${notReady} game${notReady === 1 ? ' is' : 's are'} incomplete and will keep riding the line.`
        : `Lock all ${ready.length} of ${who}'s pick${ready.length === 1 ? '' : 's'} at their current lines?`;

    // Deliberately NOT suppressible: this finalises the whole week at once, so
    // it should always ask.
    return requestConfirmation(
        summary,
        'Locked picks become final and cannot be changed.',
        { confirmLabel: `Lock ${ready.length} Pick${ready.length === 1 ? '' : 's'}` },
        () => {
            ready.forEach(game => applyFreeze(game, week, currentPicker));
            savePicksToStorage(true, false, week, currentPicker, ready.map(pickKey));
            renderGames();
            renderSuperBowlSummary();
            showToast(notReady > 0
                ? `Locked ${ready.length} picks. ${notReady} incomplete and still riding the line.`
                : `Locked all ${ready.length} picks.`);
        });
}

/** Every locked pick in the week, grouped by picker. Cowherd's are not locks. */
function lockedPicksForWeek(week = currentWeek) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    return PICKERS.map(picker => {
        const picks = getPickerPicksForWeek(week, picker);
        const locked = games
            .map(game => ({ game, pick: getPicksForGame(picks, game) }))
            .filter(entry => isPickFrozen(entry.pick));
        return { picker, locked };
    }).filter(group => group.locked.length > 0);
}

/**
 * Unlock some of a picker's locked games in a week. The picks are kept and go
 * back to riding the line. No confirmation here: the app's Admin Settings, the
 * only place this is offered, asks natively before it calls.
 *
 * Returns how many games were unlocked.
 */
function unlockPicks(picker, keys, week = currentWeek) {
    if (isHistoricalSeason()) return 0;
    const group = lockedPicksForWeek(week).find(g => g.picker === picker);
    const games = (group ? group.locked : [])
        .map(entry => entry.game)
        .filter(game => keys.includes(pickKey(game)));
    if (games.length === 0) return 0;

    games.forEach(game => applyUnfreeze(game, week, picker));
    savePicksToStorage(false, false, week, picker, games.map(pickKey));
    renderGames();
    renderSuperBowlSummary();
    return games.length;
}

/**
 * The week's locked picks for the app's Admin Settings (app 1.13+), as plain
 * data: the app draws the list and asks for confirmation itself.
 */
function appLockedPicks() {
    return {
        week: currentWeek,
        weekLabel: isPlayoffWeek(currentWeek)
            ? getWeekDisplayName(currentWeek)
            : `Week ${getWeekDisplayName(currentWeek)}`,
        historical: isHistoricalSeason(),
        pickers: (isHistoricalSeason() ? [] : lockedPicksForWeek(currentWeek)).map(({ picker, locked }) => ({
            picker,
            picks: locked.map(({ game, pick }) => ({
                key: pickKey(game),
                game: `${game.away} @ ${game.home}`,
                line: describeLineForSide(game, pick.line, pick),
                started: isGameLocked(game, currentWeek)
            }))
        }))
    };
}

/**
 * Unlock picks for the app's Admin Settings, which has already confirmed.
 * `week` is the one the list was drawn for, so a page that has since moved to
 * another week still unlocks the games that were shown.
 */
function appUnlockPicks(picker, keys, week) {
    try {
        const count = unlockPicks(picker, keys, Number(week) || currentWeek);
        return count > 0
            ? { ok: true, message: count === 1 ? `Unlocked ${picker}'s pick.` : `Unlocked ${count} of ${picker}'s picks.` }
            : { ok: false, message: 'Nothing to unlock. It may already have been unlocked.' };
    } catch (e) {
        return { ok: false, message: e?.message || 'Something went wrong.' };
    }
}

// --- Cowherd's Blazin' 5 ---------------------------------------------------
// The group plays against Colin Cowherd's Blazin' 5, so his five picks are
// entered by hand each week and scored by the same engine as everyone else.
//
// Two things stop him being just a sixth picker:
//
//   - He only ever has a Blazin' 5 record. He makes no straight-up picks, and
//     his five line picks ARE the Blazin' 5, so letting them into the Line
//     standings would put five picks a week against everyone else's sixteen.
//     COWHERD_CATEGORY is the single place that says which column he is in.
//   - He calls his own numbers, and they are not always the book's. Each pick
//     therefore carries the line he gave, stored in the same frozen* fields a
//     locked pick uses, so lineForPick() and atsWinnerForPick() grade him at
//     his number with no new scoring code.
//
// His picks live in allPicks under the picker name 'Cowherd', which is what
// gets localStorage, the Backup sheet round trip and the History view for
// free - none of them know he is special. Entry is admin-only (Stephen).

/**
 * Redraw whatever the current tab shows from live scores.
 *
 * The refresh loop called renderGames()/renderSuperBowlSummary() directly, which
 * does nothing for the Live tab - the one view where a stale score is the
 * whole problem.
 */

/**
 * Redraw the tab that is showing, whenever data has landed - a backup load,
 * a spread fetch, or a live-score poll.
 *
 * Everything that changes what a view shows calls this rather than naming
 * tabs itself, because every time a caller named them one got missed. The
 * backup load forgot the Live tab, so picks that arrived a moment after it
 * was drawn never appeared on it; the score poll forgot Standings, so a game
 * going final left the table where it was until you switched tabs.
 */
function renderActiveTab() {
    updateLiveTabVisibility();
    renderGames();
    renderSuperBowlSummary();
    if (currentCategory === 'standings') renderDashboard();
    if (currentCategory === 'live') renderLiveTab();
    if (currentCategory === 'history') refreshLiveHistoryView();
    if (currentCategory === 'bracket') renderBracket();
}

/** Guards refreshLiveHistoryView() against overlapping rebuilds. */
let historyRefreshInFlight = false;

/**
 * Rebuild the History tab when the data behind it changes.
 *
 * The season in progress has no archive file, so loadSeasonData() assembles it
 * on the spot from NFL_GAMES_BY_WEEK (buildCurrentSeasonView). Open History
 * while the background loads are still running and it was built from a
 * half-empty schedule - and nothing rebuilt it afterwards, so it stayed blank
 * until the tab was switched away and back. renderActiveTab() already fires on
 * every arrival; this hooks History onto it.
 *
 * The live season and Lifetime, which includes it: an archived season is a
 * static file and cannot change under us. Lifetime was skipped until October
 * 2026, so History opened before the picks backup landed kept a Lifetime
 * table and chart with none of this season in them.
 */
async function refreshLiveHistoryView() {
    if (currentCategory !== 'history' || historyRefreshInFlight) return;
    // The Record Book counts the season in progress whichever season is shown.
    renderRecordBook();

    const seasonDropdown = document.getElementById('history-season-dropdown');
    // Lifetime's archives are already in; the season in progress is read live,
    // so redrawing is enough - no reload, no loading overlay.
    if (seasonDropdown?.value === 'lifetime') {
        if (historyLifetimeSeasons().includes(CURRENT_SEASON)) {
            renderLifetimeStandingsTable();
            renderHistoryBlazinTeamRecords();
            renderHistoryBlazinSpreadRecords();
        }
        return;
    }
    if (Number(seasonDropdown?.value) !== CURRENT_SEASON) return;

    const weekDropdown = document.getElementById('history-week-dropdown');
    const week = weekDropdown?.value;

    historyRefreshInFlight = true;
    try {
        await loadHistorySeason(CURRENT_SEASON);

        // loadHistorySeason() rebuilds the week list and drops back to week 1,
        // so put the reader back on the week they were looking at.
        if (week && weekDropdown && [...weekDropdown.options].some(o => o.value === week)) {
            weekDropdown.value = week;
            renderHistoryWeek(Number(week));
            updateHistoryWeekDisplay(Number(week));
        }
    } finally {
        historyRefreshInFlight = false;
    }
}

/**
 * ESPN statuses that mean the game has kicked off and is not over.
 *
 * STATUS_DELAYED is a weather (or other) stoppage: the score stands, the
 * clock is frozen, and the game will resume. It is what ESPN reported for
 * Browns at Buccaneers on 2026-09-20, stopped at 2:00 in the 4th - and
 * without it here a game in a delay is neither playing nor finished, so it
 * dropped out of the Live tab's playing list into "Upcoming" with no score,
 * and its card showed LOCKED instead of the score. This is the one list;
 * anything deciding "is this game on right now" reads it.
 */
const LIVE_IN_PROGRESS_STATUSES = ['STATUS_IN_PROGRESS', 'STATUS_HALFTIME', 'STATUS_END_PERIOD', 'STATUS_DELAYED'];

/** How a live status reads on a badge, where ESPN's own wording is not to hand. */
function liveClockLabel(live) {
    if (!live) return '';
    if (live.status === 'STATUS_DELAYED') return 'Delayed';
    if (live.status === 'STATUS_HALFTIME') return 'Half';
    // A snapshot from an older cached schedule has no quarter: never print
    // "End Qundefined", as one did on a Sunday in October 2026.
    if (live.status === 'STATUS_END_PERIOD') return live.period ? `End Q${live.period}` : 'End of quarter';
    return live.clock && live.period ? `${live.clock} Q${live.period}` : 'Live';
}

/** Whether a game is being played right now. */
function isGameInProgress(game) {
    const live = getLiveGameStatus(game);
    return Boolean(live && LIVE_IN_PROGRESS_STATUSES.includes(live.status));
}

/**
 * The score of a game in progress, shaped like a real result so it can be
 * scored by the same code - the "as is" standings are exactly the settled
 * ones with these counted as though the games had ended.
 *
 * Only for a game actually in progress: a finished one already has a real
 * result through getGameResult(), and a scheduled one has nothing to say.
 * Marked provisional so nothing mistakes it for a settled score.
 */
function liveProvisionalResult(game) {
    if (!isGameInProgress(game)) return null;
    const live = getLiveGameStatus(game);
    const { awayScore = 0, homeScore = 0 } = live;
    return {
        winner: winnerFromScore(awayScore, homeScore),
        awayScore,
        homeScore,
        provisional: true
    };
}

/** The one standings column Cowherd appears in. */
const COWHERD_CATEGORY = 'blazin';

/**
 * Picks in Cowherd's five that are not on an NFL game's spread, so no game on
 * the site can hold them: a college team to go over its own points total. They
 * count in his Blazin' 5 record, because that is the record he quotes.
 * Written by hand once the game is over, with the points that team scored, and
 * never saved as picks: an unknown game key in his sheet rows would stop the
 * worker sending the week's Blazin' 5 results. The worker has the same list
 * (test-cowherd-blazin.js compares them).
 */
const COWHERD_OUTSIDE_PICKS = [
    { season: 2026, week: 17, team: 'Georgia', side: 'over', line: 33.5, points: 31, matchup: 'BYU 15 @ Georgia 31' }
];

/** His outside picks over some weeks. Live season only: an archive's weekly record already has them. */
function cowherdOutsidePicks(firstWeek, lastWeek, season = currentSeason) {
    if (Number(season) !== CURRENT_SEASON) return [];
    return COWHERD_OUTSIDE_PICKS.filter(p =>
        p.season === Number(season) && p.week >= firstWeek && p.week <= lastWeek);
}

/** 'wins' / 'losses' / 'pushes' for an outside pick. */
function outsidePickOutcome({ side, line, points }) {
    if (points === line) return 'pushes';
    return (points > line) === (side === 'over') ? 'wins' : 'losses';
}

/** The other side of a game. */
function otherSide(side) {
    return side === 'home' ? 'away' : 'home';
}

/**
 * Split a line as Cowherd called it - a side plus a number signed from that
 * side, "Rams +3.5" or "Seahawks -3.5" - into the (magnitude, favourite) pair
 * every other pick is stored with.
 */
function cowherdLineFields(game, side, signedSpread) {
    // hasUsableLine, not Number.isFinite: Number('') is 0, so a blank field
    // would otherwise be stored as a pick'em and scored for ever.
    if (!hasUsableLine(signedSpread)) return null;
    const signed = Number(signedSpread);
    const spread = Math.abs(signed);
    // Laying the points makes his side the favourite. At a pick'em nobody is,
    // and scoring never reads it, so his own side is as good a value as any.
    const favorite = signed <= 0 ? side : otherSide(side);
    return { frozenSpread: spread, frozenFavorite: favorite };
}

/**
 * The line on a stored Cowherd pick, signed from the side he took - the
 * inverse of cowherdLineFields(), for putting his number back in the input.
 */
function cowherdSignedSpread(pick) {
    if (!pick || !hasUsableLine(pick.frozenSpread)) return null;
    const spread = Number(pick.frozenSpread);
    return pick.frozenFavorite === pick.line ? -spread : spread;
}

/** Cowherd's entered picks for a week: local, plus anything from the backup. */
function getCowherdPicksForWeek(week = currentWeek) {
    const seasonPicks = getPicksForWeekAndSeason(week, currentSeason) || {};
    const local = seasonPicks[COWHERD] || {};
    const cached = weeklyPicksCache[week]?.picks?.[COWHERD]
        || weeklyPicksCache[String(week)]?.picks?.[COWHERD] || {};
    return { ...cached, ...local };
}

/**
 * Replace Cowherd's picks for a week with `entries`, each { key, side, spread }
 * - the game's pick key, the side he took, and the number he gave it signed
 * from that side.
 *
 * The week is written whole: an entry left out is a pick he no longer has, and
 * the week-snapshot sync then tombstones it in the sheet. Returns how many
 * picks were stored.
 */
function saveCowherdPicks(week, entries) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    const byKey = new Map(games.map(g => [pickKey(g), g]));
    const stamp = new Date().toISOString();
    const picks = {};

    entries.forEach(entry => {
        const game = byKey.get(entry.key);
        if (!game || !entry.side) return;
        const fields = cowherdLineFields(game, entry.side, entry.spread);
        if (!fields) return;
        picks[entry.key] = { line: entry.side, blazin: true, ...fields, frozenAt: stamp };
    });

    if (!allPicks[week]) allPicks[week] = {};
    allPicks[week][COWHERD] = picks;
    localStorage.setItem(PICKS_STORAGE_KEY, JSON.stringify(allPicks));
    // A deliberate single Save, not a click-through: sync it now rather than
    // through the debounce that exists to batch a player working down a slate.
    // Queued like any other change, so a failed write is retried.
    markUnsynced(week, COWHERD);
    flushPendingSync();
    return Object.keys(picks).length;
}

/**
 * Cowherd's week-by-week Blazin' 5 record, in the { "1": {wins,losses,pushes} }
 * shape the season archives store.
 *
 * One source for both halves of his history: a finished season reads its
 * archived COWHERD_<year>_RESULTS, the season in progress is scored from the
 * picks entered so far. Returns null when there is nothing either way.
 */
function cowherdWeeklyResults(season) {
    const year = Number(season);
    if (year !== CURRENT_SEASON) {
        return (typeof window !== 'undefined' && window[`COWHERD_${year}_RESULTS`]) || null;
    }

    const computed = calculateStatsForWeeks(1, LAST_PLAYOFF_WEEK, [COWHERD]);
    const weekly = {};
    computed[COWHERD].byWeek.forEach(w => {
        const rec = w.blazin;
        if (rec.wins + rec.losses + rec.pushes > 0) weekly[w.week] = rec;
    });
    return Object.keys(weekly).length > 0 ? weekly : null;
}

/**
 * Draw the admin entry panel for the current week: five rows of
 * game / side / his number, filled in from whatever is already stored.
 *
 * Rebuilt from storage every time rather than patched in place, so switching
 * week or picking the picks up from another device cannot leave a stale row
 * behind. Reading it back out is readCowherdRows().
 */
function renderCowherdPanel() {
    const rows = document.getElementById('cowherd-rows');
    if (!rows) return;

    const weekLabel = document.getElementById('cowherd-week-num');
    if (weekLabel) {
        weekLabel.textContent = isPlayoffWeek(currentWeek)
            ? getWeekDisplayName(currentWeek)
            : `Week ${getWeekDisplayName(currentWeek)}`;
    }

    const games = getGamesForWeekAndSeason(currentWeek, currentSeason) || [];
    const stored = getCowherdPicksForWeek(currentWeek);
    // Stable order so a row does not jump as the number is typed into it.
    const entries = games
        .map(game => ({ game, pick: getPicksForGame(stored, game) }))
        .filter(e => e.pick.line);

    const gameOption = (game, selectedKey) => {
        const key = pickKey(game);
        const selected = key === selectedKey ? ' selected' : '';
        return `<option value="${key}"${selected}>${game.away} @ ${game.home}</option>`;
    };

    let html = '';
    const outside = cowherdOutsidePicks(currentWeek, currentWeek);
    for (let i = 0; i < MAX_BLAZIN_PICKS - outside.length; i++) {
        const entry = entries[i];
        const game = entry ? entry.game : null;
        const key = game ? pickKey(game) : '';
        const side = entry ? entry.pick.line : '';
        const signed = entry ? cowherdSignedSpread(entry.pick) : null;

        const sideOptions = game
            ? `<option value=""></option>`
              + `<option value="away"${side === 'away' ? ' selected' : ''}>${game.away}</option>`
              + `<option value="home"${side === 'home' ? ' selected' : ''}>${game.home}</option>`
            : '<option value=""></option>';

        const incomplete = key && (!side || signed === null) ? ' incomplete' : '';

        html += `
            <div class="cowherd-row${incomplete}" data-row="${i}">
                <select class="cowherd-game" aria-label="Game ${i + 1}">
                    <option value="">- Game -</option>
                    ${games.map(g => gameOption(g, key)).join('')}
                </select>
                <select class="cowherd-side" aria-label="Cowherd's side, pick ${i + 1}">${sideOptions}</select>
                <input class="cowherd-spread" type="number" step="0.5" inputmode="decimal"
                       aria-label="Cowherd's line, pick ${i + 1}" placeholder="line"
                       value="${signed === null ? '' : signed}">
            </div>`;
    }
    // Not editable here: an outside pick is written in COWHERD_OUTSIDE_PICKS.
    html += outside.map(p => `
            <p class="cowherd-outside">${p.team} ${p.side} ${p.line} points (${p.matchup}): ${OUTCOME_LABEL[outsidePickOutcome(p)]}</p>`).join('');
    rows.innerHTML = html;

    renderCowherdRecord();
}

/** The running Blazin' 5 record under the entry panel. */
function renderCowherdRecord() {
    const label = document.getElementById('cowherd-record');
    if (!label) return;
    const total = totalCowherdRecord(cowherdWeeklyResults(CURRENT_SEASON));
    const played = total.wins + total.losses + total.pushes;
    label.textContent = played
        ? `Season: ${total.wins}-${total.losses}${total.pushes ? `-${total.pushes}` : ''}`
        : '';
}

/**
 * Keep a row consistent as it is edited: choosing a game repopulates the two
 * sides, and choosing a side fills in the book's number for it so only a line
 * Cowherd actually moved has to be typed.
 */
function handleCowherdRowChange(event) {
    const row = event.target.closest('.cowherd-row');
    if (!row) return;

    const gameSelect = row.querySelector('.cowherd-game');
    const sideSelect = row.querySelector('.cowherd-side');
    const spreadInput = row.querySelector('.cowherd-spread');
    const games = getGamesForWeekAndSeason(currentWeek, currentSeason) || [];
    const game = games.find(g => pickKey(g) === gameSelect?.value);

    if (event.target === gameSelect) {
        sideSelect.innerHTML = game
            ? `<option value=""></option><option value="away">${game.away}</option><option value="home">${game.home}</option>`
            : '<option value=""></option>';
        spreadInput.value = '';
    }

    // Prefill the book's line for the chosen side, but never overwrite a
    // number already typed - that number is the whole point of the field.
    if (event.target === sideSelect && game && sideSelect.value && spreadInput.value === '') {
        if (hasUsableSpread(game)) {
            const signed = game.favorite === sideSelect.value ? -Number(game.spread) : Number(game.spread);
            spreadInput.value = signed;
        }
    }

    const complete = gameSelect.value && sideSelect.value && spreadInput.value !== '';
    row.classList.toggle('incomplete', Boolean(gameSelect.value) && !complete);
}

/** Read the entry panel back out as saveCowherdPicks() entries. */
function readCowherdRows() {
    return Array.from(document.querySelectorAll('#cowherd-rows .cowherd-row')).map(row => ({
        key: row.querySelector('.cowherd-game')?.value || '',
        side: row.querySelector('.cowherd-side')?.value || '',
        spread: row.querySelector('.cowherd-spread')?.value ?? ''
    }));
}

/**
 * Validate and store what is in the panel.
 *
 * A row is either empty or complete - a game with no side or no number is a
 * half-entered pick, and saving it silently would drop it. The same game twice
 * is a mis-click rather than two picks.
 */
function saveCowherdPanel() {
    const rows = readCowherdRows();
    const filled = rows.filter(r => r.key || r.side || r.spread !== '');

    const halfDone = filled.filter(r => !r.key || !r.side || !Number.isFinite(Number(r.spread)) || r.spread === '');
    if (halfDone.length > 0) {
        showToast(`${halfDone.length} row${halfDone.length === 1 ? ' needs' : 's need'} a game, a side and a line`, 'warning');
        return false;
    }

    const keys = filled.map(r => r.key);
    if (new Set(keys).size !== keys.length) {
        showToast('The same game is picked twice', 'warning');
        return false;
    }

    const saved = saveCowherdPicks(currentWeek, filled);
    renderCowherdPanel();
    const placed = saved + cowherdOutsidePicks(currentWeek, currentWeek).length;
    showToast(placed === MAX_BLAZIN_PICKS
        ? `Saved Cowherd's Blazin' ${MAX_BLAZIN_PICKS}`
        : `Saved ${placed} of ${MAX_BLAZIN_PICKS} Cowherd picks`);
    return true;
}

// --- The Live tab ----------------------------------------------------------
// The week's Blazin' 5 games, who is on which side of each, and where the
// season table would stand if the afternoon ended right now.

/**
 * Every game this week that somebody starred, with the pickers on it.
 *
 * Cowherd included - the whole point of the tab is watching the group's five
 * against his. A game nobody starred is left out entirely.
 */
function blazinGamesForWeek(week = currentWeek, category = COWHERD_CATEGORY) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    const byPicker = {};
    PICKERS_WITH_COWHERD.forEach(picker => {
        byPicker[picker] = getPickerPicksForWeek(week, picker);
    });

    // Which side a picker is on depends on what is being watched: the line
    // for Blazin' 5 and Line Picks (the first is the starred subset of the
    // second), the winner for Straight Up.
    const straightUp = category === 'winner';
    // Cowherd's five are Blazin' 5 picks and nothing else - the same gate that
    // keeps him off the Line Picks and Straight Up tables (cowherdBelongsIn).
    const pickers = category === COWHERD_CATEGORY ? PICKERS_WITH_COWHERD : PICKERS;
    return games.map(game => {
        const sides = { away: [], home: [] };
        pickers.forEach(picker => {
            const pick = getPicksForGame(byPicker[picker], game);
            const side = straightUp ? pick.winner : pick.line;
            if (!side) return;
            if (category === 'blazin' && !pick.blazin) return;
            sides[side].push({ picker, pick });
        });
        return { game, sides, count: sides.away.length + sides.home.length };
    }).filter(entry => entry.count > 0);
}

/**
 * Whether a pick is graded at a different line from the one on the board.
 *
 * A locked pick usually locked at the number that is still up, and most of
 * Cowherd's match the book too - so "locked" on its own is the wrong test for
 * whether a line is worth printing next to a name. Only a number that differs
 * from the one already on the row says anything.
 */
function pickLineDiffers(game, pick) {
    const line = lineForPick(game, pick);
    if (!hasUsableLine(line.spread)) return false;
    if (!hasUsableSpread(game)) return true;
    return Number(line.spread) !== Number(game.spread) || line.favorite !== game.favorite;
}

/**
 * A pick's own line as a signed number from the side taken: "+7", "-6.5".
 * Just the number - the row it sits on already names the team.
 */
function signedLineForPick(game, pick, side) {
    const line = lineForPick(game, pick);
    if (!hasUsableLine(line.spread)) return '';
    const spread = Number(line.spread);
    if (spread === 0) return 'PK';
    return `${line.favorite === side ? '-' : '+'}${spread}`;
}

/**
 * In progress first, then still to come, then finished; kickoff order within
 * each. What is happening now is what the tab is for.
 */
function liveGameRank(game, weekResults) {
    // A game the stream delay is holding has kicked off: it belongs with the
    // games being played, not under Upcoming.
    if (isGameInProgress(game) || getLiveGameStatus(game)?.held) return 0;
    return getGameResult(game, weekResults) ? 2 : 1;
}


// Which record the Live tab is showing: the same three the Standings tab has,
// each with games in progress counted as they stand. Separate from
// currentSubcategory on purpose - the two tabs are looked at for different
// reasons and should not drag each other about.
const LIVE_SUBCATEGORIES = {
    blazin: { label: 'Blazin’ 5',  picks: 'Blazin’ 5' },
    line:   { label: 'Line Picks',  picks: 'line picks', which: ', starred or not' },
    winner: { label: 'Straight Up', picks: 'straight-up picks' }
};
let liveSubcategory = 'blazin';

/**
 * What the Live tab's table covers: 'season' (the season to date) or 'week'
 * (this week on its own). Both count games in progress as they stand. Module
 * state, like standingsScope, so a score refresh redraws the scope being read
 * rather than snapping back to the season.
 */
let liveScope = 'season';

/** Switch the Live tab between its three tables. An unknown name is ignored. */
function setLiveSubcategory(subcategory) {
    if (!LIVE_SUBCATEGORIES[subcategory]) return;
    liveSubcategory = subcategory;
    document.querySelectorAll('#live-subtabs .subtab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.liveSubcategory === subcategory);
    });
    renderLiveTab();
}

/** Switch the Live tab's table between the season to date and this week. */
function setLiveScope(scope) {
    if (scope !== 'season' && scope !== 'week') return;
    liveScope = scope;
    renderLiveTab();
}

/** Draw the whole Live tab. Cheap enough to redraw on every score refresh. */
function renderLiveTab() {
    const section = document.getElementById('live-section');
    if (!section) return;

    // The page's controls say what is counted and over what period, so no
    // title or note under the table repeats them (December 2026, the owner's ask).
    const scopeSelect = document.getElementById('live-scope-select');
    if (scopeSelect) scopeSelect.value = liveScope;

    renderAsIsStandings(liveSubcategory);
    updateProvisionalIndicator();
    // The game boxes follow the record: starred games, every game with a line
    // pick on it, or every game with a winner picked.
    renderBlazinGameBoxes(liveSubcategory);
}

// The Live tab is only up while the week's games are on: from an hour before
// the first kickoff to an hour after the last game should have finished.
//
// Nothing records when a game actually ended, so the far edge is the last
// kickoff plus a generous allowance for the game itself. A game that runs
// past it is caught separately - a game still being played keeps the tab up
// whatever the clock says, which is the case the allowance would get wrong.
const LIVE_WINDOW_BUFFER_MS = 60 * 60 * 1000;
const LIVE_WINDOW_GAME_MS = 4 * 60 * 60 * 1000;

/**
 * When the Live tab should be up for a week, or null when that cannot be
 * known yet - a schedule that has not loaded has no kickoffs to read.
 */
function liveWindow(week = CURRENT_NFL_WEEK) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    const kickoffs = games.map(game => Date.parse(game.kickoff)).filter(Number.isFinite);
    if (kickoffs.length === 0) return null;

    return {
        opens: Math.min(...kickoffs) - LIVE_WINDOW_BUFFER_MS,
        closes: Math.max(...kickoffs) + LIVE_WINDOW_GAME_MS + LIVE_WINDOW_BUFFER_MS
    };
}

/**
 * Whether the Live tab belongs on screen.
 *
 * Unknown counts as open. Hiding a tab the reader wants during a slate is a
 * worse failure than showing one on a Wednesday, and the schedule usually
 * arrives a moment later and settles it either way.
 */
function isLiveWindowOpen(now = Date.now(), week = CURRENT_NFL_WEEK) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    if (games.some(isGameInProgress)) return true;

    const window = liveWindow(week);
    if (!window) return true;
    return now >= window.opens && now <= window.closes;
}

// From Sunday's first kickoff (ET) until the week's last game is over, the
// site opens on the Live tab rather than Make Picks (the owner's ask,
// December 2026), and a page left open moves across on its own both ways.
// Any other day with two or more games (Christmas, Thanksgiving, a Saturday
// doubleheader) does the same from its own first kickoff to its own last game,
// then goes back to Make Picks, as most of the week is still to be picked. A
// lone game, a normal Thursday night, leaves the site on Make Picks.
// Only while the reader has not chosen a tab themselves: a tap on a tab, or
// the app opening one, is never overridden.
let tabChosenByReader = false;
let liveByDefault = false;
let openingTabDone = false;

/**
 * The tab the app's Settings has the site open on (1.22+): 'make-picks' or
 * 'standings', and 'auto' for the Sunday rule above. Always 'auto' in a
 * browser and in an older app, which have no such setting.
 */
function appOpeningTab() {
    try {
        const tab = window.NFLPicksApp?.openingTab?.();
        return tab === 'make-picks' || tab === 'standings' ? tab : 'auto';
    } catch {
        return 'auto';
    }
}

/** Whether the site opens on Live now: Sunday's stretch to the week's end, or a day of two or more games. */
function isLiveStretch(now = Date.now(), week = CURRENT_NFL_WEEK) {
    const games = getGamesForWeekAndSeason(week, currentSeason) || [];
    const days = new Map();
    games.forEach(game => {
        const kickoff = Date.parse(game.kickoff);
        if (Number.isFinite(kickoff)) days.set(game.day, [...(days.get(game.day) || []), { game, kickoff }]);
    });
    const started = day => day.some(({ kickoff }) => now >= kickoff);

    if (started(days.get('Sunday') || [])) return !areAllGamesCompleted(week);
    // A game that never goes final (postponed) stops counting once it should
    // have ended, or it would hold the site on Live until Sunday.
    return [...days.values()].some(day => day.length >= 2 && started(day)
        && day.some(({ game, kickoff }) => !gameHasFinished(game)
            && (now < kickoff + LIVE_WINDOW_GAME_MS || isGameInProgress(game))));
}

/**
 * Make Picks to Live as a stretch of games starts (isLiveStretch), and back as it ends.
 * A tab chosen in the app's Settings is opened once, as the page loads, and an
 * open page then never moves on its own.
 */
function applyDefaultTab(now = Date.now()) {
    const opening = !openingTabDone;
    openingTabDone = true;
    if (tabChosenByReader) return;
    const chosen = appOpeningTab();
    if (chosen !== 'auto') {
        if (opening && currentCategory !== chosen) setActiveCategory(chosen);
        return;
    }
    const live = isLiveStretch(now);
    if (live && currentCategory === 'make-picks') {
        liveByDefault = true;
        setActiveCategory('live');
    } else if (!live && liveByDefault && currentCategory === 'live') {
        liveByDefault = false;
        setActiveCategory('make-picks');
    }
}

/**
 * Put the Live tab up or take it down. Anyone left standing on it when it
 * goes is moved off, rather than left looking at a tab that is not there.
 */
function updateLiveTabVisibility() {
    const tab = document.querySelector('.tab[data-category="live"]');
    if (!tab) return;

    const open = appAlwaysShows('alwaysShowLive') || isLiveWindowOpen();
    tab.style.display = open ? '' : 'none';
    if (!open && currentCategory === 'live') {
        setActiveCategory('make-picks');
    }
}

// ---------------------------------------------------------------------------
// Guess the Lines - the game from the Bill Simmons podcast with Cousin Sal,
// two ways (the worker's /guesses has the rules and the storage):
//
// - Solo: between the end of Sunday night's game and the end of Monday
//   night's (the worker's /lines `open` and `close`), guess a game's spread
//   and submit it; the worker answers with DraftKings' line at that moment,
//   and that is the reveal. A submitted game is final.
// - Podcast: your guess, Sal's, Bill's and the line read out on the show,
//   typed in for any week at any time. The closest to that line takes the
//   game's point; a tie gives each of them one.
//
// Each game is a card dressed like the Game Details popup's header - kickoff,
// teams, records, venue - with no line anywhere on it. A guess is
// the favourite (a tap on a team) and the points they give (typed, or moved
// half a point at a time with the arrows). A spread is stored as a home
// spread: -3 is the home team giving three, +3 the away team.
//
// Typing must not lose the cursor, so after the first draw an edit changes
// the page in place (the card's controls, the scores); only a change of mode
// or week, or a load, redraws the tab, and the timed reload skips that while
// a field in the tab has focus.
// ---------------------------------------------------------------------------
// On for everyone again since 2 November 2026 (hidden 26 October to 2
// November, at the owner's request, while it was reworked). False hides the
// tab and fetches nothing for it; the code and the saved guesses are kept.
const GUESS_TAB_ENABLED = true;
const GUESS_REFRESH_MS = 5 * 60 * 1000;
const GUESS_SAVE_DEBOUNCE_MS = 1200;
const GUESS_MAX_POINTS = 40;
const GUESS_HOSTS = [{ field: 'sal', name: 'Cousin Sal', short: 'Sal' }, { field: 'bill', name: 'Bill Simmons', short: 'Bill' }];
// The 'you' field is whoever is guessing (guessState.picker): its rows and
// tables print that person's name, never "You" (`podcastPlayerName`).
const PODCAST_PLAYERS = [{ field: 'you', name: 'You', short: 'You' }, ...GUESS_HOSTS];
const PODCAST_FIELDS = [...PODCAST_PLAYERS, { field: 'line', name: 'Line read out', short: 'Line' }];
const guessState = {
    picker: null,           // whose season `weeks` holds
    weeks: {},              // week -> { solo: { key: { guess, line, at } }, podcast: { key: { you, sal, bill, line } } }
    lines: new Map(),       // week -> the worker's /lines: { open, close }
    openWeek: null,         // the week open for solo guesses, if any
    mode: 'solo',
    viewWeek: { solo: null, podcast: null },
    drafts: new Map(),      // `${week}|${key}|${field}` -> { favorite, text } as typed
    submitting: new Set(),  // `${week}|${key}` while its submit is in flight
    settled: new Set(),     // `${mode}|${week}|${key}` placed with the finished games, at the top
    errors: new Map(),      // `${week}|${key}` -> why a submit failed
    status: '',
};
const podcastSaveTimers = new Map();   // `${week}|${key}` -> { timeout, save }
let guessSaveChain = Promise.resolve();
let guessSavesPending = 0;
let guessTimer = null;
let guessLoadInFlight = false;
let guessLoadPromise = null;
const guessSettleTimers = new Map();   // `${mode}|${week}|${key}` -> timeout
// A finished game moves to the top this long after it finished, the
// owner's ask: long enough to see the result land on the card first.
const GUESS_SETTLE_MS = 5000;

try { if (localStorage.getItem('guessMode') === 'podcast') guessState.mode = 'podcast'; } catch {}

/** The pickers who can guess: this season's, never Cowherd. */
function guessPeople() {
    return getPickersForSeason(CURRENT_SEASON).filter(p => p !== COWHERD);
}

/**
 * Who is guessing: the "Guessing as" choice on this device, else the site's
 * picker. Choosing someone here changes nothing else on the site.
 */
function guessPerson() {
    let chosen = null;
    try { chosen = localStorage.getItem('guessAs'); } catch {}
    if (chosen && guessPeople().includes(chosen)) return chosen;
    return currentPicker || null;
}

/** A podcast player's label: the guesser's own name in place of "You". */
function podcastPlayerName(player, short = false) {
    if (player.field === 'you' && guessState.picker) return guessState.picker;
    return short ? player.short : player.name;
}

/**
 * Switch who is guessing. Anything typed and not yet saved is sent first,
 * for the person it was typed for, and the switch waits for it to land, so
 * nobody's guess is saved under somebody else's name.
 */
async function setGuessPerson(name) {
    if (!guessPeople().includes(name) || name === guessState.picker) return;
    for (const pending of [...podcastSaveTimers.values()]) {
        clearTimeout(pending.timeout);
        pending.save();
    }
    try { localStorage.setItem('guessAs', name); } catch {}
    guessState.status = '';
    await guessSaveChain;
    await loadGuessTheLines();
    await renderGuessTab();
}

/** Open: the week has opened on Sunday night (not first seen late) and not yet closed. */
function guessWindowOpen(lines) {
    return !!(lines?.open && !lines.open.late && !lines.close);
}

/** "BUF -3.5", "PK", or an en dash with no spread: the favourite and what they give. */
function formatGuess(game, value) {
    if (value === null || value === undefined) return '&ndash;';
    if (value === 0) return 'PK';
    const favorite = value < 0 ? game.home : game.away;
    return `${getTeamAbbreviation(favorite)} -${Math.abs(value)}`;
}

/** "1 game", "3 games". */
function gamesCount(n) {
    return `${n} game${n === 1 ? '' : 's'}`;
}

function guessOff(guess, line) {
    return guess === null || guess === undefined || line === null || line === undefined ? null : Math.abs(guess - line);
}

/**
 * How far off, as a colour band for the reveal (the owner's scale, keyed to
 * football's margins: a field goal is 3, a touchdown 7). Harsher the further.
 */
function guessOffBand(off) {
    if (off === null) return '';
    if (off === 0) return 'exact';
    if (off <= 1) return 'off-near';
    if (off <= 2.5) return 'off-close';
    if (off <= 4.5) return 'off-fg';
    if (off <= 6.5) return 'off-far';
    return 'off-td';
}

function formatOff(off) {
    return off === 0 ? 'exact' : `${off} off`;
}

/**
 * The points typed in a spread box, the favourite's: "-3.5" or "3.5" (a
 * phone's number pad often has no minus) read as 3.5, half points from 0 to
 * 40, or "PK" for 0. A plus is refused - the favourite gives points, it does
 * not get them. Null when empty, NaN when it is not a spread.
 */
function parseSpreadText(text) {
    const t = String(text ?? '').trim().replace(/^−/, '-');
    if (t === '') return null;
    if (/^(pk|pick|pick'?em|even)$/i.test(t)) return 0;
    if (!/^-?\d+(\.\d+)?$/.test(t)) return NaN;
    const n = Math.abs(Number(t));
    return Number.isInteger(n * 2) && n <= GUESS_MAX_POINTS ? n : NaN;
}

/**
 * The box's text for the favourite's points: "-3.5", or "PK" for none.
 * Not spreadText(), which signs a line from either side ("+3") and is a
 * different function elsewhere in this file.
 */
function favoriteSpreadText(points) {
    return points === 0 ? 'PK' : '-' + points;
}

/**
 * A box's home spread, from the favourite and the points: undefined until it
 * is a whole guess (points, and a favourite unless it is a pick'em), null
 * when the box is empty.
 */
function draftValue(draft) {
    const points = parseSpreadText(draft?.text);
    if (points === null) return null;
    if (Number.isNaN(points)) return undefined;
    if (points === 0) return 0;
    if (!draft.favorite) return undefined;
    return draft.favorite === 'home' ? -points : points;
}

/**
 * Points typed but no favourite tapped: not a guess yet, so nothing is
 * saved. The box says so (October 2026: Sal's and Bill's first guesses were
 * typed without a team, showed "-5" like any other, and never saved).
 */
function needsFavorite(draft) {
    const points = parseSpreadText(draft?.text);
    return !draft?.favorite && points !== null && points > 0;
}

/**
 * A solo box's starting point: what was typed in it, else your guess for
 * the game in podcast mode, so a slate entered there is one tap a game here.
 */
function soloDraft(week, key) {
    const typed = soloTypedDraft(week, key);
    if (typed) return { draft: typed, fromPodcast: false };
    const podcast = guessState.weeks[week]?.podcast?.[key]?.you;
    return { draft: draftFromValue(podcast), fromPodcast: podcast !== undefined };
}

/**
 * Solo guesses typed and not yet submitted are kept on this device, per
 * season and guesser (`guessSoloDrafts_<season>_<picker>`), so they survive
 * a reload: the owner types a slate in solo, plays along with the podcast,
 * and submits solo afterwards (November 2026).
 */
function soloDraftsStoreKey() {
    return `guessSoloDrafts_${CURRENT_SEASON}_${guessState.picker}`;
}

function readSoloDrafts() {
    if (!guessState.picker) return {};
    try { return JSON.parse(localStorage.getItem(soloDraftsStoreKey()) || '{}') || {}; } catch { return {}; }
}

function writeSoloDraft(week, key, draft) {
    if (!guessState.picker) return;
    const all = readSoloDrafts();
    if (draft && (draft.text || draft.favorite)) all[`${week}|${key}`] = draft;
    else delete all[`${week}|${key}`];
    try {
        if (Object.keys(all).length) localStorage.setItem(soloDraftsStoreKey(), JSON.stringify(all));
        else localStorage.removeItem(soloDraftsStoreKey());
    } catch {}
}

/** What was typed in a game's solo box and not submitted: this page's, else this device's saved copy. Null if nothing. */
function soloTypedDraft(week, key) {
    return guessState.drafts.get(`${week}|${key}|solo`) || readSoloDrafts()[`${week}|${key}`] || null;
}

/**
 * A game's podcast row as shown and scored: your solo guess stands in for
 * yours until one is typed in podcast mode (the owner's ask, November 2026;
 * soloDraft is the other way round). Typing here replaces it. The solo guess
 * is the submitted one, else a whole one typed and not yet submitted.
 */
function podcastRow(week, key) {
    const row = guessState.weeks[week]?.podcast?.[key] || {};
    if (row.you !== undefined) return row;
    let solo = guessState.weeks[week]?.solo?.[key]?.guess;
    if (solo === undefined) {
        const typed = draftValue(soloTypedDraft(week, key));
        if (typed !== undefined && typed !== null) solo = typed;
    }
    return solo !== undefined ? { ...row, you: solo } : row;
}

/** A week's podcast rows, each through podcastRow. */
function podcastRows(week) {
    const podcast = guessState.weeks[week]?.podcast || {};
    return Object.fromEntries(Object.keys(podcast).map(key => [key, podcastRow(week, key)]));
}

/** A stored home spread as a box: { favorite, text }. */
function draftFromValue(value) {
    if (value === null || value === undefined) return { favorite: null, text: '' };
    if (value === 0) return { favorite: null, text: 'PK' };
    return { favorite: value < 0 ? 'home' : 'away', text: favoriteSpreadText(Math.abs(value)) };
}

/**
 * A solo week: points off over the games submitted, the guesses that hit the
 * line exactly, and those that favoured the wrong team (a guess and a line
 * that each favour a side, but not the same one; a pick'em on either side is
 * not a wrong favourite).
 */
function soloWeekScore(solo) {
    let off = 0, games = 0, exact = 0, wrongFavorite = 0;
    for (const entry of Object.values(solo || {})) {
        off += Math.abs(entry.guess - entry.line);
        games++;
        if (entry.guess === entry.line) exact++;
        if (entry.guess * entry.line < 0) wrongFavorite++;
    }
    return { off, games, exact, wrongFavorite };
}

/**
 * Who takes a podcast game: closest to the line read out gets the point, and
 * a tie gives each of them one (the owner's rule). Scored only once the line
 * is in and at least two have guessed, or a lone guess would win by default.
 * Null until then.
 */
function podcastGameWinners(row) {
    if (row?.line === undefined) return null;
    const guessed = PODCAST_PLAYERS.filter(p => row[p.field] !== undefined);
    if (guessed.length < 2) return null;
    const best = Math.min(...guessed.map(p => Math.abs(row[p.field] - row.line)));
    return guessed.filter(p => Math.abs(row[p.field] - row.line) === best).map(p => p.field);
}

/**
 * A podcast week: each player's points, the scored games they guessed, and
 * their points off on those (shown beside the points, not part of them).
 */
function podcastWeekScore(podcast) {
    const score = Object.fromEntries(PODCAST_PLAYERS.map(p => [p.field, { points: 0, games: 0, off: 0 }]));
    let scored = 0;
    for (const row of Object.values(podcast || {})) {
        const winners = podcastGameWinners(row);
        if (!winners) continue;
        scored++;
        for (const p of PODCAST_PLAYERS) {
            if (row[p.field] === undefined) continue;
            score[p.field].games++;
            score[p.field].off += Math.abs(row[p.field] - row.line);
            if (winners.includes(p.field)) score[p.field].points++;
        }
    }
    return { ...score, scored };
}

/** Whoever has the most points takes the week; a tie gives it to each of them. Empty with nothing scored. */
function podcastWeekWinners(score) {
    if (!score.scored) return [];
    const best = Math.max(...PODCAST_PLAYERS.map(p => score[p.field].points));
    return PODCAST_PLAYERS.filter(p => score[p.field].points === best).map(p => p.field);
}

/** The week the podcast form defaults to: the one being guessed, else this week. */
function podcastWeek() {
    return guessState.openWeek ?? Math.min(CURRENT_NFL_WEEK, LAST_PLAYOFF_WEEK);
}

async function fetchGuessLines(week) {
    const response = await fetch(`${WORKER_PROXY_URL}/lines?season=${CURRENT_SEASON}&week=${week}`);
    if (!response.ok) throw new Error(`worker answered ${response.status}`);
    const data = await response.json();
    guessState.lines.set(week, { open: data.open || null, close: data.close || null });
}

/** A week's games, loading its schedule first when it is not in yet (next week's usually is not). */
async function guessGamesFor(week) {
    if (getGamesForWeek(week).length === 0) await loadWeekSchedule(week, false, true);
    return [...getGamesForWeek(week)].sort((a, b) => Date.parse(a.kickoff || 0) - Date.parse(b.kickoff || 0));
}

function guessGameByKey(week, key) {
    return getGamesForWeek(week).find(g => pickKey(g) === key) || null;
}

/** True while someone is typing in the tab: a redraw then would take the cursor away. */
function guessTabHasFocus() {
    const root = document.getElementById('guess-content');
    return !!(root && document.activeElement && root.contains(document.activeElement));
}

/**
 * Which week is open for solo guesses, and the picker's season. Both this
 * week and next are checked: the window closes after Monday night's game,
 * and the site's week can be either side of that.
 */
async function loadGuessTheLines() {
    if (!GUESS_TAB_ENABLED) return;
    // A load already running may be for the person before a switch: let it
    // finish, then load again for whoever is guessing now.
    while (guessLoadInFlight) await guessLoadPromise;
    guessLoadInFlight = true;
    guessLoadPromise = loadGuessTheLinesNow();
    return guessLoadPromise;
}

async function loadGuessTheLinesNow() {
    const person = guessPerson();
    // Who is guessing is known before anything is fetched (the app's picker,
    // or this device's choice), so set it first: set after the lines fetch, a
    // tab drawn in the meantime said "Choose who is guessing" to a phone that
    // had a picker all along.
    if (guessState.picker !== person) {
        guessState.picker = person;
        guessState.weeks = {};
        guessState.drafts.clear();
        guessState.errors.clear();
    }
    try {
        const candidates = [CURRENT_NFL_WEEK + 1, CURRENT_NFL_WEEK].filter(w => w >= 1 && w <= LAST_PLAYOFF_WEEK);
        const linesLoaded = Promise.all(candidates.map(w => fetchGuessLines(w).catch(error =>
            console.warn(`[Guess] Could not load week ${w}'s lines:`, error.message))));
        const guessesLoaded = (async () => {
            if (!person) return;
            const response = await fetch(`${WORKER_PROXY_URL}/guesses?season=${CURRENT_SEASON}&picker=${encodeURIComponent(person)}`);
            if (!response.ok) throw new Error(`worker answered ${response.status}`);
            const data = await response.json();
            // A podcast change still to be saved is newer than the server's copy.
            if (guessState.picker === person && guessSavesPending === 0 && podcastSaveTimers.size === 0) {
                guessState.weeks = data.weeks || {};
            }
        })();
        try {
            await Promise.all([linesLoaded, guessesLoaded]);
        } finally {
            guessState.openWeek = candidates.find(w => guessWindowOpen(guessState.lines.get(w))) ?? null;
        }
    } catch (error) {
        console.warn('[Guess] Could not load Guess the Lines:', error.message);
    } finally {
        guessLoadInFlight = false;
    }
    updateGuessTabVisibility();
    if (currentCategory === 'guess' && !guessTabHasFocus()) await renderGuessTab();
}

/** First load, then every GUESS_REFRESH_MS while the page is on screen. */
function startGuessTheLines() {
    if (!GUESS_TAB_ENABLED) return;
    loadGuessTheLines();
    if (guessTimer) return;
    guessTimer = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') loadGuessTheLines();
    }, GUESS_REFRESH_MS);
}

/**
 * The tab is up only while solo is open: from the end of Sunday night's game,
 * when the worker opens next week's lines, to the end of Monday night's. It
 * used to stay up until the next kickoff, and all season for anyone who had
 * played; the owner wanted it gone outside the window (November 2026). The
 * app's Settings can keep it up all the time (appAlwaysShows), which is how
 * the podcast is entered on another day.
 */
function updateGuessTabVisibility() {
    const tab = document.querySelector('.tab[data-category="guess"]');
    if (!tab) return;
    const show = GUESS_TAB_ENABLED && !isHistoricalSeason()
        && (guessState.openWeek !== null || appAlwaysShows('alwaysShowGuess'));
    tab.style.display = show ? '' : 'none';
    if (!show && currentCategory === 'guess') setActiveCategory('make-picks');
}

/**
 * One write at a time: each reads and rewrites the picker's whole season in
 * KV. Callers pass `picker`, taken when the guess was made: the chain can
 * run after a switch of who is guessing.
 */
function postGuess(body) {
    guessSavesPending++;
    const run = guessSaveChain.then(async () => {
        const response = await fetch(`${WORKER_PROXY_URL}/guesses`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ season: CURRENT_SEASON, picker: guessState.picker, ...body }),
            keepalive: true,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            const error = new Error(data.error || `worker answered ${response.status}`);
            error.data = data;
            throw error;
        }
        return data;
    }).finally(() => { guessSavesPending--; });
    guessSaveChain = run.catch(() => {});
    return run;
}

// --- the cards ---------------------------------------------------------------

/**
 * The card's top: Game Details' header without the line - kickoff, the teams
 * with their records, the venue. On the card's own colour, not the popup's
 * black (December 2026, the owner: "too much black because every game has a
 * black header"), so a team has a logo for each theme and CSS shows one.
 */
function guessHeroHtml(game) {
    const team = side => {
        const record = detailsRecord(game.records?.[side], side);
        return `
            <div class="gd-team">
                <span class="guess-logo-light"><img class="gd-logo" src="${getTeamLogo(game[side])}" alt="${game[side]} logo" loading="lazy" onerror="handleLogoError(this, '${game[side]}')"></span>
                <span class="guess-logo-dark"><img class="gd-logo" src="${getTeamLogoOnDark(game[side])}" alt="${game[side]} logo" loading="lazy" onerror="handleDarkLogoError(this, '${game[side]}')"></span>
                <div class="gd-team-name">${game[side]}</div>
                ${record ? `<div class="gd-record">${record}</div>` : ''}
            </div>`;
    };
    const where = detailsVenue(game);
    return `
        <div class="gd-hero">
            <div class="gd-kicker">${detailsKickoff(game)}</div>
            <div class="gd-matchup">${team('away')}<div class="gd-vs">@</div>${team('home')}</div>
            ${where ? `<div class="gd-venue">${where}</div>` : ''}
        </div>`;
}

/**
 * A spread box: tap the favourite, then the points, typed or moved half a
 * point at a time. `field` is 'solo' or a podcast field.
 */
function spreadControlHtml(game, week, field, draft, { compact = false, disabled = false } = {}) {
    disabled ||= !guessState.picker;   // nobody chosen to guess as
    const key = pickKey(game);
    const fav = side => {
        const team = game[side];
        const on = draft.favorite === side;
        return `<button type="button" class="spread-fav-btn${on ? ' active' : ''}" data-side="${side}" aria-pressed="${on}"
            title="${team} favoured"${disabled ? ' disabled' : ''}>${compact
            // Logo only, to fit four rows; its abbreviation if the logo fails.
            ? `<img src="${getTeamLogo(team)}" alt="${getTeamAbbreviation(team)}" onerror="this.replaceWith(this.alt)">`
            : `<img src="${getTeamLogo(team)}" alt="" onerror="this.remove()"><span>${getTeamAbbreviation(team)}</span>`}</button>`;
    };
    const points = parseSpreadText(draft.text);
    const label = PODCAST_FIELDS.find(p => p.field === field)?.short || 'Your';
    return `<div class="spread-control${compact ? ' compact' : ''}" data-week="${week}" data-key="${key}" data-field="${field}">
        <div class="spread-favs" role="group" aria-label="Favourite">${fav('away')}${fav('home')}</div>
        <div class="spread-stepper">
            <button type="button" class="spread-step" data-step="-0.5" aria-label="Half a point less"${disabled ? ' disabled' : ''}>&#9660;</button>
            <input type="text" class="spread-text${Number.isNaN(points) ? ' invalid' : ''}" inputmode="decimal" autocomplete="off"
                placeholder="&ndash;" value="${draft.text}" aria-label="${label} spread: ${game.away} at ${game.home}"${disabled ? ' disabled' : ''}>
            <button type="button" class="spread-step" data-step="0.5" aria-label="Half a point more"${disabled ? ' disabled' : ''}>&#9650;</button>
        </div>
    </div>`;
}

/**
 * A solo card's bottom: the box and Submit. Once submitted the box stays,
 * locked on the guess, and the line is revealed where Submit was (the
 * owner's ask), so the guess and the line sit one above the other.
 */
function soloControlsHtml(game, week, editable) {
    const key = pickKey(game);
    const entry = guessState.weeks[week]?.solo?.[key];
    if (entry) {
        const off = guessOff(entry.guess, entry.line);
        return `<div class="guess-steps"><span>Pick the favourite, then the spread</span></div>
        ${spreadControlHtml(game, week, 'solo', draftFromValue(entry.guess), { disabled: true })}
        <div class="guess-reveal guess-reveal-inline">
            <div><span>The line</span><strong>${formatGuess(game, entry.line)}</strong></div>
            <div class="guess-reveal-off ${guessOffBand(off)}"><span>Off by</span><strong>${off === 0 ? 'Exact' : off}</strong></div>
        </div>`;
    }
    if (!editable) return '<p class="as-is-note">Not guessed.</p>';
    const id = `${week}|${key}`;
    const { draft } = soloDraft(week, key);
    const busy = guessState.submitting.has(id);
    const error = guessState.errors.get(id);
    return `<div class="guess-steps"><span>Pick the favourite, then the spread</span></div>
        ${spreadControlHtml(game, week, 'solo', draft, { disabled: busy })}
        <button type="button" class="guess-submit" data-submit="${key}"${draftValue(draft) === undefined || draftValue(draft) === null || busy || !guessState.picker ? ' disabled' : ''}>${busy ? 'Revealing&hellip;' : 'Submit &amp; reveal the line'}</button>
        ${error ? `<p class="guess-error">${error}</p>` : ''}`;
}

/** A podcast card's bottom: a row for you, Sal, Bill and the line read out; the closest to the line marked. */
function podcastControlsHtml(game, week) {
    const key = pickKey(game);
    const row = podcastRow(week, key);
    const rows = PODCAST_FIELDS.map(p => {
        const draft = guessState.drafts.get(`${week}|${key}|${p.field}`) || draftFromValue(row[p.field]);
        return `<div class="podcast-entry${p.field === 'line' ? ' podcast-line' : ''}" data-field="${p.field}">
            <span class="podcast-who">${podcastPlayerName(p, true)}</span>
            ${spreadControlHtml(game, week, p.field, draft, { compact: true })}
            <span class="podcast-result"></span>
        </div>`;
    }).join('');
    return `<div class="podcast-entries">${rows}</div>`;
}

/** Mark each row of a podcast card: points off, and +1 for whoever took the game. */
function updatePodcastCard(card, week, key) {
    const row = podcastRow(week, key);
    const winners = podcastGameWinners(row) || [];
    card.querySelectorAll('.podcast-entry').forEach(entry => {
        const field = entry.dataset.field;
        const result = entry.querySelector('.podcast-result');
        const won = winners.includes(field);
        entry.classList.toggle('won', won);
        const pending = needsFavorite(guessState.drafts.get(`${week}|${key}|${field}`));
        entry.querySelector('.spread-control')?.classList.toggle('needs-fav', pending);
        result.classList.toggle('needs', pending);
        if (pending) { result.innerHTML = 'Tap the favourite to save'; return; }
        if (field === 'line') { result.innerHTML = ''; return; }
        const off = guessOff(row[field], row.line);
        result.innerHTML = off === null ? '' : `${won ? '<strong>+1</strong> &middot; ' : ''}${formatOff(off)}`;
    });
}

function guessCardHtml(game, controls) {
    return `<article class="guess-card" data-key="${pickKey(game)}">
        ${guessHeroHtml(game)}
        <div class="guess-card-body">
            <div class="guess-controls">${controls}</div>
        </div>
    </article>`;
}

/**
 * Which week the tab shows. It is almost always the current one (the owner:
 * "you're always going to be just guessing for the current week"), so it is
 * not a control box of its own: the week's name in the banner's kicker is a
 * quiet dropdown, there only to look back at an earlier week. With one week
 * to show it is plain text.
 */
function guessWeekSelectHtml(weeks, week) {
    if (!weeks || weeks.length < 2) return historyWeekName(week);
    return `<span class="guess-kicker-week"><select id="guess-week-select" aria-label="Week">${weeks.map(w =>
        `<option value="${w}"${w === week ? ' selected' : ''}>${historyWeekName(w)}</option>`).join('')}</select></span>`;
}

// --- the banner ----------------------------------------------------------------
//
// December 2026, the owner's pick of three layouts ("the header area is very
// underwhelming"): a black banner like the site header and every game card
// under it - green kicker, "GUESS THE LINES", the two modes, and the week's
// numbers in large type along its bottom. In podcast mode the bottom strip is
// the week's scoreboard, and it stays in view under the tabs as the cards
// scroll, as the table it replaced did. The week and "Guessing as" are small
// and inside it: a bar of Make Picks' boxes under it was tried and judged
// too big for controls that rarely change.

/** The banner: kicker (the week and a status), title, how to play, the modes and who is guessing, then the bottom strip. */
function guessBannerHtml({ weeks = null, week = null, status, sub, stats }) {
    const mode = guessState.mode;
    const kicker = week === null ? status : [guessWeekSelectHtml(weeks, week), status].filter(Boolean).join(' &middot; ');
    return `<div class="guess-banner">
            <div class="guess-banner-top">
                <div class="guess-banner-text">
                    <div class="guess-banner-kicker">${kicker}</div>
                    <h2 class="guess-banner-title">Guess the Lines</h2>
                    <p class="guess-banner-sub">${sub}</p>
                </div>
                <div class="guess-banner-side">
                    <div class="subtab-track guess-modes" role="group" aria-label="How to play">
                        <button class="subtab${mode === 'solo' ? ' active' : ''}" data-guess-mode="solo">Solo</button>
                        <button class="subtab${mode === 'podcast' ? ' active' : ''}" data-guess-mode="podcast"><span class="guess-mode-long">With Bill Simmons podcast</span><span class="guess-mode-short">With BS Pod</span></button>
                    </div>
                    ${guessPersonSelectHtml()}
                </div>
            </div>
        </div>${stats}`;
}

/** A number on the banner's bottom strip. */
function guessBannerStat(label, value, extra = '', statClass = '') {
    return `<div class="guess-banner-stat${statClass}"><div class="guess-banner-label">${label}</div><div class="guess-banner-num${extra}">${value}</div></div>`;
}

// --- the order of the cards ----------------------------------------------------
//
// Finished games at the top, the rest below, each part by kickoff. Finished
// is submitted (solo) or scored, the line read out and two guesses in
// (podcast). A game that finishes moves GUESS_SETTLE_MS later, sliding to
// its place; a full draw puts every card where it belongs at once.

function guessGameDone(mode, week, key) {
    if (mode === 'solo') return !!guessState.weeks[week]?.solo?.[key];
    return podcastGameWinners(podcastRow(week, key)) !== null;
}

/** The games in card order for a full draw, marking each finished one settled. */
function orderGuessGames(mode, week, games) {
    for (const game of games) {
        const id = `${mode}|${week}|${pickKey(game)}`;
        if (guessGameDone(mode, week, pickKey(game))) guessState.settled.add(id);
        else guessState.settled.delete(id);
    }
    const settled = game => guessState.settled.has(`${mode}|${week}|${pickKey(game)}`);
    return [...games.filter(settled), ...games.filter(g => !settled(g))];
}

/** A game's state may have changed: once it has held for GUESS_SETTLE_MS, move its card. */
function scheduleGuessSettle(mode, week, key) {
    const id = `${mode}|${week}|${key}`;
    clearTimeout(guessSettleTimers.get(id));
    guessSettleTimers.delete(id);
    if (guessGameDone(mode, week, key) === guessState.settled.has(id)) return;
    guessSettleTimers.set(id, setTimeout(() => {
        guessSettleTimers.delete(id);
        if (guessGameDone(mode, week, key)) guessState.settled.add(id);
        else guessState.settled.delete(id);
        const list = document.querySelector(`#guess-content .guess-cards[data-week="${week}"]`);
        if (list && guessState.mode === mode) placeGuessCards(list, mode, week);
    }, GUESS_SETTLE_MS));
}

/**
 * Put the cards in order, sliding each one that moves from where it was
 * (measure, move, then animate from the old place). The card holding the
 * cursor is never taken out of the page - that would close a phone's
 * keyboard - so the others are moved around it instead.
 */
function placeGuessCards(list, mode, week) {
    const cards = [...list.querySelectorAll(':scope > .guess-card')];
    const byKey = new Map(cards.map(c => [c.dataset.key, c]));
    const order = orderOfKeys(mode, week, [...byKey.keys()]);
    const before = new Map(cards.map(c => [c, c.getBoundingClientRect()]));
    const focused = cards.find(c => c.contains(document.activeElement));
    const at = focused ? order.indexOf(focused.dataset.key) : order.length;
    order.slice(0, at).forEach(k => list.insertBefore(byKey.get(k), focused || null));
    order.slice(at + 1).forEach(k => list.appendChild(byKey.get(k)));
    for (const c of cards) {
        const was = before.get(c), now = c.getBoundingClientRect();
        const dx = was.left - now.left, dy = was.top - now.top;
        if (!dx && !dy) continue;
        c.style.transition = 'none';
        c.style.transform = `translate(${dx}px, ${dy}px)`;
        requestAnimationFrame(() => requestAnimationFrame(() => {
            c.style.transition = 'transform 450ms ease';
            c.style.transform = '';
        }));
    }
}

/** Keys in card order, from the settled set and kickoff - without touching the set, as orderGuessGames does. */
function orderOfKeys(mode, week, keys) {
    const games = [...getGamesForWeek(week)].filter(g => keys.includes(pickKey(g)))
        .sort((a, b) => Date.parse(a.kickoff || 0) - Date.parse(b.kickoff || 0));
    const settled = game => guessState.settled.has(`${mode}|${week}|${pickKey(game)}`);
    return [...games.filter(settled), ...games.filter(g => !settled(g))].map(pickKey);
}

// --- solo --------------------------------------------------------------------

/**
 * The week so far, along the banner's bottom: submitted, exact, wrong
 * favourites, points off, per game. A desktop shows the five in a row; a
 * phone shows submitted, points off and per game, with the two counts as one
 * smaller line under them (`.guess-banner-counts`, the owner's pick, December
 * 2026). CSS chooses.
 */
function soloSummaryHtml(week, editable, gameCount) {
    const { off, games: n, exact, wrongFavorite } = soloWeekScore(guessState.weeks[week]?.solo);
    const exactText = n ? exact : '&ndash;';
    const wrongText = n ? wrongFavorite : '&ndash;';
    return guessBannerStat('Submitted', `${n}<small> / ${editable ? gameCount : n}</small>`)
        + guessBannerStat('Exact picks', exactText, '', ' guess-banner-stat-count')
        + guessBannerStat('Favorites incorrect', wrongText, '', ' guess-banner-stat-count')
        + guessBannerStat('Points off', n ? off : '&ndash;')
        + guessBannerStat('Per game', n ? (off / n).toFixed(1) : '&ndash;', n ? ' good' : '')
        + `<div class="guess-banner-counts"><span><b>${exactText}</b> exact picks</span><span><b>${wrongText}</b> favorites incorrect</span></div>`;
}

const SOLO_HOW_TO = 'Pick each game&rsquo;s favourite and the spread, then submit: the real line is revealed and you see how close you were.';

/** Solo: a card per game; a submitted game shows the line it met and how far off. */
async function soloHtml() {
    const open = guessState.openWeek;
    const played = Object.keys(guessState.weeks).map(Number).filter(w => guessState.weeks[w].solo);
    const weeks = [...new Set([...(open !== null ? [open] : []), ...played])].sort((a, b) => b - a);
    if (!weeks.includes(guessState.viewWeek.solo)) guessState.viewWeek.solo = weeks[0] ?? null;
    const week = guessState.viewWeek.solo;

    if (week === null) {
        return {
            banner: guessBannerHtml({
                status: 'Solo opens when Sunday night&rsquo;s game ends',
                sub: `${SOLO_HOW_TO} Open from the end of Sunday night&rsquo;s game until Monday night&rsquo;s ends.`,
                stats: ''
            }),
            body: ''
        };
    }
    const editable = week === open;
    const solo = guessState.weeks[week]?.solo || {};
    const games = orderGuessGames('solo', week, (await guessGamesFor(week)).filter(g => editable || pickKey(g) in solo));
    const cards = games.map(game => guessCardHtml(game, soloControlsHtml(game, week, editable))).join('');

    return {
        banner: guessBannerHtml({
            weeks, week, status: editable ? '' : 'Closed',
            sub: SOLO_HOW_TO,
            stats: `<div class="guess-banner-stats" id="guess-solo-summary" data-games="${games.length}" data-editable="${editable}">${soloSummaryHtml(week, editable, games.length)}</div>`
        }),
        body: `<div class="guess-cards" data-week="${week}">${cards || '<p class="as-is-note">No games found for this week yet.</p>'}</div>`
    };
}

/** Redraw one solo card's controls and the week's count, in place. */
function refreshSoloCard(week, key) {
    const card = document.querySelector(`#guess-content .guess-card[data-key="${key}"]`);
    const game = guessGameByKey(week, key);
    if (card && game) card.querySelector('.guess-controls').innerHTML = soloControlsHtml(game, week, week === guessState.openWeek);
    const summary = document.getElementById('guess-solo-summary');
    if (summary) summary.innerHTML = soloSummaryHtml(week, summary.dataset.editable === 'true', Number(summary.dataset.games));
}

async function submitSoloGuess(week, key) {
    const id = `${week}|${key}`;
    const guess = draftValue(soloDraft(week, key).draft);
    if (guess === undefined || guess === null || guessState.submitting.has(id)) return;
    guessState.submitting.add(id);
    guessState.errors.delete(id);
    refreshSoloCard(week, key);
    try {
        const data = await postGuess({ picker: guessState.picker, mode: 'solo', week, game: key, guess });
        ((guessState.weeks[week] ||= {}).solo ||= {})[key] = data.entry;
        scheduleGuessSettle('solo', week, key);
        guessState.drafts.delete(`${id}|solo`);
        writeSoloDraft(week, key, null);
    } catch (error) {
        // Already submitted on another device: show that one.
        if (error.data?.entry) {
            ((guessState.weeks[week] ||= {}).solo ||= {})[key] = error.data.entry;
            guessState.drafts.delete(`${id}|solo`);
            writeSoloDraft(week, key, null);
        } else {
            guessState.errors.set(id, `Not submitted: ${error.message}`);
            if (/not open/.test(error.message)) loadGuessTheLines();
        }
    } finally {
        guessState.submitting.delete(id);
    }
    refreshSoloCard(week, key);
}

// --- podcast -----------------------------------------------------------------

const PODCAST_PLACES = ['1st', '2nd', '3rd'];

/**
 * The week's scoreboard, live: a tile each for you, Sal and Bill along the
 * banner's bottom, best first, the leader marked. It stays in view under the
 * tabs as the cards scroll and is redrawn on every entry, so it moves as the
 * show goes.
 */
function podcastBoardHtml(score) {
    const leaders = podcastWeekWinners(score);
    const better = (a, b) => score[b.field].points - score[a.field].points || score[a.field].off - score[b.field].off;
    const order = [...PODCAST_PLAYERS].sort(better);
    const tiles = order.map(p => {
        const s = score[p.field];
        const lead = leaders.includes(p.field) && s.points > 0;
        // Level on points and points off share a place.
        const place = order.filter(o => better(o, p) < 0).length;
        return `<div class="guess-board-player${lead ? ' lead' : ''}">
                <div class="guess-board-who"><span><span class="guess-board-long">${podcastPlayerName(p)}</span><span class="guess-board-short">${podcastPlayerName(p, true)}</span></span>${s.games ? `<span>${PODCAST_PLACES[place]}</span>` : ''}</div>
                <div class="guess-banner-num">${s.points}<small> pts</small></div>
                <div class="guess-board-off">${s.games ? `<span class="guess-board-games">${gamesCount(s.games)} &middot; </span>${s.off} off` : 'None scored'}</div>
            </div>`;
    }).join('');
    return `<div class="guess-board">${tiles}</div>
        <p class="guess-board-note">${score.scored ? `${gamesCount(score.scored)} scored` : 'Nothing scored yet'}${guessState.status ? ` &middot; ${guessState.status}` : ''}</p>`;
}

/** Podcast: a card per game with your guess, Sal's, Bill's and the line read out. */
async function podcastHtml() {
    const current = podcastWeek();
    const played = Object.keys(guessState.weeks).map(Number).filter(w => guessState.weeks[w].podcast);
    // Every week of the season so far, so any week's episode can be chosen.
    const weeks = [...new Set([...Array.from({ length: current }, (_, i) => i + 1), ...played])].sort((a, b) => b - a);
    if (!weeks.includes(guessState.viewWeek.podcast)) guessState.viewWeek.podcast = current;
    const week = guessState.viewWeek.podcast;
    const games = orderGuessGames('podcast', week, await guessGamesFor(week));
    const cards = games.map(game => guessCardHtml(game, podcastControlsHtml(game, week))).join('');

    return {
        banner: guessBannerHtml({
            weeks, week, status: 'With the Bill Simmons podcast',
            sub: 'Enter your guess, the hosts&rsquo; guesses and the line they read out. Closest to that line gets a point, a tie gives each a point, stale line or not.',
            stats: `<div class="guess-banner-stats guess-banner-board" id="podcast-live">${podcastBoardHtml(podcastWeekScore(podcastRows(week)))}</div>`
        }),
        body: `<div id="podcast-episode-slot"></div>
        <div class="guess-cards" data-week="${week}">${cards || '<p class="as-is-note">No games found for this week yet.</p>'}</div>`
    };
}

/** The week's scoreboard, in place. */
function refreshPodcastScores(week) {
    const live = document.getElementById('podcast-live');
    if (live) live.innerHTML = podcastBoardHtml(podcastWeekScore(podcastRows(week)));
}

/** Change one podcast field and save the game's row once the typing stops. */
function setPodcastField(week, key, field, value) {
    const podcast = ((guessState.weeks[week] ||= {}).podcast ||= {});
    const row = (podcast[key] ||= {});
    if (value === null) delete row[field];
    else row[field] = value;
    if (Object.keys(row).length === 0) delete podcast[key];
    const id = `${week}|${key}`;
    const picker = guessState.picker;
    clearTimeout(podcastSaveTimers.get(id)?.timeout);
    guessState.status = 'Saving&hellip;';
    // The row is read when the save runs, so it must still be this picker's
    // season: setGuessPerson runs every waiting save before it switches.
    const save = async () => {
        podcastSaveTimers.delete(id);
        if (guessState.picker !== picker) return;
        // Your solo guess goes with the row when it stands in for yours.
        const current = podcastRow(week, key);
        try {
            await postGuess({ picker, mode: 'podcast', week, game: key,
                ...Object.fromEntries(PODCAST_FIELDS.map(p => [p.field, current[p.field] ?? null])) });
            guessState.status = podcastSaveTimers.size ? 'Saving&hellip;' : 'Saved';
        } catch (error) {
            guessState.status = `Not saved: ${error.message}`;
        }
        if (currentCategory === 'guess' && guessState.mode === 'podcast') refreshPodcastScores(guessState.viewWeek.podcast);
    };
    podcastSaveTimers.set(id, { timeout: setTimeout(save, GUESS_SAVE_DEBOUNCE_MS), save });
}

// --- the tab -----------------------------------------------------------------

/** "Guessing as": whose guesses the tab shows and saves, on this device. */
function guessPersonSelectHtml() {
    const person = guessState.picker;
    const options = guessPeople().map(p =>
        `<option value="${p}"${p === person ? ' selected' : ''}>${p}</option>`).join('');
    return `<label class="page-pill guess-as"><span class="pill-label">Guessing as:</span>
        <span class="plain-select"><select id="guess-as-select"${person ? '' : ' class="needs-choice"'}>${person ? '' : '<option value="" selected>Choose&hellip;</option>'}${options}</select></span>
    </label>`;
}

async function renderGuessTab() {
    const root = document.getElementById('guess-content');
    if (!root) return;
    // Nobody chosen yet: the page is there to look at, every box locked, until
    // someone is chosen (the owner's ask; it used to show nothing but this note).
    const locked = !guessState.picker
        ? '<p class="guess-choose-note">&#128274; Choose who is guessing to play.</p>'
        : '';
    const mode = guessState.mode;
    const view = mode === 'podcast' ? await podcastHtml() : await soloHtml();
    root.innerHTML = `${view.banner}${locked}${view.body}`;
    if (mode === 'podcast') {
        const week = guessState.viewWeek.podcast;
        root.querySelectorAll('.guess-card').forEach(card => updatePodcastCard(card, week, card.dataset.key));
        placePodcastEpisode();
        loadPodcastEpisodes().then(placePodcastEpisode);
    }
}

// --- the week's episode ------------------------------------------------------
//
// The Bill Simmons Podcast's public feed answers a browser directly (it
// allows any origin), so no worker is involved. Every Guess the Lines episode
// of the season is in it (the title says so), and the podcast tab shows the
// one for the week on screen, so choosing a week changes the episode too.
// Its description lists the segment's start, "(01:23:42) Guess the Lines
// Week 9", which names the week and is where the play button starts. An
// episode that lists no segment (2026 week 2's) takes its week from its date:
// the first week to kick off after it came out. The hosts' guesses are not
// in the feed: those are still typed in.

const PODCAST_FEED_URL = 'https://feeds.megaphone.fm/the-bill-simmons-podcast';
const PODCAST_EPISODE_TTL_MS = 60 * 60 * 1000;
let podcastEpisodes = null;           // this season's, newest first: { title, published, audio, start, startLabel, week, artwork }
let podcastEpisodesAt = 0;
let podcastEpisodesLoading = null;
const podcastEpisodeEls = new Map();  // audio URL -> card, kept across redraws so playback carries on

function podcastTextOf(item, tag) {
    const match = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
    if (!match) return '';
    return match[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
        .replace(/<[^>]*>/g, ' ')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ').trim();
}

/** The feed's itunes:duration, "6824" or "1:53:44", in seconds; null if absent. */
function podcastDurationSeconds(text) {
    if (!/^\d+(:\d{1,2}){0,2}$/.test(text || '')) return null;
    return podcastTimestampSeconds(text);
}

/** "01:23:42" or "23:42" in seconds. */
function podcastTimestampSeconds(text) {
    return text.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
}

/**
 * The show's artwork: the feed has one for the podcast, not one an episode.
 * Its host (imgix) resizes on request, so the 3000px original is asked for
 * at 192px (about 8 KB). Null unless it is https.
 */
function podcastArtwork(xml) {
    const channel = String(xml).split(/<item[\s>]/i)[0];
    const href = channel.match(/<itunes:image[^>]*\bhref="([^"]+)"/i)?.[1]?.replace(/&amp;/g, '&');
    if (!href || !/^https:\/\//.test(href)) return null;
    try {
        const url = new URL(href);
        if (/imgix\.net$/.test(url.hostname)) {
            ['max-w', 'max-h'].forEach(p => url.searchParams.delete(p));
            url.searchParams.set('w', '192');
            url.searchParams.set('h', '192');
            url.searchParams.set('fit', 'crop');
        }
        return url.toString();
    } catch {
        return null;
    }
}

/**
 * Every Guess the Lines episode in the feed's XML published from `since`
 * (ms) on, newest first. The feed is newest first too, so reading stops at
 * the first older item: it holds every episode back to 2013.
 */
function parseGuessEpisodes(xml, since = -Infinity) {
    const artwork = podcastArtwork(xml);
    const episodes = [];
    for (const item of String(xml).split(/<item[\s>]/i).slice(1)) {
        const published = Date.parse(podcastTextOf(item, 'pubDate'));
        if (Number.isFinite(published) && published < since) break;
        const title = podcastTextOf(item, 'title');
        if (!/guess the lines/i.test(title)) continue;
        const description = podcastTextOf(item, 'description');
        const segment = description.match(/\((\d{1,2}:\d{2}(?::\d{2})?)\)\s*Guess the Lines(?:\s+(?:for\s+)?Week\s+(\d+))?/i);
        const audio = item.match(/<enclosure[^>]*\burl="([^"]+)"/i)?.[1]?.replace(/&amp;/g, '&') || null;
        episodes.push({
            title,
            published: Number.isFinite(published) ? published : null,
            audio: audio && /^https:\/\//.test(audio) ? audio : null,
            start: segment ? podcastTimestampSeconds(segment[1]) : null,
            startLabel: segment ? segment[1].replace(/^0(?=\d:)/, '') : null,
            week: segment?.[2] ? Number(segment[2]) : null,
            duration: podcastDurationSeconds(podcastTextOf(item, 'itunes:duration')),
            artwork,
        });
    }
    return episodes;
}

/** The newest Guess the Lines episode in the feed's XML, or null. */
function parseGuessEpisode(xml) {
    return parseGuessEpisodes(xml)[0] ?? null;
}

/**
 * The week an episode guesses: the one its description names, else the
 * first week to kick off after it came out. `firstKickoffs[w]` is week w's
 * first kickoff in ms (missing for a week not loaded).
 */
function podcastEpisodeWeek(episode, firstKickoffs) {
    if (episode.week) return episode.week;
    if (!episode.published) return null;
    for (let week = 1; week < firstKickoffs.length; week++) {
        if (firstKickoffs[week] > episode.published) return week;
    }
    return null;
}

/** This season's episode for a week, or null. */
function podcastEpisodeFor(week) {
    if (!podcastEpisodes) return null;
    const firstKickoffs = [];
    for (let w = 1; w <= LAST_PLAYOFF_WEEK; w++) {
        const kickoffs = getGamesForWeek(w).map(g => Date.parse(g.kickoff)).filter(Number.isFinite);
        if (kickoffs.length) firstKickoffs[w] = Math.min(...kickoffs);
    }
    // Newest first, so a week with two (a repost) shows the latest.
    return podcastEpisodes.find(e => podcastEpisodeWeek(e, firstKickoffs) === week) || null;
}

/** This season's episodes: from this device's copy for an hour, else the feed. */
async function loadPodcastEpisodes() {
    if (podcastEpisodes && Date.now() - podcastEpisodesAt < PODCAST_EPISODE_TTL_MS) return podcastEpisodes;
    if (!podcastEpisodes) {
        try {
            const saved = JSON.parse(localStorage.getItem('guessEpisodes') || 'null');
            if (saved?.season === CURRENT_SEASON && Array.isArray(saved.episodes)) {
                podcastEpisodes = saved.episodes;
                podcastEpisodesAt = saved.at;
                if (Date.now() - saved.at < PODCAST_EPISODE_TTL_MS) return podcastEpisodes;
            }
            localStorage.removeItem('guessEpisode');   // the one-episode copy this replaced
        } catch {}
    }
    podcastEpisodesLoading ||= (async () => {
        try {
            const response = await fetch(PODCAST_FEED_URL);
            if (!response.ok) throw new Error(`feed answered ${response.status}`);
            // The season starts on July 1st, as CURRENT_SEASON does.
            const episodes = parseGuessEpisodes(await response.text(), Date.UTC(CURRENT_SEASON, 6, 1));
            podcastEpisodes = episodes;
            podcastEpisodesAt = Date.now();
            try {
                localStorage.setItem('guessEpisodes', JSON.stringify({ at: podcastEpisodesAt, season: CURRENT_SEASON, episodes }));
            } catch {}
        } catch (error) {
            console.warn('[Guess] Could not load the podcast feed:', error.message);
        } finally {
            podcastEpisodesLoading = null;
        }
        return podcastEpisodes;
    })();
    return podcastEpisodesLoading;
}

function podcastEscape(text) {
    return String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** Seconds as "1:23:42" or "52:19". */
function podcastClock(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}

const PODCAST_ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>',
    // A thin ring open at the top, an arrowhead into the gap, the seconds
    // inside; forward is the ring mirrored.
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5.57A8 8 0 1 1 6.86 6.37" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M12.4 5.57 16.2 3.55v4.04z" fill="currentColor"/><text x="12" y="15.3" text-anchor="middle" font-size="7.4" font-weight="800" font-family="inherit" fill="currentColor">15</text></svg>',
    forward: '<svg viewBox="0 0 24 24" aria-hidden="true"><g transform="matrix(-1 0 0 1 24 0)"><path d="M16 5.57A8 8 0 1 1 6.86 6.37" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M12.4 5.57 16.2 3.55v4.04z" fill="currentColor"/></g><text x="12" y="15.3" text-anchor="middle" font-size="7.4" font-weight="800" font-family="inherit" fill="currentColor">15</text></svg>',
};

/**
 * An episode's card, built once and moved into each redraw. Drawn like a
 * podcast app's embedded player (the owner's reference was Spotify's): the
 * artwork on the left; the title, the show and a pill button beside it; and
 * a row of back 15, the progress bar, forward 15, the time left and a round
 * play button. The browser's own audio controls are hidden: these drive it.
 */
function podcastEpisodeCard(episode) {
    if (!episode?.audio) return null;
    if (podcastEpisodeEls.has(episode.audio)) return podcastEpisodeEls.get(episode.audio);
    const el = document.createElement('div');
    el.className = 'podcast-episode';
    el.dataset.audio = episode.audio;
    const day = episode.published
        ? new Date(episode.published).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
        : '';
    const segment = episode.start !== null
        ? `Guess the Lines${episode.week ? ` Week ${episode.week}` : ''} starts at ${episode.startLabel}`
        : 'The episode does not list where Guess the Lines starts';
    el.innerHTML = `
        ${episode.artwork ? `<img class="podcast-episode-art" src="${podcastEscape(episode.artwork)}" alt="The Bill Simmons Podcast" width="136" height="136" onerror="this.remove()">` : ''}
        <div class="podcast-episode-info">
            <div class="podcast-episode-title" title="${podcastEscape(episode.title)}">${podcastEscape(episode.title)}</div>
            <div class="podcast-episode-show">The Bill Simmons Podcast${day ? ` &middot; ${day}` : ''}</div>
            <div class="podcast-episode-segment">${segment}</div>
            ${episode.start !== null ? '<button type="button" class="podcast-episode-jump">Play from Guess the Lines</button>' : ''}
        </div>
        <div class="podcast-episode-controls">
            <button type="button" class="podcast-episode-skip" data-skip="-15" aria-label="Back 15 seconds">${PODCAST_ICONS.back}</button>
            <input type="range" class="podcast-episode-seek" min="0" max="${episode.duration || 0}" step="1" value="0" aria-label="Position in the episode">
            <button type="button" class="podcast-episode-skip" data-skip="15" aria-label="Forward 15 seconds">${PODCAST_ICONS.forward}</button>
            <span class="podcast-episode-time">${episode.duration ? podcastClock(episode.duration) : ''}</span>
            <button type="button" class="podcast-episode-play" aria-label="Play">${PODCAST_ICONS.play}</button>
        </div>
        <audio preload="none" src="${podcastEscape(episode.audio)}"></audio>`;
    const audio = el.querySelector('audio');
    const seek = el.querySelector('.podcast-episode-seek');
    const time = el.querySelector('.podcast-episode-time');
    const play = el.querySelector('.podcast-episode-play');
    const length = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : episode.duration || 0);

    // The bar and the time left follow the audio; the bar's filled part is
    // drawn from --progress.
    let dragging = false;
    const draw = () => {
        const total = length();
        if (total && Number(seek.max) !== Math.round(total)) seek.max = Math.round(total);
        if (!dragging) seek.value = audio.currentTime;
        seek.style.setProperty('--progress', total ? `${(Number(seek.value) / total) * 100}%` : '0%');
        time.textContent = total ? podcastClock(total - Number(seek.value)) : '';
    };
    const drawPlaying = () => {
        const playing = !audio.paused;
        play.innerHTML = playing ? PODCAST_ICONS.pause : PODCAST_ICONS.play;
        play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        el.classList.toggle('playing', playing);
    };
    ['timeupdate', 'loadedmetadata', 'durationchange', 'seeked'].forEach(e => audio.addEventListener(e, draw));
    ['play', 'pause', 'ended'].forEach(e => audio.addEventListener(e, drawPlaying));
    audio.addEventListener('waiting', () => el.classList.add('buffering'));
    ['playing', 'pause', 'canplay'].forEach(e => audio.addEventListener(e, () => el.classList.remove('buffering')));

    // A position chosen before the audio has loaded waits for it.
    const goTo = seconds => {
        const set = () => { audio.currentTime = Math.min(length() || Infinity, Math.max(0, seconds)); draw(); };
        if (audio.readyState >= 1) set();
        else audio.addEventListener('loadedmetadata', set, { once: true });
    };
    const start = () => audio.play().catch(error => console.warn('[Guess] Could not play the episode:', error.message));
    const skip = seconds => {
        if (audio.readyState < 1) return;
        goTo(audio.currentTime + seconds);
    };

    play.addEventListener('click', () => (audio.paused ? start() : audio.pause()));
    el.querySelectorAll('.podcast-episode-skip').forEach(button =>
        button.addEventListener('click', () => skip(Number(button.dataset.skip))));
    seek.addEventListener('input', () => {
        dragging = true;
        seek.style.setProperty('--progress', `${(Number(seek.value) / (length() || 1)) * 100}%`);
        time.textContent = length() ? podcastClock(length() - Number(seek.value)) : '';
    });
    seek.addEventListener('change', () => {
        dragging = false;
        goTo(Number(seek.value));
        if (audio.readyState < 1) start();
    });
    el.querySelector('.podcast-episode-jump')?.addEventListener('click', () => {
        goTo(episode.start);
        start();
    });

    // The phone's lock screen and notification: the episode playing, with the
    // show's artwork, and the same 15 seconds either way.
    audio.addEventListener('play', () => {
        // One episode at a time: starting this one stops any other.
        podcastEpisodeEls.forEach(other => {
            const otherAudio = other.querySelector('audio');
            if (otherAudio !== audio && !otherAudio.paused) otherAudio.pause();
        });
        if (!('mediaSession' in navigator)) return;
        try {
            if (typeof MediaMetadata !== 'undefined') {
                navigator.mediaSession.metadata = new MediaMetadata({
                    title: episode.title,
                    artist: 'The Bill Simmons Podcast',
                    artwork: episode.artwork ? [{ src: episode.artwork, sizes: '192x192', type: 'image/jpeg' }] : [],
                });
            }
            navigator.mediaSession.setActionHandler('seekbackward', () => skip(-15));
            navigator.mediaSession.setActionHandler('seekforward', () => skip(15));
        } catch {}
    });
    draw();
    podcastEpisodeEls.set(episode.audio, el);
    return el;
}

/**
 * Put the week on screen's episode in the podcast tab's slot, or say there
 * is none yet. The same element is moved in on every redraw (in the same
 * task as the redraw), so an episode that is playing keeps playing while
 * guesses are typed and the tab reloads. Choosing another week takes it out
 * of the page, which stops it; coming back to that week finds it where it
 * was left.
 */
function placePodcastEpisode() {
    const slot = document.getElementById('podcast-episode-slot');
    if (!slot) return;
    const week = guessState.viewWeek.podcast;
    const card = podcastEpisodeCard(podcastEpisodeFor(week));
    if (card) {
        if (card.parentNode !== slot) slot.replaceChildren(card);
    } else if (podcastEpisodes && !slot.querySelector('.podcast-episode-none')) {
        slot.innerHTML = `<p class="as-is-note podcast-episode-none">No Guess the Lines episode for Week ${week} yet.</p>`;
    }
}

/**
 * A spread box changed: keep what was typed, and act on it - a solo box
 * turns Submit on or off, a podcast box saves and rescores. Nothing here
 * redraws the box itself, so the cursor stays where it is.
 */
function spreadControlChanged(control) {
    if (!guessState.picker) return;
    const week = Number(control.dataset.week), key = control.dataset.key, field = control.dataset.field;
    const input = control.querySelector('.spread-text');
    const favorite = control.querySelector('.spread-fav-btn.active')?.dataset.side || null;
    const draft = { favorite, text: input.value };
    guessState.drafts.set(`${week}|${key}|${field}`, draft);
    input.classList.toggle('invalid', Number.isNaN(parseSpreadText(draft.text)));
    control.classList.toggle('needs-fav', needsFavorite(draft));
    const value = draftValue(draft);
    const card = control.closest('.guess-card');

    if (field === 'solo') {
        writeSoloDraft(week, key, draft);
        const submit = card.querySelector('.guess-submit');
        if (submit) submit.disabled = value === undefined || value === null;
        return;
    }
    // A half-made podcast guess (points, no favourite yet) is left unsaved, and says so.
    if (value === undefined) { updatePodcastCard(card, week, key); return; }
    const stored = guessState.weeks[week]?.podcast?.[key]?.[field];
    if ((stored ?? null) === value) return;
    setPodcastField(week, key, field, value);
    scheduleGuessSettle('podcast', week, key);
    updatePodcastCard(card, week, key);
    refreshPodcastScores(week);
}

/** One set of listeners for the whole tab. */
function setupGuessTab() {
    const root = document.getElementById('guess-content');
    if (!root) return;
    root.addEventListener('click', event => {
        const mode = event.target.closest('[data-guess-mode]');
        if (mode) {
            guessState.mode = mode.dataset.guessMode;
            guessState.status = '';
            try { localStorage.setItem('guessMode', guessState.mode); } catch {}
            renderGuessTab();
            return;
        }
        const submit = event.target.closest('[data-submit]');
        if (submit) {
            submitSoloGuess(Number(submit.closest('.guess-cards').dataset.week), submit.dataset.submit);
            return;
        }
        const control = event.target.closest('.spread-control');
        if (!control) return;
        const fav = event.target.closest('.spread-fav-btn');
        if (fav) {
            control.querySelectorAll('.spread-fav-btn').forEach(b => {
                const on = b === fav;
                b.classList.toggle('active', on);
                b.setAttribute('aria-pressed', String(on));
            });
            spreadControlChanged(control);
            return;
        }
        const step = event.target.closest('.spread-step');
        if (step) {
            const input = control.querySelector('.spread-text');
            const now = parseSpreadText(input.value);
            const base = now === null || Number.isNaN(now) ? 0 : now;
            input.value = favoriteSpreadText(Math.min(GUESS_MAX_POINTS, Math.max(0, base + Number(step.dataset.step))));
            spreadControlChanged(control);
        }
    });
    root.addEventListener('input', event => {
        const control = event.target.closest('.spread-control');
        if (control && event.target.matches('.spread-text')) spreadControlChanged(control);
    });
    // Leaving a box puts what was typed in the favourite's form: "3.5" reads "-3.5".
    root.addEventListener('focusout', event => {
        if (!event.target.matches('.spread-text')) return;
        const points = parseSpreadText(event.target.value);
        if (points === null || Number.isNaN(points)) return;
        const text = favoriteSpreadText(points);
        if (event.target.value !== text) {
            event.target.value = text;
            spreadControlChanged(event.target.closest('.spread-control'));
        }
    });
    // Enter in a solo box submits it.
    root.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || !event.target.matches('.spread-text')) return;
        const submit = event.target.closest('.guess-card')?.querySelector('.guess-submit:not(:disabled)');
        if (submit) submit.click();
    });
    root.addEventListener('change', event => {
        if (event.target.id === 'guess-as-select') {
            setGuessPerson(event.target.value);
            return;
        }
        if (event.target.id === 'guess-week-select') {
            guessState.viewWeek[guessState.mode] = Number(event.target.value);
            guessState.status = '';
            renderGuessTab();
        }
    });
}

// Which pickers have their week's picks open on the as-is table. Kept outside
// the render because that runs on every score poll - without it an open row
// would snap shut every thirty seconds.
const asIsExpanded = new Set();

/** Open or close one picker's week on the as-is table. */
function toggleAsIsDetail(picker) {
    if (!asIsExpanded.delete(picker)) asIsExpanded.add(picker);
    renderAsIsStandings();
}

/**
 * One picker's picks in one category for the current week: what they took, at
 * what line where a line is what is being played, and where each stands.
 *
 * This week only. The table above is a season record, and the reason to open
 * a row is to see what is behind today's movement in it.
 *
 * Blazin' 5 and Line Picks are both against the spread - the first is the
 * starred subset of the second. Straight Up is the winner, and has no line
 * to show. The same rules calculateStatsForWeeks scores by, so a row here
 * always agrees with the table it opened from.
 */
function asIsPickDetail(picker, category = liveSubcategory) {
    const games = getGamesForWeekAndSeason(currentWeek, currentSeason) || [];
    const weekResults = getResultsForWeekAndSeason(currentWeek, currentSeason) || {};
    const picks = getPickerPicksForWeek(currentWeek, picker);
    const straightUp = category === 'winner';

    const rows = games.map(game => {
        const pick = getPicksForGame(picks, game);
        const side = straightUp ? pick.winner : pick.line;
        if (!side) return null;
        if (category === 'blazin' && !pick.blazin) return null;

        const settled = getGameResult(game, weekResults);
        const result = settled || liveProvisionalResult(game);

        // A game in progress is scored as it stands, and said to be so - the
        // same claim the table above makes about the record.
        let outcome;
        if (straightUp) {
            // A tied game in progress has no leader yet: pending, not a push.
            // A tie at full time is a push.
            outcome = { wins: 'win', losses: 'loss', pushes: 'push' }[straightUpOutcome(side, result)]
                || 'pending';
        } else {
            const ats = result ? atsWinnerForPick(game, pick, result) : null;
            outcome = !ats ? 'pending' : ats === 'push' ? 'push' : ats === side ? 'win' : 'loss';
        }
        const label = outcome === 'pending' ? '&ndash;' : outcome.toUpperCase();

        // Time left WITH the quarter ("5:00 Q3"), as on the game cards. The bare
        // clock said nothing about how much game was left, and read "0:00" at
        // half time.
        const status = settled ? 'Final'
            : isGameInProgress(game) ? liveClockLabel(getLiveGameStatus(game))
            : displayGameTime(game);
        const matchup = result
            ? `${game.away} ${result.awayScore} @ ${game.home} ${result.homeScore}`
            : `${game.away} @ ${game.home}`;
        const picked = side === 'away' ? game.away : game.home;
        const line = straightUp ? '' : describeLineForSide(game, side, pick);

        // Same shape as the Team Records detail, down to the class names, so
        // the two read as one thing rather than two takes on it.
        return `
            <div class="game-detail-row outcome-${outcome}${settled || outcome === 'pending' ? '' : ' outcome-provisional'}">
                <span class="game-week">${status}</span>
                <span class="game-matchup">${matchup}</span>
                <span class="game-spread">${line}</span>
                <span class="game-picked">Picked: ${picked}</span>
                <span class="game-outcome"${settled || outcome === 'pending' ? '' : ' title="As it stands"'}>${label}</span>
            </div>`;
    }).filter(Boolean);

    if (picker === COWHERD && category === COWHERD_CATEGORY) {
        cowherdOutsidePicks(currentWeek, currentWeek).forEach(p => {
            const outcome = OUTCOME_LABEL[outsidePickOutcome(p)];
            rows.push(`
            <div class="game-detail-row outcome-${outcome}">
                <span class="game-week">Final</span>
                <span class="game-matchup">${p.matchup}</span>
                <span class="game-spread">${p.side === 'over' ? 'Over' : 'Under'} ${p.line} points</span>
                <span class="game-picked">Picked: ${p.team}</span>
                <span class="game-outcome">${outcome.toUpperCase()}</span>
            </div>`);
        });
    }

    if (rows.length === 0) {
        const what = category === 'blazin' ? 'Blazin&rsquo; 5'
            : straightUp ? 'straight-up' : 'line';
        return `<p class="as-is-no-picks">No ${what} picks for this week.</p>`;
    }
    return rows.join('');
}

/**
 * Places in a standings map, in the order the table draws them.
 *
 * Equal records share a place. Without that, five pickers level on 0-0 get
 * five arbitrary places and the first result of the season reads as a
 * four-place climb.
 */
function rankStandings(rows) {
    const order = getSortedPickers(rows);
    const places = {};
    let place = 0;
    order.forEach((row, i) => {
        // Tied only on the same percentage and the same wins, the order
        // getSortedPickers breaks ties by.
        const same = i > 0 && (row.percentage ?? 0) === (order[i - 1].percentage ?? 0)
            && (row.wins || 0) === (order[i - 1].wins || 0);
        if (!same) place = i + 1;
        places[row.name] = place;
    });
    return places;
}

/**
 * The "as is" table: the Blazin' 5 season standings with games in progress
 * counted at the score they are standing at.
 *
 * Drawn by renderStandingsTable so it keeps the Standings tab's styling and
 * sort, with its own narrower column set - the per-week shape of a season,
 * which is what Last 3-Wk, Best Week and Year Chg describe, says nothing
 * about where an afternoon is heading.
 */
function renderAsIsStandings(category = liveSubcategory, scope = liveScope) {
    // This Week is the same engine over the one week.
    const thisWeek = scope === 'week';
    const { first, last } = thisWeek
        ? { first: currentWeek, last: currentWeek }
        : regularSeasonWeekRange();
    const computed = calculateStatsForWeeks(
        first, last, PICKERS_WITH_COWHERD, { includeLive: true });
    const weekRecord = asIsWeekRecord(currentWeek, category);
    renderStandingsTable(standingsFromComputed(computed, category), {
        tableId: 'as-is-standings-table',
        tbodyId: 'as-is-standings-body',
        category,
        setTitle: false,
        columns: 'as-is',
        // currentWeek, not `last`: it is the week the detail rows open onto,
        // and the box is the summary of what is behind them.
        weekRecord
    });
    renderAsIsGroupTable(asIsGroupRecord({ first, last }, category),
        sumGroupRecords(weekRecord));
}

/**
 * The whole group's record in a category over the table's weeks, live games
 * counted as they stand: the five pickers added together, never Cowherd (the
 * owner's ask, November 2026). It is the Group line under the as-is table and
 * follows its scope: this week, or the season to date.
 */
function asIsGroupRecord({ first, last }, category = COWHERD_CATEGORY) {
    return sumGroupRecords(standingsFromComputed(
        calculateStatsForWeeks(first, last, PICKERS, { includeLive: true }), category));
}

/**
 * The five pickers' records in a { name: record } map added together, never
 * Cowherd: the Group line's record, and its live box from asIsWeekRecord.
 */
function sumGroupRecords(byPicker) {
    const total = { wins: 0, losses: 0, pushes: 0 };
    PICKERS.forEach(name => {
        const r = byPicker?.[name];
        if (!r) return;
        total.wins += r.wins || 0;
        total.losses += r.losses || 0;
        total.pushes += r.pushes || 0;
    });
    total.totalPicks = total.wins + total.losses + total.pushes;
    total.percentage = recordPercentage(total);
    return total;
}

/**
 * Each picker's record in one category over the games being played right now
 * (a delay included), as they stand - the small W-L-P beside the name on the
 * as-is table.
 *
 * The table is a season record; this is what the games on at this moment are
 * doing to it. Settled games are left out on purpose: the table already has
 * them, and the point of the box is to show what is still moving. It read the
 * whole week until September 2026, which by late Sunday was mostly finished
 * games and said nothing about the two still running. Same engine, narrowed
 * to the one week and to live games only, so the box and the table can never
 * disagree about a score. Cowherd falls out of the non-Blazin' categories here
 * the same way he does from the table (cowherdBelongsIn).
 */
function asIsWeekRecord(week, category = COWHERD_CATEGORY) {
    return standingsFromComputed(
        calculateStatsForWeeks(week, week, PICKERS_WITH_COWHERD, { liveOnly: true }),
        category);
}

/** "1-2-0": a record as the box reads it. Nothing in play reads 0-0-0. */
function formatWeekRecord(record) {
    const r = record || {};
    return `${r.wins || 0}-${r.losses || 0}-${r.pushes || 0}`;
}

/**
 * Whether a picker has anything in play at all. Nothing is a plain 0-0-0,
 * and there is no box for that: a row of grey 0-0-0s (Cowherd's, whenever
 * his five are done; everyone's, between slates) says nothing the empty
 * space does not, and the box is meant to be read as a signal.
 */
function weekRecordInPlay(record) {
    const r = record || {};
    return (r.wins || 0) + (r.losses || 0) + (r.pushes || 0) > 0;
}

/**
 * Which way the box is coloured: 'above' 50% is green, 'below' is red, dead
 * on 50% is blue. Same arithmetic as the % column (recordPercentage - pushes
 * do not count), so the box and the column never disagree. Nothing decided
 * yet is '' - the plain box, since there is nothing to have an opinion about.
 */
function weekRecordTone(record) {
    const r = record || { wins: 0, losses: 0 };
    const pct = recordPercentage({ wins: r.wins || 0, losses: r.losses || 0 });
    if (pct === null) return '';
    if (pct > 50) return 'above';
    if (pct < 50) return 'below';
    return 'level';
}

// How long past its kickoff a game ESPN does not yet have under way still
// counts as next. Covers a late start and the wait for the next poll; a
// postponed game then stops standing in front of the one after it.
const NEXT_GAME_GRACE_MS = 15 * 60 * 1000;

/**
 * The next kickoff's games, out of those still to come: every one sharing the
 * earliest kickoff, in the order given. Empty when nothing is left to play.
 */
function nextKickoffGames(upcoming) {
    const kickoffOf = entry => Date.parse(entry.game.kickoff || '');
    const ahead = upcoming.filter(e => kickoffOf(e) > Date.now() - NEXT_GAME_GRACE_MS);
    if (ahead.length === 0) return [];
    const first = Math.min(...ahead.map(kickoffOf));
    return ahead.filter(e => kickoffOf(e) === first);
}

/** "Next 4 Games" on the left, the countdown on the right. */
function nextGamesHeadingHtml(next) {
    const kickoff = next[0].game.kickoff;
    return `
        <div class="next-games-heading">
            <h3 class="section-header-title">${next.length === 1 ? 'Next Game' : `Next ${next.length} Games`}</h3>
            <span class="next-kickoff" data-kickoff="${kickoff}">${kickoffCountdownHtml(kickoff)}</span>
        </div>`;
}

/**
 * The starred games, in three groups: being played, still to come, and done.
 *
 * What is happening now comes first, on its own. A finished game is still
 * worth reading and so is one about to start, but by the end of a Sunday they
 * are the whole list between them, and burying the two games actually running
 * underneath a dozen of them is the wrong way round. Each gets a section of
 * its own - open by default, and collapsing one is remembered.
 *
 * With nothing being played, the next kickoff's games take the top place under
 * a countdown, and leave the upcoming section (December 2026, the owner's pick
 * of four mockups).
 */
function renderBlazinGameBoxes(category = liveSubcategory) {
    const list = document.getElementById('live-games-list');
    if (!list) return;

    const weekResults = getResultsForWeekAndSeason(currentWeek, currentSeason) || {};
    // Games kicking off together (the 1 PM slate) put the viewer's own picks
    // first - on this sub-tab's terms: starred, line or winner (the owner's
    // ask, December 2026).
    const viewerPicked = entry => [...entry.sides.away, ...entry.sides.home].some(s => s.picker === currentPicker);
    const byKickoff = (a, b) =>
        String(a.game.kickoff || '').localeCompare(String(b.game.kickoff || ''))
        || viewerPicked(b) - viewerPicked(a);

    const entries = blazinGamesForWeek(currentWeek, category);
    // liveGameRank: 0 in progress, 1 still to come, 2 finished.
    const inRank = rank => entries.filter(e => liveGameRank(e.game, weekResults) === rank)
        .sort(byKickoff);
    const playing = inRank(0);
    const toCome = inRank(1);
    const finished = inRank(2);
    const next = playing.length === 0 ? nextKickoffGames(toCome) : [];
    const upcoming = toCome.filter(e => !next.includes(e));
    const boxes = group => group.map(entry => renderBlazinGameBox(entry, weekResults, category)).join('');

    if (entries.length === 0) {
        const nothing = category === 'blazin' ? 'Nobody has starred a game this week yet.'
            : category === 'winner' ? 'No straight-up picks this week yet.'
            : 'No line picks this week yet.';
        list.innerHTML = `<p class="no-data-message">${nothing}</p>`;
    } else if (next.length > 0) {
        list.innerHTML = nextGamesHeadingHtml(next) + boxes(next);
        startKickoffCountdown();
    } else if (playing.length === 0) {
        list.innerHTML = '<p class="no-data-message">No games in progress.</p>';
    } else {
        list.innerHTML = boxes(playing);
    }

    renderGameSection('live-upcoming', upcoming, weekResults, category);
    renderGameSection('live-completed', finished, weekResults, category);

    // Each box's Game Details button: one delegated listener on the tab,
    // attached once, as on the pick cards.
    const section = document.getElementById('live-section');
    if (section && !section.dataset.detailsButtons) {
        section.dataset.detailsButtons = '1';
        section.addEventListener('click', event => {
            const btn = event.target.closest('.live-details-btn');
            if (btn) openGameDetails(btn.dataset.pickKey, { live: btn.dataset.live === 'true' });
        });
        setupGameDetailsModal();
    }
    // An open popup follows the boxes' data.
    refreshGameDetails();
}

/**
 * One of the collapsible game sections, hidden entirely while it is empty.
 * Ids follow the section name: <id>-section, <id>-list, <id>-count.
 */
function renderGameSection(id, entries, weekResults, category = liveSubcategory) {
    const section = document.getElementById(`${id}-section`);
    const list = document.getElementById(`${id}-list`);
    const count = document.getElementById(`${id}-count`);
    if (!section || !list) return;

    section.classList.toggle('hidden', entries.length === 0);
    if (count) {
        count.textContent = entries.length ? `(${entries.length})` : '';
    }
    list.innerHTML = entries.map(entry => renderBlazinGameBox(entry, weekResults, category)).join('');
}

/**
 * Where a game stands, as its box says it: `state` (in-progress, final or
 * upcoming, which is also the box's class), the `status` in its header, and
 * the score so far or final. Shared by the Live tab's boxes and the small
 * boxes on Make Picks, so the two cannot say different things about one game.
 */
function gameBoxStatus(game, weekResults) {
    const live = getLiveGameStatus(game);
    // The cache, not the schedule: down, distance and possession only exist
    // here, and its clock is as fresh as the last poll.
    const detail = liveCacheEntry(game);
    const result = getGameResult(game, weekResults);
    const inProgress = isGameInProgress(game);
    const scored = result || liveProvisionalResult(game);

    let state = 'upcoming';
    // A scheduled game keeps the app's own kickoff time, which is in the
    // reader's zone; ESPN's short form for one is a US time string.
    let status = game.time ? `${displayGameDay(game)} ${displayGameTime(game)}` : 'Scheduled';
    if (inProgress) {
        state = 'in-progress';
        status = detail?.statusDetail
            || (live.status === 'STATUS_HALFTIME' ? 'Halftime'
                : live.status === 'STATUS_END_PERIOD'
                    ? (live.period ? `End of ${live.period}` : 'End of quarter')
                : live.status === 'STATUS_DELAYED' ? 'Delayed'
                : (live.clock && live.period ? `${live.clock} - Q${live.period}` : 'Live'));
    } else if (result) {
        state = 'final';
        status = 'Final';
    } else if (live?.held) {
        // The app's stream delay, not yet as old as the game's latest news.
        state = 'in-progress';
        status = `Score shows after your ${streamDelayText()} delay`;
    }

    return { state, status, scored, result, detail, inProgress };
}

function renderBlazinGameBox({ game, sides }, weekResults, category = liveSubcategory) {
    const { state, status, scored, detail, inProgress } = gameBoxStatus(game, weekResults);

    // Who has the ball, shown as a football under their logo. Not spelled out:
    // the header above already names both teams.
    const hasBall = side => inProgress && detail?.possession === side;
    const teamCol = side => {
        const team = side === 'away' ? game.away : game.home;
        // onerror hands over to the abbreviation badge the pick cards use, so
        // a CDN miss is a team's initials rather than a broken image.
        return `<span class="live-score-teamcol">
                <img class="live-score-logo" src="${getTeamLogo(team)}" alt="${team}"
                     title="${team}" onerror="handleLogoError(this, '${team}')">
                <span class="live-possession-icon"${hasBall(side) ? ` title="${team} have the ball"` : ''}>`
            + `${hasBall(side) ? '&#127944;' : ''}</span>
            </span>`;
    };

    // The score gets its own row once there is one, rather than being folded
    // into the status line where the clock now lives.
    const score = scored ? `
        <div class="live-score">
            <span class="live-score-side">
                ${teamCol('away')}
                <span class="live-score-num">${scored.awayScore}</span>
            </span>
            <span class="live-score-sep">&ndash;</span>
            <span class="live-score-side">
                <span class="live-score-num">${scored.homeScore}</span>
                ${teamCol('home')}
            </span>
        </div>` : '';

    // Between drives - and at halftime - ESPN reports no down, so the row is
    // dropped rather than left showing a stale one.
    const downText = detail?.downDistance
        || (detail?.shortDownDistance ? detail.shortDownDistance : '');
    const situation = (inProgress && downText) ? `
        <div class="live-situation">
            <span class="live-down">${downText}</span>
        </div>` : '';

    // Straight Up is about who wins, so its rows carry no line and a picker's
    // own number never comes into it.
    const straightUp = category === 'winner';
    const lineFor = side => straightUp ? '' : describeLineForSide(game, side).replace(game[side], '').trim();
    const chipsFor = side => sides[side].map(({ picker, pick }) => {
        // Only where it is not the number already on the row.
        const own = !straightUp && pickLineDiffers(game, pick)
            ? signedLineForPick(game, pick, side) : '';
        return `<span class="live-picker${picker === COWHERD ? ' cowherd' : ''}">`
            + `${picker}${own ? ` <em>${own}</em>` : ''}</span>`;
    }).join('');
    const sideRow = side => {
        const picks = sides[side];
        const team = side === 'away' ? game.away : game.home;
        const line = lineFor(side);
        const chips = chipsFor(side);

        return `
            <div class="live-side${picks.length ? '' : ' empty'}">
                <div class="live-side-team">
                    <span class="live-team-name">${team}</span>
                    <span class="live-team-line">${line}</span>
                </div>
                <div class="live-pickers">${chips}</div>
            </div>`;
    };

    // Live Game Details for a game that has kicked off; the pre-game popup
    // for one still to come.
    const detailsButton = LIVE_DETAILS_ENABLED
        ? `<button type="button" class="game-details-btn live-details-btn" data-pick-key="${pickKey(game)}" data-live="${state !== 'upcoming'}">Game Details</button>`
        : '';

    if (LIVE_DETAILS_ENABLED) {
        return liveBoxColumnsHtml({ game, state, status, scored, hasBall, inProgress, downText, sideRow, detailsButton });
    }

    return `
        <div class="live-game-box ${state}">
            <div class="live-game-header">
                <span class="live-matchup">${game.away} @ ${game.home}</span>
                <span class="live-status ${state}">${status}</span>
            </div>
            ${score}
            ${situation}
            ${sideRow('away')}
            ${sideRow('home')}
        </div>`;
}

// ---------------------------------------------------------------------------
// The Live tab's game box with Live Game Details on (December 2026; the
// owner chose it from four laid side by side: team rows, a black scoreboard
// band, the score inline in the matchup line, and this). The pick cards'
// header - the clock or kickoff on the left, Game Details on the right - then
// each team as a column, logo over its name over the score, "@" between, the
// football under the side that has it. Down and distance, then the picker rows.
// ---------------------------------------------------------------------------
function liveBoxColumnsHtml({ game, state, status, scored, hasBall, inProgress, downText, sideRow, detailsButton }) {
    const col = side => `
                <div class="lb-col">
                    <img src="${getTeamLogo(game[side])}" alt="${game[side]} logo" class="team-logo" onerror="handleLogoError(this, '${game[side]}')">
                    <span class="lb-col-name">${game[side]}</span>
                    ${scored ? `<span class="lb-col-score">${scored[`${side}Score`]}</span>` : ''}
                    ${inProgress ? `<span class="lb-col-ball">${hasBall(side) ? `<span title="${game[side]} have the ball">&#127944;</span>` : ''}</span>` : ''}
                </div>`;
    return `
        <div class="live-game-box ${state}">
            <div class="game-header live-box-header">
                <span class="live-status ${state}">${inProgress ? '<span class="live-pulse" aria-hidden="true"></span>' : ''}${status}</span>
                ${detailsButton}
            </div>
            <div class="lb-cols">${col('away')}<span class="lb-cols-at">@</span>${col('home')}</div>
            ${inProgress && downText ? `<div class="lb-situation">${downText}</div>` : ''}
            ${sideRow('away')}
            ${sideRow('home')}
        </div>`;
}

/** Total a cowherdWeeklyResults()-shaped object, aggregate form included. */
function totalCowherdRecord(weekly) {
    const total = emptyRecord();
    if (!weekly) return total;
    // 2022 and earlier were archived as one season aggregate, not by week.
    const buckets = weekly.aggregate ? [weekly.aggregate] : Object.values(weekly);
    buckets.forEach(rec => {
        if (!rec) return;
        total.wins += rec.wins || 0;
        total.losses += rec.losses || 0;
        total.pushes += rec.pushes || 0;
    });
    return total;
}

function emptyRecord() {
    return { wins: 0, losses: 0, pushes: 0 };
}

/**
 * Every pick in a week range, graded: one row per (game, picker) for each game
 * that has a result. This is the loop the standings engine runs on, and every
 * panel that scores picks reads its rows instead of keeping its own copy.
 *
 * It exists because those panels did keep their own copies - about a dozen
 * hand-rolled per-picker loops - and each had drifted from the engine on
 * something different: which weeks it counted (playoff weeks leaked into
 * regular-season tables), where a result came from (the Results sheet only, so
 * a game that had just finished counted in the standings and nowhere else),
 * whether the sheet cache was merged in (always, even into an archived season,
 * where its keys land on the wrong games), and which line a pick was bucketed
 * and printed at (the board's, not the one it was graded against). One loop
 * means one answer to each of those.
 *
 * A row carries:
 *   week, game, picker, pick, result
 *   line        - lineForPick(): the line this pick is graded against
 *   lineOutcome - 'wins' | 'losses' | 'pushes' for the line pick, or null when
 *                 there is no line pick or no usable line to grade it at
 *   straightUp  - the same for the winner pick (straightUpOutcome)
 *   ou          - the same for the over/under pick
 *
 * A row is produced for every picker on every graded game, picks or not, so a
 * caller that compares pickers on one game (lone wolf) sees the whole table.
 * Callers filter on what they need - `row.lineOutcome && row.pick.blazin` is a
 * graded Blazin' 5 pick.
 *
 * `includeLive` / `liveOnly` are calculateStatsForWeeks' options, and mean the
 * same thing here.
 */
function gradedPicks(firstWeek, lastWeek, { pickers = PICKERS, season = currentSeason, includeLive = false, liveOnly = false } = {}) {
    const rows = [];

    for (let week = firstWeek; week <= lastWeek; week++) {
        const weekGames = getGamesForWeekAndSeason(week, season);
        if (!weekGames || weekGames.length === 0) continue;

        const weekResults = getResultsForWeekAndSeason(week, season);
        const seasonPicks = getPicksForWeekAndSeason(week, season) || {};
        // An archived season's results come from the archive alone: the live
        // scoreboard can hold the same two teams.
        const archived = Number(season) !== CURRENT_SEASON;
        // The sheet cache holds the live season only, so it must not be merged
        // into an archived one - its keys would land on the wrong games.
        const cachedWeek = Number(season) === CURRENT_SEASON
            ? (weeklyPicksCache[week] || weeklyPicksCache[String(week)])
            : null;

        weekGames.forEach(game => {
            const result = liveOnly ? liveProvisionalResult(game)
                : ((archived ? (weekResults[game.id] || weekResults[String(game.id)]) : getGameResult(game, weekResults))
                    || (includeLive ? liveProvisionalResult(game) : null));
            if (!result) return;

            pickers.forEach(picker => {
                const pick = pickFromSources(
                    game, seasonPicks[picker], cachedWeek?.picks?.[picker]);
                rows.push(gradePick(week, game, picker, pick, result, { liveTieIsPush: liveOnly }));
            });
        });
    }

    return rows;
}

/**
 * One row of gradedPicks().
 *
 * `liveTieIsPush` counts a straight-up pick on a game in progress that is
 * level as a push. Only the Live tab's in-play box asks for it (liveOnly), so
 * Straight Up shows 0-0-1 at kickoff and in a tied game rather than nothing
 * (December 2026, the owner's ask); everywhere else a level game in progress
 * is not a result yet.
 */
function gradePick(week, game, picker, pick, result, { liveTieIsPush = false } = {}) {
    const line = lineForPick(game, pick);

    // Scored against this picker's own line: a frozen pick keeps the number it
    // was frozen at, whatever the game has moved to. Null means no usable line
    // yet - unscored, not a push, which would otherwise show every line pick as
    // a push until spreads load.
    let lineOutcome = null;
    if (pick.line) {
        const ats = atsWinnerForPick(game, pick, result);
        if (ats) lineOutcome = ats === 'push' ? 'pushes' : (pick.line === ats ? 'wins' : 'losses');
    }

    let ou = null;
    const ouLine = line.overUnder || pick.totalLine;
    if (pick.overUnder && ouLine > 0) {
        const total = (result.awayScore || 0) + (result.homeScore || 0);
        const ouResult = total > ouLine ? 'over' : (total < ouLine ? 'under' : 'push');
        ou = ouResult === 'push' ? 'pushes' : (pick.overUnder === ouResult ? 'wins' : 'losses');
    }

    return {
        week, game, picker, pick, result, line,
        lineOutcome,
        straightUp: straightUpOutcome(pick.winner, result)
            ?? (liveTieIsPush && pick.winner && result.provisional
                && winnerFromScore(result.awayScore, result.homeScore) === 'tie' ? 'pushes' : null),
        ou
    };
}

/** The regular-season weeks a panel counts, for any season. */
function regularSeasonWeekRangeFor(season = currentSeason) {
    return Number(season) === CURRENT_SEASON
        ? regularSeasonWeekRange()
        : { first: 1, last: FIRST_PLAYOFF_WEEK - 1 };
}

/**
 * The graded line picks a records panel counts: the regular season of one
 * season, for the given pickers, from gradedPicks(). With `blazinOnly`, only
 * the starred ones.
 */
function gradedLinePicks(pickers, season = currentSeason, { blazinOnly = false } = {}) {
    const { first, last } = regularSeasonWeekRangeFor(season);
    return gradedPicks(first, last, { pickers, season })
        .filter(row => row.lineOutcome && (!blazinOnly || row.pick.blazin));
}

/** A records panel's picker dropdown: one name, or 'All' for the five. */
function pickersFor(picker) {
    return picker === 'All' ? PICKERS : [picker];
}

const OUTCOME_LABEL = { wins: 'win', losses: 'loss', pushes: 'push' };

function teamRecordName(team) {
    return TEAM_NAME_MAP[team] || team;
}

/**
 * A graded pick as a row in a panel's expanded game list. The line is the one
 * the pick was graded at, read from the side the picker took - so a locked or
 * Cowherd pick shows its own number, and a pick'em reads "Pick'em" rather than
 * "-0".
 */
function pickDetail(row, { side = row.pick.line, outcome = OUTCOME_LABEL[row.lineOutcome], showLine = !row.straightUpOnly || hasUsableLine(row.line?.spread) } = {}) {
    const { game, pick, result } = row;
    return {
        week: row.week,
        picker: row.picker,
        away: game.away,
        home: game.home,
        awayScore: result.awayScore,
        homeScore: result.homeScore,
        picked: teamRecordName(side === 'away' ? game.away : game.home),
        line: showLine ? describeLineForSide(game, side, pick) : '',
        outcome
    };
}

/** The picked side's graded number, as a bucket key ('-3', '+3.5', 'PK') and a value to sort by. */
function pickedSpread(row) {
    const spread = Number(row.line.spread);
    const value = spread === 0 ? 0 : (row.line.favorite === row.pick.line ? -spread : spread);
    return { key: value === 0 ? 'PK' : (value > 0 ? `+${value}` : `${value}`), value };
}

/**
 * Graded line picks totalled into records by bucket, each with the games
 * behind it. `keysFor(row)` gives a row's bucket, a list of them, or null to
 * leave the row out.
 */
function bucketRecords(rows, keysFor, extra = null) {
    const out = {};
    rows.forEach(row => {
        [].concat(keysFor(row) ?? []).forEach(key => {
            if (!out[key]) out[key] = { ...emptyRecord(), games: [], ...(extra ? extra(row) : {}) };
            out[key][row.lineOutcome]++;
            out[key].games.push(pickDetail(row));
        });
    });
    return out;
}

/** Both teams in a graded pick's game, for the "involved" team tables. */
function teamsInGame(row) {
    return [row.game.away, row.game.home].map(teamRecordName);
}

/** A records table's rows: one per bucket, with a null percentage when nothing is decided. */
function recordsTableData(records, keyName) {
    return Object.entries(records)
        .map(([key, record]) => ({
            key,
            [keyName]: key,
            ...record,
            spreadValue: record.spreadValue || 0,
            total: record.wins + record.losses + record.pushes,
            pct: recordPercentage(record)
        }))
        .filter(r => r.total > 0);
}

/** A records table's Win % cell. No percentage, or exactly 50, is neutral. */
function winPctCell(pct) {
    const cls = statValueClass(pct) || 'neutral';
    return `<td class="win-pct ${cls}">${formatPercent(pct, 1)}</td>`;
}

/**
 * The body of a records table: one row per bucket, each opening onto the games
 * behind it. `label(row)` is the first cell's contents.
 */
function recordsRowsHtml(rows, idPrefix, label, { withSeason = false, withPicker = false } = {}) {
    return rows.map(row => {
        const { wins, losses, pushes, total, pct, games } = row;
        const pushStr = pushes > 0 ? `-${pushes}` : '';
        // Signs spelled out, or '-3' and '+3' would share an id and open each other.
        const rowId = idPrefix + String(row.key)
            .replace(/-/g, 'm').replace(/\+/g, 'p').replace(/[^a-zA-Z0-9]/g, '');
        return `
            <tr class="team-row" data-team="${rowId}" onclick="toggleTeamDetails('${rowId}')">
                ${label(row)}
                <td class="record">${wins}-${losses}${pushStr}</td>
                <td class="picks-count">${total}</td>
                ${winPctCell(pct)}
            </tr>
            <tr class="team-details-row hidden" id="details-${rowId}">
                <td colspan="4">
                    <div class="team-details-container">
                        ${gameDetailRowsHtml(games, { withSeason, withPicker })}
                    </div>
                </td>
            </tr>
        `;
    }).join('');
}

/** A team records table's first cell: logo and name. */
function teamLabelCell({ key: team }) {
    const logoUrl = getTeamLogo(team);
    const abbrev = getTeamAbbreviation(team);
    const color = getTeamColor(team);
    return `<td class="team-name">
                    <img src="${logoUrl}" alt="${team}" class="team-logo-small" onerror="this.outerHTML='<span class=\\'team-logo-fallback-small\\' style=\\'background-color:${color}\\'>${abbrev}</span>'">
                    ${team}
                </td>`;
}

/** A spread (or location, or type) records table's first cell. */
function spreadLabelCell({ key }) {
    return `<td class="spread-value">${key}</td>`;
}

/**
 * The expanded game list under a records row. `withSeason` prefixes the
 * season, for lifetime views. `withPicker` names who made each pick, for a
 * table pooling several pickers ("All"): two of them on the same game would
 * otherwise read as one game listed twice.
 */
function gameDetailRowsHtml(games, { withSeason = false, withPicker = false } = {}) {
    return [...games]
        .sort((a, b) => (a.season || 0) - (b.season || 0) || a.week - b.week
            || (withPicker ? String(a.picker).localeCompare(String(b.picker)) : 0))
        .map(g => `
                <div class="game-detail-row outcome-${g.outcome}">
                    <span class="game-week${withSeason ? ' with-season' : ''}">${withSeason ? `<span class="game-season">${g.season}</span> ` : ''}Wk ${g.week}</span>
                    <span class="game-matchup">${g.away}&nbsp;${g.awayScore} @ ${g.home}&nbsp;${g.homeScore}</span>
                    <span class="game-spread">${g.line}</span>
                    <span class="game-picked">${withPicker && g.picker ? `${g.picker}:` : 'Picked:'} ${g.picked}</span>
                    <span class="game-outcome">${g.outcome.toUpperCase()}</span>
                </div>
            `).join('');
}

/**
 * Score every pick a picker made between two weeks, from picks + results.
 *
 * This is the engine the dashboard runs on instead of the hand-maintained
 * stats workbook. It returns per-category totals and a per-week breakdown, so
 * the standings table, the trend chart, last-3-week form and best week all
 * come out of one pass.
 *
 * Blazin' 5 is scored on the ATS outcome of the starred line pick - a B5 pick
 * is a line pick, not a separate kind of pick.
 *
 * `pickers` is a list rather than PICKERS outright so Cowherd can be scored by
 * the same pass - see COWHERD_CATEGORY for why he is then kept to one column.
 *
 * With `includeLive`, a game in progress is scored at the score it is standing
 * at. That is the whole of the Live tab's "as is" table: the same engine over
 * the same picks, with the afternoon's games counted as though they had ended.
 *
 * With `liveOnly`, only those games are scored - the settled ones are left
 * out. That is the box beside each name on that table: what the games being
 * played right now are doing to the record, on its own.
 */
function calculateStatsForWeeks(firstWeek, lastWeek, pickers = PICKERS, { includeLive = false, liveOnly = false, season = currentSeason } = {}) {
    const stats = {};
    pickers.forEach(picker => {
        stats[picker] = {
            name: picker,
            line: emptyRecord(), blazin: emptyRecord(),
            winner: emptyRecord(), ou: emptyRecord(),
            byWeek: []
        };
    });

    // Weekly records per picker, in week order - gradedPicks walks the weeks
    // in order, so a Map keyed by week keeps them that way.
    const weeks = {};
    pickers.forEach(picker => { weeks[picker] = new Map(); });

    const weeklyFor = (picker, week) => {
        let weekly = weeks[picker].get(week);
        if (!weekly) {
            weekly = {
                week,
                line: emptyRecord(), blazin: emptyRecord(),
                winner: emptyRecord(), ou: emptyRecord()
            };
            weeks[picker].set(week, weekly);
        }
        return weekly;
    };

    gradedPicks(firstWeek, lastWeek, { pickers, season, includeLive, liveOnly }).forEach(row => {
        const weekly = weeklyFor(row.picker, row.week);
        if (row.lineOutcome) {
            weekly.line[row.lineOutcome]++;
            // A starred pick is scored again in its own column.
            if (row.pick.blazin) weekly.blazin[row.lineOutcome]++;
        }
        if (row.straightUp) weekly.winner[row.straightUp]++;
        if (row.ou) weekly.ou[row.ou]++;
    });

    // Cowherd's picks outside the NFL: always finished, so never in play. They
    // wait for the rest of his week, or he would read 0-1 until his picks load.
    if (pickers.includes(COWHERD) && !liveOnly) {
        cowherdOutsidePicks(firstWeek, lastWeek, season).forEach(p => {
            const loaded = { ...weeklyPicksCache[p.week]?.picks?.[COWHERD],
                ...getPicksForWeekAndSeason(p.week, season)?.[COWHERD] };
            if (!Object.values(loaded).some(pick => pick.line)) return;
            weeklyFor(COWHERD, p.week).blazin[outsidePickOutcome(p)]++;
        });
    }

    pickers.forEach(picker => {
        const s = stats[picker];
        weeks[picker].forEach(weekly => {
            ['line', 'blazin', 'winner', 'ou'].forEach(cat => {
                s[cat].wins += weekly[cat].wins;
                s[cat].losses += weekly[cat].losses;
                s[cat].pushes += weekly[cat].pushes;
            });
            // Only keep weeks the picker actually played, so an unplayed week
            // is a gap in the trend line rather than a 0%.
            const played = ['line', 'blazin', 'winner', 'ou'].some(cat =>
                weekly[cat].wins + weekly[cat].losses + weekly[cat].pushes > 0);
            if (played) s.byWeek.push(weekly);
        });
    });

    return stats;
}

/** How many weeks the Last 3-Wk column averages, and the minimum it needs. */
const LAST_3_WEEK_WINDOW = 3;

/** Win percentage over decided picks; pushes are excluded, not counted as losses. */
function recordPercentage(record) {
    const decided = record.wins + record.losses;
    return decided > 0 ? (record.wins / decided) * 100 : null;
}

/** Imaginary wins, and as many losses, a record is padded with before it is ranked. */
const RANKING_PADDING = 2;

/**
 * A win % for putting records in ORDER, never for display: the record padded
 * with RANKING_PADDING wins and as many losses. A short record is pulled hard
 * towards 50% and a long one barely moves, so a 10-3 ranks above a 2-0 and a
 * 5-0 above a 1-0 - the order a person would give them - while every table
 * still prints the real record and the real percentage.
 *
 * Plain win % let a single 1-0 top a list, and the tie-break on `total` did not
 * help because it counts pushes: 3-0-2 and 5-0 are both "100% over 5".
 *
 * Pushes are ignored, as in recordPercentage(). Above 50 means more wins than
 * losses, below means fewer, exactly 50 means level or nothing decided.
 */
function rankingScore(record) {
    return ((record.wins + RANKING_PADDING) / (record.wins + record.losses + 2 * RANKING_PADDING)) * 100;
}

/**
 * A percentage for display, or '-' when there is not one.
 *
 * The callers used to inline this as `pct?.toFixed ? pct.toFixed(2) : pct || '-'`
 * with a literal '%' after it, so a null rendered as '-%'.
 */
function formatPercent(pct, digits = 1) {
    return typeof pct === 'number' && !Number.isNaN(pct) ? pct.toFixed(digits) + '%' : '-';
}

/**
 * positive/negative for a .stat-value, and neither when there is no number
 * or it is exactly 50.
 *
 * parseFloat(null) >= 50 is false, so the old inline test painted every absent
 * percentage red - the same mistake pctCellClass() exists to avoid.
 */
function statValueClass(pct) {
    if (typeof pct !== 'number' || Number.isNaN(pct) || pct === 50) return '';
    return pct > 50 ? 'positive' : 'negative';
}

/**
 * The class for a win-percentage cell: green above 50, red below, neutral at
 * it - and neutral when there is no percentage at all.
 *
 * That last case is the one worth spelling out. A picker with nothing scored
 * has no percentage, and the callers that stood in a 0 for it were painting
 * an empty record as though it were a total loss - a red dash, or a 0.0% that
 * the main standings table then rendered green anyway, because its .pct rule
 * was a flat colour that ignored the number entirely.
 */
function pctCellClass(percentage) {
    if (typeof percentage !== 'number' || Number.isNaN(percentage)) return 'pct pct-neutral';
    if (percentage > 50) return 'pct pct-positive';
    if (percentage < 50) return 'pct pct-negative';
    return 'pct pct-neutral';
}

/**
 * Last season's record over the SAME week range, scored by the same engine.
 *
 * Returns null when there is nothing to compare against - the first season, or
 * an archive that has not been loaded (getSeasonData is synchronous and only
 * sees what loadSeasonData has already pulled in; startup kicks that off).
 *
 * Mid-week the comparison is honest but not flattering to read: week 3 half
 * played is being set against week 3 finished. It settles once the week does,
 * and the alternative - dropping the week in progress - answers a different
 * question than "the same point last year".
 */
function priorSeasonStats(firstWeek, lastWeek, pickers = PICKERS) {
    const prior = CURRENT_SEASON - 1;
    if (!AVAILABLE_SEASONS.includes(prior)) return null;
    if (!getSeasonData(prior)) return null;

    const stats = calculateStatsForWeeks(firstWeek, lastWeek, pickers, { season: prior });
    applyCowherdPriorRecord(stats, prior, firstWeek, lastWeek);
    return stats;
}

/**
 * Put Cowherd's archived record into a prior season's stats, in place.
 *
 * Every other picker's history is re-scored from the archive's stored picks.
 * Cowherd's are NOT in there: the offseason archive keeps his week-by-week
 * record in COWHERD_<year>_RESULTS instead, because his picks are cleared with
 * everyone else's and his record is the one thing that cannot be re-derived
 * afterwards (see the offseason checklist).
 *
 * So scoring him the normal way found no picks, gave him an empty record, and
 * yearChangeFor() read that as "no comparison available" - which is why his was
 * the one row with a blank Year Chg while the data sat in the same archive file.
 *
 * cowherdWeeklyResults() is the single source for his history; this only sums
 * the weeks in range. Blazin' 5 is the only column he has (COWHERD_CATEGORY),
 * so it is the only one there is anything to fill.
 */
function applyCowherdPriorRecord(stats, season, firstWeek, lastWeek) {
    if (!stats[COWHERD]) return;
    const weekly = cowherdWeeklyResults(season);
    if (!weekly) return;

    const record = emptyRecord();
    for (let week = firstWeek; week <= lastWeek; week++) {
        const w = weekly[week] || weekly[String(week)];
        if (!w) continue;
        record.wins += w.wins || 0;
        record.losses += w.losses || 0;
        record.pushes += w.pushes || 0;
    }
    stats[COWHERD][COWHERD_CATEGORY] = record;
}

/**
 * The Year Chg cell: this season's win percentage minus last season's over the
 * same weeks, as '\u25b22.4%' / '\u25bc1.1%'.
 *
 * Blank - not a zero and not a dash - whenever there is no comparison to make:
 * no prior season loaded, or either side holding no decided picks. The card
 * view keys off a blank to drop the row entirely, and a 0.0% would claim the
 * picker held level when the truth is that nobody knows.
 */
function yearChangeFor(currentRecord, priorRecord) {
    if (!priorRecord) return '';
    const now = recordPercentage(currentRecord);
    const before = recordPercentage(priorRecord);
    if (now === null || before === null) return '';

    const delta = now - before;
    const size = Math.abs(delta).toFixed(1) + '%';
    if (Math.abs(delta) < 0.05) return 'even';
    return (delta > 0 ? '\u25b2' : '\u25bc') + size;
}

/** Whether a pick has a side in a category ('line', 'blazin', 'winner' or 'ou'). */
const PICK_IN_CATEGORY = {
    line: pick => Boolean(pick.line),
    blazin: pick => Boolean(pick.line && pick.blazin),
    winner: pick => Boolean(pick.winner),
    ou: pick => Boolean(pick.overUnder)
};

/**
 * Whether every pick a picker made in a category in one of this season's
 * weeks has a result: their five Blazin' 5 games, say, whatever else is still
 * to play. A week behind the current one always is, so a game never played
 * cannot hold it open for ever.
 */
function picksComplete(week, picker, category) {
    if (week < CURRENT_NFL_WEEK) return true;
    const games = getGamesForWeekAndSeason(week, CURRENT_SEASON) || [];
    const results = getResultsForWeekAndSeason(week, CURRENT_SEASON);
    const picks = (getPicksForWeekAndSeason(week, CURRENT_SEASON) || {})[picker];
    const cached = (weeklyPicksCache[week] || weeklyPicksCache[String(week)])?.picks?.[picker];
    const inCategory = PICK_IN_CATEGORY[category] || (() => false);
    return games.every(game =>
        !inCategory(pickFromSources(game, picks, cached)) || getGameResult(game, results));
}

/**
 * Shape one category of calculateStatsForWeeks output for renderStandingsTable.
 * category is 'line', 'blazin', 'winner' or 'ou'.
 *
 * `prior` is the same shape for last season over the same weeks, or null.
 */
/**
 * The Best Week cell: the week and its record, "7 (4-1)", with a push only
 * when there was one, "7 (4-0-1)" (the owner's ask, November 2026).
 */
function bestWeekLabel({ week, record }) {
    const r = record || {};
    const pushes = r.pushes ? `-${r.pushes}` : '';
    return `${week} (${r.wins || 0}-${r.losses || 0}${pushes})`;
}

function standingsFromComputed(computed, category, prior = null) {
    const out = {};
    Object.keys(computed).forEach(picker => {
        const s = computed[picker];
        const rec = s[category];
        if (!cowherdBelongsIn(picker, category, rec)) return;
        const weekly = s.byWeek
            .map(w => ({ week: w.week, record: w[category], pct: recordPercentage(w[category]) }))
            .filter(w => w.pct !== null);

        // Null until there are three weeks to average. With one or two it was
        // averaging whatever it had, which in week 1 is arithmetically the
        // season percentage sitting in the column to its left - the same number
        // twice, presented as two different measurements. A dash says "not yet",
        // which is the truth.
        //
        // Three of the PICKER'S OWN scored weeks, not three weeks of calendar:
        // somebody who has played twice has no three-week form either.
        //
        // The three weeks' records are pooled, the same arithmetic as the %
        // column, not their percentages averaged. The mean gave a week with one
        // game played the weight of a full slate: on a Friday the Thursday game
        // alone put every picker's week at 100% or 0%, and in week 3 Last 3-Wk
        // sat well off the season figure when the two cover the same picks and
        // should agree.
        const last3 = weekly.slice(-LAST_3_WEEK_WINDOW);
        const last3Pct = last3.length === LAST_3_WEEK_WINDOW
            ? recordPercentage(last3.reduce((n, w) => ({
                wins: n.wins + w.record.wins,
                losses: n.losses + w.record.losses
            }), { wins: 0, losses: 0 }))
            : null;
        // Only a week whose picks are all decided: one Thursday win is not a
        // best week, but five Blazin' 5 games finished are, whatever else is on.
        const best = weekly.filter(w => picksComplete(w.week, picker, category)).reduce((b, w) => (b === null || w.pct > b.pct ? w : b), null);

        out[picker] = {
            name: picker,
            wins: rec.wins,
            losses: rec.losses,
            pushes: rec.pushes,
            // The tables read a straight-up tie as a draw.
            draws: rec.pushes,
            percentage: recordPercentage(rec),
            totalPicks: rec.wins + rec.losses + rec.pushes,
            last3WeekPct: last3Pct,
            bestWeek: best ? bestWeekLabel(best) : '',
            yearChange: yearChangeFor(rec, prior?.[picker]?.[category] || null)
        };
    });
    return out;
}

/** The category keys renderGroupStats() and the stats workbook both use. */
const GROUP_OVERALL_KEYS = { line: 'linePicks', blazin: 'blazin5', winner: 'winnerPicks' };

/**
 * The five pickers' records in each category, added together - the shape the
 * retired stats workbook used to hand over as `groupOverall`.
 *
 * How the group did as one, which is a different question from the standings:
 * sixteen line picks a week across five people is the sample the "are we any
 * good at this" number wants.
 *
 * Cowherd is left out. He is what the group plays against, and he makes five
 * picks a week to their sixteen, so folding him in would move the group's own
 * number by his form - the same reasoning cowherdBelongsIn() applies to the
 * standings.
 */
function groupOverallFromComputed(computed) {
    const out = {};
    Object.entries(GROUP_OVERALL_KEYS).forEach(([category, key]) => {
        const total = emptyRecord();
        PICKERS.forEach(picker => {
            const record = computed?.[picker]?.[category];
            if (!record) return;
            total.wins += record.wins;
            total.losses += record.losses;
            total.pushes += record.pushes;
        });
        out[key] = { ...total, percentage: recordPercentage(total) };
    });
    return out;
}

/** Whether a group record has anything in it yet. */
function groupRecordHasPicks(record) {
    return Boolean(record) && (record.wins + record.losses + record.pushes) > 0;
}

/**
 * Each picker's line record split by which side of the price they took - the
 * shape the retired stats workbook handed over as `favoritesVsUnderdogs`.
 *
 * Favourite or underdog is decided by **the line the pick is graded at**, not
 * the one on the board now: a pick frozen with the Seahawks at -3 is a
 * favourite pick even if they have since drifted to +1. lineForPick() is what
 * knows the difference, and it is the same line atsWinnerForPick() scores by,
 * so the two can never disagree about which bucket a win belongs in.
 *
 * A pick'em belongs to neither. It is a real line - see "A missing line is
 * null, never 0" - but nobody is favoured at it, so counting it as a dog pick
 * (which `favorite === 'home'` on a 0 would quietly do) would be inventing a
 * price that was never there. Games with no usable line are skipped for the
 * same reason they are skipped everywhere else: unscored, not a push.
 */
function favoritesVsUnderdogsFromPicks() {
    const data = { favorites: {}, underdogs: {} };
    PICKERS.forEach(picker => {
        data.favorites[picker] = emptyRecord();
        data.underdogs[picker] = emptyRecord();
    });

    const { first, last } = regularSeasonWeekRange();
    for (let week = first; week <= last; week++) {
        const weekGames = getGamesForWeekAndSeason(week, currentSeason);
        if (!weekGames || weekGames.length === 0) continue;

        const weekResults = getResultsForWeekAndSeason(week, currentSeason);
        const seasonPicks = getPicksForWeekAndSeason(week, currentSeason) || {};
        const cachedWeek = Number(currentSeason) === CURRENT_SEASON
            ? (weeklyPicksCache[week] || weeklyPicksCache[String(week)])
            : null;

        weekGames.forEach(game => {
            const result = getGameResult(game, weekResults);
            if (!result) return;

            PICKERS.forEach(picker => {
                const pick = pickFromSources(
                    game, seasonPicks[picker], cachedWeek?.picks?.[picker]);
                if (!pick.line) return;

                const line = lineForPick(game, pick);
                if (!hasUsableLine(line.spread)) return;   // no price to take a side of
                if (Number(line.spread) === 0) return;     // pick'em: nobody is favoured

                const ats = atsWinnerForPick(game, pick, result);
                if (!ats) return;

                const bucket = line.favorite === pick.line ? 'favorites' : 'underdogs';
                const outcome = ats === 'push' ? 'pushes'
                    : (pick.line === ats ? 'wins' : 'losses');
                data[bucket][picker][outcome]++;
            });
        });
    }

    ['favorites', 'underdogs'].forEach(bucket => {
        PICKERS.forEach(picker => {
            const record = data[bucket][picker];
            record.percentage = recordPercentage(record);
            record.totalPicks = record.wins + record.losses + record.pushes;
        });
    });

    return data;
}

/** Whether either side of the favourites/underdogs split holds a pick. */
function favUnderdogHasPicks(data) {
    if (!data) return false;
    return ['favorites', 'underdogs'].some(bucket =>
        PICKERS.some(picker => (data[bucket]?.[picker]?.totalPicks || 0) > 0));
}

/**
 * { picker: [{week, pct}] } - the shape renderTrendChart expects.
 *
 * `pct` is the record **from the start of the season up to and including that
 * week**, not the week on its own. The chart is a season tracking where each
 * point is the standing at that moment, which is the same number the standings
 * table shows once the last week is in.
 *
 * A per-week percentage was the wrong series for it. The Blazin' 5 is five
 * picks, so a week can only ever be 0, 20, 40, 60, 80 or 100 - the line spent
 * every week at an extreme and said nothing about how a season was going. It
 * also put most points outside the chart's own default 30-70% window.
 */
function weeklySeriesFromComputed(computed, category) {
    const out = {};
    Object.keys(computed).forEach(picker => {
        if (!cowherdBelongsIn(picker, category, computed[picker][category])) return;
        const running = emptyRecord();
        out[picker] = computed[picker].byWeek
            .map(w => {
                running.wins += w[category].wins;
                running.losses += w[category].losses;
                running.pushes += w[category].pushes;
                return { week: w.week, pct: recordPercentage(running) };
            })
            // Weeks before the picker's first decided pick have no percentage
            // to plot - a gap, not a 0%.
            .filter(w => w.pct !== null);
    });
    return out;
}

/**
 * Whether a picker belongs in a standings category at all.
 *
 * Only Cowherd is ever excluded, and for two reasons: he has no record but a
 * Blazin' 5 one (his line picks ARE the Blazin' 5, so the Line column would be
 * five picks a week against everyone else's sixteen), and an empty Cowherd row
 * before the first week of his picks is entered reads as a bug rather than as
 * a scoreline.
 */
function cowherdBelongsIn(picker, category, record) {
    if (picker !== COWHERD) return true;
    if (category !== COWHERD_CATEGORY) return false;
    return record.wins + record.losses + record.pushes > 0;
}

/**
 * Load every regular-season schedule up to the current week, in parallel.
 *
 * calculateStatsForWeeks can only score a week whose games are loaded, and
 * schedules are otherwise fetched lazily as you navigate - so without this the
 * season standings would only count the weeks you happened to visit. Weeks
 * already in NFL_GAMES_BY_WEEK are skipped, and loadWeekSchedule serves from
 * its own per-week localStorage cache, so this is cheap after the first run.
 */
async function loadPriorSeasonForComparison() {
    const prior = CURRENT_SEASON - 1;
    // AVAILABLE_SEASONS runs back to 2016, so this is really asking "is there a
    // season before this one at all". A year that is in the list but not yet
    // archived resolves to null, which the Year Chg column reads as no
    // comparison - loadSeasonData already swallows the 404.
    if (!AVAILABLE_SEASONS.includes(prior)) return null;
    if (getSeasonData(prior)) return getSeasonData(prior);
    return loadSeasonData(prior, { quiet: true });
}

async function preloadSeasonSchedules() {
    const { first, last } = regularSeasonWeekRange();
    const missing = [];

    for (let week = first; week <= last; week++) {
        const games = NFL_GAMES_BY_WEEK[week];
        if (!games || games.length === 0) missing.push(week);
    }

    if (missing.length === 0) return;

    console.log(`[Standings] Loading ${missing.length} week schedule(s) for season stats...`);
    // Spreads included: without them there is no line to score against, so
    // skipping the spread load here silently broke ATS standings.
    await Promise.all(missing.map(week => loadWeekSchedule(week, false)));
}

/**
 * True when standings are computed from picks + results rather than read from
 * the legacy stats workbook - i.e. every season after LEGACY_SHEETS_SEASON.
 *
 * Guards must ask this rather than testing dashboardData, which is only ever
 * populated by the workbook CSV and is null for a computed season.
 */
function usingComputedStandings() {
    return LEGACY_SHEETS_SEASON !== CURRENT_SEASON;
}

/** The regular-season week range that currently has games to score. */
function regularSeasonWeekRange() {
    const lastRegular = FIRST_PLAYOFF_WEEK - 1;
    return { first: 1, last: Math.min(CURRENT_NFL_WEEK || lastRegular, lastRegular) };
}

/**
 * Playoff standings: the same engine over weeks 19-22, flattened into the
 * combined Line + Straight Up + Over/Under record the playoff table shows.
 */
function calculatePlayoffStats() {
    const computed = calculateStatsForWeeks(FIRST_PLAYOFF_WEEK, LAST_PLAYOFF_WEEK);
    const stats = {};

    PICKERS.forEach(picker => {
        const c = computed[picker];
        const s = {
            name: picker,
            lineWins: c.line.wins, lineLosses: c.line.losses, linePushes: c.line.pushes,
            suWins: c.winner.wins, suLosses: c.winner.losses,
            ouWins: c.ou.wins, ouLosses: c.ou.losses, ouPushes: c.ou.pushes
        };

        s.wins = s.lineWins + s.suWins + s.ouWins;
        s.losses = s.lineLosses + s.suLosses + s.ouLosses;
        s.pushes = s.linePushes + s.ouPushes;
        s.totalPicks = s.wins + s.losses + s.pushes;

        s.percentage = recordPercentage(s);

        const linePush = s.linePushes > 0 ? `-${s.linePushes}` : '';
        const ouPush = s.ouPushes > 0 ? `-${s.ouPushes}` : '';
        s.lineRecord = `${s.lineWins}-${s.lineLosses}${linePush}`;
        s.suRecord = `${s.suWins}-${s.suLosses}`;
        s.ouRecord = `${s.ouWins}-${s.ouLosses}${ouPush}`;

        stats[picker] = s;
    });

    return stats;
}

/**
 * Show or clear the "still loading" marking on the standings.
 *
 * Driven by standingsProvisional, and scoped to the Standings tab and the
 * Live tab's table. Both count every pick, and the first paint reads this
 * device's saved copy, which is short anything picked since its last visit
 * until the backup read lands. The other tabs read archived data or the
 * current week only, so neither is waiting on the background block.
 */
function updateProvisionalIndicator() {
    const onLive = currentCategory === 'live';
    const show = standingsProvisional && (currentCategory === 'standings' || onLive);
    document.body.classList.toggle('standings-provisional', show && !onLive);
    document.body.classList.toggle('live-provisional', show && onLive);

    const overlay = document.getElementById('provisional-overlay');
    if (!overlay) return;
    overlay.classList.toggle('hidden', !show);
    if (!show) return;

    // Moved into the panel holding whichever standings table is on screen, so
    // the circle sits over that table rather than over the middle of the
    // window. The playoff table lives in its own section.
    const host = onLive
        ? document.querySelector('#live-section .standings-table-container')
        : document.querySelector('#playoff-standings-section:not(.hidden) .standings-panel')
            || document.getElementById('standings-panel');
    if (host && overlay.parentElement !== host) host.appendChild(overlay);
}

/**
 * Render the full dashboard
 */
// What the Standings tab's table covers: 'season' is every week so far,
// 'week' is the one week in standingsWeek, 'range' is standingsRangeFrom to
// standingsRangeTo inclusive. Module state, as on the History tab:
// renderDashboard runs again on every live-score refresh and would otherwise
// have to read the controls back to stay where the reader put it.
const STANDINGS_SCOPES = ['season', 'week', 'range'];
let standingsScope = 'season';
let standingsWeek = null;
let standingsRangeFrom = null;
let standingsRangeTo = null;

/** The current season's weeks with a result in them - the ones worth a table. */
function standingsWeeks() {
    return historyStandingsWeeks(CURRENT_SEASON).filter(w => w < FIRST_PLAYOFF_WEEK);
}

/**
 * Settle which week Individual Weeks is on. The chosen week is kept while it
 * is still on offer; otherwise the latest, which is the week just played.
 */
function populateStandingsWeeks() {
    const weeks = standingsWeeks();
    if (!weeks.includes(standingsWeek)) {
        standingsWeek = weeks.length ? weeks[weeks.length - 1] : null;
    }
}

/**
 * One played week back (-1) or forward (+1) on the Individual Weeks table
 * (December 2026, the owner's ask: the dropdown alone meant picking every
 * week by hand). Steps over weeks with no result, as the dropdown lists only
 * played weeks, and stops at either end.
 */
function stepStandingsWeek(delta) {
    const weeks = standingsWeeks();
    const at = weeks.indexOf(standingsWeek);
    const to = weeks[at + delta];
    if (at < 0 || to === undefined) return;
    standingsWeek = to;
    renderDashboard();
}

/**
 * Fill the Week Range From and To dropdowns. A chosen end is kept while it is
 * still on offer; otherwise From falls back to the first played week and To
 * to the latest, so the range opens as the whole season. From never ends up
 * after To.
 */
function populateStandingsRange() {
    const weeks = standingsWeeks();
    if (!weeks.length) {
        standingsRangeFrom = standingsRangeTo = null;
    } else {
        if (!weeks.includes(standingsRangeFrom)) standingsRangeFrom = weeks[0];
        if (!weeks.includes(standingsRangeTo)) standingsRangeTo = weeks[weeks.length - 1];
        if (standingsRangeFrom > standingsRangeTo) {
            [standingsRangeFrom, standingsRangeTo] = [standingsRangeTo, standingsRangeFrom];
        }
    }
    [['standings-range-from', standingsRangeFrom], ['standings-range-to', standingsRangeTo]]
        .forEach(([id, chosen]) => {
            const dropdown = document.getElementById(id);
            if (!dropdown) return;
            const html = weeks.map(week =>
                `<option value="${week}"${week === chosen ? ' selected' : ''}>${historyWeekName(week)}</option>`
            ).join('');
            // Only when it has changed: this runs on every refresh, and
            // rewriting an open dropdown closes it under the reader.
            if (dropdown.innerHTML !== html) dropdown.innerHTML = html;
        });
}

/**
 * One end of the Week Range changed. Moving From past To pulls To along
 * with it, and the other way round, so the range is never empty.
 */
function setStandingsRangeEnd(end, week) {
    const w = parseInt(week);
    if (!(w >= 1)) return;
    if (end === 'from') {
        standingsRangeFrom = w;
        if (standingsRangeTo !== null && standingsRangeTo < w) standingsRangeTo = w;
    } else if (end === 'to') {
        standingsRangeTo = w;
        if (standingsRangeFrom !== null && standingsRangeFrom > w) standingsRangeFrom = w;
    } else {
        return;
    }
    renderDashboard();
}

/**
 * The page's title and the "Show" dropdown with what goes with it: the arrows
 * on one week, From and To on a range. One set of controls at every width,
 * put where the module state says. Hidden on the Playoffs sub-tab, whose
 * table is the combined playoff record and not one of the weekly ones.
 */
function updateStandingsScopeControls() {
    const playoffs = currentSubcategory === 'playoffs';
    const title = document.getElementById('standings-title');
    if (title) title.textContent = playoffs ? 'Playoffs' : 'Season Standings';
    document.getElementById('standings-scope')?.classList.toggle('hidden', playoffs);

    const weeks = standingsWeeks();
    const dropdown = document.getElementById('standings-scope-select');
    if (dropdown) {
        const html = '<option value="season">Season to Date</option>'
            + '<option value="range">Week Range</option>'
            + (weeks.length ? `<optgroup label="One week">${[...weeks].reverse().map(week =>
                `<option value="${week}">${historyWeekName(week)}</option>`).join('')}</optgroup>` : '');
        // As with the range's lists: an open dropdown is left alone.
        if (dropdown.innerHTML !== html) dropdown.innerHTML = html;
        dropdown.value = standingsScope === 'week' && standingsWeek !== null
            ? String(standingsWeek) : standingsScope;
    }

    document.getElementById('standings-week-arrows')
        ?.classList.toggle('hidden', standingsScope !== 'week');
    // Greyed at the first and last played week.
    const at = weeks.indexOf(standingsWeek);
    const prev = document.getElementById('standings-prev-week-btn');
    if (prev) prev.disabled = at <= 0;
    const next = document.getElementById('standings-next-week-btn');
    if (next) next.disabled = at < 0 || at >= weeks.length - 1;

    document.getElementById('standings-range-selector')
        ?.classList.toggle('hidden', standingsScope !== 'range');
}

/** Switch the Standings tab's table between the season, one week, or a range of weeks. */
function setStandingsScope(scope) {
    if (!STANDINGS_SCOPES.includes(scope)) return;
    standingsScope = scope;
    renderDashboard();
}

/** The "Show" dropdown's choice: 'season', 'range' or a week's number. */
function chooseStandingsWeeks(value) {
    const week = parseInt(value);
    if (week >= 1) {
        standingsWeek = week;
        setStandingsScope('week');
    } else {
        setStandingsScope(value);
    }
}

// The phone table's open row and what it was last drawn from. Outside the
// render, so the redraw each live-score refresh triggers keeps the row open.
let standingsPhoneOpen = null;
let standingsPhoneDrawn = null;

function toggleStandingsPhoneDetail(name) {
    standingsPhoneOpen = standingsPhoneOpen === name ? null : name;
    if (standingsPhoneDrawn) renderStandingsPhone(standingsPhoneDrawn.stats, standingsPhoneDrawn.options);
}

/**
 * Games behind the leader, as a league table counts them: half of the wins
 * they are short plus the losses they are over. Null - a dash - for the
 * leader, anyone level, and anyone with no decided pick. Places go by win %,
 * so a picker with more picks can be level or ahead on this and still sit
 * below; that is a dash too, never a minus.
 */
function gamesBack(leader, picker) {
    const decided = p => (p?.wins || 0) + (p?.losses || 0);
    if (!decided(leader) || !decided(picker)) return null;
    const back = ((leader.wins || 0) - (picker.wins || 0)
        + (picker.losses || 0) - (leader.losses || 0)) / 2;
    return back > 0 ? back : null;
}

/**
 * The standings table on a phone (December 2026, the owner's pick of four
 * layouts): the same stats as renderStandingsTable, with win, loss and push
 * in one Record column so nothing scrolls sideways. Games back is on
 * every scope; the season adds the change on last season, and a tap on a
 * picker opens their picks, last three weeks and best week (the owner wanted
 * Last 3 and net off the row). A week or a range has nothing to open.
 */
function renderStandingsPhone(stats, { season = true, category = currentSubcategory } = {}) {
    standingsPhoneDrawn = { stats, options: { season, category } };
    const head = document.getElementById('standings-phone-head');
    const body = document.getElementById('standings-phone-body');
    if (!head || !body) return;

    head.innerHTML = `<tr><th>Picker</th><th>Record</th><th>Win %</th>${season
        ? `<th title="Games back">GB</th><th>vs ${CURRENT_SEASON - 1}</th>`
        : '<th title="Games back">GB</th><th>Picks</th>'}</tr>`;

    const sorted = getSortedPickers(stats);
    if (!sorted.length) {
        body.innerHTML = '<tr><td colspan="5" class="no-data">No weeks played yet</td></tr>';
        return;
    }
    const places = rankStandings(stats);
    body.innerHTML = sorted.map(picker => {
        const wins = picker.wins || 0;
        const losses = picker.losses || 0;
        const pushes = (category === 'winner' ? picker.draws : picker.pushes) || 0;
        const back = gamesBack(sorted[0], picker);
        const change = picker.yearChange || '';
        const changeClass = change.includes('\u25b2') ? 'positive' : change.includes('\u25bc') ? 'negative' : '';
        const open = season && standingsPhoneOpen === picker.name;
        return `
            <tr class="${places[picker.name] === 1 ? 'leader' : ''}"${season ? ` data-phone-picker="${picker.name}"` : ''}>
                <td class="picker-name">${season
                    ? `<button aria-expanded="${open}">${picker.name}</button>` : picker.name}</td>
                <td>${wins}-${losses}${pushes ? `-${pushes}` : ''}</td>
                <td class="${pctCellClass(picker.percentage)}">${formatPercent(picker.percentage, 1)}</td>
                <td>${back === null ? '-' : back}</td>
                ${season ? `<td class="year-change ${changeClass}">${change || '-'}</td>`
                : `<td>${picker.totalPicks || 0}</td>`}
            </tr>${open ? `
            <tr class="standings-phone-detail"><td colspan="5"><div>
                <span>Picks<b>${picker.totalPicks || 0}</b></span>
                <span>Last 3 weeks<b class="${pctCellClass(picker.last3WeekPct)}">${formatPercent(picker.last3WeekPct, 1)}</b></span>
                <span>Best week<b>${picker.bestWeek ? `Week ${picker.bestWeek}` : '-'}</b></span>
            </div></td></tr>` : ''}`;
    }).join('');
}

// --- The season chart on a phone --------------------------------------------
//
// December 2026, the owner's design over three rounds of mockups: the app's
// picker in their colour, everyone else grey until tapped, a Win % / Games
// back switch and a Season / Last 6 one. Win % is curved and has a table of
// the week under it; Games back is straight week to week (a curve bulged past
// the Lead line) with the names and numbers at the line ends and no list.
// Module state, so a live refresh redraws it as the reader left it.
const TREND_PHONE_RECENT = 6;
let trendPhoneMode = 'pct';        // 'pct' or 'gb'
let trendPhoneRecent = false;      // the last six weeks rather than the season
let trendPhoneWeek = null;         // the week being read; null is the latest
let trendPhoneAlso = new Set();    // pickers tapped into colour beside the app's
let trendPhoneDrawn = null;        // what it was last drawn from

/**
 * Every picker's season after each week played: { last, weeks: [null, {...}] },
 * weeks[n][picker] being the record after week n, its place, games back, and
 * what they went that week (null when nothing of theirs was scored).
 */
function trendPhoneSeries(computed, category) {
    const pickers = Object.keys(computed || {})
        .filter(name => cowherdBelongsIn(name, category, computed[name][category]));
    const played = pickers.flatMap(name => computed[name].byWeek
        .filter(w => w[category].wins + w[category].losses + w[category].pushes > 0).map(w => w.week));
    const last = played.length ? Math.max(...played) : 0;
    const running = {};
    const weeks = [null];
    for (let week = 1; week <= last; week++) {
        const rows = {};
        pickers.forEach(name => {
            const own = computed[name].byWeek.find(w => w.week === week)?.[category];
            const that = own && own.wins + own.losses + own.pushes > 0 ? own : null;
            const before = running[name] || { wins: 0, losses: 0, pushes: 0 };
            const now = {
                wins: before.wins + (that?.wins || 0),
                losses: before.losses + (that?.losses || 0),
                pushes: before.pushes + (that?.pushes || 0)
            };
            running[name] = now;
            rows[name] = { name, ...now, percentage: recordPercentage(now), that };
        });
        const places = rankStandings(rows);
        const leader = getSortedPickers(rows)[0];
        Object.values(rows).forEach(row => {
            row.place = places[row.name];
            row.back = row.percentage === null ? null : gamesBack(leader, row) || 0;
        });
        weeks.push(rows);
    }
    return { last, weeks };
}

/** An SVG path through the points: Chart.js's spline at tension 0.3, or straight. */
function trendPhonePath(points, curved) {
    const at = p => p.map(v => v.toFixed(1)).join(' ');
    if (!points.length) return '';
    if (!curved) return 'M' + points.map(at).join('L');
    const controls = points.map((p, i) => {
        const a = points[i - 1] || p;
        const b = points[i + 1] || p;
        const before = Math.hypot(p[0] - a[0], p[1] - a[1]);
        const after = Math.hypot(b[0] - p[0], b[1] - p[1]);
        const span = before + after || 1;
        const pull = (d, sign) => [0, 1].map(k => p[k] + sign * 0.3 * d / span * (b[k] - a[k]));
        return [pull(before, -1), pull(after, 1)];
    });
    return 'M' + at(points[0]) + points.slice(1).map((p, i) =>
        `C${at(controls[i][1])} ${at(controls[i + 1][0])} ${at(p)}`).join('');
}

/** Games back as the chart words it: the leader leads, level is 0. */
function trendPhoneBackText(row) {
    if (row.back === null) return '-';
    return row.back || (row.place === 1 ? 'Lead' : 0);
}

/** The week being read: the one chosen, or the latest the app's picker has a result in. */
function trendPhoneReading({ last, weeks }, first) {
    if (trendPhoneWeek !== null) return Math.min(last, Math.max(first, trendPhoneWeek));
    for (let week = last; week >= first; week--) {
        if (!weeks[week][currentPicker] || weeks[week][currentPicker].that) return week;
    }
    return last;
}

const TREND_PHONE_WIDTH = 320;

function trendPhoneFrame(last) {
    const recent = trendPhoneRecent && last > TREND_PHONE_RECENT;
    return {
        recent,
        first: recent ? last - TREND_PHONE_RECENT + 1 : 1,
        // The whole season's axis, as on the desktop chart: the lines stop
        // where the season has got to.
        end: recent ? last : FIRST_PLAYOFF_WEEK - 1,
        left: 36,
        right: trendPhoneMode === 'pct' ? 8 : recent ? 114 : 70
    };
}

function trendPhoneSvg(series, frame, reading) {
    const back = trendPhoneMode === 'gb';
    const { last, weeks } = series;
    const { first, end, left, right, recent } = frame;
    const width = TREND_PHONE_WIDTH;
    const height = back ? 290 : 250;
    const top = 10;
    const bottom = height - 24;
    const value = row => (back ? row.back : row.percentage);
    const shown = weeks.slice(first);
    const values = shown.flatMap(rows => Object.values(rows).map(value)).filter(v => v !== null);

    let low, high, step;
    if (back) {
        low = 0;
        const most = Math.max(...values, 1);
        step = most > 16 ? 5 : most > 8 ? 3 : most > 3 ? 2 : 1;
        high = Math.ceil(most / step) * step;
    } else {
        low = Math.min(...values);
        high = Math.max(...values);
        step = high - low > 50 ? 20 : high - low > 25 ? 10 : 5;
        low = Math.floor(low / step) * step;
        high = Math.ceil(high / step) * step;
        if (high === low) { low = Math.max(0, low - step); high = Math.min(100, high + step); }
    }
    const x = week => left + (week - first) / (end - first) * (width - left - right);
    const y = v => top + (back ? v - low : high - v) / (high - low) * (bottom - top);

    let svg = '';
    for (let v = low; v <= high; v += step) {
        svg += `<line class="trend-grid" x1="${left}" x2="${back ? x(last) : width - right}" y1="${y(v)}" y2="${y(v)}"/>`
            + `<text x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${back ? v || 'Lead' : v + '%'}</text>`;
    }
    for (let week = first; week <= end; week++) {
        if (!recent && week % 3 !== 1) continue;
        svg += `<text x="${x(week)}" y="${height - 6}" text-anchor="middle">${week === first ? 'Wk ' : ''}${week}</text>`;
    }
    svg += `<line class="trend-reading" x1="${x(reading)}" x2="${x(reading)}" y1="${top}" y2="${bottom}"/>`;

    // Greys first, then the tapped ones, then the app's picker on top.
    const lit = name => name === currentPicker || trendPhoneAlso.has(name);
    const layer = name => (name === currentPicker ? 2 : lit(name) ? 1 : 0);
    const names = Object.keys(weeks[last]).sort((a, b) => layer(a) - layer(b));
    const ends = [];
    names.forEach(name => {
        const points = [];
        shown.forEach((rows, i) => {
            const v = value(rows[name]);
            if (v !== null) points.push([x(first + i), y(v)]);
        });
        if (!points.length) return;
        const colour = CHART_COLORS[name];
        svg += `<path class="trend-line${lit(name) ? ' lit' : ''}${name === currentPicker ? ' own' : ''}"`
            + `${lit(name) ? ` stroke="${colour}"` : ''} d="${trendPhonePath(points, !back)}"/>`;
        const now = value(weeks[reading][name]);
        if (now !== null) {
            svg += `<circle class="trend-dot" r="${lit(name) ? 5 : 3.5}" cx="${x(reading)}" cy="${y(now)}"`
                + `${lit(name) ? ` fill="${colour}"` : ''}/>`;
        }
        ends.push({ name, y: points[points.length - 1][1], place: weeks[last][name].place });
    });

    if (back) {
        // Names and numbers at the line ends, kept clear of each other and
        // inside the plot.
        const gap = 22;
        ends.sort((a, b) => a.y - b.y || a.place - b.place);
        ends.forEach((e, i) => { if (i) e.y = Math.max(e.y, ends[i - 1].y + gap); });
        for (let i = ends.length - 1, floor = bottom; i >= 0; i--, floor -= gap) ends[i].y = Math.min(ends[i].y, floor);
        const at = x(last) + 12;
        ends.forEach(e => {
            svg += `<g data-trend-who="${e.name}" role="button" tabindex="0" aria-pressed="${lit(e.name)}">`
                + `<rect x="${at - 5}" y="${e.y - gap / 2}" width="${width - at + 5}" height="${gap}" fill="transparent"/>`
                + (lit(e.name) ? `<circle r="3.5" cx="${at}" cy="${e.y}" fill="${CHART_COLORS[e.name]}"/>` : '')
                + `<text class="trend-end${lit(e.name) ? ' lit' : ''}" x="${at + 7}" y="${e.y + 4}">${e.name}`
                + `<tspan x="${width}" text-anchor="end">${trendPhoneBackText(weeks[reading][e.name])}</tspan></text></g>`;
        });
    }
    return `<svg viewBox="0 0 ${width} ${height}" role="group" aria-label="${back ? 'Games back' : 'Win %'} by week">${svg}</svg>`;
}

/** The table under Win %: the week's order, records and what each picker went. */
function trendPhoneListHtml(series, reading) {
    const rows = getSortedPickers(series.weeks[reading]);
    return `<div class="trend-phone-week"><span>After ${historyWeekName(reading)}</span><span>That wk</span></div>`
        + rows.map(row => {
            const lit = row.name === currentPicker || trendPhoneAlso.has(row.name);
            const { that } = row;
            const tone = !that || that.wins === that.losses ? '' : that.wins > that.losses ? ' positive' : ' negative';
            const record = r => `${r.wins}-${r.losses}${r.pushes ? `-${r.pushes}` : ''}`;
            return `<button data-trend-who="${row.name}" aria-pressed="${lit}" class="${lit ? 'lit' : ''}">`
                + `<span class="trend-place">${row.place}</span>`
                + `<span class="trend-name">${row.name}${lit ? `<i style="background:${CHART_COLORS[row.name]}"></i>` : ''}</span>`
                + `<span class="trend-record">${record(row)}</span>`
                + `<span>${formatPercent(row.percentage, 1)}</span>`
                + `<span class="trend-that${tone}">${that ? record(that) : '-'}</span></button>`;
        }).join('');
}

function renderTrendPhone(computed, category) {
    const root = document.getElementById('trend-phone');
    const plot = document.getElementById('trend-phone-plot');
    const list = document.getElementById('trend-phone-list');
    const controls = document.getElementById('trend-phone-controls');
    if (!root || !plot || !list || !controls) return;
    trendPhoneDrawn = { computed, category };
    const series = trendPhoneSeries(computed, category);
    if (!series.last) {
        controls.innerHTML = controls.dataset.drawn = list.innerHTML = '';
        plot.innerHTML = '<p class="trend-phone-none">No weeks played yet</p>';
        return;
    }
    const frame = trendPhoneFrame(series.last);
    const reading = trendPhoneReading(series, frame.first);
    const choice = (id, label, chosen, options) =>
        `<div class="card-select"><span class="plain-select"><select id="trend-phone-${id}" aria-label="${label}">`
        + options.map(([value, text]) =>
            `<option value="${value}"${value === chosen ? ' selected' : ''}>${text}</option>`).join('')
        + '</select></span></div>';
    const html = choice('mode', 'Chart', trendPhoneMode, [['pct', 'Win %'], ['gb', 'Games Back']])
        + (series.last > TREND_PHONE_RECENT ? choice('span', 'Weeks', frame.recent ? 'recent' : 'season',
            [['season', 'Season to Date'], ['recent', `Last ${TREND_PHONE_RECENT} Weeks`]]) : '');
    // Only when it has changed, so a live refresh leaves an open dropdown alone.
    if (controls.dataset.drawn !== html) {
        controls.dataset.drawn = html;
        controls.innerHTML = html;
    }
    plot.innerHTML = (trendPhoneMode === 'gb'
        ? `<div class="trend-phone-week"><span></span><span>After ${historyWeekName(reading)}</span></div>` : '')
        + trendPhoneSvg(series, frame, reading);
    list.innerHTML = trendPhoneMode === 'pct' ? trendPhoneListHtml(series, reading) : '';
}

function redrawTrendPhone() {
    if (trendPhoneDrawn) renderTrendPhone(trendPhoneDrawn.computed, trendPhoneDrawn.category);
}

/** One of the dropdowns changed, or a picker's name was tapped. */
function trendPhoneTap({ trendMode, trendSpan, trendWho }) {
    if (trendMode) {
        trendPhoneMode = trendMode;
    } else if (trendSpan) {
        trendPhoneRecent = trendSpan === 'recent';
    } else if (trendWho && trendWho !== currentPicker) {
        if (!trendPhoneAlso.delete(trendWho)) trendPhoneAlso.add(trendWho);
    } else {
        return;
    }
    redrawTrendPhone();
}

/** The week under a finger or the mouse. */
function readTrendPhoneAt(clientX) {
    const svg = document.querySelector('#trend-phone-plot svg');
    if (!svg || !trendPhoneDrawn) return;
    const { last } = trendPhoneSeries(trendPhoneDrawn.computed, trendPhoneDrawn.category);
    const { first, end, left, right } = trendPhoneFrame(last);
    const box = svg.getBoundingClientRect();
    const at = (clientX - box.left) / box.width * TREND_PHONE_WIDTH;
    const week = Math.round(first + (at - left) / (TREND_PHONE_WIDTH - left - right) * (end - first));
    const chosen = Math.min(last, Math.max(first, week));
    if (chosen === trendPhoneWeek) return;
    trendPhoneWeek = chosen;
    redrawTrendPhone();
}

/** Wired once, on elements the redraws leave in place. */
function setupTrendPhone() {
    const root = document.getElementById('trend-phone');
    const plot = document.getElementById('trend-phone-plot');
    if (!root || !plot) return;
    root.addEventListener('click', e => {
        const target = e.target.closest('[data-trend-who]');
        if (target) trendPhoneTap(target.dataset);
        else if (plot.contains(e.target)) readTrendPhoneAt(e.clientX);
    });
    root.addEventListener('change', e => {
        if (e.target.id === 'trend-phone-mode') trendPhoneTap({ trendMode: e.target.value });
        else if (e.target.id === 'trend-phone-span') trendPhoneTap({ trendSpan: e.target.value });
    });
    root.addEventListener('keydown', e => {
        const target = e.target.closest('g[data-trend-who]');
        if (!target || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        trendPhoneTap(target.dataset);
    });
    // A sideways drag reads the weeks; an up-and-down one is the page's
    // (touch-action: pan-y). Each redraw replaces the chart, so the plot
    // around it holds the finger, not the line it landed on.
    plot.addEventListener('pointerdown', e => {
        if (e.pointerType !== 'mouse' && !e.target.closest('[data-trend-who]')) plot.setPointerCapture(e.pointerId);
    });
    plot.addEventListener('pointermove', e => {
        if (!e.target.closest('[data-trend-who]')) readTrendPhoneAt(e.clientX);
    });
}

/**
 * One week's record in a category, shaped for renderStandingsTable. The same
 * engine as the season table over the one week, so the season is the sum of
 * the weeks. Last 3-Wk, Best Week and Year Chg are season measures and are
 * not shown for a week; the 'week' column set leaves them out.
 */
function standingsWeekStats(week, category) {
    return standingsRangeStats(week, week, category);
}

/**
 * The record over weeks first to last inclusive, in the same shape. Again the
 * same engine, so a range is the sum of its weeks and the full range is the
 * season. Shown with the record-only column set: Last 3-Wk, Best Week and
 * Year Chg describe a whole season.
 */
function standingsRangeStats(first, last, category) {
    return standingsFromComputed(
        calculateStatsForWeeks(first, last, PICKERS_WITH_COWHERD), category);
}

function renderDashboard() {
    // Before the guard below: the marking has to come off even on the render
    // that bails out, or it outlives the data it describes.
    updateProvisionalIndicator();

    // dashboardData only exists when the legacy workbook was loaded. A computed
    // season has none and must still render, so bail only when there is neither.
    if (!dashboardData && !usingComputedStandings()) return;

    let stats, weeklyData;

    // Use subcategory to determine which stats to show
    // The stats workbook only exists for LEGACY_SHEETS_SEASON. From the season
    // after that, the same numbers are computed from picks + results instead,
    // so nobody has to hand-maintain a spreadsheet for the standings to work.
    const computeLocally = usingComputedStandings();
    const range = regularSeasonWeekRange();
    // Cowherd is scored in the same pass and then kept to the Blazin' 5
    // column by cowherdBelongsIn(); see COWHERD_CATEGORY.
    const computed = computeLocally
        ? calculateStatsForWeeks(range.first, range.last, PICKERS_WITH_COWHERD)
        : null;
    // Same weeks, last season - what the Year Chg column is a delta against.
    const prior = computeLocally
        ? priorSeasonStats(range.first, range.last, PICKERS_WITH_COWHERD)
        : null;
    // The two priced categories carry each picker's winnings onto their card,
    // at the stake chosen on the Winnings card. Same computed stats, so the
    // money and the record on a card are always the same picks.
    const winnings = computeLocally && WINNINGS_CATEGORIES.includes(currentSubcategory)
        ? calculateWinnings(getWinningsStake(), { computed })
        : null;
    const useComputed = category => {
        stats = standingsFromComputed(computed, category, prior);
        weeklyData = weeklySeriesFromComputed(computed, category);
    };

    switch (currentSubcategory) {
        case 'line':
            if (computeLocally) { useComputed('line'); break; }
            stats = dashboardData.linePicks;
            weeklyData = dashboardData.weeklyLinePicks;
            break;
        case 'blazin':
            if (computeLocally) { useComputed('blazin'); break; }
            stats = dashboardData.blazin5;
            weeklyData = dashboardData.weeklyBlazin5;
            break;
        case 'winner':
            if (computeLocally) { useComputed('winner'); break; }
            stats = dashboardData.winnerPicks;
            weeklyData = dashboardData.weeklyWinnerPicks;
            break;
        case 'playoffs':
            stats = calculatePlayoffStats();
            weeklyData = null; // No weekly trend for combined playoffs
            break;
        default:
            return;
    }

    // Calculate worst week from actual picks data (for Blazin' 5)
    if (currentSubcategory === 'blazin' && stats) {
        const worstWeeks = calculateWorstBlazinWeeks();
        Object.keys(stats).forEach(picker => {
            if (worstWeeks[picker]) {
                stats[picker].worstWeek = worstWeeks[picker];
            }
        });
    }

    if (winnings && stats) {
        Object.keys(stats).forEach(picker => {
            const w = winnings[picker]?.[currentSubcategory];
            if (w) stats[picker].winnings = w;
        });
    }

    // PRIMARY: Render leaderboard
    renderLeaderboard(stats);

    // Get section elements
    const performanceInsightsSection = document.getElementById('performance-insights-section');
    const recordsAnalysisSection = document.getElementById('records-analysis-section');
    const playoffStandingsSection = document.getElementById('playoff-standings-section');
    const playoffComparisonSection = document.getElementById('playoff-comparison-section');

    // Playoffs tab: show leaderboard cards and playoff standings table, hide other sections
    if (currentSubcategory === 'playoffs') {
        updateStandingsScopeControls();
        performanceInsightsSection?.classList.add('hidden');
        recordsAnalysisSection?.classList.add('hidden');
        playoffStandingsSection?.classList.remove('hidden');
        playoffComparisonSection?.classList.remove('hidden');
        renderPlayoffStandingsTable(stats);
        renderPlayoffComparison();
        return;
    }

    // Hide playoff standings table and comparison for non-playoff tabs
    playoffStandingsSection?.classList.add('hidden');
    playoffComparisonSection?.classList.add('hidden');

    // Show sections for non-playoff tabs
    performanceInsightsSection?.classList.remove('hidden');
    recordsAnalysisSection?.classList.remove('hidden');

    // SECONDARY: the standings table on its own, at the chosen scope. The
    // cards above and the charts below stay on the season.
    populateStandingsWeeks();
    populateStandingsRange();
    updateStandingsScopeControls();
    if (standingsScope === 'week' && computeLocally) {
        const weekStats = standingsWeek === null ? {} : standingsWeekStats(standingsWeek, currentSubcategory);
        renderStandingsTable(weekStats, { columns: 'week', week: standingsWeek });
        renderStandingsPhone(weekStats, { season: false });
    } else if (standingsScope === 'range' && computeLocally) {
        const rangeStats = standingsRangeFrom === null ? {}
            : standingsRangeStats(standingsRangeFrom, standingsRangeTo, currentSubcategory);
        renderStandingsTable(rangeStats, { columns: 'week', week: standingsRangeFrom });
        renderStandingsPhone(rangeStats, { season: false });
    } else {
        renderStandingsTable(stats);
        renderStandingsPhone(stats);
    }

    // TERTIARY: the charts, insights and patterns that sit with the records
    renderTrendChart(weeklyData, currentSubcategory);
    renderTrendPhone(computed, currentSubcategory);
    // Lone wolf and consensus are both computed from picks + results, like the
    // standings are, so neither is behind the dashboardData gate that used to
    // blank the whole Insights panel. Group stats and favourites-vs-underdogs
    // are still the workbook's and stay blank until they get the same
    // treatment as the standings table.
    renderInsights(computeLocally
        ? calculateConsensusRecord(currentSubcategory)
        : dashboardData?.universalAgreement);
    renderPatternsPanel();
    // Heading and grid together: the heading on its own over an empty grid
    // reads as a panel that failed to load rather than one with nothing to say.
    // Hidden on the subtab's own record, not on the object: a season can have
    // line picks scored and no Blazin' 5 yet.
    const groupOverall = computeLocally
        ? groupOverallFromComputed(computed)
        : dashboardData?.groupOverall;
    const groupRecord = groupOverall?.[GROUP_OVERALL_KEYS[currentSubcategory]];
    document.getElementById('group-performance-section')
        ?.classList.toggle('hidden', !groupRecordHasPicks(groupRecord));
    if (groupRecordHasPicks(groupRecord)) {
        renderGroupStats(groupOverall);
    }

    // Only show Favorites vs Underdogs chart on Line Picks tab
    const standingsChartContainer = document.getElementById('standings-chart-container');
    if (standingsChartContainer) {
        // Line Picks only - the split is about which side of a price was taken,
        // which the straight-up and Blazin' 5 tabs are not asking about.
        const favUnderdog = currentSubcategory !== 'line' ? null
            : (computeLocally ? favoritesVsUnderdogsFromPicks() : dashboardData?.favoritesVsUnderdogs);
        // Hidden until there is something to plot: renderFavUnderdogChart()
        // returns early on empty data, which used to leave an empty chart box
        // sitting on the tab all season.
        const showChart = favUnderdogHasPicks(favUnderdog);
        standingsChartContainer.classList.toggle('hidden', !showChart);
        if (showChart) {
            renderFavUnderdogChart(favUnderdog);
        }
    }

    // TERTIARY: Records & Analysis - configure tabs based on subcategory
    const blazinRecordsTab = document.querySelector('[data-panel="blazin-records-panel"]');
    const teamRecordsTab = document.querySelector('[data-panel="team-records-panel"]');

    if (currentSubcategory === 'blazin') {
        // Show Blazin' 5 Records tab, hide Team Records tab
        blazinRecordsTab?.classList.remove('hidden');
        teamRecordsTab?.classList.add('hidden');
        renderBlazinTeamPickRecords();
        renderBlazinSpreadRecords();
    } else if (currentSubcategory === 'line') {
        // Show Team Records tab, hide Blazin' 5 Records tab
        blazinRecordsTab?.classList.add('hidden');
        teamRecordsTab?.classList.remove('hidden');
        renderTeamPickRecords();
    } else {
        // Winner tab - hide both record tabs
        blazinRecordsTab?.classList.add('hidden');
        teamRecordsTab?.classList.add('hidden');
    }

    activateFirstVisibleConsolidatedTab(recordsAnalysisSection);
}

/**
 * Keep a consolidated section on a tab that is actually up.
 *
 * The two records tabs come and go with the subcategory, so the active one can
 * be hidden out from under the panel it is showing. Only a hidden active tab
 * moves the section: the section also holds Charts, Insights and Patterns now,
 * and re-rendering must not pull somebody off one of those and back onto
 * whichever records table the subcategory happens to imply.
 */
function activateFirstVisibleConsolidatedTab(section) {
    if (!section) return;

    const tabs = Array.from(section.querySelectorAll('.consolidated-tab'));
    const active = tabs.find(tab => tab.classList.contains('active'));
    if (active && !active.classList.contains('hidden')) return;

    tabs.find(tab => !tab.classList.contains('hidden'))?.click();
}

/**
 * Calculate team pick records for a specific picker (line picks)
 */
function calculateTeamPickRecords(picker) {
    return bucketRecords(gradedLinePicks([picker]), teamsInGame);
}

// Sort state for team records tables
const teamRecordsSortState = {
    line: { column: 'pct', direction: 'desc' },
    blazin: { column: 'record', direction: 'desc' },
    spread: { column: 'record', direction: 'desc' },
    'history-blazin': { column: 'record', direction: 'desc' },
    'history-spread': { column: 'record', direction: 'desc' }
};

/**
 * Sort team records data based on column and direction
 */
function sortTeamRecordsData(data, column, direction) {
    return [...data].sort((a, b) => {
        let comparison = 0;
        switch (column) {
            case 'team':
                comparison = a.team.localeCompare(b.team);
                break;
            case 'spread':
                // Sort by spread value numerically
                comparison = a.spreadValue - b.spreadValue;
                break;
            case 'record':
                // Sort by margin (wins - losses), then by more wins as tiebreaker
                const marginA = a.wins - a.losses;
                const marginB = b.wins - b.losses;
                comparison = marginB - marginA;
                if (comparison === 0) comparison = b.wins - a.wins;
                break;
            case 'picks':
                comparison = b.total - a.total;
                break;
            case 'pct':
            default: {
                // Ranked by rankingScore, so sample size counts; a row with
                // nothing decided (pushes only) still sorts last.
                const rank = r => (r.pct == null ? -1 : rankingScore(r));
                comparison = rank(b) - rank(a);
                if (comparison === 0) comparison = (b.wins + b.losses) - (a.wins + a.losses);
                break;
            }
        }
        return direction === 'asc' ? -comparison : comparison;
    });
}

/**
 * Handle sorting when column header is clicked
 */
function handleTeamRecordsSort(tableType, column) {
    const state = teamRecordsSortState[tableType];

    // Toggle direction if same column, otherwise default to desc (except team/spread which defaults to asc)
    if (state.column === column) {
        state.direction = state.direction === 'desc' ? 'asc' : 'desc';
    } else {
        state.column = column;
        state.direction = (column === 'team' || column === 'spread') ? 'asc' : 'desc';
    }

    // Update header icons
    const tableIds = {
        line: 'team-records-table',
        blazin: 'blazin-team-records-table',
        spread: 'blazin-spread-records-table',
        'history-blazin': 'history-blazin-team-table',
        'history-spread': 'history-blazin-spread-table'
    };
    const table = document.getElementById(tableIds[tableType]);
    if (table) {
        table.querySelectorAll('th.sortable').forEach(th => {
            const sortCol = th.getAttribute('data-sort');
            const icon = th.querySelector('.sort-icon');
            if (sortCol === column) {
                th.classList.add('active');
                th.classList.toggle('desc', state.direction === 'desc');
                th.classList.toggle('asc', state.direction === 'asc');
                icon.textContent = state.direction === 'desc' ? '▼' : '▲';
            } else {
                th.classList.remove('active', 'desc', 'asc');
                icon.textContent = '';
            }
        });
    }

    // Re-render the table
    if (tableType === 'line') {
        renderTeamPickRecords();
    } else if (tableType === 'blazin') {
        renderBlazinTeamPickRecords();
    } else if (tableType === 'spread') {
        renderBlazinSpreadRecords();
    } else if (tableType === 'history-blazin') {
        renderHistoryBlazinTeamRecords();
    } else if (tableType === 'history-spread') {
        renderHistoryBlazinSpreadRecords();
    }
}

/**
 * Render the team pick records table
 */
function renderTeamPickRecords(picker = null) {
    const dropdown = document.getElementById('team-records-picker');
    const tbody = document.getElementById('team-records-body');

    if (!tbody) return;

    // Use provided picker or get from dropdown
    const selectedPicker = picker || dropdown?.value || 'Stephen';

    // Calculate records for this picker
    const teamRecords = calculateTeamPickRecords(selectedPicker);

    const rows = sortTeamRecordsData(recordsTableData(teamRecords, 'team'), teamRecordsSortState.line.column, teamRecordsSortState.line.direction);

    tbody.innerHTML = recordsRowsHtml(rows, '', teamLabelCell);

    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-light);">No picks data available</td></tr>';
    }
}

/**
 * Toggle team details expansion
 */
function toggleTeamDetails(teamId) {
    const detailsRow = document.getElementById(`details-${teamId}`);
    if (detailsRow) {
        detailsRow.classList.toggle('hidden');
    }
}

/** A Blazin' 5 week is perfect at five wins, no losses and no pushes. */
const PERFECT_BLAZIN_WINS = 5;

/** Whether a week's record is a perfect one. */
function isPerfectBlazinWeek(rec) {
    return Boolean(rec) && rec.wins === PERFECT_BLAZIN_WINS && !rec.losses && !rec.pushes;
}

/**
 * Whether a week's record is a winless one: the mirror of a perfect week,
 * strictly 0-5-0. A push is not a loss, so 0-4-1 does not count.
 */
function isWinlessBlazinWeek(rec) {
    return Boolean(rec) && rec.losses === PERFECT_BLAZIN_WINS && !rec.wins && !rec.pushes;
}

/**
 * A season's Blazin' 5 weeks whose record passes `test`, per picker, as a
 * list of week numbers. The 5-0 and 0-5 cards are this with a different test.
 *
 * Read off calculateStatsForWeeks' per-week breakdown, so a week is scored
 * exactly as the standings score it - each pick at its own line. Regular
 * season only, which is the only time the star is offered.
 *
 * Cowherd's picks are not in the archives, only his week-by-week record, so
 * his come from cowherdWeeklyResults() for every season alike. The 2022 and
 * earlier archives hold his as a season aggregate with no weeks in it, so
 * those seasons can say nothing about his.
 */
function blazinWeeksMatching(test, season = CURRENT_SEASON) {
    const lastRegular = FIRST_PLAYOFF_WEEK - 1;
    const last = Number(season) === CURRENT_SEASON
        ? regularSeasonWeekRange().last
        : Math.min(getMaxWeekForSeason(season), lastRegular);
    const pickers = getPickersForSeason(season);
    const computed = calculateStatsForWeeks(1, last, pickers, { season });
    const out = {};
    pickers.forEach(picker => {
        out[picker] = computed[picker].byWeek
            .filter(w => test(w.blazin))
            .map(w => w.week);
    });

    const cowherd = cowherdWeeklyResults(season);
    if (cowherd && !cowherd.aggregate) {
        out[COWHERD] = Object.keys(cowherd).map(Number)
            .filter(week => week <= lastRegular && test(cowherd[week]))
            .sort((a, b) => a - b);
    }
    return out;
}

/** A season's 5-0 Blazin' 5 weeks, per picker. Strictly 5-0-0: 4-0-1 is not one. */
function perfectBlazinWeeks(season = CURRENT_SEASON) {
    return blazinWeeksMatching(isPerfectBlazinWeek, season);
}

/** A season's 0-5 Blazin' 5 weeks, per picker. Strictly 0-5-0: 0-4-1 is not one. */
function winlessBlazinWeeks(season = CURRENT_SEASON) {
    return blazinWeeksMatching(isWinlessBlazinWeek, season);
}

/**
 * Every picker's matching Blazin' 5 weeks across all the seasons on hand,
 * oldest first, with the count and the most recent one to hand. `weeksFor`
 * is perfectBlazinWeeks or winlessBlazinWeeks. `missing` names the archived
 * seasons not loaded yet, which the card says while it waits.
 */
function blazinWeeksAllTime(weeksFor) {
    const seasons = [...AVAILABLE_SEASONS].sort((a, b) => a - b);
    const missing = seasons.filter(s => s !== CURRENT_SEASON && !getSeasonData(s));
    const byPicker = {};
    PICKERS_WITH_COWHERD.forEach(p => { byPicker[p] = { count: 0, weeks: [], last: null }; });

    seasons.filter(s => !missing.includes(s)).forEach(season => {
        const weeks = weeksFor(season);
        Object.keys(weeks).forEach(picker => {
            const entry = byPicker[picker];
            if (!entry) return;
            weeks[picker].forEach(week => {
                entry.weeks.push({ season, week });
                entry.count++;
                entry.last = { season, week };
            });
        });
    });
    return { byPicker, missing };
}

function perfectBlazinWeeksAllTime() {
    return blazinWeeksAllTime(perfectBlazinWeeks);
}

function winlessBlazinWeeksAllTime() {
    return blazinWeeksAllTime(winlessBlazinWeeks);
}

// One load of the archives for the all-time cards, shared by every render.
let archivesLoading = null;
// Whether that load has finished, so a caller need not redraw for it.
let archivesSettled = false;

// Which pickers' rows on the 5-0 and 0-5 cards are open onto their weeks.
// Outside the render, as asIsExpanded is: the cards are redrawn when the
// archives land and on every dashboard refresh, and an open row must not
// snap shut.
const perfectWeeksExpanded = new Set();
const winlessWeeksExpanded = new Set();

// How each card is ordered: by total, or by the most recent one. Total is
// the default - it is a tally first.
let perfectWeeksSort = 'total';
let winlessWeeksSort = 'total';

/** Order the 5-0 card by 'total' or 'last'. */
function setPerfectWeeksSort(sort) {
    if (sort !== 'total' && sort !== 'last') return;
    perfectWeeksSort = sort;
    renderPerfectWeeksCard();
}

/** Order the 0-5 card by 'total' or 'last'. */
function setWinlessWeeksSort(sort) {
    if (sort !== 'total' && sort !== 'last') return;
    winlessWeeksSort = sort;
    renderWinlessWeeksCard();
}

/**
 * The card's order. By total: most first, the more recent breaking a tie. By
 * last: most recent first, the bigger total breaking a tie, and anyone who
 * has never done it at the bottom either way.
 */
function comparePerfectWeeks(a, b, sort = perfectWeeksSort) {
    const byTotal = b.count - a.count;
    const byLast = compareSeasonWeek(b.last, a.last);
    return sort === 'last' ? (byLast || byTotal) : (byTotal || byLast);
}

/** Open or close a picker's row on the 5-0 card. */
function togglePerfectWeeks(picker) {
    if (perfectWeeksExpanded.has(picker)) perfectWeeksExpanded.delete(picker);
    else perfectWeeksExpanded.add(picker);
    renderPerfectWeeksCard();
}

/** Open or close a picker's row on the 0-5 card. */
function toggleWinlessWeeks(picker) {
    if (winlessWeeksExpanded.has(picker)) winlessWeeksExpanded.delete(picker);
    else winlessWeeksExpanded.add(picker);
    renderWinlessWeeksCard();
}

/**
 * Load every archived season that is not in yet, quietly, once. The 5-0 and
 * 0-5 cards are all-time, and the archives are otherwise only loaded on
 * demand for the History tab. A season that fails to load (the year just
 * finished, before it is archived) resolves to null and is simply not
 * counted; loadSeasonData already swallows that 404.
 */
function ensureArchivesLoaded() {
    if (!archivesLoading) {
        archivesLoading = Promise.all(AVAILABLE_SEASONS
            .filter(s => s !== CURRENT_SEASON && !getSeasonData(s))
            .map(s => loadSeasonData(s, { quiet: true }).catch(() => null)));
        archivesLoading.then(() => { archivesSettled = true; });
    }
    return archivesLoading;
}

/**
 * The Perfect Weeks card on the Insights panel: who has gone 5-0, how many
 * times across every season, and when they last did.
 */
function renderPerfectWeeksCard() {
    renderBlazinWeeksCard({
        cardId: 'perfect-weeks-card',
        record: '5-0',
        image: 'blazin-5.png',
        allTime: perfectBlazinWeeksAllTime,
        expanded: perfectWeeksExpanded,
        sort: perfectWeeksSort,
        toggle: 'togglePerfectWeeks',
        setSort: 'setPerfectWeeksSort',
        redraw: renderPerfectWeeksCard
    });
}

/**
 * The Winless Weeks card beside it: the same tally for 0-5. The leader is
 * the one nobody wants to be, so the card's CSS colours them red.
 */
function renderWinlessWeeksCard() {
    renderBlazinWeeksCard({
        cardId: 'winless-weeks-card',
        record: '0-5',
        image: 'blazin-5-winless.jpg',
        allTime: winlessBlazinWeeksAllTime,
        expanded: winlessWeeksExpanded,
        sort: winlessWeeksSort,
        toggle: 'toggleWinlessWeeks',
        setSort: 'setWinlessWeeksSort',
        redraw: renderWinlessWeeksCard
    });
}

/**
 * One all-time Blazin' 5 weeks card. Blazin' 5 sub-tab only - it is a
 * Blazin' 5 record - and hidden on the others.
 *
 * Drawn from whatever seasons are loaded, straight away, and again once the
 * rest of the archives arrive, so the current season is never held behind a
 * megabyte of history.
 */
function renderBlazinWeeksCard({ cardId, record, image, allTime, expanded, sort, toggle, setSort, redraw }) {
    const card = document.getElementById(cardId);
    if (!card) return;
    const show = currentSubcategory === 'blazin' && usingComputedStandings();
    card.classList.toggle('hidden', !show);
    if (!show) return;

    const { byPicker, missing } = allTime();
    if (missing.length > 0) {
        ensureArchivesLoaded().then(() => redraw());
    }

    // Cowherd is listed once any season has a week of his to count; the
    // others always are, since a zero is the point of a tracker.
    const listed = PICKERS_WITH_COWHERD.filter(p => p !== COWHERD
        || AVAILABLE_SEASONS.some(s => !missing.includes(s) && cowherdWeeklyResults(s) && !cowherdWeeklyResults(s).aggregate));
    const sorted = listed.sort((a, b) => comparePerfectWeeks(byPicker[a], byPicker[b], sort));
    const best = Math.max(0, ...sorted.map(p => byPicker[p].count));

    // One line a picker: name, when they last did it, and the count on the
    // right. No rank column - the order says it. A row with anything in it
    // opens onto the weeks themselves, newest first.
    const rows = sorted.map(picker => {
        const { count, last, weeks } = byPicker[picker];
        const leader = best > 0 && count === best;
        const open = count > 0 && expanded.has(picker);
        const detail = open ? `
            <div class="perfect-weeks-detail">
                ${[...weeks].reverse().map(w => `<span class="perfect-week-chip">${w.season} Wk ${w.week}</span>`).join('')}
            </div>` : '';
        return `
            <div class="perfect-weeks-row ${leader ? 'leader' : ''} ${count ? 'openable' : 'none'} ${open ? 'open' : ''}"
                ${count ? `onclick="${toggle}('${picker}')" title="Show the weeks"` : ''}>
                <span class="lone-wolf-name">${picker}</span>
                <span class="perfect-weeks-last">${last ? `${last.season} Wk ${last.week}` : '&ndash;'}</span>
                <span class="perfect-weeks-count">${count}</span>
            </div>${detail}
        `;
    }).join('');

    const note = missing.length > 0
        ? `<p class="insight-description">Loading ${missing.length} earlier season${missing.length === 1 ? '' : 's'}&hellip;</p>`
        : (best === 0 ? `<p class="insight-description">Nobody has gone ${record} yet.</p>` : '');

    // The same header as the lone wolf card: a picture, then the title and
    // subtitle. blazin-5.png is a local 160px crop of a Blazin' 5 segment
    // still - the original is a 3.7 MB frame, which is not for hotlinking
    // into a 60px slot. blazin-5-winless.jpg, on the 0-5 card, is a 160px
    // crop the same way.
    // The sort controls sit in the header, above the line, over the columns
    // they order; the list then starts where the lone wolf card's does.
    card.innerHTML = `
        <div class="insight-header insight-image-header perfect-weeks-header">
            <img src="${image}" alt="Blazin' 5" class="insight-image">
            <div>
                <span class="insight-title">${record} Blazin' 5 Weeks</span>
                <p class="insight-subtitle">All seasons</p>
            </div>
            <div class="perfect-weeks-sorts">
                <button type="button" class="perfect-weeks-sort perfect-weeks-last"
                    onclick="${setSort}('last')" title="Sort by most recent">Last</button>
                <button type="button" class="perfect-weeks-sort perfect-weeks-count"
                    onclick="${setSort}('total')" title="Sort by total">Total</button>
            </div>
        </div>
        ${note}
        <div class="perfect-weeks-list">
            ${rows}
        </div>
    `;
}

// ============================================================================
// Winnings
// ============================================================================
//
// Each picker's overall figure first, the detail on a tap (the owner's ask,
// December 2026): a tile a picker, and the open one's teams and weeks under
// its row. It has a row of its own under the Insights cards, so opening a
// tile never stretches them.

/** Whose detail is open, or null. Outside the render, which every load of
 *  data repeats. */
let winningsOpen = null;

/** Teams listed each side of a picker's detail. */
const WINNINGS_TEAMS_SHOWN = 3;

function toggleWinningsPicker(picker) {
    winningsOpen = winningsOpen === picker ? null : picker;
    renderWinningsCard();
    // The redraw replaced the tile that was pressed.
    document.querySelector(`#winnings-card [data-winnings-picker="${picker}"]`)?.focus({ preventScroll: true });
}

/**
 * A new stake from the section's input. Everything that shows money is
 * redrawn: the section itself and the profit line on every leaderboard card.
 */
function changeWinningsStake(value) {
    const stake = setWinningsStake(value);
    const input = document.getElementById('winnings-stake-input');
    if (input) input.value = stake;
    renderDashboard();
}

/**
 * The profit line on a leaderboard card: what this picker is up or down at
 * the chosen flat stake. Blank when there is no price to score at (straight
 * up, playoffs) or nothing scored yet.
 */
function bettingWinningsHtml(picker) {
    const w = picker.winnings;
    if (!w || w.picks === 0) return '';
    return `
        <div class="betting-winnings ${profitTone(w.profit)}">
            <span class="comparison-label">${formatStake(getWinningsStake())}/pick ${w.profit < 0 ? 'loss' : 'profit'}:</span>
            <span class="comparison-value">${formatCurrency(w.profit)}</span>
        </div>`;
}

/** '+$47' / '-$162' / '$0': whole dollars, with cents only at a stake under
 *  $10, where rounding would hide most of the figure. */
function formatWinnings(amount, stake = getWinningsStake()) {
    if (stake < 10) return formatCurrency(amount);
    const dollars = Math.round(amount);
    const sign = dollars > 0 ? '+' : dollars < 0 ? '-' : '';
    return `${sign}$${Math.abs(dollars).toLocaleString('en-US')}`;
}

/**
 * What a picker has made or lost backing each team, best first: the team
 * they took, at the line each pick is graded at, so the teams add up to the
 * picker's overall figure.
 */
function winningsByTeam(picker, category, stake = getWinningsStake()) {
    const rows = gradedLinePicks([picker], currentSeason, { blazinOnly: category === 'blazin' });
    const byTeam = bucketRecords(rows, row => {
        const name = row.pick.line === 'home' ? row.game.home : row.game.away;
        return TEAM_NAME_MAP[name] || name;
    });
    return Object.entries(byTeam)
        .map(([team, rec]) => ({
            team, wins: rec.wins, losses: rec.losses, pushes: rec.pushes, profit: profitForRecord(rec, stake)
        }))
        .sort((a, b) => (b.profit - a.profit) || a.team.localeCompare(b.team));
}

function winningsTeamHtml(t) {
    return `
        <div class="winnings-team">
            <img class="winnings-logo-light" src="${getTeamLogo(t.team)}" alt="" loading="lazy" onerror="handleLogoError(this, '${t.team}')">
            <img class="winnings-logo-dark" src="${getTeamLogoOnDark(t.team)}" alt="" loading="lazy" onerror="handleDarkLogoError(this, '${t.team}')">
            <div>
                <span class="winnings-team-name">${t.team}</span>
                <span class="winnings-team-line"><span class="winnings-amount ${profitTone(t.profit)}">${formatWinnings(t.profit)}</span>
                    <span class="winnings-record">${t.wins}-${t.losses}-${t.pushes}</span></span>
            </div>
        </div>`;
}

/** The open tile's detail: the teams behind the figure, then every week, newest first. */
function winningsDetailHtml(r, category) {
    const teams = winningsByTeam(r.picker, category);
    const made = teams.filter(t => t.profit > 0).slice(0, WINNINGS_TEAMS_SHOWN);
    const lost = teams.filter(t => t.profit < 0).slice(-WINNINGS_TEAMS_SHOWN).reverse();
    const column = (title, list) => `
        <div>
            <div class="winnings-teams-title">${title}</div>
            ${list.map(winningsTeamHtml).join('') || '<span class="winnings-record">None yet</span>'}
        </div>`;
    return `
        <div class="winnings-detail" id="winnings-detail">
            <div>
                <h4 class="winnings-detail-title">${r.picker}'s teams</h4>
                <div class="winnings-teams">
                    ${column('Made the most on', made)}
                    ${column('Lost the most on', lost)}
                </div>
            </div>
            <div>
                <h4 class="winnings-detail-title">${r.picker}'s weeks</h4>
                <div class="winnings-weeks">
                    ${[...r.byWeek].reverse().map(w => `
                    <div class="winnings-week">
                        <span>Week ${w.week}</span>
                        <span class="winnings-amount ${profitTone(w.profit)}">${formatWinnings(w.profit)}</span>
                        <span class="winnings-record">${w.wins}-${w.losses}-${w.pushes}</span>
                    </div>`).join('')}
                </div>
            </div>
        </div>`;
}

/**
 * The Winnings section: every picker's profit at a flat stake on each pick of
 * the sub-tab's category, best first, with the stake editable in the header.
 * Blazin' 5 and Line Picks only - straight up has no price - and hidden on
 * the others.
 */
function renderWinningsCard() {
    const card = document.getElementById('winnings-card');
    if (!card) return;
    const category = currentSubcategory;
    const show = WINNINGS_CATEGORIES.includes(category) && usingComputedStandings();
    card.classList.toggle('hidden', !show);
    if (!show) return;

    const stake = getWinningsStake();
    const all = calculateWinnings(stake);
    const rows = Object.keys(all)
        .filter(p => all[p][category] && all[p][category].picks > 0)
        .map(p => ({ picker: p, ...all[p][category] }))
        .sort((a, b) => (b.profit - a.profit) || ((b.roi || 0) - (a.roi || 0)) || a.picker.localeCompare(b.picker));

    // The detail follows its own tile; the grid's dense flow puts it under
    // that tile's row and closes the row up behind it.
    const tiles = rows.map(r => {
        const open = winningsOpen === r.picker;
        return `
            <button type="button" class="winnings-tile" data-winnings-picker="${r.picker}"
                aria-expanded="${open}" ${open ? 'aria-controls="winnings-detail"' : ''}
                onclick="toggleWinningsPicker('${r.picker}')">
                <span class="winnings-name">${r.picker}</span>
                <span class="winnings-total ${profitTone(r.profit)}">${formatWinnings(r.profit)}</span>
                <span class="winnings-record">${r.wins}-${r.losses}-${r.pushes}</span>
            </button>${open ? winningsDetailHtml(r, category) : ''}`;
    }).join('');

    card.innerHTML = `
        <div class="winnings-header">
            <div>
                <span class="insight-title">Winnings</span>
                <p class="insight-subtitle">The same stake on every ${category === 'blazin' ? "Blazin' 5" : 'line'} pick, <span style="white-space: nowrap">at -110</span></p>
            </div>
            <label class="winnings-stake-field">
                <span aria-hidden="true">$</span><input type="number" id="winnings-stake-input" class="winnings-stake-input"
                    min="1" step="5" value="${stake}" inputmode="decimal"
                    aria-label="Stake per pick, in dollars"
                    onchange="changeWinningsStake(this.value)">a pick
            </label>
        </div>
        ${rows.length
            ? `<div class="winnings-tiles" style="--winnings-tiles: ${rows.length}">${tiles}</div>`
            : '<p class="insight-description">Nothing scored yet.</p>'}
    `;
}

// ============================================================================
// Lucky & Cruel card
// ============================================================================
//
// Each picker's luck score (the owner's pick of three designs, December 2026):
// line picks won in the last two minutes or overtime, minus picks lost the
// same way. For every decided pick this season, the moment its result turned
// for good: a win's is when it stopped losing, a loss's when it stopped
// covering. A tile a picker, like Winnings, opening onto those games. Read off each game's scoring plays (the worker's
// /scoring, kept in KV once final) against the line the pick is graded at, so
// a locked or Cowherd pick turns at its own number.
//
// Live since 25 December 2026. LUCKY_COVERS_ENABLED false hides it and asks
// the worker for nothing.

const LUCKY_COVERS_ENABLED = true;
const LUCKY_CATEGORIES = ['line', 'blazin'];
const SCORING_BATCH = 16;
const SCORING_STORAGE_KEY = season => `nfl_scoring_${season}`;
/** A pick is late, and counts, when it turned with this many seconds or fewer left in the 4th, or in overtime. */
const LUCKY_LATE_SECONDS = 120;
/** How many of each an open picker lists before "Show all". */
const LUCKY_LIST_LENGTH = 3;

/** ESPN event id -> { away, home, plays } for finished games; filled as /scoring answers. */
let scoringTimelines = null;
/** Event ids already asked for this session and not final then. */
const scoringAsked = new Set();
let scoringLoading = null;
/** True while more than a batch is on its way: a score counted now would be short. */
let scoringMostlyMissing = false;
/** Whose games are open, or null, and which of their lists show in full. */
let luckyOpen = null;
const luckyShowAll = new Set();

function readScoringTimelines() {
    if (scoringTimelines) return scoringTimelines;
    scoringTimelines = new Map();
    try {
        const saved = JSON.parse(localStorage.getItem(SCORING_STORAGE_KEY(CURRENT_SEASON)) || '{}');
        Object.entries(saved).forEach(([id, t]) => scoringTimelines.set(id, t));
    } catch { /* nothing saved, or storage refused */ }
    return scoringTimelines;
}

function saveScoringTimelines() {
    try {
        localStorage.setItem(SCORING_STORAGE_KEY(CURRENT_SEASON), JSON.stringify(Object.fromEntries(scoringTimelines)));
    } catch { /* storage full or refused: the worker still has them */ }
}

/**
 * Ask the worker for every finished game of the season whose plays are not in
 * yet, a batch at a time, then redraw the card. One load at a time; a game
 * that was not final when asked is asked again on the next page load.
 */
function loadScoringTimelines() {
    if (scoringLoading) return scoringLoading;
    const have = readScoringTimelines();
    const { first, last } = regularSeasonWeekRangeFor(CURRENT_SEASON);
    const ids = [];
    for (let week = first; week <= last; week++) {
        const results = getResultsForWeekAndSeason(week, CURRENT_SEASON);
        (getGamesForWeekAndSeason(week, CURRENT_SEASON) || []).forEach(game => {
            const id = game.espnId && String(game.espnId);
            if (!id || have.has(id) || scoringAsked.has(id)) return;
            if (!getGameResult(game, results)) return;
            ids.push(id);
        });
    }
    if (ids.length === 0) return Promise.resolve(false);

    scoringMostlyMissing = ids.length > SCORING_BATCH;
    scoringLoading = (async () => {
        let added = 0;
        for (let i = 0; i < ids.length; i += SCORING_BATCH) {
            const batch = ids.slice(i, i + SCORING_BATCH);
            batch.forEach(id => scoringAsked.add(id));
            try {
                const response = await fetch(`${WORKER_PROXY_URL}/scoring?events=${batch.join(',')}`);
                if (!response.ok) continue;
                const { games } = await response.json();
                Object.entries(games || {}).forEach(([id, t]) => {
                    if (t && Array.isArray(t.plays)) { have.set(id, t); added++; }
                });
            } catch (error) {
                console.warn('[Lucky] scoring fetch failed:', error.message);
            }
        }
        if (added > 0) saveScoringTimelines();
        return added > 0;
    })().finally(() => { scoringLoading = null; });
    return scoringLoading.then(changed => {
        const waiting = scoringMostlyMissing;
        scoringMostlyMissing = false;
        if (changed || waiting) renderLuckyCard();
        return changed;
    });
}

/** The picked side's line as a number added to its own margin: -3.5 for the favourite, +3.5 for the dog, 0 for a pick'em. */
function signedLineFor(side, line) {
    const spread = Number(line.spread);
    if (!spread) return 0;
    return line.favorite === side ? -spread : spread;
}

/** How far a pick is covering at a score: above 0 covering, 0 a push, below 0 losing. */
function coverMargin(side, line, away, home) {
    return (side === 'home' ? home - away : away - home) + signedLineFor(side, line);
}

/** Seconds of game played when a play happened: quarters of 15 minutes, overtime periods of 10. */
function gameSecondsElapsed(q, left) {
    if (q <= 4) return (q - 1) * 900 + (900 - left);
    return 3600 + (q - 5) * 600 + (600 - left);
}

/**
 * When a decided pick's result turned for good. A win: the play after the last
 * moment it was not covering. A loss: the play after the last moment it was
 * not losing. Kickoff counts as a moment (0-0), so a favourite always has a
 * turn and a dog that never trailed the number has none (null). Null too when
 * the plays do not end on the final score, so a stale timeline never ranks.
 */
function coverTurn(side, line, timeline, won) {
    const plays = timeline?.plays || [];
    const last = plays[plays.length - 1] || { away: 0, home: 0 };
    if (last.away !== timeline.away || last.home !== timeline.home) return null;
    const otherSide = m => (won ? m <= 0 : m >= 0);
    const margins = [coverMargin(side, line, 0, 0), ...plays.map(p => coverMargin(side, line, p.away, p.home))];
    if (otherSide(margins[margins.length - 1])) return null;
    let lastOther = -1;
    margins.forEach((m, i) => { if (otherSide(m)) lastOther = i; });
    if (lastOther === -1) return null;
    const play = plays[lastOther];
    const was = plays[lastOther - 1] || { away: 0, home: 0 };
    return {
        play,
        scorer: play.home - was.home > play.away - was.away ? 'home' : 'away',
        elapsed: gameSecondsElapsed(play.q, play.left),
        before: margins[lastOther],
        finalMargin: margins[margins.length - 1]
    };
}

/**
 * Every decided line pick of the season with its turn, for the sub-tab's
 * category (Blazin' 5 picks only on Blazin' 5, Cowherd included there),
 * latest turn first.
 */
function luckyPicks(category = currentSubcategory) {
    const blazinOnly = category === 'blazin';
    const pickers = blazinOnly ? PICKERS_WITH_COWHERD : PICKERS;
    const timelines = readScoringTimelines();
    const out = { lucky: [], cruel: [] };
    gradedLinePicks(pickers, CURRENT_SEASON, { blazinOnly }).forEach(row => {
        if (row.lineOutcome === 'pushes') return;
        const timeline = row.game.espnId && timelines.get(String(row.game.espnId));
        if (!timeline) return;
        const won = row.lineOutcome === 'wins';
        const turn = coverTurn(row.pick.line, row.line, timeline, won);
        if (!turn) return;
        (won ? out.lucky : out.cruel).push({ row, ...turn });
    });
    // The later the turn, the luckier (or crueller); then the thinner margin.
    const order = (a, b) => (b.elapsed - a.elapsed) || (Math.abs(a.finalMargin) - Math.abs(b.finalMargin));
    out.lucky.sort(order);
    out.cruel.sort(order);
    return out;
}

/** Whether a pick turned in the last two minutes of the 4th, or in overtime. */
function turnedLate({ play }) {
    return play.q >= 5 || (play.q === 4 && play.left <= LUCKY_LATE_SECONDS);
}

/** "0:23 left", "1:34 left in OT". */
function turnClockText(play) {
    const clock = `${Math.floor(play.left / 60)}:${String(play.left % 60).padStart(2, '0')}`;
    return play.q >= 5 ? `${clock} left in OT` : `${clock} left`;
}

/**
 * Each picker's late wins and losses, latest first, and their score: wins
 * minus losses. Best score first, then more lucky wins. A picker with no
 * decided pick on hand is left out.
 */
function luckScores(category = currentSubcategory) {
    const { lucky, cruel } = luckyPicks(category);
    const pickers = [...new Set([...lucky, ...cruel].map(e => e.row.picker))];
    return pickers.map(picker => {
        const late = entries => entries.filter(e => e.row.picker === picker && turnedLate(e));
        const mine = { picker, lucky: late(lucky), cruel: late(cruel) };
        return { ...mine, score: mine.lucky.length - mine.cruel.length };
    }).sort((a, b) => (b.score - a.score) || (b.lucky.length - a.lucky.length) || a.picker.localeCompare(b.picker));
}

/** One late pick: the pick and the clock, then the score that turned it, then the final. */
function luckyGameHtml(entry, kind) {
    const { row, play, scorer } = entry;
    const name = side => TEAM_NAME_MAP[row.game[side]] || row.game[side];
    const team = name(row.pick.line);
    return `
        <div class="lucky-game">
            <img class="winnings-logo-light" src="${getTeamLogo(team)}" alt="" loading="lazy" onerror="handleLogoError(this, '${team}')">
            <img class="winnings-logo-dark" src="${getTeamLogoOnDark(team)}" alt="" loading="lazy" onerror="handleDarkLogoError(this, '${team}')">
            <div class="lucky-game-text">
                <div class="lucky-game-top">
                    <span class="lucky-pick">${describeLineForSide(row.game, row.pick.line, row.pick)}</span>
                    <span class="winnings-amount ${kind === 'lucky' ? 'positive' : 'negative'}">${turnClockText(play)}</span>
                </div>
                <div class="lucky-how">Week ${row.week} · ${name(scorer)} ${play.kind}</div>
                <div class="lucky-how">${name('away')} ${row.result.awayScore}, ${name('home')} ${row.result.homeScore}</div>
            </div>
        </div>`;
}

/** The open tile's detail: their lucky wins beside their cruel losses. */
function luckyDetailHtml(entry) {
    const column = (kind, title) => {
        const games = entry[kind];
        const all = luckyShowAll.has(kind);
        return `
            <div>
                <h4 class="winnings-detail-title">${title}</h4>
                ${(all ? games : games.slice(0, LUCKY_LIST_LENGTH)).map(e => luckyGameHtml(e, kind)).join('')
                    || '<span class="winnings-record">None yet</span>'}
                ${games.length > LUCKY_LIST_LENGTH ? `
                <button type="button" class="lucky-more" data-lucky-more="${kind}" aria-expanded="${all}"
                    onclick="toggleLuckyList('${kind}')">${all ? 'Show fewer' : `Show all ${games.length}`}</button>` : ''}
            </div>`;
    };
    return `
        <div class="winnings-detail lucky-detail" id="lucky-detail">
            ${column('lucky', `${entry.picker}'s lucky wins`)}
            ${column('cruel', `${entry.picker}'s cruel losses`)}
        </div>`;
}

function toggleLuckyPicker(picker) {
    luckyOpen = luckyOpen === picker ? null : picker;
    luckyShowAll.clear();
    renderLuckyCard();
    // The redraw replaced the tile that was pressed.
    document.querySelector(`#lucky-card [data-lucky-picker="${picker}"]`)?.focus({ preventScroll: true });
}

function toggleLuckyList(kind) {
    if (!luckyShowAll.delete(kind)) luckyShowAll.add(kind);
    renderLuckyCard();
    document.querySelector(`#lucky-card [data-lucky-more="${kind}"]`)?.focus({ preventScroll: true });
}

/**
 * The Lucky & Cruel section, on the Line Picks and Blazin' 5 sub-tabs: a tile
 * a picker with their luck score, best first. It wears the Winnings section's
 * tiles, so the two read as one design.
 */
function renderLuckyCard() {
    const card = document.getElementById('lucky-card');
    if (!card) return;
    const category = currentSubcategory;
    const show = LUCKY_COVERS_ENABLED && LUCKY_CATEGORIES.includes(category) && usingComputedStandings();
    card.classList.toggle('hidden', !show);
    if (!show) return;

    loadScoringTimelines();
    const scores = scoringMostlyMissing ? [] : luckScores(category);
    const tiles = scores.map(s => {
        const open = luckyOpen === s.picker;
        return `
            <button type="button" class="winnings-tile" data-lucky-picker="${s.picker}"
                aria-expanded="${open}" ${open ? 'aria-controls="lucky-detail"' : ''}
                onclick="toggleLuckyPicker('${s.picker}')">
                <span class="winnings-name">${s.picker}</span>
                <span class="winnings-total ${profitTone(s.score)}">${s.score > 0 ? '+' : ''}${s.score}</span>
                <span class="winnings-record">${s.lucky.length} lucky, ${s.cruel.length} cruel</span>
            </button>${open ? luckyDetailHtml(s) : ''}`;
    }).join('');

    card.innerHTML = `
        <div class="winnings-header">
            <div>
                <span class="insight-title">Lucky &amp; Cruel</span>
                <p class="insight-subtitle">${category === 'blazin' ? "Blazin' 5" : 'Line'} picks won in the last two minutes or overtime, minus picks lost the same way</p>
            </div>
        </div>
        ${scores.length
            ? `<div class="winnings-tiles" style="--winnings-tiles: ${scores.length}">${tiles}</div>`
            : `<p class="insight-description">${scoringLoading ? 'Reading the scoring plays…' : 'Nothing to show yet.'}</p>`}
    `;
}

/** Order two { season, week } marks, null last. */
function compareSeasonWeek(a, b) {
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    return (a.season - b.season) || (a.week - b.week);
}

/**
 * Calculate worst Blazin' 5 week for each picker (by record like "0-5")
 */
function calculateWorstBlazinWeeks() {
    const { first, last } = regularSeasonWeekRangeFor(currentSeason);
    const computed = calculateStatsForWeeks(first, last, PICKERS_WITH_COWHERD, { season: currentSeason });
    const worstWeeks = {};

    PICKERS_WITH_COWHERD.forEach(picker => {
        // Lowest win percentage, then most losses. A week of nothing but
        // pushes has no percentage and cannot be anybody's worst.
        let worst = null;
        computed[picker].byWeek.forEach(({ week, blazin }) => {
            const pct = recordPercentage(blazin);
            if (pct === null) return;
            if (!worst || pct < worst.pct || (pct === worst.pct && blazin.losses > worst.record.losses)) {
                worst = { week, pct, record: blazin };
            }
        });
        if (worst) {
            const { wins, losses, pushes } = worst.record;
            worstWeeks[picker] = `Wk ${worst.week}: ${wins}-${losses}${pushes > 0 ? `-${pushes}` : ''}`;
        }
    });

    return worstWeeks;
}

/**
 * Calculate Blazin' 5 team pick records for a specific picker
 */
function calculateBlazinTeamPickRecords(picker) {
    return bucketRecords(gradedLinePicks([picker], currentSeason, { blazinOnly: true }), teamsInGame);
}

/**
 * Render the Blazin' 5 team pick records table
 */
function renderBlazinTeamPickRecords(picker = null) {
    const dropdown = document.getElementById('blazin-records-picker');
    const tbody = document.getElementById('blazin-team-records-body');

    if (!tbody) return;

    const selectedPicker = picker || dropdown?.value || 'Stephen';
    const teamRecords = calculateBlazinTeamPickRecords(selectedPicker);

    const rows = sortTeamRecordsData(recordsTableData(teamRecords, 'team'), teamRecordsSortState.blazin.column, teamRecordsSortState.blazin.direction);

    tbody.innerHTML = recordsRowsHtml(rows, 'blazin-', teamLabelCell);

    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-light);">No Blazin\' 5 picks data available</td></tr>';
    }
}

/**
 * Setup Blazin' 5 records dropdown and sorting (shared for both tables)
 */
function setupBlazinTeamRecordsDropdown() {
    const dropdown = document.getElementById('blazin-records-picker');
    if (dropdown) {
        dropdown.addEventListener('change', (e) => {
            const picker = e.target.value;
            renderBlazinTeamPickRecords(picker);
            renderBlazinSpreadRecords(picker);
        });
    }

    // Setup sortable headers for team table
    const teamTable = document.getElementById('blazin-team-records-table');
    if (teamTable) {
        teamTable.querySelectorAll('th.sortable').forEach(th => {
            th.addEventListener('click', (e) => {
                e.stopPropagation();
                const column = th.getAttribute('data-sort');
                handleTeamRecordsSort('blazin', column);
            });
        });
    }

    // Setup sortable headers for spread table
    const spreadTable = document.getElementById('blazin-spread-records-table');
    if (spreadTable) {
        spreadTable.querySelectorAll('th.sortable').forEach(th => {
            th.addEventListener('click', (e) => {
                e.stopPropagation();
                const column = th.getAttribute('data-sort');
                handleTeamRecordsSort('spread', column);
            });
        });
    }
}

/**
 * Calculate Blazin' 5 spread records for a specific picker
 * Groups picks by the spread size and tracks wins/losses/pushes
 *
 * The size is the number the pick was graded at, not the board's: a pick
 * locked at -3 that wins by 4 is a -3 win. Bucketed by the board line it used
 * to land in the -6.5 row as a WIN.
 */
function calculateBlazinSpreadRecords(picker) {
    return bucketRecords(
        gradedLinePicks([picker], currentSeason, { blazinOnly: true }),
        row => pickedSpread(row).key,
        row => ({ spreadValue: pickedSpread(row).value }));
}

/**
 * Render the Blazin' 5 spread records table
 */
function renderBlazinSpreadRecords(picker = null) {
    const dropdown = document.getElementById('blazin-records-picker');
    const tbody = document.getElementById('blazin-spread-records-body');

    if (!tbody) return;

    const selectedPicker = picker || dropdown?.value || 'Stephen';
    const spreadRecords = calculateBlazinSpreadRecords(selectedPicker);

    const rows = sortTeamRecordsData(recordsTableData(spreadRecords, 'spread'), teamRecordsSortState.spread.column, teamRecordsSortState.spread.direction);

    tbody.innerHTML = recordsRowsHtml(rows, 'spread-', spreadLabelCell);

    if (rows.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-light);">No Blazin\' 5 picks data available</td></tr>';
    }
}

/**
 * The graded picks a History records table counts, for one category. A
 * straight-up row is reshaped to read like a line row - its side is the
 * winner picked, its outcome the straight-up one - so every analysis below
 * (team, spread, home/away, favourite/underdog) and pickDetail() take it
 * unchanged. Its `line` stays the line the picker was graded at for that
 * game, which is what By Spread and Favorite/Underdog bucket a winner by.
 */
function historyRecordRows(picker, season, category = 'blazin') {
    if (category !== 'su') {
        return gradedLinePicks(pickersFor(picker), season, { blazinOnly: category === 'blazin' });
    }
    const { first, last } = regularSeasonWeekRangeFor(season);
    return gradedPicks(first, last, { pickers: pickersFor(picker), season })
        .filter(row => row.straightUp && row.pick.winner)
        .map(row => ({
            ...row,
            pick: { ...row.pick, line: row.pick.winner },
            lineOutcome: row.straightUp,
            straightUpOnly: true
        }));
}

/** A row with a line to bucket by: always for a line pick, not always straight up. */
function rowHasLine(row) {
    return hasUsableLine(row.line?.spread);
}

/**
 * Calculate historical team records (both teams in the game) for a specific picker and season
 */
function calculateHistoryBlazinTeamRecords(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(historyRecordRows(picker, season, category), teamsInGame);
}

/**
 * Calculate historical records when PICKING a specific team
 */
function calculateHistoryBlazinTeamPicked(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(
        historyRecordRows(picker, season, category),
        row => teamRecordName(row.pick.line === 'away' ? row.game.away : row.game.home));
}

/**
 * Calculate historical records when FADING (picking against) a specific team
 */
function calculateHistoryBlazinTeamFaded(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(
        historyRecordRows(picker, season, category),
        row => teamRecordName(row.pick.line === 'away' ? row.game.home : row.game.away));
}

/**
 * Calculate historical records by Home vs Away picks
 */
function calculateHistoryBlazinHomeAway(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(
        historyRecordRows(picker, season, category),
        row => (row.pick.line === 'home' ? 'Home' : 'Away'));
}

/**
 * Calculate historical records by Favorite vs Underdog picks
 *
 * The favourite is the one at the line the pick was graded at, and a pick'em
 * has none - the same rule as the Line tab's chart
 * (favoritesVsUnderdogsFromPicks), which this used to disagree with. A
 * straight-up pick on a game with no line is left out.
 */
function calculateHistoryBlazinFavDog(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(
        historyRecordRows(picker, season, category),
        row => {
            if (!rowHasLine(row) || Number(row.line.spread) === 0) return null;
            return row.line.favorite === row.pick.line ? 'Favorite' : 'Underdog';
        });
}

/**
 * Render the historical Blazin' 5 team pick records table
 */
function renderHistoryBlazinTeamRecords(picker = null) {
    const dropdown = document.getElementById('history-blazin-picker');
    const tbody = document.getElementById('history-blazin-team-body');
    const seasonDropdown = document.getElementById('history-season-dropdown');
    const analysisTypeDropdown = document.getElementById('history-team-analysis-type');

    if (!tbody) return;

    const selectedPicker = picker || dropdown?.value || 'Stephen';
    const seasonValue = seasonDropdown?.value;
    const isLifetime = seasonValue === 'lifetime';
    const seasons = isLifetime ? historyLifetimeSeasons() : [parseInt(seasonValue) || 2024];
    // Matches the dropdown's own default (Team Picked) - the fallback only
    // applies when the element is missing, and disagreeing with the markup
    // would render a table the selector does not describe.
    const analysisType = analysisTypeDropdown?.value || 'picked';

    // Get records based on analysis type (aggregate across all seasons for lifetime)
    let teamRecords = {};
    seasons.forEach(season => {
        let seasonRecords;
        switch (analysisType) {
            case 'picked':
                seasonRecords = calculateHistoryBlazinTeamPicked(selectedPicker, season, historyCategory);
                break;
            case 'faded':
                seasonRecords = calculateHistoryBlazinTeamFaded(selectedPicker, season, historyCategory);
                break;
            case 'involved':
            default:
                seasonRecords = calculateHistoryBlazinTeamRecords(selectedPicker, season, historyCategory);
                break;
        }
        // Merge season records into aggregate
        Object.entries(seasonRecords).forEach(([team, record]) => {
            if (!teamRecords[team]) {
                teamRecords[team] = { wins: 0, losses: 0, pushes: 0, games: [] };
            }
            teamRecords[team].wins += record.wins;
            teamRecords[team].losses += record.losses;
            teamRecords[team].pushes += record.pushes;
            teamRecords[team].games.push(...(record.games || []).map(g => ({ ...g, season })));
        });
    });

    const rows = sortTeamRecordsData(recordsTableData(teamRecords, 'team'), teamRecordsSortState['history-blazin'].column, teamRecordsSortState['history-blazin'].direction);

    tbody.innerHTML = recordsRowsHtml(rows, 'hist-blazin-', teamLabelCell, { withSeason: isLifetime, withPicker: selectedPicker === 'All' });

    if (rows.length === 0) {
        tbody.innerHTML = historyRecordsEmptyRow();
    }
}

/**
 * Calculate historical Blazin' 5 spread records for a specific picker and season
 */
function calculateHistoryBlazinSpreadRecords(picker, season, category = 'blazin') {
    if (!getSeasonData(season)) return {};
    return bucketRecords(
        historyRecordRows(picker, season, category),
        row => (rowHasLine(row) ? pickedSpread(row).key : null),
        row => ({ spreadValue: pickedSpread(row).value }));
}

/**
 * Render the historical Blazin' 5 spread records table
 */
function renderHistoryBlazinSpreadRecords(picker = null) {
    const dropdown = document.getElementById('history-blazin-picker');
    const tbody = document.getElementById('history-blazin-spread-body');
    const thead = document.getElementById('history-blazin-spread-thead');
    const seasonDropdown = document.getElementById('history-season-dropdown');
    const analysisTypeDropdown = document.getElementById('history-spread-analysis-type');

    if (!tbody) return;

    const selectedPicker = picker || dropdown?.value || 'Stephen';
    const seasonValue = seasonDropdown?.value;
    const isLifetime = seasonValue === 'lifetime';
    const seasons = isLifetime ? historyLifetimeSeasons() : [parseInt(seasonValue) || 2024];
    const analysisType = analysisTypeDropdown?.value || 'spread';

    // The header is redrawn to name the analysis type, so it carries the
    // current sort rather than resetting it to Record (clicks are delegated on
    // the table in setupHistoryBlazinRecords, so they survive the redraw).
    if (thead) {
        const headerLabel = analysisType === 'spread' ? 'Spread' :
                           analysisType === 'homeaway' ? 'Location' : 'Type';
        const sort = teamRecordsSortState['history-spread'];
        const th = (column, label) => {
            const on = sort.column === column;
            const cls = on ? ` active ${sort.direction}` : '';
            const icon = on ? (sort.direction === 'desc' ? '▼' : '▲') : '';
            return `<th class="sortable${cls}" data-sort="${column}" data-table="history-spread">${label} <span class="sort-icon">${icon}</span></th>`;
        };
        thead.innerHTML = `
            <tr>
                ${th('spread', headerLabel)}
                ${th('record', 'Record')}
                ${th('picks', 'Picks')}
                ${th('pct', 'Win %')}
            </tr>
        `;
    }

    // Get records based on analysis type (aggregate across all seasons for lifetime)
    let records = {};
    seasons.forEach(season => {
        let seasonRecords;
        switch (analysisType) {
            case 'homeaway':
                seasonRecords = calculateHistoryBlazinHomeAway(selectedPicker, season, historyCategory);
                break;
            case 'favdog':
                seasonRecords = calculateHistoryBlazinFavDog(selectedPicker, season, historyCategory);
                break;
            case 'spread':
            default:
                seasonRecords = calculateHistoryBlazinSpreadRecords(selectedPicker, season, historyCategory);
                break;
        }
        // Merge season records into aggregate
        Object.entries(seasonRecords).forEach(([key, record]) => {
            if (!records[key]) {
                records[key] = { wins: 0, losses: 0, pushes: 0, games: [], spreadValue: record.spreadValue };
            }
            records[key].wins += record.wins;
            records[key].losses += record.losses;
            records[key].pushes += record.pushes;
            records[key].games.push(...(record.games || []).map(g => ({ ...g, season })));
        });
    });

    const rows = sortTeamRecordsData(recordsTableData(records, 'spread'), teamRecordsSortState['history-spread'].column, teamRecordsSortState['history-spread'].direction);

    tbody.innerHTML = recordsRowsHtml(rows, 'hist-spread-', spreadLabelCell, { withSeason: isLifetime, withPicker: selectedPicker === 'All' });

    if (rows.length === 0) {
        tbody.innerHTML = historyRecordsEmptyRow();
    }
}

/**
 * Setup history Blazin' 5 records dropdown and sorting
 */
/** The History records tables' empty state, named for the category shown. */
function historyRecordsEmptyRow() {
    return `<tr><td colspan="4" style="text-align: center; color: var(--text-light);">No ${historyCategoryInfo().label.replace(/ Picks$/, '')} picks data available</td></tr>`;
}

function setupHistoryBlazinRecords() {
    const dropdown = document.getElementById('history-blazin-picker');
    if (dropdown) {
        dropdown.addEventListener('change', (e) => {
            // A reader's own choice sticks across seasons; the site's picker
            // following through syncPickerDropdowns is not one.
            if (e.isTrusted) historyRecordsPickerChosen = true;
            const picker = e.target.value;
            renderHistoryBlazinTeamRecords(picker);
            renderHistoryBlazinSpreadRecords(picker);
        });
    }

    // Setup analysis type dropdowns
    const teamAnalysisDropdown = document.getElementById('history-team-analysis-type');
    if (teamAnalysisDropdown) {
        teamAnalysisDropdown.addEventListener('change', () => {
            renderHistoryBlazinTeamRecords();
        });
    }

    const spreadAnalysisDropdown = document.getElementById('history-spread-analysis-type');
    if (spreadAnalysisDropdown) {
        spreadAnalysisDropdown.addEventListener('change', () => {
            renderHistoryBlazinSpreadRecords();
        });
    }

    // Setup sortable headers for team table
    const teamTable = document.getElementById('history-blazin-team-table');
    if (teamTable) {
        teamTable.querySelectorAll('th.sortable').forEach(th => {
            th.addEventListener('click', (e) => {
                e.stopPropagation();
                const column = th.getAttribute('data-sort');
                handleTeamRecordsSort('history-blazin', column);
            });
        });
    }

    // Sortable headers for the spread table: delegated on the table, because
    // renderHistoryBlazinSpreadRecords redraws the header on every render and a
    // listener on each <th> was lost with the first redraw - after which no
    // column, Picks included, could be sorted.
    const spreadTable = document.getElementById('history-blazin-spread-table');
    if (spreadTable) {
        spreadTable.addEventListener('click', (e) => {
            const th = e.target.closest('th.sortable');
            if (!th) return;
            e.stopPropagation();
            handleTeamRecordsSort('history-spread', th.getAttribute('data-sort'));
        });
    }
}

/**
 * Setup team records dropdown and sorting
 */
function setupTeamRecordsDropdown() {
    const dropdown = document.getElementById('team-records-picker');
    if (dropdown) {
        dropdown.addEventListener('change', (e) => {
            renderTeamPickRecords(e.target.value);
        });
    }

    // Setup sortable headers
    const table = document.getElementById('team-records-table');
    if (table) {
        table.querySelectorAll('th.sortable').forEach(th => {
            th.addEventListener('click', (e) => {
                e.stopPropagation();
                const column = th.getAttribute('data-sort');
                handleTeamRecordsSort('line', column);
            });
        });
    }
}

/**
 * Lone wolf picks: games where one picker took a side and the other four all
 * took the other. `sideOf(pick)` reads the side in question, `outcomeOf(row)`
 * grades the wolf's pick ('wins'/'losses'/'pushes', or null to leave it out),
 * and `qualifies(row)` can narrow which wolves count.
 */
function loneWolfRecords({ sideOf, outcomeOf, qualifies = () => true, straightUp = false }) {
    const data = {};
    PICKERS.forEach(picker => { data[picker] = { ...emptyRecord(), games: [] }; });

    const { first, last } = regularSeasonWeekRangeFor(currentSeason);
    const byGame = new Map();
    gradedPicks(first, last, { season: currentSeason }).forEach(row => {
        const key = `${row.week}|${pickKey(row.game)}`;
        if (!byGame.has(key)) byGame.set(key, []);
        byGame.get(key).push(row);
    });

    const pack = PICKERS.length - 1;
    byGame.forEach(rows => {
        const sides = { away: [], home: [] };
        rows.forEach(row => {
            const side = sideOf(row.pick);
            if (side === 'away' || side === 'home') sides[side].push(row);
        });

        const wolf = sides.away.length === 1 && sides.home.length === pack ? sides.away[0]
            : sides.home.length === 1 && sides.away.length === pack ? sides.home[0]
            : null;
        if (!wolf || !qualifies(wolf)) return;

        const outcome = outcomeOf(wolf);
        if (!outcome) return;
        data[wolf.picker][outcome]++;
        data[wolf.picker].games.push(pickDetail(wolf, {
            side: sideOf(wolf.pick),
            outcome: OUTCOME_LABEL[outcome],
            showLine: !straightUp
        }));
    });

    return data;
}

/**
 * Calculate Lone Wolf picks with game details
 * A lone wolf pick is when only one picker chose a line while all others chose differently
 */
function calculateLoneWolfPicksWithDetails() {
    return loneWolfRecords({ sideOf: pick => pick.line, outcomeOf: row => row.lineOutcome });
}

/**
 * Calculate Straight Up Lone Wolf picks with game details
 * A straight up lone wolf is when only one picker chose a winner while all others chose differently
 */
function calculateStraightUpLoneWolfPicks() {
    return loneWolfRecords({
        sideOf: pick => pick.winner,
        outcomeOf: row => (row.straightUp === 'wins' || row.straightUp === 'losses' ? row.straightUp : null),
        straightUp: true
    });
}

/**
 * Calculate Blazin' 5 Lone Wolf picks with game details
 * A Blazin' 5 lone wolf is when:
 * 1. There's a regular lone wolf (1 picker vs 4 on opposite sides for line picks)
 * 2. AND the lone wolf picker also marked that pick as Blazin' 5
 */
function calculateBlazinLoneWolfPicks() {
    return loneWolfRecords({
        sideOf: pick => pick.line,
        outcomeOf: row => row.lineOutcome,
        qualifies: row => Boolean(row.pick.blazin)
    });
}

/**
 * Toggle lone wolf details visibility
 */
function toggleLoneWolfDetails(pickerId) {
    const detailsRow = document.getElementById(`lone-wolf-details-${pickerId}`);
    if (detailsRow) {
        detailsRow.classList.toggle('hidden');
    }
}

/**
 * Toggle the list of games behind the consensus record.
 *
 * Collapsed by default: the card's job is the headline number, and on a full
 * season the Straight Up list runs to dozens of games.
 */
function toggleConsensusGames() {
    const games = document.getElementById('consensus-games');
    const button = document.getElementById('consensus-toggle');
    if (!games) return;

    const nowHidden = games.classList.toggle('hidden');
    if (button) {
        const count = games.querySelectorAll('.game-detail-row').length;
        button.textContent = nowHidden
            ? `Show the ${count} game${count === 1 ? '' : 's'}`
            : 'Hide games';
    }
}

/**
 * The side a pick takes in a category, or null when it takes none.
 *
 * The Blazin' 5 is a line pick with a star on it, so a game only counts as
 * agreement there when everybody starred it AND took the same side.
 */
function consensusSideFor(pick, category) {
    if (category === 'winner') return pick.winner || null;
    if (category === 'blazin' && !pick.blazin) return null;
    return pick.line || null;
}

/**
 * The group's record on games where all five pickers took the same side.
 *
 * Computed from picks + results, like the standings. It used to be read out of
 * the retired stats workbook (`universalAgreement`), which is why the card was
 * blank from the 2026 season on.
 *
 * Cowherd is not in it: PICKERS is the five players, and he picks five games a
 * week against their sixteen, so "all of us agreed" cannot mean him.
 *
 * **A consensus game is still scored one pick at a time.** Everybody taking the
 * same side does not mean everybody is on the same number - one may have locked
 * at -3 while the rest ride at -6.5 - so each pick goes through
 * atsWinnerForPick() and the game counts only when all five got the same
 * outcome. The rest are counted as `split` and reported rather than quietly
 * folded in, because there is no single group result to record. Reading the
 * line off the game instead would be the bug calculateATSWinner() was deleted
 * for; see "One line per pick" in CLAUDE.md.
 *
 * @returns {{wins, losses, pushes, games, split, percentage}|null} null when no
 *          game has qualified yet, which is the card's cue to stay hidden.
 *          `games` is every qualifying game, for the card's expanded list.
 */
function calculateConsensusRecord(category = currentSubcategory) {
    const record = { wins: 0, losses: 0, pushes: 0, games: [], split: 0 };
    const { first, last } = regularSeasonWeekRange();

    for (let week = first; week <= last; week++) {
        const weekGames = getGamesForWeekAndSeason(week, currentSeason);
        if (!weekGames || weekGames.length === 0) continue;

        const weekResults = getResultsForWeekAndSeason(week, currentSeason);
        const seasonPicks = getPicksForWeekAndSeason(week, currentSeason) || {};
        const cachedWeek = Number(currentSeason) === CURRENT_SEASON
            ? (weeklyPicksCache[week] || weeklyPicksCache[String(week)])
            : null;

        weekGames.forEach(game => {
            const result = getGameResult(game, weekResults);
            if (!result) return;

            let side = null;
            const outcomes = [];
            const lines = [];

            for (const picker of PICKERS) {
                const pick = pickFromSources(
                    game, seasonPicks[picker], cachedWeek?.picks?.[picker]);

                const taken = consensusSideFor(pick, category);
                if (!taken) return;                 // somebody sat this one out
                if (side === null) side = taken;
                else if (side !== taken) return;    // not unanimous

                if (category === 'winner') {
                    const straightUp = straightUpOutcome(pick.winner, result);
                    if (!straightUp) return;
                    outcomes.push(straightUp);
                } else {
                    const ats = atsWinnerForPick(game, pick, result);
                    if (!ats) return;               // no usable line yet - unscored
                    outcomes.push(ats === 'push' ? 'pushes'
                        : (pick.line === ats ? 'wins' : 'losses'));
                    lines.push(describeLineForSide(game, side, pick));
                }
            }

            if (outcomes.length !== PICKERS.length) return;

            const agreed = outcomes.every(o => o === outcomes[0]);
            if (agreed) record[outcomes[0]]++; else record.split++;

            record.games.push({
                week,
                away: game.away,
                home: game.home,
                awayScore: result.awayScore,
                homeScore: result.homeScore,
                side,
                picked: side === 'home' ? game.home : game.away,
                // One line only when all five were graded at the same number.
                // They can hold different ones and still land on the same
                // outcome, and printing one of them would be a claim about the
                // other four.
                line: lines.length && lines.every(l => l === lines[0]) ? lines[0]
                    : (lines.length ? 'mixed lines' : ''),
                outcome: agreed
                    ? { wins: 'win', losses: 'loss', pushes: 'push' }[outcomes[0]]
                    : 'split'
            });
        });
    }

    if (record.games.length === 0) return null;
    record.games.sort((a, b) => a.week - b.week);
    return { ...record, percentage: recordPercentage(record) };
}

/**
 * Render Group Insights section (Lone Wolf + Consensus)
 *
 * Lone wolf is computed here from picks + results, so it needs nothing passed
 * in and works on a computed season. It used to take a `loneWolf` argument off
 * the retired stats workbook, which the body had already stopped reading -
 * dead, but it made the whole panel look like workbook data and is why it was
 * gated behind one.
 *
 * `consensus` is still the workbook's, and is absent from the season after
 * LEGACY_SHEETS_SEASON. That card stays blank until it gets the same treatment
 * the standings table did.
 */
function renderInsights(consensus) {
    // Render Consensus card. Hidden outright without the numbers rather than
    // left as an empty box beside a full lone wolf card.
    const consensusCard = document.getElementById('consensus-card');
    consensusCard?.classList.toggle('hidden', !consensus);
    if (consensusCard && consensus) {
        const pct = consensus.percentage;
        // formatPercent, not toFixed: a consensus game that is all pushes has
        // no percentage, and `null?.toFixed(1)` renders the word "undefined".
        const pctClass = statValueClass(pct);

        const what = currentSubcategory === 'winner' ? 'the same winner'
            : currentSubcategory === 'blazin' ? "the same Blazin' 5 pick"
            : 'the same side of the line';
        // Split games are consensus games with no single group outcome - the
        // five were on the same side at different locked numbers. Named rather
        // than dropped, so the count adds up against the record beside it.
        const splitNote = consensus.split > 0
            ? ` ${consensus.split} of ${consensus.games.length} graded at different locked lines and are not counted.`
            : '';

        const gameRows = consensus.games.map(g => `
            <div class="game-detail-row outcome-${g.outcome}">
                <span class="game-week">Wk ${g.week}</span>
                <span class="game-matchup">${g.away} ${g.awayScore} @ ${g.home} ${g.homeScore}</span>
                <span class="game-spread">${g.line}</span>
                <span class="game-picked">All 5: ${g.picked}</span>
                <span class="game-outcome">${g.outcome.toUpperCase()}</span>
            </div>
        `).join('');

        const count = consensus.games.length;
        consensusCard.innerHTML = `
            <div class="insight-header">
                <span class="insight-title">When We All Agree</span>
            </div>
            <div class="insight-stat">
                <span class="insight-percentage ${pctClass}">${formatPercent(pct, 1)}</span>
                <span class="insight-record">${consensus.wins}-${consensus.losses}-${consensus.pushes}</span>
            </div>
            <p class="insight-description">Group record when all ${PICKERS.length} pickers take ${what}.${splitNote}</p>
            <button class="consensus-toggle" id="consensus-toggle" onclick="toggleConsensusGames()">
                Show the ${count} game${count === 1 ? '' : 's'}
            </button>
            <div class="consensus-games hidden" id="consensus-games">
                <div class="team-details-container">
                    ${gameRows}
                </div>
            </div>
        `;
    }

    renderPerfectWeeksCard();
    renderWinlessWeeksCard();
    renderWinningsCard();
    renderLuckyCard();

    // Calculate lone wolf with game details based on current tab
    let loneWolfDetails;
    if (currentSubcategory === 'blazin') {
        loneWolfDetails = calculateBlazinLoneWolfPicks();
    } else if (currentSubcategory === 'winner') {
        loneWolfDetails = calculateStraightUpLoneWolfPicks();
    } else {
        // 'line' tab - spread picks
        loneWolfDetails = calculateLoneWolfPicksWithDetails();
    }

    // Render Lone Wolf card
    const loneWolfCard = document.getElementById('lone-wolf-card');
    if (loneWolfCard && loneWolfDetails) {
        const sorted = Object.entries(loneWolfDetails)
            .map(([name, data]) => ({
                name, ...data,
                percentage: recordPercentage(data),
                total: data.wins + data.losses + data.pushes
            }))
            .filter(p => p.total > 0)
            .sort((a, b) => {
                // Sort by percentage first (none at all sorts last), then by total picks
                const byPct = (b.percentage ?? -1) - (a.percentage ?? -1);
                return byPct !== 0 ? byPct : b.total - a.total;
            });

        const rows = sorted.map((picker, idx) => {
            const pickerId = picker.name.toLowerCase().replace(/[^a-z0-9]/g, '');
            const pushStr = picker.pushes > 0 ? `-${picker.pushes}` : '';
            const gameDetailsHtml = gameDetailRowsHtml(picker.games);

            return `
                <div class="lone-wolf-row ${idx === 0 ? 'leader' : ''}" onclick="toggleLoneWolfDetails('${pickerId}')">
                    <span class="lone-wolf-rank">${idx + 1}</span>
                    <span class="lone-wolf-name">${picker.name}</span>
                    <span class="lone-wolf-pct ${statValueClass(picker.percentage)}">${formatPercent(picker.percentage, 1)}</span>
                    <span class="lone-wolf-record">${picker.wins}-${picker.losses}${pushStr}</span>
                </div>
                <div class="lone-wolf-details hidden" id="lone-wolf-details-${pickerId}">
                    <div class="team-details-container">
                        ${gameDetailsHtml}
                    </div>
                </div>
            `;
        }).join('');

        let loneWolfTitle = 'Lone Wolf Picks';
        let subtitle = '';

        if (currentSubcategory === 'blazin') {
            loneWolfTitle = "Lone Wolf Blazin' 5 Picks";
            subtitle = "Lone wolf picks (1 vs 4) that were also Blazin' 5'd";
        } else if (currentSubcategory === 'winner') {
            loneWolfTitle = 'Lone Wolf Straight Up Picks';
            subtitle = "Success rate when only one picker takes a winner";
        } else {
            loneWolfTitle = 'Lone Wolf Spread Picks';
            subtitle = "Success rate when only one picker takes a spread";
        }

        loneWolfCard.innerHTML = `
            <div class="insight-header lone-wolf-header">
                <img src="https://pbs.twimg.com/media/Crt1l8jWAAAmNyH.jpg" alt="Lone Wolf" class="lone-wolf-image">
                <div>
                    <span class="insight-title">${loneWolfTitle}</span>
                    <p class="insight-subtitle">${subtitle}</p>
                </div>
            </div>
            <div class="lone-wolf-leaderboard">
                ${rows}
            </div>
        `;
    }
}

/**
 * Populate the Patterns picker filter options (once)
 */
function populatePatternsPickerOptions() {
    const pickerFilter = document.getElementById('patterns-picker-filter');
    if (!pickerFilter || pickerFilter.options.length > 1) return;
    PICKERS.forEach(picker => {
        const option = document.createElement('option');
        option.value = picker;
        option.textContent = picker;
        pickerFilter.appendChild(option);
    });
}

/**
 * Each picker's two extremes out of a list of patterns: the best record (the
 * highest rankingScore among those with more wins than losses) and the worst
 * (the lowest among those with fewer). A picker whose patterns all lean one way
 * gets only that one. Ties go to more decided picks. Returns copies tagged
 * `extreme: 'best' | 'worst'`, best before worst, pickers in the order they
 * first appear.
 *
 * rankingScore rather than the percentage, so a 5-0 beats a 3-0-2 and a 10-3
 * beats a 2-0; and an all-push record (shown as 0%) is neither.
 */
function patternExtremes(patterns) {
    const decided = p => p.wins + p.losses;
    const byPicker = new Map();
    patterns.forEach(p => {
        if (!byPicker.has(p.picker)) byPicker.set(p.picker, { best: null, worst: null });
        const slot = byPicker.get(p.picker);
        const score = rankingScore(p);
        if (score > 50 && (!slot.best || score > rankingScore(slot.best)
                || (score === rankingScore(slot.best) && decided(p) > decided(slot.best)))) {
            slot.best = p;
        }
        if (score < 50 && (!slot.worst || score < rankingScore(slot.worst)
                || (score === rankingScore(slot.worst) && decided(p) > decided(slot.worst)))) {
            slot.worst = p;
        }
    });
    const out = [];
    byPicker.forEach(({ best, worst }) => {
        if (best) out.push({ ...best, extreme: 'best' });
        if (worst) out.push({ ...worst, extreme: 'worst' });
    });
    return out;
}

/**
 * Render Pattern Insights panel. Off the page since 23 December 2026 (the
 * owner: patterns "do not tell very much", out until improved): its button,
 * filters and panel are gone from index.html, so this returns at once.
 */
function renderPatternsPanel() {
    const grid = document.getElementById('patterns-grid');
    const pickerFilter = document.getElementById('patterns-picker-filter');
    if (!grid) return;

    populatePatternsPickerOptions();

    // Get current filter values
    const selectedPicker = pickerFilter ? pickerFilter.value : 'all';

    // Get insights
    let insights = InsightsManager.getAllInterestingInsights();

    // Apply filters
    if (selectedPicker !== 'all') {
        insights = insights.filter(i => i.picker === selectedPicker);
    }

    // Primetime is offered only once there is a primetime pattern to show for
    // this picker (or anyone, on All). It needs five night games, so it is
    // empty for the first weeks of a season, and a choice of nothing reads as
    // broken. Gone while it is the one chosen, it hands back to All.
    const typeFilter = document.getElementById('patterns-type-filter');
    const types = [['all', 'All'], ['team', 'Teams']];
    if (insights.some(i => i.type === 'primetime')) types.push(['primetime', 'Primetime']);
    const wanted = typeFilter?.value;
    const selectedType = types.some(([value]) => value === wanted) ? wanted : 'all';
    if (typeFilter) {
        const html = types.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
        if (typeFilter.innerHTML !== html) typeFilter.innerHTML = html;
        typeFilter.value = selectedType;
    }

    if (selectedType !== 'all') {
        insights = insights.filter(i => i.type === selectedType);
    }

    insights = patternExtremes(insights);

    if (insights.length === 0) {
        grid.innerHTML = `
            <div class="no-patterns-message">
                <p>No notable patterns found with current filters.</p>
                <p class="no-patterns-hint">Patterns are detected when there's a significant deviation from 50% win rate with enough sample size.</p>
            </div>
        `;
        return;
    }

    grid.innerHTML = insights.map(pattern => {
        const sentimentClass = pattern.sentiment === 'negative' ? 'pattern-negative' :
                               pattern.sentiment === 'positive' ? 'pattern-positive' : 'pattern-neutral';
        const typeBadge = pattern.type === 'primetime' ? 'Primetime' : 'Team';
        const extremeLabel = pattern.extreme === 'best' ? 'Best' : 'Worst';
        const pushText = pattern.pushes > 0 ? `-${pattern.pushes}` : '';

        return `
            <div class="pattern-card ${sentimentClass}">
                <div class="pattern-header">
                    <span class="pattern-picker">${pattern.picker}</span>
                    <span class="pattern-type-badge">${extremeLabel} · ${typeBadge}</span>
                </div>
                <div class="pattern-stat">${pattern.wins}-${pattern.losses}${pushText}</div>
                <div class="pattern-percentage ${sentimentClass}">${formatPercent(recordPercentage(pattern))}</div>
                <div class="pattern-headline">${pattern.headline}</div>
                <div class="pattern-sample">${pattern.total} games</div>
            </div>
        `;
    }).join('');
}

/**
 * Set up pattern panel filter event handlers
 */
function setupPatternFilters() {
    const pickerFilter = document.getElementById('patterns-picker-filter');
    if (pickerFilter) {
        pickerFilter.addEventListener('change', renderPatternsPanel);
    }
    document.getElementById('patterns-type-filter')
        ?.addEventListener('change', renderPatternsPanel);
}

/**
 * Render Group Overall Stats section
 * Shows only the relevant category based on current tab
 */
function renderGroupStats(groupOverall) {
    const grid = document.getElementById('group-stats-grid');
    if (!grid) return;

    // Map current category to the relevant group stat
    const categoryMap = {
        'line': {
            key: 'linePicks',
            label: 'Line Picks',
            description: 'Combined against-the-spread picks'
        },
        'blazin': {
            key: 'blazin5',
            label: "Blazin' 5",
            description: 'Combined Blazin\' 5 picks performance'
        },
        'winner': {
            key: 'winnerPicks',
            label: 'Straight Up',
            description: 'Combined winner predictions'
        }
    };

    // Get only the category relevant to the current subtab
    const cat = categoryMap[currentSubcategory];
    if (!cat) return;

    const categories = [cat];

    grid.innerHTML = categories.map(cat => {
        const data = groupOverall[cat.key];
        if (!data) return '';

        const total = data.wins + data.losses + data.pushes;
        // formatPercent, not `data.percentage || 0`: a record of nothing but
        // pushes has no percentage, and calling it 0.0% paints the group red
        // for a set of picks none of which lost.
        const percentage = data.percentage;
        const pctClass = statValueClass(percentage);
        const pushText = data.pushes > 0 ? `-${data.pushes}` : '';

        return `
            <div class="group-stat-card">
                <div class="group-stat-header">
                    <span class="group-stat-label">${cat.label}</span>
                </div>
                <div class="group-stat-percentage ${pctClass}">
                    ${formatPercent(percentage, 1)}
                </div>
                <div class="group-stat-record">
                    ${data.wins}-${data.losses}${pushText}
                </div>
                <div class="group-stat-total">
                    ${total} total picks
                </div>
                <p class="group-stat-description">${cat.description}</p>
            </div>
        `;
    }).join('');
}

/**
 * Winnings: what a flat stake on every pick would have returned.
 *
 * The book's price on a spread is not stored anywhere - applyOddsData keeps
 * the point and drops the price - so every line pick is scored at the
 * standard -110: a win returns 10/11 of the stake, a loss costs the stake, a
 * push returns it. Straight-up picks have no price either and are not scored;
 * a moneyline model would need the h2h prices kept, which the worker already
 * fetches (see formatMoneyline).
 */
const STANDARD_PRICE = -110;

/** Profit on a $1 stake at an American price: -110 -> 0.909..., +150 -> 1.5. */
function profitPerDollar(price = STANDARD_PRICE) {
    return price < 0 ? 100 / -price : price / 100;
}

/** Profit (or loss, negative) of one pick: outcome is 'win', 'loss' or 'push'. */
function profitForOutcome(stake, outcome, price = STANDARD_PRICE) {
    if (outcome === 'win') return stake * profitPerDollar(price);
    if (outcome === 'loss') return -stake;
    return 0;
}

/** Profit of a whole { wins, losses, pushes } record at a flat stake. */
function profitForRecord(record, stake, price = STANDARD_PRICE) {
    return record.wins * profitForOutcome(stake, 'win', price)
        + record.losses * profitForOutcome(stake, 'loss', price);
}

const WINNINGS_STAKE_KEY = 'nfl_winnings_stake';
const DEFAULT_WINNINGS_STAKE = 20;
/** The two categories that carry a price. Straight up does not. */
const WINNINGS_CATEGORIES = ['line', 'blazin'];

/** The stake this device's viewer chose; $20 until they choose one. */
function getWinningsStake() {
    try {
        const stored = Number(localStorage.getItem(WINNINGS_STAKE_KEY));
        if (Number.isFinite(stored) && stored > 0) return stored;
    } catch (e) { /* no storage - use the default */ }
    return DEFAULT_WINNINGS_STAKE;
}

/** Remember a stake. Anything that is not a positive number leaves it alone. */
function setWinningsStake(stake) {
    const value = Number(stake);
    if (!Number.isFinite(value) || value <= 0) return getWinningsStake();
    try { localStorage.setItem(WINNINGS_STAKE_KEY, String(value)); } catch (e) { /* fine */ }
    return value;
}

/**
 * Every picker's winnings at a flat stake, scored exactly as the standings
 * are - same picks, same results, same frozen lines, same season scoping,
 * Cowherd in the Blazin' 5 column only. Pass `computed` to reuse a
 * calculateStatsForWeeks result already in hand.
 *
 * @returns {Object} picker -> { line?, blazin? }, each
 *   { wins, losses, pushes, picks, staked, profit, roi, byWeek } where byWeek
 *   is [{ week, wins, losses, pushes, profit, running }] over the weeks that
 *   picker had something scored in the category. roi is profit over money
 *   staked as a percentage, null when nothing was staked. A category the
 *   picker does not belong in (cowherdBelongsIn) is left out.
 */
function calculateWinnings(stake = getWinningsStake(), {
    firstWeek, lastWeek, pickers = PICKERS_WITH_COWHERD, season = currentSeason, computed = null
} = {}) {
    const range = regularSeasonWeekRange();
    const first = firstWeek ?? range.first;
    const last = lastWeek ?? range.last;
    const stats = computed || calculateStatsForWeeks(first, last, pickers, { season });

    const out = {};
    Object.keys(stats).forEach(picker => {
        out[picker] = {};
        WINNINGS_CATEGORIES.forEach(category => {
            const rec = stats[picker][category];
            if (!cowherdBelongsIn(picker, category, rec)) return;
            let running = 0;
            const byWeek = stats[picker].byWeek
                .filter(w => w[category].wins + w[category].losses + w[category].pushes > 0)
                .map(w => {
                    const profit = profitForRecord(w[category], stake);
                    running += profit;
                    return { week: w.week, ...w[category], profit, running };
                });
            const picks = rec.wins + rec.losses + rec.pushes;
            const staked = picks * stake;
            const profit = profitForRecord(rec, stake);
            out[picker][category] = {
                wins: rec.wins, losses: rec.losses, pushes: rec.pushes,
                picks, staked, profit,
                roi: staked > 0 ? (profit / staked) * 100 : null,
                byWeek
            };
        });
    });
    return out;
}

/** '$20' or '$12.50': a stake, for a label. */
function formatStake(stake) {
    return '$' + (Number.isInteger(stake) ? String(stake) : stake.toFixed(2));
}

/** '+8.2%' / '-3.0%' / '0.0%'. */
function formatSignedPercent(pct, digits = 1) {
    if (typeof pct !== 'number' || Number.isNaN(pct)) return '';
    return (pct > 0 ? '+' : '') + pct.toFixed(digits) + '%';
}

/** positive / negative / neutral, for colouring a money figure. */
function profitTone(amount) {
    return amount > 0 ? 'positive' : amount < 0 ? 'negative' : 'neutral';
}

/**
 * Format currency for display
 */
function formatCurrency(amount) {
    const absAmount = Math.abs(amount);
    const formatted = absAmount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (amount > 0) return `+$${formatted}`;
    if (amount < 0) return `-$${formatted}`;
    return '$0.00';
}

/**
 * Load all weekly data for Blazin' 5 analysis
 * Fetches each week's sheet to get the * markers
 */
async function loadAllWeeklyDataForBlazin(weeksToLoad = null) {
    // The weekly tabs belong to LEGACY_SHEETS_SEASON's workbook - don't load
    // last season's picks into a new season.
    if (LEGACY_SHEETS_SEASON !== CURRENT_SEASON) {
        console.log('[Season] Skipping legacy weekly tabs (previous season workbook)');
        return;
    }

    // Only use corsproxy.io which we know works
    const proxy = 'https://corsproxy.io/?';

    let loadedWeeks = 0;
    let failedWeeks = 0;

    // Build array of weeks that need fetching
    const weeksToFetch = [];
    const weekRange = weeksToLoad || [];

    // If no specific weeks provided, load all weeks up to current
    if (weekRange.length === 0) {
        for (let week = 1; week <= CURRENT_NFL_WEEK; week++) {
            weekRange.push(week);
        }
    }

    for (const week of weekRange) {
        if (weeklyPicksCache[week]) {
            loadedWeeks++;
            continue; // Already cached
        }
        if (!WEEK_SHEET_GIDS[week]) continue; // No GID for this week
        weeksToFetch.push(week);
    }

    // Fetch all weeks in parallel
    const fetchPromises = weeksToFetch.map(async (week) => {
        const weekUrl = `${GOOGLE_SHEETS_BASE_URL}&gid=${WEEK_SHEET_GIDS[week]}`;
        try {
            const url = proxy + encodeURIComponent(weekUrl);
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 8000);

            const response = await fetch(url, { method: 'GET', signal: controller.signal });
            clearTimeout(timeoutId);

            if (!response.ok) {
                console.warn(`Week ${week}: HTTP ${response.status}`);
                return { week, success: false };
            }

            const csvText = await response.text();
            if (csvText.includes('<!DOCTYPE') || csvText.length < 50) {
                console.warn(`Week ${week}: Invalid response`);
                return { week, success: false };
            }

            const weekData = parseWeeklyPicksCSV(csvText, week);
            return { week, success: true, data: weekData };
        } catch (err) {
            console.warn(`Week ${week}: ${err.message}`);
            return { week, success: false };
        }
    });

    // Wait for all fetches to complete
    const results = await Promise.all(fetchPromises);

    // Process results and merge data
    for (const result of results) {
        if (!result.success) {
            failedWeeks++;
            continue;
        }

        const { week, data: weekData } = result;
        weeklyPicksCache[week] = weekData;

        // DISABLED: Pick data now comes from historical-data.js, not Google Sheets
        // Google Sheets picks merge is disabled to prevent overwriting historical data
        // The weeklyPicksCache is still populated for game/result data only

        // Merge results into NFL_RESULTS_BY_WEEK (Google Sheets takes priority)
        if (weekData.results && Object.keys(weekData.results).length > 0) {
            if (!NFL_RESULTS_BY_WEEK[week]) {
                NFL_RESULTS_BY_WEEK[week] = weekData.results;
            } else {
                // Google Sheets results OVERWRITE historical data
                for (const gameId in weekData.results) {
                    NFL_RESULTS_BY_WEEK[week][gameId] = weekData.results[gameId];
                }
            }
        }

        // Merge games into NFL_GAMES_BY_WEEK (Google Sheets takes priority for spreads)
        if (weekData.games && weekData.games.length > 0) {
            NFL_GAMES_BY_WEEK[week] = weekData.games;
        }

        // Count blazin picks for debugging
        let blazinCount = 0;
        for (const picker in weekData.picks) {
            for (const gameId in weekData.picks[picker]) {
                if (weekData.picks[picker][gameId].blazin) {
                    blazinCount++;
                }
            }
        }
        console.log(`Week ${week}: ${blazinCount} Blazin' 5 picks`);
        loadedWeeks++;
    }

    console.log(`Blazin' 5 data: ${loadedWeeks} weeks loaded, ${failedWeeks} failed`);

    // Save merged picks to localStorage so they persist (skip sync - just loading data)
    if (loadedWeeks > 0) {
        savePicksToStorage(false, true);
    }
}

/**
 * Render a single picker card
 */
function renderPickerCard(picker, index, isCompact = false) {
    const rankClass = index < 3 ? `rank-${index + 1}` : '';
    const colorClass = `color-${picker.name.toLowerCase()}`;
    // Level is not a fall, and a blank means there is nothing to compare
    // against - neither should be painted red.
    const yearChangeClass = picker.yearChange?.includes('▲') ? 'up'
        : picker.yearChange?.includes('▼') ? 'down'
        : '';
    // No decided picks is no percentage: a neutral dash, not a red 0%.
    const pctClass = statValueClass(picker.percentage);
    const compactClass = isCompact ? 'compact' : '';
    const isPlayoffs = currentSubcategory === 'playoffs';
    const winningsHtml = isPlayoffs ? '' : bettingWinningsHtml(picker);

    // Playoff-specific stats breakdown
    const playoffStatsHtml = `
        <div class="stat-row">
            <span class="stat-label">Line Picks</span>
            <span class="stat-value">${picker.lineRecord || '-'}</span>
        </div>
        <div class="stat-row">
            <span class="stat-label">Straight Up</span>
            <span class="stat-value">${picker.suRecord || '-'}</span>
        </div>
        <div class="stat-row">
            <span class="stat-label">Over/Under</span>
            <span class="stat-value">${picker.ouRecord || '-'}</span>
        </div>
    `;

    // Regular season stats
    const regularStatsHtml = `
        <div class="stat-row">
            <span class="stat-label">Total Picks</span>
            <span class="stat-value">${picker.totalPicks || 0}</span>
        </div>
        <div class="stat-row">
            <span class="stat-label">Last 3 Weeks</span>
            <span class="stat-value ${statValueClass(picker.last3WeekPct)}">
                ${formatPercent(picker.last3WeekPct)}
            </span>
        </div>
        <div class="stat-row">
            <span class="stat-label">Best Week</span>
            <span class="stat-value">${picker.bestWeek || '-'}</span>
        </div>
        ${picker.worstWeek ? `
        <div class="stat-row">
            <span class="stat-label">Worst Week</span>
            <span class="stat-value">${picker.worstWeek}</span>
        </div>
        ` : ''}
    `;

    if (isCompact) {
        // Expandable compact card for runners-up section
        return `
            <div class="picker-card ${rankClass} ${compactClass}" onclick="toggleCompactCard(this)">
                <div class="compact-header">
                    <div class="compact-rank">#${index + 1}</div>
                    <div class="picker-name">
                        <span class="picker-color ${colorClass}"></span>
                        ${picker.name}
                    </div>
                    <div class="compact-stats">
                        <div class="win-pct ${pctClass}">${formatPercent(picker.percentage)}</div>
                        <div class="record">${picker.wins}-${picker.losses}-${picker.pushes || picker.draws || 0}</div>
                    </div>
                    <div class="expand-icon">▼</div>
                </div>
                <div class="compact-expanded">
                    <div class="picker-stats">
                        ${isPlayoffs ? playoffStatsHtml : regularStatsHtml}
                    </div>
                    ${winningsHtml ? `<div class="year-comparison">${winningsHtml}</div>` : ''}
                </div>
            </div>
        `;
    }

    // Full card for podium
    return `
        <div class="picker-card ${rankClass}" onclick="toggleFullCard(this)">
            <div class="picker-name">
                <span class="picker-color ${colorClass}"></span>
                ${picker.name}
            </div>
            <div class="win-pct ${pctClass}">${formatPercent(picker.percentage)}</div>
            <div class="record">${picker.wins}-${picker.losses}-${picker.pushes || picker.draws || 0}</div>
            <div class="picker-stats">
                ${isPlayoffs ? playoffStatsHtml : `
                <div class="stat-row">
                    <span class="stat-label">Total Picks</span>
                    <span class="stat-value">${picker.totalPicks || 0}</span>
                </div>
                <div class="stat-row">
                    <span class="stat-label">Last 3 Weeks</span>
                    <span class="stat-value ${statValueClass(picker.last3WeekPct)}">
                        ${formatPercent(picker.last3WeekPct)}
                    </span>
                </div>
                <div class="stat-row">
                    <span class="stat-label">Best Week</span>
                    <span class="stat-value">${picker.bestWeek || '-'}</span>
                </div>
                ${picker.worstWeek ? `
                <div class="stat-row expanded-stat hidden">
                    <span class="stat-label">Worst Week</span>
                    <span class="stat-value">${picker.worstWeek}</span>
                </div>
                ` : ''}`}
            </div>
            ${!isPlayoffs && picker.bestTeam && picker.worstTeam ? `
            <div class="team-records">
                <div class="team-record best">
                    <img src="${getTeamLogo(picker.bestTeam.team)}" alt="${picker.bestTeam.team} logo" class="team-badge-logo" onerror="handleLogoError(this, '${picker.bestTeam.team}')">
                    <span class="team-badge-name">${picker.bestTeam.team}</span>
                    <span class="team-badge-stats">${picker.bestTeam.record} (${picker.bestTeam.percentage?.toFixed(0)}%)</span>
                </div>
                <div class="team-record worst">
                    <img src="${getTeamLogo(picker.worstTeam.team)}" alt="${picker.worstTeam.team} logo" class="team-badge-logo" onerror="handleLogoError(this, '${picker.worstTeam.team}')">
                    <span class="team-badge-name">${picker.worstTeam.team}</span>
                    <span class="team-badge-stats">${picker.worstTeam.record} (${picker.worstTeam.percentage?.toFixed(0)}%)</span>
                </div>
            </div>
            ` : ''}
            ${!isPlayoffs ? `
            <div class="year-comparison">
                ${picker.yearChange ? `
                    <div class="year-change ${yearChangeClass}">
                        <span class="comparison-label">vs Last Year:</span>
                        <span class="comparison-value">${picker.yearChange}</span>
                    </div>
                ` : ''}
                ${winningsHtml}
            </div>
            ` : ''}
        </div>
    `;
}

/**
 * The as-is table's rows as they sit now: the picker order, and each row's
 * top edge keyed by picker (detail rows by `name:detail`). `view` is the
 * category and scope; a redraw for a different one is a new table, not a
 * reordered one, so the positions only carry over within the same view.
 */
function asIsRowPositions(tbody, view) {
    const same = tbody.dataset.view === view;
    tbody.dataset.view = view;
    if (!same) return null;
    const order = [];
    const tops = new Map();
    tbody.querySelectorAll('tr[data-picker], tr[data-picker-detail]').forEach(tr => {
        if (tr.dataset.picker) {
            order.push(tr.dataset.picker);
            tops.set(tr.dataset.picker, tr.getBoundingClientRect().top);
        } else {
            tops.set(tr.dataset.pickerDetail + ':detail', tr.getBoundingClientRect().top);
        }
    });
    return { order, tops };
}

/**
 * Slide the as-is rows from where they were to where they are now (FLIP), and
 * light the ones that changed place: green for a climb, red for a fall.
 *
 * Only when the order changed. A score that moves a record but not a place,
 * or a row opening its picks, redraws in place as it always has - sliding
 * every row below an opened one would be motion that means nothing.
 */
function slideAsIsRows(tbody, before) {
    if (!before) return;
    const rows = [...tbody.querySelectorAll('tr[data-picker]')];
    const order = rows.map(tr => tr.dataset.picker);
    if (order.length !== before.order.length
        || order.every((name, i) => name === before.order[i])) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    tbody.querySelectorAll('tr[data-picker], tr[data-picker-detail]').forEach(tr => {
        const name = tr.dataset.picker;
        const key = name || tr.dataset.pickerDetail + ':detail';
        const was = before.tops.get(key);
        if (was === undefined || !tr.animate) return;
        const shift = was - tr.getBoundingClientRect().top;
        if (Math.abs(shift) < 1) return;
        tr.animate(
            [{ transform: `translateY(${shift}px)` }, { transform: 'none' }],
            { duration: 550, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' });
        if (!name) return;
        const from = before.order.indexOf(name);
        const to = order.indexOf(name);
        if (from < 0 || from === to) return;
        // Restarts the highlight on a row that moves again mid-animation.
        tr.classList.remove('as-is-climb', 'as-is-fall');
        void tr.offsetWidth;
        tr.classList.add(to < from ? 'as-is-climb' : 'as-is-fall');
    });
}

/**
 * Render standings table
 */
/**
 * Draw a standings table.
 *
 * Targets the Standings tab by default. The Live tab's "as is" table passes
 * its own ids so it is the same table, drawn by the same code, rather than a
 * lookalike that drifts from it - and passes its own category, since it is
 * always the Blazin' 5 one whatever the Standings tab happens to be showing.
 */
/** W-L, with the pushes when there are any: the as-is table's Record on a phone. */
function asIsRecordText(record) {
    return `${record.wins || 0}-${record.losses || 0}${record.pushes ? `-${record.pushes}` : ''}`;
}

/**
 * The Group line: a table of its own under the as-is table, with no header,
 * holding the five pickers added together over the table's weeks
 * (asIsGroupRecord). Its columns are set to the widths of the table above
 * (syncAsIsGroupColumns), and on a phone the two scroll sideways together.
 */
function renderAsIsGroupTable(record, inPlay = null) {
    const tbody = document.getElementById('as-is-group-body');
    if (!tbody) return;
    if (!record) {
        tbody.innerHTML = '';
        return;
    }
    // The games in play, as they stand, in the same box the pickers' rows have.
    const tone = weekRecordTone(inPlay);
    const box = inPlay && weekRecordInPlay(inPlay) ? `
                <span class="week-record${tone ? ' ' + tone : ''}" title="Games in progress, as they stand">`
                    + `${formatWeekRecord(inPlay)}</span>` : '';
    tbody.innerHTML = `
        <tr class="as-is-group-row">
            <td class="picker-name"><div class="as-is-name-cell">
                <span class="as-is-name">Group</span>${box}
            </div></td>
            <td class="as-is-wide">${record.wins}</td>
            <td class="as-is-wide">${record.losses}</td>
            <td class="as-is-wide">${record.pushes}</td>
            <td class="as-is-narrow"><div class="as-is-group-record"><span>${asIsRecordText(record)}</span></div></td>
            <td class="${pctCellClass(record.percentage)}">${formatPercent(record.percentage)}</td>
            <td></td>
            <td class="as-is-wide">${record.totalPicks}</td>
        </tr>
    `;
    wireAsIsGroupTable();
    syncAsIsGroupColumns();
}

/**
 * Give the Group table the column widths of the as-is table's header, and
 * its overall width, so its numbers sit under the columns above. Nothing to
 * measure while the tab is hidden; renderLiveTab runs again when it is shown.
 */
function syncAsIsGroupColumns() {
    const main = document.getElementById('as-is-standings-table');
    const group = document.getElementById('as-is-group-table');
    const cols = document.getElementById('as-is-group-cols');
    // A picker's opened picks are as wide as the box the table scrolls in,
    // not the table: on a phone the table is wider than the screen, and the
    // picks ran off its right edge (December 2026). See --as-is-view in CSS.
    const box = main?.parentElement;
    if (box?.clientWidth) box.style.setProperty('--as-is-view', `${box.clientWidth}px`);
    if (!main || !group || !cols) return;
    const widths = [...main.querySelectorAll('thead th')]
        .map(th => th.getBoundingClientRect().width)
        // A column hidden at this width is hidden in the Group table too.
        .filter(w => w > 0);
    if (!widths.length) return;
    cols.innerHTML = widths.map(w => `<col style="width:${w}px">`).join('');
    group.style.width = main.getBoundingClientRect().width + 'px';
}

let asIsGroupSyncWired = false;
/** Keep the Group table under the as-is table on resize and sideways scroll. */
function wireAsIsGroupTable() {
    if (asIsGroupSyncWired) return;
    const mainBox = document.getElementById('as-is-standings-table')?.parentElement;
    const groupBox = document.getElementById('as-is-group-container');
    if (!mainBox || !groupBox) return;
    asIsGroupSyncWired = true;
    window.addEventListener('resize', syncAsIsGroupColumns);
    // Only when they differ, so the copy does not echo back and forth.
    const follow = (from, to) => from.addEventListener('scroll', () => {
        if (to.scrollLeft !== from.scrollLeft) to.scrollLeft = from.scrollLeft;
    }, { passive: true });
    follow(mainBox, groupBox);
    follow(groupBox, mainBox);
}

/**
 * How many columns a Live row's opened picks span: the seven a computer
 * shows (Picker, Win, Loss, Push, %, GB, Total). Not eight: the one-column
 * record is a phone's and hidden on a computer, and with the table's fixed
 * layout a span past the visible columns made an empty column, a white strip
 * down the right of the table (December 2026, the owner's catch). On a phone
 * (four columns, automatic layout) the extra span takes no room.
 */
const AS_IS_DETAIL_COLSPAN = 7;

function renderStandingsTable(stats, {
    tableId = 'standings-table',
    tbodyId = 'standings-table-body',
    category = currentSubcategory,
    setTitle = true,
    columns = 'season',
    weekRecord = null,
    week = null
} = {}) {
    const tbody = document.getElementById(tbodyId);
    const thead = document.querySelector(`#${tableId} thead`);
    if (!tbody || !thead) return;

    const sorted = getSortedPickers(stats);

    // One week of the season: the record and nothing that describes a
    // season's shape. Empty when no week has been played yet.
    if (columns === 'week') {
        thead.innerHTML = `
            <tr>
                <th>Picker</th>
                <th>Win</th>
                <th>Loss</th>
                <th>Push</th>
                <th>Win %</th>
                <th>Total</th>
            </tr>
        `;
        if (week === null) {
            tbody.innerHTML = '<tr><td colspan="6" class="no-data">No weeks played yet</td></tr>';
            return;
        }
        const places = rankStandings(stats);
        tbody.innerHTML = sorted.map((picker, index) => {
            const pushOrDraw = category === 'winner' ? picker.draws || 0 : picker.pushes || 0;
            return `
                <tr class="${index === 0 ? 'leader' : ''}" data-picker="${picker.name}">
                    <td class="picker-name"><span class="table-place">${places[picker.name]}</span>${picker.name}</td>
                    <td>${picker.wins || 0}</td>
                    <td>${picker.losses || 0}</td>
                    <td>${pushOrDraw}</td>
                    <td class="${pctCellClass(picker.percentage)}">${formatPercent(picker.percentage)}</td>
                    <td>${picker.totalPicks || 0}</td>
                </tr>
            `;
        }).join('');
        return;
    }

    // The Live tab's table: the record and games back. No Last 3-Wk, Best Week or Year Chg - they describe the shape of a
    // season, which is not what is being watched on a Sunday afternoon.
    if (columns === 'as-is') {
        thead.innerHTML = `
            <tr>
                <th>Picker</th>
                <th class="as-is-wide">Win</th>
                <th class="as-is-wide">Loss</th>
                <th class="as-is-wide">Push</th>
                <th class="as-is-narrow">Record</th>
                <th>%</th>
                <th title="Games back">GB</th>
                <th class="as-is-wide">Total</th>
            </tr>
        `;

        // Where each row is before the redraw, so a score that reorders the
        // table can slide the rows to their new places rather than jump.
        const before = asIsRowPositions(tbody, `${category}|${liveScope}`);

        tbody.innerHTML = sorted.map((picker, index) => {
            const open = asIsExpanded.has(picker.name);
            // The games in play, as they stand, in a box beside the name. A div inside the
            // cell, not a flex cell: a td that stops being a table-cell
            // breaks the column it sits in. The box sits at the cell's right
            // edge, which is one line down the whole column.
            // No box at all for a picker with nothing in play.
            const record = weekRecord ? weekRecord[picker.name] : null;
            const tone = weekRecordTone(record);
            const week = weekRecord && weekRecordInPlay(record) ? `
                        <span class="week-record${tone ? ' ' + tone : ''}" title="Games in progress, as they stand">`
                            + `${formatWeekRecord(record)}</span>` : '';
            return `
                <tr class="as-is-row ${open ? 'open' : ''} ${index === 0 ? 'leader' : ''}"
                    data-picker="${picker.name}"
                    onclick="toggleAsIsDetail('${picker.name}')"
                    title="Show this week&rsquo;s picks">
                    <td class="picker-name"><div class="as-is-name-cell">
                        <span class="as-is-name">${picker.name}</span>${week}
                    </div></td>
                    <td class="as-is-wide">${picker.wins || 0}</td>
                    <td class="as-is-wide">${picker.losses || 0}</td>
                    <td class="as-is-wide">${picker.pushes || 0}</td>
                    <td class="as-is-narrow">${asIsRecordText(picker)}</td>
                    <td class="${pctCellClass(picker.percentage)}">${formatPercent(picker.percentage)}</td>
                    <td class="games-back">${gamesBack(sorted[0], picker) ?? '-'}</td>
                    <td class="as-is-wide">${picker.totalPicks || 0}</td>
                </tr>
                ${open ? `
                <tr class="team-details-row" data-picker-detail="${picker.name}">
                    <td colspan="${AS_IS_DETAIL_COLSPAN}">
                        <div class="team-details-container">${asIsPickDetail(picker.name)}</div>
                    </td>
                </tr>` : ''}
            `;
        }).join('');
        slideAsIsRows(tbody, before);
        return;
    }

    // Playoffs uses a different table layout showing Line/SU/O/U breakdown
    if (category === 'playoffs') {
        // Update table title to explain combined scoring (only target the one in performance-insights)
        const tableTitle = setTitle
            ? document.querySelector('#performance-insights-section .standings-panel h3')
            : null;
        if (tableTitle) {
            tableTitle.innerHTML = 'Playoff Standings <span style="font-weight: normal; font-size: 0.85em; color: var(--text-secondary);">(Combined: Line + Straight Up + Over/Under)</span>';
        }

        thead.innerHTML = `
            <tr>
                <th>Picker</th>
                <th colspan="4" style="text-align: center; border-bottom: 2px solid var(--border-color);">Combined Record</th>
                <th colspan="3" style="text-align: center; border-bottom: 2px solid var(--border-color);">Breakdown</th>
            </tr>
            <tr>
                <th></th>
                <th>W</th>
                <th>L</th>
                <th>P</th>
                <th>%</th>
                <th>Line Picks</th>
                <th>Straight Up</th>
                <th>Over/Under</th>
            </tr>
        `;

        tbody.innerHTML = sorted.map((picker, index) => {
            const pct = typeof picker.percentage === 'number' ? picker.percentage.toFixed(1) + '%' : '-';
            return `
                <tr class="${index === 0 ? 'leader' : ''}">
                    <td class="picker-name">${picker.name}</td>
                    <td>${picker.wins || 0}</td>
                    <td>${picker.losses || 0}</td>
                    <td>${picker.pushes || 0}</td>
                    <td class="pct">${pct}</td>
                    <td>${picker.lineRecord || '-'}</td>
                    <td>${picker.suRecord || '-'}</td>
                    <td>${picker.ouRecord || '-'}</td>
                </tr>
            `;
        }).join('');
        return;
    }

    // Restore default table title for non-playoff tabs (only target the one in performance-insights)
    const tableTitle = setTitle
        ? document.querySelector('#performance-insights-section .standings-panel h3')
        : null;
    if (tableTitle) {
        tableTitle.textContent = 'Season Standings';
    }

    // Default table layout for other subcategories
    thead.innerHTML = `
        <tr>
            <th>Picker</th>
            <th>Win</th>
            <th>Loss</th>
            <th>Push</th>
            <th>Win %</th>
            <th>Total</th>
            <th>Last 3 Wks</th>
            <th>Best Week</th>
            <th>vs ${CURRENT_SEASON - 1}</th>
        </tr>
    `;

    const places = rankStandings(stats);
    tbody.innerHTML = sorted.map((picker, index) => {
        const yearChange = picker.yearChange || '';
        let yearChangeClass = '';
        let yearChangeDisplay = yearChange;

        if (yearChange.includes('\u25b2') || yearChange.includes('+')) {
            yearChangeClass = 'positive';
        } else if (yearChange.includes('\u25bc') || yearChange.includes('-')) {
            yearChangeClass = 'negative';
        }
        // 'even' carries neither class: level is not a fall, and the legacy
        // workbook never produced the value so nothing covered it before.

        // Format percentages
        const pct = formatPercent(picker.percentage);
        const last3Wk = formatPercent(picker.last3WeekPct);
        const pctClass = pctCellClass(picker.percentage);

        // Determine push/draw label based on category
        const pushOrDraw = category === 'winner' ? picker.draws || 0 : picker.pushes || 0;

        return `
            <tr class="${index === 0 ? 'leader' : ''}">
                <td class="picker-name"><span class="table-place">${places[picker.name]}</span>${picker.name}</td>
                <td>${picker.wins || 0}</td>
                <td>${picker.losses || 0}</td>
                <td>${pushOrDraw}</td>
                <td class="${pctClass}">${pct}</td>
                <td>${picker.totalPicks || 0}</td>
                <td>${last3Wk}</td>
                <td class="best-week">${picker.bestWeek || '-'}</td>
                <td class="year-change ${yearChangeClass}">${yearChangeDisplay || '-'}</td>
            </tr>
        `;
    }).join('');
}

/**
 * Render the playoff standings table with detailed breakdown
 */
function renderPlayoffStandingsTable(stats) {
    const table = document.getElementById('playoff-standings-table');
    const tbody = document.getElementById('playoff-standings-table-body');
    if (!tbody || !table) return;

    // Store stats for sorting
    table._playoffStats = stats;

    const sorted = getSortedPickers(stats);

    tbody.innerHTML = sorted.map((picker, index) => {
        const pctValue = typeof picker.percentage === 'number' ? picker.percentage : 0;
        const pct = typeof picker.percentage === 'number' ? picker.percentage.toFixed(1) + '%' : '-';

        const pctClass = pctCellClass(picker.percentage);

        // Calculate wins from records for sorting
        const lineWins = picker.lineWins || 0;
        const suWins = picker.suWins || 0;
        const ouWins = picker.ouWins || 0;

        return `
            <tr class="${index === 0 ? 'leader' : ''}" data-picker="${picker.name}">
                <td class="picker-name">${picker.name}</td>
                <td data-sort="${lineWins}">${picker.lineRecord || '-'}</td>
                <td data-sort="${suWins}">${picker.suRecord || '-'}</td>
                <td data-sort="${ouWins}">${picker.ouRecord || '-'}</td>
                <td class="divider-left" data-sort="${picker.wins || 0}">${picker.wins || 0}</td>
                <td data-sort="${picker.losses || 0}">${picker.losses || 0}</td>
                <td data-sort="${picker.pushes || 0}">${picker.pushes || 0}</td>
                <td class="${pctClass}" data-sort="${pctValue}">${pct}</td>
            </tr>
        `;
    }).join('');

    // Setup sortable headers (only once)
    if (!table._sortInitialized) {
        setupPlayoffTableSorting(table);
        table._sortInitialized = true;
    }
}

/**
 * Setup sorting for playoff standings table
 */
function setupPlayoffTableSorting(table) {
    const headers = table.querySelectorAll('thead th');

    headers.forEach((th, index) => {
        // Make headers look clickable
        th.style.cursor = 'pointer';
        th.title = 'Click to sort';

        th.addEventListener('click', () => {
            const tbody = table.querySelector('tbody');
            const rows = Array.from(tbody.querySelectorAll('tr'));
            const isAscending = th.classList.contains('sort-asc');

            // Remove sort classes from all headers
            headers.forEach(h => h.classList.remove('sort-asc', 'sort-desc'));

            // Sort rows
            rows.sort((a, b) => {
                const aCell = a.cells[index];
                const bCell = b.cells[index];

                // Use data-sort attribute if available, otherwise use text content
                let aVal = aCell.dataset.sort !== undefined ? parseFloat(aCell.dataset.sort) : aCell.textContent.trim();
                let bVal = bCell.dataset.sort !== undefined ? parseFloat(bCell.dataset.sort) : bCell.textContent.trim();

                // Handle string comparison for picker names
                if (index === 0) {
                    return isAscending ? bVal.localeCompare(aVal) : aVal.localeCompare(bVal);
                }

                // Numeric comparison
                if (isNaN(aVal)) aVal = 0;
                if (isNaN(bVal)) bVal = 0;

                return isAscending ? aVal - bVal : bVal - aVal;
            });

            // Toggle sort direction
            th.classList.add(isAscending ? 'sort-desc' : 'sort-asc');

            // Re-append sorted rows and update leader class
            rows.forEach((row, i) => {
                row.classList.remove('leader');
                if (i === 0) row.classList.add('leader');
                tbody.appendChild(row);
            });
        });
    });
}

/**
 * Calculate agreement percentage between two pickers for playoff picks
 * @param {string} picker1 - First picker name
 * @param {string} picker2 - Second picker name
 * @param {string} pickType - 'line', 'winner', 'overUnder', or 'all'
 * @returns {object} { agreement: number, total: number, agreed: number, picker1, picker2 }
 */
function calculatePlayoffAgreement(picker1, picker2, pickType = 'all') {
    let agreed = 0;
    let total = 0;

    for (let week = FIRST_PLAYOFF_WEEK; week <= LAST_PLAYOFF_WEEK; week++) {
        const weekStr = String(week);
        const weekGames = getGamesForWeekAndSeason(week, currentSeason);
        const seasonPicks = getPicksForWeekAndSeason(week, currentSeason);
        const weekPicks = seasonPicks || {};
        const cachedWeek = weeklyPicksCache[week] || weeklyPicksCache[weekStr];

        if (!weekGames || weekGames.length === 0) continue;

        const picks1 = weekPicks[picker1] || {};
        const picks2 = weekPicks[picker2] || {};
        const cachedPicks1 = cachedWeek?.picks?.[picker1] || {};
        const cachedPicks2 = cachedWeek?.picks?.[picker2] || {};

        weekGames.forEach(game => {
            const gamePicks1 = getPicksForGame(picks1, game);
            const gamePicks2 = getPicksForGame(picks2, game);
            const cachedGamePicks1 = getPicksForGame(cachedPicks1, game);
            const cachedGamePicks2 = getPicksForGame(cachedPicks2, game);

            // Check each pick type
            const pickTypes = pickType === 'all' ? ['line', 'winner', 'overUnder'] : [pickType];

            pickTypes.forEach(type => {
                const p1Pick = gamePicks1[type] || cachedGamePicks1[type];
                const p2Pick = gamePicks2[type] || cachedGamePicks2[type];

                // Only count if both pickers made a pick
                if (p1Pick && p2Pick) {
                    total++;
                    if (p1Pick === p2Pick) {
                        agreed++;
                    }
                }
            });
        });
    }

    return {
        agreement: total > 0 ? (agreed / total * 100) : 0,
        total,
        agreed,
        picker1,
        picker2
    };
}

/**
 * Generate the full agreement matrix for all picker pairs
 * @param {string} pickType - 'line', 'winner', 'overUnder', or 'all'
 * @returns {object} Matrix object with picker names as keys
 */
function generatePlayoffAgreementMatrix(pickType = 'all') {
    const matrix = {};

    PICKERS.forEach(picker1 => {
        matrix[picker1] = {};
        PICKERS.forEach(picker2 => {
            if (picker1 === picker2) {
                matrix[picker1][picker2] = { agreement: 100, total: 0, agreed: 0, self: true };
            } else {
                matrix[picker1][picker2] = calculatePlayoffAgreement(picker1, picker2, pickType);
            }
        });
    });

    return matrix;
}

/**
 * Get sorted list of picker pairs by similarity
 * @param {string} pickType - 'line', 'winner', 'overUnder', or 'all'
 * @returns {array} Array of agreement objects sorted by agreement descending
 */
function getPlayoffSimilarityRanking(pickType = 'all') {
    const pairs = [];
    const seen = new Set();

    PICKERS.forEach(picker1 => {
        PICKERS.forEach(picker2 => {
            if (picker1 === picker2) return;
            const pairKey = [picker1, picker2].sort().join('-');
            if (seen.has(pairKey)) return;
            seen.add(pairKey);

            pairs.push(calculatePlayoffAgreement(picker1, picker2, pickType));
        });
    });

    return pairs.sort((a, b) => b.agreement - a.agreement);
}

/**
 * Get all playoff picks organized by game
 * @returns {array} Array of game breakdown objects
 */
function getPlayoffGameBreakdown() {
    const breakdown = [];

    for (let week = FIRST_PLAYOFF_WEEK; week <= LAST_PLAYOFF_WEEK; week++) {
        const weekStr = String(week);
        const weekGames = getGamesForWeek(week);
        const weekPicks = allPicks[week] || allPicks[weekStr] || {};
        const cachedWeek = weeklyPicksCache[week] || weeklyPicksCache[weekStr];
        const weekName = PLAYOFF_WEEKS[week]?.name || `Week ${week}`;

        if (!weekGames || weekGames.length === 0) continue;

        weekGames.forEach(game => {
            const gameEntry = {
                game,
                week,
                weekName,
                picks: {},
                consensus: {
                    line: { away: 0, home: 0 },
                    winner: { away: 0, home: 0 },
                    overUnder: { over: 0, under: 0 }
                }
            };

            PICKERS.forEach(picker => {
                const pickerPicks = weekPicks[picker] || {};
                const cachedPicks = cachedWeek?.picks?.[picker] || {};
                const gamePicks = getPicksForGame(pickerPicks, game);
                const cachedGamePicks = getPicksForGame(cachedPicks, game);

                gameEntry.picks[picker] = {
                    line: gamePicks.line || cachedGamePicks.line || null,
                    winner: gamePicks.winner || cachedGamePicks.winner || null,
                    overUnder: gamePicks.overUnder || cachedGamePicks.overUnder || null
                };

                // Count for consensus
                if (gameEntry.picks[picker].line) {
                    gameEntry.consensus.line[gameEntry.picks[picker].line]++;
                }
                if (gameEntry.picks[picker].winner) {
                    gameEntry.consensus.winner[gameEntry.picks[picker].winner]++;
                }
                if (gameEntry.picks[picker].overUnder) {
                    gameEntry.consensus.overUnder[gameEntry.picks[picker].overUnder]++;
                }
            });

            breakdown.push(gameEntry);
        });
    }

    return breakdown;
}

/**
 * Render the agreement matrix table
 */
function renderPlayoffAgreementMatrix() {
    const selectEl = document.getElementById('agreement-pick-type');
    const pickType = selectEl?.value || 'all';
    const matrix = generatePlayoffAgreementMatrix(pickType);
    const ranking = getPlayoffSimilarityRanking(pickType);

    // Create a lookup for rank by picker pair
    const rankLookup = {};
    ranking.forEach((pair, index) => {
        const key1 = `${pair.picker1}-${pair.picker2}`;
        const key2 = `${pair.picker2}-${pair.picker1}`;
        rankLookup[key1] = index + 1;
        rankLookup[key2] = index + 1;
    });

    const thead = document.getElementById('agreement-matrix-header');
    const tbody = document.getElementById('agreement-matrix-body');
    if (!thead || !tbody) return;

    // Render header row
    thead.innerHTML = `
        <tr>
            <th></th>
            ${PICKERS.map(p => `<th>${p}</th>`).join('')}
        </tr>
    `;

    // Find the highest agreement (rank 1)
    const bestPairs = new Set();
    if (ranking.length > 0) {
        const bestAgreement = ranking[0].agreement;
        ranking.forEach(pair => {
            if (pair.agreement === bestAgreement) {
                bestPairs.add(`${pair.picker1}-${pair.picker2}`);
                bestPairs.add(`${pair.picker2}-${pair.picker1}`);
            }
        });
    }

    // Render matrix rows
    tbody.innerHTML = PICKERS.map(picker1 => {
        const cells = PICKERS.map(picker2 => {
            const data = matrix[picker1][picker2];
            if (data.self) {
                return `<td class="agreement-cell agreement-self">-</td>`;
            }
            const pct = data.agreement.toFixed(0);
            const pairKey = `${picker1}-${picker2}`;
            const rank = rankLookup[pairKey] || '-';
            const isBestMatch = bestPairs.has(pairKey);
            const cellClass = `agreement-cell${isBestMatch ? ' best-match' : ''}`;
            return `<td class="${cellClass}" data-picker1="${picker1}" data-picker2="${picker2}" data-rank="${rank}" data-agreed="${data.agreed}" data-total="${data.total}" data-pct="${pct}">${pct}%</td>`;
        }).join('');

        return `<tr><td>${picker1}</td>${cells}</tr>`;
    }).join('');

    // Add click handlers to cells
    tbody.querySelectorAll('.agreement-cell:not(.agreement-self)').forEach(cell => {
        cell.style.cursor = 'pointer';
        cell.addEventListener('click', showAgreementPopup);
    });
}

/**
 * Show popup with agreement details when cell is clicked
 */
function showAgreementPopup(e) {
    const cell = e.currentTarget;
    const picker1 = cell.dataset.picker1;
    const picker2 = cell.dataset.picker2;
    const rank = cell.dataset.rank;
    const agreed = cell.dataset.agreed;
    const total = cell.dataset.total;
    const pct = cell.dataset.pct;

    // Remove any existing popup
    const existingPopup = document.querySelector('.agreement-popup');
    if (existingPopup) {
        existingPopup.remove();
    }

    // Create popup
    const popup = document.createElement('div');
    popup.className = 'agreement-popup';
    popup.innerHTML = `
        <div class="agreement-popup-header">
            <strong>${picker1} & ${picker2}</strong>
            <button class="agreement-popup-close">&times;</button>
        </div>
        <div class="agreement-popup-content">
            <div class="agreement-popup-stat">
                <span class="agreement-popup-label">Agreement</span>
                <span class="agreement-popup-value">${pct}%</span>
            </div>
            <div class="agreement-popup-stat">
                <span class="agreement-popup-label">Picks Match</span>
                <span class="agreement-popup-value">${agreed}/${total}</span>
            </div>
            <div class="agreement-popup-stat">
                <span class="agreement-popup-label">Similarity Rank</span>
                <span class="agreement-popup-value">#${rank} of 10</span>
            </div>
        </div>
    `;

    document.body.appendChild(popup);

    // Position popup near the clicked cell
    const rect = cell.getBoundingClientRect();
    const popupRect = popup.getBoundingClientRect();

    let left = rect.left + rect.width / 2 - popupRect.width / 2;
    let top = rect.bottom + 8;

    // Keep popup within viewport
    if (left < 10) left = 10;
    if (left + popupRect.width > window.innerWidth - 10) {
        left = window.innerWidth - popupRect.width - 10;
    }
    if (top + popupRect.height > window.innerHeight - 10) {
        top = rect.top - popupRect.height - 8;
    }

    popup.style.left = `${left}px`;
    popup.style.top = `${top}px`;

    // Close button handler
    popup.querySelector('.agreement-popup-close').addEventListener('click', () => {
        popup.remove();
    });

    // Close on click outside
    setTimeout(() => {
        document.addEventListener('click', function closePopup(e) {
            if (!popup.contains(e.target) && e.target !== cell) {
                popup.remove();
                document.removeEventListener('click', closePopup);
            }
        });
    }, 0);
}

/**
 * Render the similarity ranking cards
 */
function renderPlayoffSimilarityRanking() {
    const selectEl = document.getElementById('agreement-pick-type');
    const pickType = selectEl?.value || 'all';
    const ranking = getPlayoffSimilarityRanking(pickType);
    const container = document.getElementById('similarity-ranking');
    if (!container) return;

    container.innerHTML = ranking.map((pair, index) => {
        return `
            <div class="similarity-card">
                <span class="similarity-rank">${index + 1}.</span>
                <div class="similarity-pair">
                    <span class="similarity-pair-names">${pair.picker1} & ${pair.picker2}</span>
                    <span class="similarity-pair-detail">${pair.agreed}/${pair.total} picks match</span>
                </div>
                <span class="similarity-pct">${pair.agreement.toFixed(0)}%</span>
            </div>
        `;
    }).join('');
}

/**
 * Render the game-by-game breakdown tables
 */
function renderPlayoffGameBreakdown() {
    const container = document.getElementById('game-breakdown-container');
    if (!container) return;

    const breakdown = getPlayoffGameBreakdown();

    // Group by week
    const byWeek = {};
    breakdown.forEach(entry => {
        if (!byWeek[entry.week]) {
            byWeek[entry.week] = {
                weekName: entry.weekName,
                games: []
            };
        }
        byWeek[entry.week].games.push(entry);
    });

    if (Object.keys(byWeek).length === 0) {
        container.innerHTML = '<p class="no-data-message">No playoff picks data available yet.</p>';
        return;
    }

    container.innerHTML = Object.entries(byWeek).map(([week, data]) => {
        const gamesHtml = data.games.map(entry => {
            const game = entry.game;
            const gameLabel = `${game.away} @ ${game.home}`;
            // hasUsableSpread, not truthiness: a pick'em is 0 and is a real line.
            const spreadLabel = hasUsableSpread(game) ? describeLine(game) : '-';

            // Determine consensus and lone wolves for line picks
            const lineConsensus = entry.consensus.line.away >= entry.consensus.line.home ? 'away' : 'home';
            const lineCounts = entry.consensus.line;
            const isLineUnanimous = lineCounts.away === PICKERS.length || lineCounts.home === PICKERS.length;

            const pickerCells = PICKERS.map(picker => {
                const pick = entry.picks[picker];
                let lineClass = 'pick-cell';
                let lineText = '-';

                if (pick.line) {
                    lineText = pick.line === 'away' ? game.away : game.home;
                    // Check if lone wolf (only one with this pick)
                    const count = lineCounts[pick.line];
                    if (count === 1) lineClass += ' lone-wolf';
                } else {
                    lineClass += ' no-pick';
                }

                return `<td class="${lineClass}">${lineText}</td>`;
            }).join('');

            // Consensus display
            const consensusText = lineCounts.away + lineCounts.home > 0
                ? `${lineConsensus === 'away' ? game.away : game.home} (${Math.max(lineCounts.away, lineCounts.home)}/${lineCounts.away + lineCounts.home})`
                : '-';
            const consensusClass = isLineUnanimous ? 'consensus-cell unanimous' : 'consensus-cell';

            return `
                <tr>
                    <td class="game-cell">${gameLabel}</td>
                    <td class="spread-cell">${spreadLabel}</td>
                    ${pickerCells}
                    <td class="${consensusClass}">${consensusText}</td>
                </tr>
            `;
        }).join('');

        return `
            <div class="game-breakdown-week">
                <div class="game-breakdown-week-header">${data.weekName}</div>
                <div class="game-breakdown-table-container">
                    <table class="game-breakdown-table">
                        <thead>
                            <tr>
                                <th>Game</th>
                                <th>Spread</th>
                                ${PICKERS.map(p => `<th>${p}</th>`).join('')}
                                <th>Consensus</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${gamesHtml}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    }).join('');
}

/**
 * Render the complete playoff comparison section
 */
function renderPlayoffComparison() {
    const section = document.getElementById('playoff-comparison-section');
    if (!section) return;

    // Check if we have any playoff data
    let hasData = false;
    for (let week = FIRST_PLAYOFF_WEEK; week <= LAST_PLAYOFF_WEEK; week++) {
        const games = getGamesForWeek(week);
        if (games && games.length > 0) {
            hasData = true;
            break;
        }
    }

    if (!hasData) {
        section.classList.add('hidden');
        return;
    }

    section.classList.remove('hidden');
    renderPlayoffAgreementMatrix();
    renderPlayoffGameBreakdown();
}

/**
 * Setup event listeners for playoff comparison controls
 */
function setupPlayoffComparisonControls() {
    const selectEl = document.getElementById('agreement-pick-type');
    if (selectEl) {
        selectEl.addEventListener('change', () => {
            renderPlayoffAgreementMatrix();
        });
    }
}

/**
 * Render leaderboard cards
 */
function renderLeaderboard(stats) {
    const sorted = getSortedPickers(stats);

    // Standard grid layout for all categories (consistent styling)
    leaderboard.innerHTML = sorted.map((picker, index) => renderPickerCard(picker, index, false)).join('');
}

/**
 * Render the games list for picks
 */
// ============================================================================
// Betting splits on the pick cards
// ============================================================================

/**
 * Public betting splits on the spread, from the worker's /splits: for each
 * side of a game, its share of the money (handle) and of the bets. Shown in
 * a strip under the picks while the game is open.
 *
 * The worker gathers three sources - Action Network's consensus across
 * books, DraftKings alone and Circa - and the Splits tab stores all three at
 * kickoff. The cards show the consensus only: it already combines the
 * books, and DraftKings alone was misleading early in the week (October
 * 2026). SPLITS_BOOKS is what is shown; add a source back here to show it.
 *
 * Keyed by pickKey: the worker builds its keys with the same team aliases.
 * A game the consensus is not carrying shows no strip.
 */
const SPLITS_REFRESH_MS = 10 * 60 * 1000;
const SPLITS_BOOKS = [['an', 'Action Network']];
let bettingSplits = {};
let splitsFetchedAt = 0;
let splitsFetchInFlight = false;
let splitsTimer = null;

async function loadBettingSplits() {
    if (splitsFetchInFlight) return;
    splitsFetchInFlight = true;
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/splits`);
        if (!response.ok) throw new Error(`worker answered ${response.status}`);
        const data = await response.json();
        bettingSplits = data.games || {};
        splitsFetchedAt = Date.now();
        renderGames();
        // The line history on the same beat, for an open Game Details.
        if (gameDetailsKey) loadLineHistory(currentWeek, { force: true });
        // And the final splits, for a game that kicked off with its popup open.
        const open = gameDetailsKey && gameForDetails(gameDetailsKey);
        if (open && splitsAreFinal(open)) loadSavedSplits(currentSeason);
    } catch (error) {
        console.warn('[Splits] Could not load betting splits:', error.message);
    } finally {
        splitsFetchInFlight = false;
    }
}

/** First load, then every SPLITS_REFRESH_MS while the page is on screen. */
function startBettingSplits() {
    loadBettingSplits();
    if (splitsTimer) return;
    splitsTimer = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
            loadBettingSplits();
            refreshSheetLines();
        }
    }, SPLITS_REFRESH_MS);
}

/** Back on the page after a while: the interval did not run while hidden on most phones. */
function refreshBettingSplitsIfStale(now = Date.now()) {
    if (splitsFetchedAt && now - splitsFetchedAt >= SPLITS_REFRESH_MS) {
        loadBettingSplits();
        refreshSheetLines();
    }
}

/**
 * The sheet's lines for the week on screen, read again. Since October 2026
 * the worker rewrites them every 15 minutes as DraftKings moves (it used to
 * be the first visitor after they went stale), so a page left open would
 * otherwise keep the lines it opened with. A changed line on a game still to
 * kick off replaces the card's, as on any load (applySavedSpreads).
 */
async function refreshSheetLines() {
    if (isHistoricalSeason() || currentWeek < CURRENT_NFL_WEEK) return;
    const result = await loadSpreadsFromGoogleSheets(currentWeek);
    if (!result) return;
    applySavedSpreads();
    renderGames();
}

// ============================================================================
// Game Details popup
// ============================================================================

// The day on a card's header, after its kickoff time: "8:15 PM ET, Thur.".
const SHORT_DAY_NAMES = {
    Sunday: 'Sun.', Monday: 'Mon.', Tuesday: 'Tues.', Wednesday: 'Wed.',
    Thursday: 'Thur.', Friday: 'Fri.', Saturday: 'Sat.'
};

/** "8:15 PM ET, Thur." - the time and the day, in the header's left corner. */
function cardKickoffLabel(game) {
    const day = SHORT_DAY_NAMES[displayGameDay(game)] || displayGameDay(game);
    return [displayGameTime(game), day].filter(Boolean).join(', ');
}

// The game whose details are open, by pickKey, or null. The popup is redrawn
// from it when new splits land, so it never shows numbers the card does not.
let gameDetailsKey = null;

/**
 * This game's splits, oriented to it. Sources do not always agree on which
 * team is at home - Action Network had week 7's Monday game as Eagles @
 * Cowboys while ESPN, and so the schedule, had Cowboys @ Eagles - so a game
 * missing under its own key is looked up the other way round, with each
 * book's sides swapped back.
 */
function splitsForGame(game) {
    return orientSplits(bettingSplits, game);
}

/** One game's entry in a map of splits by game key, either way round. */
function orientSplits(byKey, game) {
    const direct = byKey[pickKey(game)];
    if (direct) return direct;
    const flipped = byKey[pickKey({ ...game, away: game.home, home: game.away })];
    if (!flipped) return null;
    const out = {};
    for (const [book, sides] of Object.entries(flipped)) {
        out[book] = sides && typeof sides === 'object' && sides.away
            ? { ...sides, away: sides.home, home: sides.away }
            : sides;
    }
    return out;
}

/**
 * Whether a game's splits are past: kicked off, locked, or in a past week or
 * season. Live numbers then are in-game betting, so the popup shows the
 * saved final ones instead.
 */
function splitsAreFinal(game) {
    const live = getLiveGameStatus(game);
    const started = Boolean(live && (live.status === 'STATUS_FINAL' || live.completed
        || LIVE_IN_PROGRESS_STATUSES.includes(live.status)));
    return isGameLocked(game) || started || isHistoricalSeason() || currentWeek < CURRENT_NFL_WEEK;
}

// ---------------------------------------------------------------------------
// Final splits, from the Splits tab: the cron writes each game's numbers
// there on its last run before kickoff (worker's recordFinalSplits). Read by
// season through /sync, when a popup opens on a started game and with the
// live splits while one is open, at most every SAVED_SPLITS_MAX_AGE_MS.
// Stored from week 6 of 2026 (the Sunday night game), so earlier games have none.
// ---------------------------------------------------------------------------
const SAVED_SPLITS_MAX_AGE_MS = 5 * 60 * 1000;
const SAVED_SPLITS_FIRST_SEASON = 2026;
const savedSplits = new Map();   // season -> { at, weeks: { 'YYYY_W': { gameKey: splits } } }
const savedSplitsInFlight = new Set();

async function loadSavedSplits(season, { force = false } = {}) {
    if (season < SAVED_SPLITS_FIRST_SEASON || savedSplitsInFlight.has(season)) return;
    const have = savedSplits.get(season);
    if (have && !force && Date.now() - have.at < SAVED_SPLITS_MAX_AGE_MS) return;
    savedSplitsInFlight.add(season);
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/sync?action=splits&season=${season}`);
        if (!response.ok) throw new Error(`worker answered ${response.status}`);
        const data = await response.json();
        savedSplits.set(season, { at: Date.now(), weeks: data.splits || {} });
        refreshGameDetails();
    } catch (error) {
        console.warn('[Splits] Could not load the final splits:', error.message);
    } finally {
        savedSplitsInFlight.delete(season);
    }
}

/** This game's last splits before kickoff, oriented to it, or null. */
function savedSplitsForGame(game) {
    const week = savedSplits.get(currentSeason)?.weeks?.[`${currentSeason}_${currentWeek}`];
    return week ? orientSplits(week, game) : null;
}

// ---------------------------------------------------------------------------
// Line movement, from the worker's /lines: each game's spread and total as
// they moved through the week, a point each time either changed (the worker
// checks every 15 minutes). The first point is the week's open - the line
// once the previous week's last Sunday game was final - or, for a week whose
// Sunday night the tracker missed, the line when it was first seen. By week, fetched when a Game Details popup opens and with the
// splits while one is open, at most every LINE_HISTORY_MAX_AGE_MS.
// ---------------------------------------------------------------------------
const LINE_HISTORY_MAX_AGE_MS = 5 * 60 * 1000;
const lineHistory = new Map();   // week -> { at, games }
const lineHistoryInFlight = new Set();

async function loadLineHistory(week, { force = false } = {}) {
    if (isHistoricalSeason() || !week || lineHistoryInFlight.has(week)) return;
    const have = lineHistory.get(week);
    if (have && !force && Date.now() - have.at < LINE_HISTORY_MAX_AGE_MS) return;
    lineHistoryInFlight.add(week);
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/lines?season=${CURRENT_SEASON}&week=${week}`);
        if (!response.ok) throw new Error(`worker answered ${response.status}`);
        const data = await response.json();
        lineHistory.set(week, { at: Date.now(), games: data.games || {} });
        refreshGameDetails();
    } catch (error) {
        console.warn('[Lines] Could not load the line history:', error.message);
    } finally {
        lineHistoryInFlight.delete(week);
    }
}

// When the viewer took the side they hold on each game, and the line then,
// from the worker's /picked-at (read off the pick log): the spread chart marks
// it. By week and picker; fetched with the line history when the popup opens,
// and again when the viewer's pick on that game is not the side it has.
const PICK_MOMENTS_MAX_AGE_MS = 5 * 60 * 1000;
const pickMoments = new Map();   // `${week}|${picker}` -> { at, games }
const pickMomentsInFlight = new Set();

async function loadPickMoments(week, picker, { force = false } = {}) {
    const id = `${week}|${picker}`;
    if (isHistoricalSeason() || !week || !picker || picker === COWHERD || pickMomentsInFlight.has(id)) return;
    const have = pickMoments.get(id);
    if (have && !force && Date.now() - have.at < PICK_MOMENTS_MAX_AGE_MS) return;
    pickMomentsInFlight.add(id);
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/picked-at?season=${CURRENT_SEASON}&week=${week}&picker=${encodeURIComponent(picker)}`);
        if (!response.ok) throw new Error(`worker answered ${response.status}`);
        const data = await response.json();
        const games = {};
        for (const [key, moment] of Object.entries(data.games || {})) games[normalizePickKey(key)] = moment;
        pickMoments.set(id, { at: Date.now(), games });
        refreshGameDetails();
    } catch (error) {
        console.warn('[Picked at] Could not load when the picks were made:', error.message);
    } finally {
        pickMomentsInFlight.delete(id);
    }
}

/**
 * The viewer's line pick on this game as { side, at, spread }, when the log's
 * latest side is the one they hold now; null otherwise (no pick, not loaded,
 * or a pick made on this device that has not reached the log yet).
 */
function viewerPickMoment(game) {
    const side = getPicksForGame(getPickerPicksForWeek(currentWeek, currentPicker), game)?.line;
    const moment = pickMoments.get(`${currentWeek}|${currentPicker}`)?.games?.[pickKey(game)];
    return side && moment?.side === side && Number.isFinite(moment.at) ? moment : null;
}

/** "Tue 9:15 AM", in the reader's time zone like the rest of the site. */
function lineMoveTime(at) {
    const date = new Date(at);
    const timeZone = displayTimeZone().id;
    const day = date.toLocaleDateString('en-US', { weekday: 'short', timeZone });
    const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
    return `${day} ${time}`;
}

// ---------------------------------------------------------------------------
// Line charts: tapping "Spread · Bears" or "Total" in the Line table draws
// that number through the week, from the open to now, as a step line - a line
// holds its value until it jumps, so it is never drawn as a slope between
// points. One series a chart, so its title names it and there is no legend;
// the crosshair gives each point's time and value (a Movement table listed
// them too, until the owner judged the charts enough). Inline SVG, no
// library. Colour: --chart-line, the site's live blue, which passed the
// dataviz validator on both themes' surfaces (the NFL navy failed: too dark
// to read as a line on white).
// ---------------------------------------------------------------------------

// Which chart is open, { key, which: 'spread' | 'total' }, outside the
// render: the popup is redrawn when splits or the history refresh.
let lineChartOpen = null;

function toggleLineChart(which) {
    if (!gameDetailsKey || (which !== 'spread' && which !== 'total')) return;
    lineChartOpen = lineChartOpen?.key === gameDetailsKey && lineChartOpen.which === which
        ? null : { key: gameDetailsKey, which };
    refreshGameDetails();
}

/** A spread as printed ("-3", "+2.5", "PK") as a number; null if it is none. */
function spreadNumber(text) {
    if (text === 'PK' || text === 'EVEN') return 0;
    const n = parseFloat(text);
    return Number.isFinite(n) ? n : null;
}

/** "+3", "-3.5", "PK": a spread back to how the site prints it. */
function spreadText(n) {
    return n === 0 ? 'PK' : (n > 0 ? `+${n}` : String(n));
}

/**
 * The points a chart draws, oldest first: { at, v }, the spread read from
 * `side` (the side favoured now, as the Line table reads it) or the total.
 *
 * Only the points where this number moved: the worker keeps one whenever the
 * spread OR the total changes, so each chart had dots along a flat line where
 * only the other had moved.
 */
function lineChartPoints(game, which, side) {
    const points = lineHistory.get(currentWeek)?.games?.[pickKey(game)] || [];
    return points
        .map(p => ({ at: p.at, v: which === 'total' ? Number(p.total) : spreadNumber(p[side]) }))
        .filter(p => p.at && Number.isFinite(p.v))
        .filter((p, i, all) => i === 0 || p.v !== all[i - 1].v);
}

// The chart's own coordinates; the SVG scales to the popup's width.
const LINE_CHART = { w: 400, h: 170, left: 40, right: 48, top: 14, bottom: 26 };

/**
 * The chart for one line: hairline grid at clean half-point ticks, day ticks
 * along the bottom in the reader's zone, the step line in --chart-line with an 8px dot (and
 * a 2px surface ring) at each move, and the current value at the right end.
 * The points ride on data-points for the crosshair (showLineChartPoint).
 */
function lineChartHtml(game, which, side) {
    const points = lineChartPoints(game, which, side);
    if (points.length < 2) return '';
    const c = LINE_CHART;
    const plotW = c.w - c.left - c.right, plotH = c.h - c.top - c.bottom;
    const t0 = points[0].at;
    const kickoff = Date.parse(game.kickoff);
    // To now - or kickoff, when that has passed and the line with it.
    const t1 = Math.max(points[points.length - 1].at + 60000,
        Number.isFinite(kickoff) ? Math.min(Date.now(), kickoff) : Date.now());
    // The viewer's own pick, on the spread: the number they took, read from
    // the side this chart is drawn from. Placed at the moment they took it,
    // or at the chart's left edge when that was before the line was tracked.
    const picked = which === 'spread' ? viewerPickMoment(game) : null;
    const pickedValue = picked && Number.isFinite(picked.spread)
        ? (picked.side === side ? picked.spread : -picked.spread) : null;
    const values = points.map(p => p.v).concat(pickedValue === null ? [] : [pickedValue]);
    let lo = Math.min(...values), hi = Math.max(...values);
    const step = hi - lo > 4 ? 1 : 0.5;
    lo = Math.floor(lo / step) * step - step;
    hi = Math.ceil(hi / step) * step + step;
    const x = t => c.left + (t - t0) / (t1 - t0) * plotW;
    const y = v => c.top + (hi - v) / (hi - lo) * plotH;
    const label = v => which === 'total' ? String(v) : spreadText(v);

    const grid = [];
    for (let v = lo; v <= hi + 1e-9; v += step) {
        const gy = y(v).toFixed(1);
        grid.push(`<line class="gd-chart-grid" x1="${c.left}" x2="${c.w - c.right}" y1="${gy}" y2="${gy}"/>`
            + `<text class="gd-chart-tick" x="${c.left - 6}" y="${gy}" text-anchor="end" dominant-baseline="middle">${label(+v.toFixed(1))}</text>`);
    }
    // A tick at each midnight (the reader's zone) the line crosses, named for the day it starts.
    const dayTicks = [];
    let lastDay = lineMoveTime(t0).split(' ')[0];
    for (let t = t0 + 3600000; t < t1; t += 3600000) {
        const day = lineMoveTime(t).split(' ')[0];
        if (day !== lastDay) {
            dayTicks.push(`<text class="gd-chart-tick" x="${x(t).toFixed(1)}" y="${c.h - 8}" text-anchor="middle">${day}</text>`);
            lastDay = day;
        }
    }

    let d = `M${x(points[0].at).toFixed(1)},${y(points[0].v).toFixed(1)}`;
    for (let i = 1; i < points.length; i++) {
        d += ` H${x(points[i].at).toFixed(1)} V${y(points[i].v).toFixed(1)}`;
    }
    d += ` H${x(t1).toFixed(1)}`;
    const dots = points.map(p => `<circle class="gd-chart-dot" cx="${x(p.at).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="4"/>`).join('');
    const last = points[points.length - 1];
    const name = which === 'total' ? 'Total' : `Spread · ${game[side]}`;
    // From the open; or, for a week whose Sunday night the tracker missed, from
    // when it first saw the line - said here, the one place the history shows.
    const first = lineHistory.get(currentWeek)?.games?.[pickKey(game)]?.[0];
    const since = first?.kind === 'first' ? `since first seen ${lineMoveTime(first.at)}` : 'since the open';
    let pickedMark = '', pickedNote = '';
    if (picked) {
        const px = x(Math.min(Math.max(picked.at, t0), t1));
        let value = pickedValue;
        if (value === null) {
            value = points[0].v;
            for (const p of points) if (p.at <= picked.at) value = p.v;
        }
        const py = y(value);
        pickedMark = `<line class="gd-chart-picked-rule" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${c.top}" y2="${c.h - c.bottom}"/>`
            + `<circle class="gd-chart-picked" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="6"/>`;
        const took = picked.side === side ? value : -value;
        pickedNote = `<div class="gd-chart-note"><span class="gd-chart-picked-key"></span>Picked at ${game[picked.side]} ${spreadText(took)} · ${lineMoveTime(picked.at)}</div>`;
    }

    return `
                <div class="gd-chart" data-which="${which}"
                    data-points='${JSON.stringify(points.map(p => [p.at, p.v]))}'
                    data-t0="${t0}" data-t1="${t1}" data-lo="${lo}" data-hi="${hi}">
                    <div class="gd-chart-title"><span class="gd-chart-name">${name} <span>${since}</span></span><span class="gd-chart-tip" role="status"></span></div>
                    <svg viewBox="0 0 ${c.w} ${c.h}" role="img"
                        aria-label="${name}: ${label(points[0].v)} at the open, ${label(last.v)} now, ${points.length - 1} ${points.length === 2 ? 'move' : 'moves'}">
                        ${grid.join('')}
                        ${dayTicks.join('')}
                        <path class="gd-chart-line" d="${d}"/>
                        ${dots}
                        ${pickedMark}
                        <text class="gd-chart-end" x="${(x(t1) + 6).toFixed(1)}" y="${y(last.v).toFixed(1)}" dominant-baseline="middle">${label(last.v)}</text>
                        <line class="gd-chart-cross" x1="0" x2="0" y1="${c.top}" y2="${c.h - c.bottom}"/>
                        <circle class="gd-chart-cross-dot" cx="0" cy="0" r="4"/>
                    </svg>
                    ${pickedNote}
                </div>`;
}

/** The crosshair at the pointer: the line as it stood at that moment, and when. */
function showLineChartPoint(chart, clientX) {
    const svg = chart.querySelector('svg');
    const box = svg.getBoundingClientRect();
    const c = LINE_CHART;
    const scale = box.width / c.w;
    const px = (clientX - box.left) / scale;
    const plotW = c.w - c.left - c.right, plotH = c.h - c.top - c.bottom;
    if (px < c.left || px > c.w - c.right) { hideLineChartPoint(chart); return; }
    const t0 = Number(chart.dataset.t0), t1 = Number(chart.dataset.t1);
    const lo = Number(chart.dataset.lo), hi = Number(chart.dataset.hi);
    const t = t0 + (px - c.left) / plotW * (t1 - t0);
    const points = JSON.parse(chart.dataset.points);
    let at = points[0];
    for (const p of points) if (p[0] <= t) at = p;
    const value = at[1];
    const cy = c.top + (hi - value) / (hi - lo) * plotH;
    const cross = svg.querySelector('.gd-chart-cross');
    const dot = svg.querySelector('.gd-chart-cross-dot');
    cross.setAttribute('x1', px); cross.setAttribute('x2', px);
    dot.setAttribute('cx', px); dot.setAttribute('cy', cy);
    chart.classList.add('hovering');
    const tip = chart.querySelector('.gd-chart-tip');
    tip.textContent = `${lineMoveTime(t)} · ${chart.dataset.which === 'total' ? value : spreadText(value)}`;
}

/** "6-0 · 2-0 road" for the away team, "2-4 · 0-3 home" for the home team. */
function detailsRecord(records, side) {
    if (!records?.total) return '';
    const split = side === 'away' ? records.road : records.home;
    return split ? `${records.total} · ${split} ${side === 'away' ? 'road' : 'home'}` : records.total;
}

function hideLineChartPoint(chart) {
    const charts = chart ? [chart] : document.querySelectorAll('.gd-chart.hovering');
    charts.forEach(ch => ch.classList.remove('hovering'));
}

/**
 * °F or °C: the Android app's Settings > Weather (1.16+), asked each time so
 * a change shows straight away. °F everywhere else - a browser, or an older
 * app without the setting - as ESPN gives it.
 */
function temperatureUnit() {
    try {
        return window.NFLPicksApp?.temperatureUnit?.() === 'C' ? 'C' : 'F';
    } catch (e) {
        return 'F';
    }
}

/** A temperature in °F (ESPN's and Open-Meteo's as asked for), in this phone's unit. */
function formatTemperature(fahrenheit) {
    return temperatureUnit() === 'C'
        ? `${Math.round((fahrenheit - 32) * 5 / 9)}&deg;C`
        : `${Math.round(fahrenheit)}&deg;F`;
}

/**
 * The forecast as an icon and the temperature (the owner's choice over
 * ESPN's words: "Intermittent clouds", "Hazy sunshine"). The words stay as
 * the icon's tooltip and label. The same under a roof: ESPN forecasts the
 * stadium's town either way. A game abroad, which ESPN gives no weather
 * for, uses its Open-Meteo forecast.
 */
function detailsWeather(game) {
    const weather = game.weather || venueForecasts.get(pickKey(game)) || null;
    const temp = weather?.temp != null ? formatTemperature(Number(weather.temp)) : '';
    // Under a roof too: the weather in the town, not marked indoors (the
    // owner's call). ESPN forecasts domes like any other stadium.
    if (!weather?.text) return temp;
    const kind = weatherKind(weather.text);
    if (!kind) return temp ? `${weather.text}, ${temp}` : weather.text;   // a phrase no icon fits
    const icon = `<span class="gd-wx" role="img" aria-label="${weather.text}" title="${weather.text}">${WEATHER_ICONS[kind]}</span>`;
    return temp ? `${icon}${temp}` : icon;
}

/**
 * Which icon a forecast phrase gets. ESPN's are AccuWeather's ("Mostly
 * sunny", "Intermittent clouds", "T-storms", "Flurries"), Open-Meteo's are
 * WMO_WEATHER's; the worst weather named wins ("Partly sunny w/ showers"
 * is rain). Null for a phrase none of them fits.
 */
function weatherKind(text) {
    const t = String(text || '').toLowerCase();
    if (/thunder|t-storm|storm/.test(t)) return 'storm';
    if (/snow|flurr|sleet|ice|freezing/.test(t)) return 'snow';
    if (/rain|shower|drizzle/.test(t)) return 'rain';
    if (/fog|haze|hazy(?! sunshine)|mist/.test(t)) return 'fog';
    if (/wind/.test(t)) return 'wind';
    if (/partly|intermittent|mostly sunny|mostly clear|hazy sunshine|some clouds|few clouds/.test(t)) return 'partly';
    if (/cloud|overcast|dreary/.test(t)) return 'cloud';
    if (/sun|clear|fair/.test(t)) return 'sun';
    return null;
}

// Drawn inline, 24x24, in fixed colours that read on both themes' panels.
const WX_SUN = '<circle cx="12" cy="12" r="4.2" fill="#f59e0b"/><g stroke="#f59e0b" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/></g>';
const WX_CLOUD = (y = 0) => `<path transform="translate(0 ${y})" d="M7 18.5h10.2a3.8 3.8 0 0 0 .4-7.6 5.6 5.6 0 0 0-10.8 1.3A3.2 3.2 0 0 0 7 18.5z" fill="#94a3b8"/>`;
const WEATHER_ICONS = Object.fromEntries(Object.entries({
    sun: WX_SUN,
    partly: '<g transform="translate(-0.6 -0.6) scale(.7)">' + WX_SUN + '</g>' + WX_CLOUD(1.5),
    cloud: WX_CLOUD(0),
    rain: WX_CLOUD(-3) + '<g stroke="#3b82f6" stroke-width="2" stroke-linecap="round"><path d="M8.5 18.5l-1 2.5M12.5 18.5l-1 2.5M16.5 18.5l-1 2.5"/></g>',
    storm: WX_CLOUD(-3) + '<path d="M12.8 15.5l-3 4.5h2.6l-1.2 3.5 4-5.2h-2.6l1.4-2.8z" fill="#f59e0b"/>',
    snow: WX_CLOUD(-3) + '<g fill="#60a5fa"><circle cx="8.5" cy="19.5" r="1.2"/><circle cx="12.5" cy="21.5" r="1.2"/><circle cx="16.5" cy="19.5" r="1.2"/></g>',
    fog: '<g stroke="#94a3b8" stroke-width="2" stroke-linecap="round"><path d="M4 8h16M3 12h18M5 16h14M7 20h10"/></g>',
    wind: '<g stroke="#94a3b8" stroke-width="2" stroke-linecap="round" fill="none"><path d="M3 9h11a3 3 0 1 0-3-3M3 13h15a3 3 0 1 1-3 3M3 17h7"/></g>'
}).map(([kind, body]) => [kind, `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">${body}</svg>`]));

// Forecasts for games abroad, by pickKey, from Open-Meteo: ESPN gives no
// weather for a stadium outside the US (the Paris and London games). Free,
// no key, and it answers a browser directly. Looked up when a game's popup
// opens, once a visit; kept apart from the game objects, which a schedule
// refresh replaces.
const venueForecasts = new Map();
const venueForecastsAsked = new Set();
const FORECAST_RANGE_MS = 16 * 24 * 60 * 60 * 1000;   // as far ahead as Open-Meteo forecasts

// WMO weather codes, as Open-Meteo reports them, in ESPN's kind of words.
const WMO_WEATHER = {
    0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Fog',
    51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow', 80: 'Showers', 81: 'Showers',
    82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorms', 96: 'Thunderstorms', 99: 'Thunderstorms'
};

/** Does this game need Open-Meteo: abroad, no ESPN weather, kickoff within its range? */
function needsVenueForecast(game, now = Date.now()) {
    if (game.weather || !game.country || /^(usa|united states)$/i.test(game.country)) return false;
    const kickoff = Date.parse(game.kickoff);
    return Number.isFinite(kickoff) && kickoff > now && kickoff - now < FORECAST_RANGE_MS && Boolean(game.location);
}

/**
 * The forecast for a game abroad at its kickoff hour, in °F like ESPN's.
 * The town is matched by name and country: Open-Meteo's search for
 * "Saint-Denis" puts Réunion's first and the Stade de France's second.
 */
async function loadVenueForecast(game) {
    if (!needsVenueForecast(game)) return;
    const key = pickKey(game);
    if (venueForecastsAsked.has(key)) return;
    venueForecastsAsked.add(key);
    try {
        const town = game.location.split(',')[0].trim();
        const found = await (await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(town)}&count=10&language=en`)).json();
        const place = (found.results || []).find(r => r.name === town && r.country === game.country)
            || (found.results || []).find(r => r.country === game.country);
        if (!place) return;
        const kickoff = new Date(game.kickoff);
        const day = kickoff.toISOString().slice(0, 10);
        const forecast = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}`
            + `&hourly=temperature_2m,weather_code&temperature_unit=fahrenheit&timezone=UTC&start_date=${day}&end_date=${day}`)).json();
        const hour = `${day}T${String(kickoff.getUTCHours()).padStart(2, '0')}:00`;
        const at = forecast.hourly?.time?.indexOf(hour) ?? -1;
        if (at < 0) return;
        const temp = forecast.hourly.temperature_2m?.[at];
        venueForecasts.set(key, {
            text: WMO_WEATHER[forecast.hourly.weather_code?.[at]] || '',
            temp: Number.isFinite(temp) ? Math.round(temp) : null
        });
        refreshGameDetails();
    } catch (error) {
        console.warn('[Forecast] Could not get the forecast:', error.message);
    }
}

// Network logos for Game Details, kept in the repo (tv-logos/, the official
// marks from Wikipedia) rather than hotlinked. Keyed by the name ESPN uses; a
// network not here is written out instead.
const TV_LOGOS = {
    'CBS': 'cbs', 'Fox': 'fox', 'FOX': 'fox', 'NBC': 'nbc', 'ABC': 'abc', 'ESPN': 'espn',
    'Prime Video': 'prime-video', 'NFL Net': 'nfl-network', 'NFL Network': 'nfl-network',
    'Disney+': 'disney-plus', 'Netflix': 'netflix', 'Peacock': 'peacock',
    'YouTube': 'youtube', 'NFL+': 'nfl-plus'
};

/** The networks carrying a game, as logos where there is one. */
function detailsTvHtml(game) {
    const names = game.networks?.length ? game.networks : (game.broadcast ? [game.broadcast] : []);
    return names.map(name => TV_LOGOS[name]
        ? `<img class="gd-tv-logo" src="tv-logos/${TV_LOGOS[name]}.svg" alt="${name}" title="${name}">`
        : `<span class="gd-tv-name">${name}</span>`).join('');
}

/** "Sunday, Oct 25 · 1:00 PM ET" from the kickoff, or the card's own words without one. */
/** "Lambeau Field · Green Bay, WI": a game abroad names its country, as "Saint-Denis" alone could be anywhere. */
function detailsVenue(game) {
    const abroad = game.country && !/^(usa|united states)$/i.test(game.country) ? game.country : '';
    return [game.stadium, [game.location, abroad].filter(Boolean).join(', ')].filter(Boolean).join(' · ');
}

function detailsKickoff(game) {
    const at = game.kickoff ? new Date(game.kickoff) : null;
    if (!at || Number.isNaN(at.getTime())) return [game.day, game.time].filter(Boolean).join(' · ');
    const date = at.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: displayTimeZone().id });
    return `${date} · ${displayGameTime(game)}`;
}

/** "#0b162a" -> [11, 22, 42]; anything unreadable is mid grey. */
function hexRgb(hex) {
    const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
    if (!m) return [102, 102, 102];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * The two teams' colours for the splits bars. Some pairs are near-identical
 * (Patriots and Bears are both navy, 49ers and Falcons both red), and a bar
 * in one colour cannot be read as a split, so a home colour too close to the
 * away one gives way to a neutral slate. Lightening it instead turned the
 * Falcons' red pink.
 */
const SPLIT_BAR_NEUTRAL = '#6b7280';
function splitBarColours(game) {
    const away = getTeamColor(game.away), home = getTeamColor(game.home);
    const [a, b] = [hexRgb(away), hexRgb(home)];
    const close = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) < 90;
    return { away, home: close ? SPLIT_BAR_NEUTRAL : home };
}

/**
 * Everything the site knows about one game, for the Game Details popup, in
 * the site's own dress: a black hero like the page header - kickoff in the
 * green kicker, both teams with their logos, lines (the score once it has
 * started), records and moneylines, and the stadium - then sections under
 * heavy uppercase titles: the betting splits as bars in the teams' colours,
 * the line in the standings tables' style, and TV and weather as chips.
 * Anything a game has no data for is left out.
 *
 * The live splits only before kickoff: after it they are live betting, so a
 * started game shows the last ones taken before it, from the Splits tab,
 * titled "Final splits before kickoff". The popup
 * replaced, in October 2026, a plain grid that "looked sad" beside the rest
 * of the site; before that came an inline panel opened by tapping the card,
 * and before that the splits sat inside the Line Pick buttons.
 */
function gameDetailsHtml(game) {
    if (gameDetailsLive) return liveDetailsHtml(game);
    const live = getLiveGameStatus(game);
    const final = Boolean(live && (live.status === 'STATUS_FINAL' || live.completed));
    const started = Boolean(live && (final || LIVE_IN_PROGRESS_STATUSES.includes(live.status)));
    const finalSplits = splitsAreFinal(game);
    const splits = finalSplits ? savedSplitsForGame(game) : splitsForGame(game);
    const books = SPLITS_BOOKS.filter(([book]) => splits?.[book]?.away && splits[book].home);

    const team = side => {
        const record = detailsRecord(game.records?.[side], side);
        const line = signedSpreadDisplay(game, side);
        const won = final && live[`${side}Score`] > live[`${side === 'away' ? 'home' : 'away'}Score`];
        return `
            <div class="gd-team${won ? ' gd-won' : ''}">
                <img class="gd-logo" src="${getTeamLogoOnDark(game[side])}" alt="${game[side]} logo" onerror="handleDarkLogoError(this, '${game[side]}')">
                <div class="gd-team-name">${game[side]}</div>
                ${started ? `<div class="gd-score">${live[`${side}Score`]}</div>` : (line ? `<div class="gd-line">${line}</div>` : '')}
                ${record ? `<div class="gd-record">${record}</div>` : ''}
            </div>`;
    };
    const middle = started
        ? `<div class="gd-vs gd-status${final ? '' : ' live'}">${final ? 'Final' : liveClockLabel(live)}</div>`
        : '<div class="gd-vs">@</div>';
    const where = detailsVenue(game);

    const colours = splitBarColours(game);
    // White on a light team colour (Saints gold, Steelers yellow) is hard to
    // read: those take dark text.
    const light = colour => {
        const [r, g, b] = hexRgb(colour);
        return 0.299 * r + 0.587 * g + 0.114 * b > 160;
    };
    const bar = (label, field, book) => {
        const away = Number(splits[book].away[field]), home = Number(splits[book].home[field]);
        const seg = (side, pct, colour, other) =>
            `<span class="gd-seg${pct > other ? ' lead' : ''}${light(colour) ? ' on-light' : ''}"`
            + ` style="flex-grow: ${Math.max(pct, 1)}; background: ${colour}">${getTeamAbbreviation(game[side])} ${pct}%</span>`;
        return `
            <div class="gd-split">
                <div class="gd-split-label">${label}</div>
                <div class="gd-bar">${seg('away', away, colours.away, home)}${seg('home', home, colours.home, away)}</div>
            </div>`;
    };
    const splitsSection = books.map(([book, name]) => {
        const count = Number(splits[book].count);
        return `
            <section class="gd-section">
                <div class="gd-section-head">
                    <h4>${finalSplits ? 'Final splits before kickoff' : 'Betting Splits'}</h4>
                    <span>${name}${count > 0 ? ` · ${count.toLocaleString('en-US')} bets` : ''}</span>
                </div>
                ${bar('% of money on the spread', 'handle', book)}
                ${bar('% of bets on the spread', 'bets', book)}
            </section>`;
    }).join('');

    // Opened is the week's Sunday-night open, from the worker's line history
    // (the first point, when it is the open rather than a "first seen"); a
    // dash when the tracker missed that Sunday night. Now is the card's own
    // line, the one on its buttons. The spread is read from the side it
    // favours now (the latest tracked point's when the card has no line yet).
    // A number that has moved since the open is bold.
    const points = lineHistory.get(currentWeek)?.games?.[pickKey(game)] || [];
    const open = points[0]?.kind === 'open' ? points[0] : null;
    const latest = points[points.length - 1] || null;
    const hasNow = hasUsableSpread(game);
    const favoured = hasNow ? game.favorite
        : (latest ? (String(latest.away).startsWith('-') ? 'away' : 'home') : null);
    const totalNow = Number(game.overUnder) > 0 ? Number(game.overUnder) : null;
    const totalOpen = open?.total ?? null;
    // Once the line has moved, each row's label opens its chart (lineChartHtml).
    const key = pickKey(game);
    const charted = which => lineChartPoints(game, which, favoured).length >= 2;
    // The spread's numbers carry the team they are read from, as the Last
    // five draws a team: "(logo) PIT -4" under Opened and Now.
    const lineRow = (label, which, opened, now, side = null) => {
        const moved = opened != null && now != null && parseFloat(opened) !== parseFloat(now)
            && !(now === 'PK' && parseFloat(opened) === 0);
        const open = lineChartOpen?.key === key && lineChartOpen.which === which;
        const name = charted(which)
            ? `<button type="button" class="gd-line-toggle${open ? ' open' : ''}" data-which="${which}" aria-expanded="${open}">${label}</button>`
            : label;
        const cell = value => value == null ? '&ndash;' : side ? pickTeamBadge(game[side], value) : value;
        return `<tr><td>${name}</td><td>${cell(opened)}</td><td class="${moved ? 'moved' : ''}">${cell(now)}</td></tr>`;
    };
    const lineRows = (favoured ? lineRow('Spread', 'spread', open ? open[favoured] : null, hasNow ? signedSpreadDisplay(game, favoured) : null, favoured) : '')
        + (totalNow !== null || totalOpen !== null ? lineRow('Total', 'total', totalOpen, totalNow) : '');
    const chartWhich = lineChartOpen?.key === key && charted(lineChartOpen.which) ? lineChartOpen.which : null;
    const lineSection = lineRows ? `
            <section class="gd-section">
                <div class="gd-section-head"><h4>Line</h4><span>DraftKings</span></div>
                <table class="gd-table">
                    <thead><tr><th></th><th>Opened${open ? ` <span class="gd-th-when">${lineMoveTime(open.at)}</span>` : ''}</th><th>Now</th></tr></thead>
                    <tbody>${lineRows}</tbody>
                </table>
                ${chartWhich ? lineChartHtml(game, chartWhich, favoured) : ''}
            </section>` : '';

    // TV and weather: pills pinned to the foot of the popup on the Betting
    // tab, TV on the left and weather on the right.
    const tv = detailsTvHtml(game);
    const chips = [['TV', 'tv', tv ? `<span class="gd-tv">${tv}</span>` : ''], ['Weather', 'weather', detailsWeather(game)]]
        .filter(([, , value]) => value)
        .map(([label, cls, value]) => `<span class="gd-chip ${cls}"><span class="gd-chip-label">${label}</span>${value}</span>`).join('');
    const footer = gameDetailsTab === 'betting' && chips ? `<div class="gd-chips">${chips}</div>` : '';
    const betting = splitsSection + lineSection;

    const tabs = GAME_DETAILS_TABS.map(([id, label]) =>
        `<button type="button" class="gd-tab${id === gameDetailsTab ? ' active' : ''}" data-tab="${id}" role="tab" aria-selected="${id === gameDetailsTab}">${label}</button>`).join('');
    const panel = gameDetailsTab === 'matchup' ? matchupPanelHtml(game)
        : gameDetailsTab === 'players' ? playersPanelHtml(game)
        : gameDetailsTab === 'picks' ? picksPanelHtml(game)
        : betting || (chips ? '' : gdEmpty('No betting numbers for this game yet.'));

    return `
        <div class="gd-hero">
            <button type="button" class="gd-close" aria-label="Close">&times;</button>
            <div class="gd-kicker">${detailsKickoff(game)}</div>
            <div class="gd-matchup">${team('away')}${middle}${team('home')}</div>
            ${where ? `<div class="gd-venue">${where}</div>` : ''}
        </div>
        <div class="gd-tabs" role="tablist">${tabs}</div>
        <div class="gd-body" role="tabpanel">${panel}</div>${footer}`;
}

// ---------------------------------------------------------------------------
// Game Details tabs. Under the header, so the popup stays one screen tall
// with a lot in it (the owner's ask: "not a massive, long, or packed
// pop-up"): Betting (splits, the line and its charts), Matchup (each team
// against the spread this season, their last five, head to head), Players
// (injuries, leaders) and Picks (what everyone took on this game, and the
// viewer's own record picking each team). The open tab is remembered.
// ---------------------------------------------------------------------------

const GAME_DETAILS_TABS = [['betting', 'Betting'], ['matchup', 'Matchup'], ['players', 'Players'], ['picks', 'Picks']];
let gameDetailsTab = 'betting';
// The game the popup last showed, kept after it closes (gameDetailsKey is
// not), so only a different game resets the tab.
let gameDetailsLastKey = null;

function setGameDetailsTab(tab) {
    if (!GAME_DETAILS_TABS.some(([id]) => id === tab)) return;
    gameDetailsTab = tab;
    const game = gameDetailsKey && gameForDetails(gameDetailsKey);
    // Head to head and the all-seasons records read the archives, loaded on
    // demand as for the 5-0 card; Players and Matchup read ESPN's summary.
    if ((tab === 'matchup' || tab === 'picks') && !archivesSettled) ensureArchivesLoaded().then(() => refreshGameDetails());
    if (game && (tab === 'players' || tab === 'matchup')) loadGameSummary(game);
    refreshGameDetails();
}

// ESPN's summary for a game, trimmed by the worker's /espn-summary: injuries,
// last five, leaders. By ESPN event id; refetched after SUMMARY_MAX_AGE_MS.
const SUMMARY_MAX_AGE_MS = 15 * 60 * 1000;
const gameSummaries = new Map();   // espnId -> { at, data, failed }
const gameSummariesInFlight = new Set();

async function loadGameSummary(game) {
    const id = game?.espnId;
    if (!id || gameSummariesInFlight.has(id)) return;
    const have = gameSummaries.get(id);
    if (have && Date.now() - have.at < SUMMARY_MAX_AGE_MS) return;
    gameSummariesInFlight.add(id);
    try {
        const response = await fetch(`${WORKER_PROXY_URL}/espn-summary?event=${encodeURIComponent(id)}`);
        if (!response.ok) throw new Error(`worker answered ${response.status}`);
        gameSummaries.set(id, { at: Date.now(), data: await response.json() });
    } catch (error) {
        console.warn('[Summary] Could not load the game summary:', error.message);
        gameSummaries.set(id, { at: Date.now() - SUMMARY_MAX_AGE_MS + 60000, failed: true });   // retry in a minute
    } finally {
        gameSummariesInFlight.delete(id);
        refreshGameDetails();
    }
}

/** The summary's entry for one side, matched by nickname, or null. */
function summaryForSide(list, game, side) {
    const want = normalizeTeamName(game[side]);
    return (list || []).find(t => normalizeTeamName(t.team) === want) || null;
}

/** A panel section: a heavy title, an optional note beside it, the body. */
function gdSection(title, body, note = '') {
    return `
            <section class="gd-section">
                <div class="gd-section-head"><h4>${title}</h4>${note ? `<span>${note}</span>` : ''}</div>
                ${body}
            </section>`;
}

const gdEmpty = text => `<p class="gd-empty">${text}</p>`;

/** "4-2" or "4-2-1": wins, losses and pushes. */
function recordText({ w, l, p }) {
    return p ? `${w}-${l}-${p}` : `${w}-${l}`;
}

/**
 * A team's record against the spread in one season's regular season, at
 * the line each game was played at (the board's - no picker's own number).
 */
function teamAtsRecord(teamName, season = CURRENT_SEASON) {
    const team = normalizeTeamName(teamName);
    const { first, last } = regularSeasonWeekRangeFor(season);
    const rec = { w: 0, l: 0, p: 0 };
    for (let week = first; week <= last; week++) {
        const results = getResultsForWeekAndSeason(week, season);
        for (const g of getGamesForWeekAndSeason(week, season) || []) {
            const side = normalizeTeamName(g.away) === team ? 'away' : normalizeTeamName(g.home) === team ? 'home' : null;
            if (!side) continue;
            const result = Number(season) === CURRENT_SEASON ? getGameResult(g, results) : (results[g.id] || results[String(g.id)]);
            const ats = result && atsWinnerForPick(g, null, result);
            if (!ats) continue;
            if (ats === 'push') rec.p++;
            else if (ats === side) rec.w++;
            else rec.l++;
        }
    }
    return rec;
}

/** "Wk 9", or the playoff round's name. */
function weekLabel(week) {
    return week <= 18 ? `Wk ${week}` : (PLAYOFF_WEEKS?.[week]?.name || `Wk ${week}`);
}

/**
 * Every meeting of the two teams on hand, newest first: this season and the
 * archives that are loaded, each with its score and who covered at its line.
 * Archived results come from the archive alone - never the live cache, whose
 * games can share these teams' names.
 */
function headToHeadMeetings(game) {
    const a = normalizeTeamName(game.away), h = normalizeTeamName(game.home);
    const meetings = [];
    for (const season of [...AVAILABLE_SEASONS].sort((x, y) => y - x)) {
        const current = Number(season) === CURRENT_SEASON;
        if (!current && !getSeasonData(season)) continue;
        for (let week = 22; week >= 1; week--) {
            const results = getResultsForWeekAndSeason(week, season);
            for (const g of getGamesForWeekAndSeason(week, season) || []) {
                const ga = normalizeTeamName(g.away), gh = normalizeTeamName(g.home);
                if (!((ga === a && gh === h) || (ga === h && gh === a))) continue;
                const result = current ? getGameResult(g, results) : (results[g.id] || results[String(g.id)]);
                if (!result) continue;
                meetings.push({ season, week, game: g, result, ats: atsWinnerForPick(g, null, result) });
            }
        }
    }
    return meetings;
}

/** ESPN's abbreviation ("NYJ", "WSH") back to the site's team name, or null. */
function teamNameForAbbreviation(abbr) {
    return Object.keys(TEAM_ABBREVIATIONS).find(name => TEAM_ABBREVIATIONS[name] === abbr) || null;
}

/**
 * "Week 6" for a last-five game: ESPN's week when the worker passes it,
 * otherwise the week this season's schedule has the two teams meeting
 * within a day of that kickoff. A game from an earlier season, which the
 * schedule does not hold, gets its year instead of a week.
 */
function lastFiveWeek(g, teamName) {
    const label = week => (week >= FIRST_PLAYOFF_WEEK ? weekLabel(week) : `Week ${week}`);
    if (g.week) return label(g.week);
    const at = Date.parse(g.date);
    const team = normalizeTeamName(teamName), opp = normalizeTeamName(teamNameForAbbreviation(g.opp) || '');
    for (let week = 1; week <= 22 && !isNaN(at); week++) {
        const found = (getGamesForWeekAndSeason(week, CURRENT_SEASON) || []).some(x => {
            const teams = [normalizeTeamName(x.away), normalizeTeamName(x.home)];
            return teams.includes(team) && teams.includes(opp) && Math.abs(Date.parse(x.kickoff) - at) < 86400000;
        });
        if (found) return label(week);
    }
    return isNaN(at) ? '' : String(new Date(at).getUTCFullYear());
}

function matchupPanelHtml(game) {
    // Against the spread this season.
    const ats = side => recordText(teamAtsRecord(game[side]));
    const atsBody = `
                <div class="gd-pair">
                    <div><span class="gd-pair-team">${game.away}</span><span class="gd-pair-value">${ats('away')}</span></div>
                    <div><span class="gd-pair-team">${game.home}</span><span class="gd-pair-value">${ats('home')}</span></div>
                </div>`;

    // Last five, from ESPN.
    const summary = gameSummaries.get(game.espnId);
    let lastFive;
    if (!game.espnId) lastFive = gdEmpty('Not available for this game.');
    else if (!summary) lastFive = gdEmpty('Loading from ESPN&hellip;');
    else if (summary.failed) lastFive = gdEmpty('Couldn’t load from ESPN. It will try again.');
    else {
        // A table a team, one under the other: the team's logo and name, then
        // date, opponent (with its logo) and result, newest first.
        const block = side => {
            const games = [...(summaryForSide(summary.data.lastFive, game, side)?.games || [])]
                .sort((x, y) => String(y.date).localeCompare(String(x.date)));
            const head = `<div class="gd-l5-head"><img class="gd-l5-logo" src="${getTeamLogo(game[side])}" alt="" onerror="this.remove()">${game[side]}</div>`;
            if (games.length === 0) return `<div class="gd-l5">${head}${gdEmpty('No games yet.')}</div>`;
            const rows = games.map(g => {
                const opp = teamNameForAbbreviation(g.opp);
                const logo = opp ? `<img class="gd-l5-opp-logo" src="${getTeamLogo(opp)}" alt="" onerror="this.remove()">` : '';
                const cls = g.result === 'W' ? 'win' : g.result === 'L' ? 'loss' : '';
                return `<tr><td>${lastFiveWeek(g, game[side])}</td><td><span class="gd-l5-opp"><span class="gd-l5-at">${g.atVs === '@' ? '@' : 'vs'}</span>${logo}${g.opp}</span></td><td><span class="gd-l5-wl ${cls}">${g.result || '&ndash;'}</span> ${g.score}</td></tr>`;
            }).join('');
            return `<div class="gd-l5">${head}<table class="gd-table gd-l5-table"><thead><tr><th>Week</th><th>Opp</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></div>`;
        };
        lastFive = block('away') + block('home');
    }

    // Head to head, from the archives.
    const meetings = headToHeadMeetings(game);
    const missing = AVAILABLE_SEASONS.filter(s => s !== CURRENT_SEASON && !getSeasonData(s)).length;
    let h2h;
    if (meetings.length === 0) {
        h2h = gdEmpty(missing ? 'Loading earlier seasons&hellip;' : 'No meetings since 2016.');
    } else {
        const abbr = name => getTeamAbbreviation(name);
        const covers = { [normalizeTeamName(game.away)]: 0, [normalizeTeamName(game.home)]: 0 };
        meetings.forEach(m => {
            if (m.ats && m.ats !== 'push') covers[normalizeTeamName(m.game[m.ats])]++;
        });
        // As the Last five tables: when, the winner with its logo and the
        // score, and the side that covered with its logo and its line.
        const teamCell = (name, text) => `<span class="gd-l5-opp"><img class="gd-l5-opp-logo" src="${getTeamLogo(name)}" alt="" onerror="this.remove()">${abbr(name)}${text ? ` <span class="gd-h2h-num">${text}</span>` : ''}</span>`;
        const rows = meetings.slice(0, 6).map(m => {
            const g = m.game, r = m.result;
            const when = `${m.week >= FIRST_PLAYOFF_WEEK ? weekLabel(m.week) : `Week ${m.week}`}, ${m.season}`;
            const winner = r.awayScore > r.homeScore ? 'away' : r.homeScore > r.awayScore ? 'home' : null;
            const hi = Math.max(r.awayScore, r.homeScore), lo = Math.min(r.awayScore, r.homeScore);
            const won = winner ? teamCell(g[winner], `${hi}-${lo}`) : `<span class="gd-sub">Tie</span> ${hi}-${lo}`;
            const spread = m.ats && m.ats !== 'push' ? signedSpreadDisplay(g, m.ats) : '';
            const covered = !m.ats ? '<span class="gd-sub">no line</span>'
                : m.ats === 'push' ? `<span class="gd-sub">Push</span> ${abbr(g[g.favorite])} ${signedSpreadDisplay(g, g.favorite)}`
                : teamCell(g[m.ats], spread);
            return `<tr><td>${when}</td><td>${won}</td><td>${covered}</td></tr>`;
        }).join('');
        const note = `${game.away} ${covers[normalizeTeamName(game.away)]}-${covers[normalizeTeamName(game.home)]} ATS in ${meetings.length} ${meetings.length === 1 ? 'meeting' : 'meetings'}`;
        h2h = `<table class="gd-table gd-l5-table gd-h2h-table"><thead><tr><th>Week</th><th>Winner</th><th>Covered</th></tr></thead><tbody>${rows}</tbody></table>`
            + `<p class="gd-note">${note}${meetings.length > 6 ? ' · latest 6 shown' : ''}${missing ? ' · loading earlier seasons&hellip;' : ''}</p>`;
    }

    return gdSection('Against the spread', atsBody, `${CURRENT_SEASON} regular season`)
        + gdSection('Last five', lastFive, 'ESPN')
        + gdSection('Head to head', h2h, 'since 2016');
}

// Injury statuses worst first; anything else after them.
const INJURY_ORDER = ['Out', 'Doubtful', 'Questionable', 'Injured Reserve', 'Physically Unable to Perform', 'Suspension'];
// Sides whose whole injury list is open: outside the render, which redraws
// while the popup is up; cleared when another game opens.
const injuriesOpen = new Set();

/**
 * A player's ESPN headshot as a small round photo, fetched through ESPN's
 * resizer (about 9 KB, against 245 KB for the full image). A grey circle
 * holds the place when there is none, or it fails to load.
 */
function headshotHtml(href) {
    const path = typeof href === 'string' && href.startsWith('https://a.espncdn.com/')
        ? href.slice('https://a.espncdn.com'.length) : '';
    const img = path
        ? `<img src="https://a.espncdn.com/combiner/i?img=${encodeURIComponent(path)}&amp;w=96&amp;h=70" alt="" loading="lazy" onerror="this.remove()">`
        : '';
    return `<span class="gd-headshot">${img}</span>`;
}

/** An injury status as a short coloured chip: OUT, DOUBT, Q, IR, PUP, SUSP. */
function injuryChip(status) {
    const cls = status === 'Out' || status === 'Injured Reserve' ? 'out' : status === 'Doubtful' ? 'doubtful' : 'questionable';
    const short = { Out: 'OUT', Doubtful: 'DOUBT', Questionable: 'Q', 'Injured Reserve': 'IR', 'Physically Unable to Perform': 'PUP', Suspension: 'SUSP' }[status] || status;
    return `<span class="gd-status ${cls}" title="${status}">${short}</span>`;
}

/**
 * One team's injuries off ESPN's summary, worst first: ESPN's own list (the
 * same players ESPN shows, by the owner's choice), and the whole roster list
 * when `open`, behind a "Show all" button carrying `toggleAttr`.
 */
function injuryColumnHtml(game, summary, side, open, toggleAttr) {
    const rank = status => { const i = INJURY_ORDER.indexOf(status); return i < 0 ? INJURY_ORDER.length : i; };
    const entry = summaryForSide(summary.data.injuries, game, side);
    const worstFirst = list => [...(list || [])].sort((x, y) => rank(x.status) - rank(y.status));
    const espn = worstFirst(entry?.players);
    const all = worstFirst(entry?.all);
    const showAll = open && all.length > espn.length;
    const players = showAll ? all : espn;
    if (players.length === 0) return `<div class="gd-col"><div class="gd-col-head">${game[side]}</div>${gdEmpty('None listed.')}</div>`;
    const rows = players.map(p => `
                    <div class="gd-injury">${headshotHtml(p.headshot)}<span class="gd-injury-name">${p.name}</span><span class="gd-injury-meta">${injuryChip(p.status)}<span class="gd-sub">${[p.pos, p.detail].filter(Boolean).join(' · ')}</span></span></div>`).join('');
    const toggle = all.length > espn.length
        ? `<button type="button" class="gd-more" ${toggleAttr}>${showAll ? 'Show fewer' : `Show all ${all.length}`}</button>`
        : '';
    return `<div class="gd-col"><div class="gd-col-head">${game[side]}</div>${rows}${toggle}</div>`;
}

function playersPanelHtml(game) {
    const summary = gameSummaries.get(game.espnId);
    if (!game.espnId) return gdEmpty('Not available for this game.');
    if (!summary) return gdEmpty('Loading from ESPN&hellip;');
    if (summary.failed) return gdEmpty('Couldn’t load from ESPN. It will try again.');

    const injuries = side => injuryColumnHtml(game, summary, side, injuriesOpen.has(side), `data-injuries="${side}"`);

    const leaders = side => {
        const items = summaryForSide(summary.data.leaders, game, side)?.items || [];
        if (items.length === 0) return `<div class="gd-col"><div class="gd-col-head">${game[side]}</div>${gdEmpty('None yet.')}</div>`;
        return `<div class="gd-col"><div class="gd-col-head">${game[side]}</div>${items.map(i => `
                        <div class="gd-leader">${headshotHtml(i.headshot)}<span class="gd-leader-label">${i.label.replace(' Yards', '')}</span><span class="gd-leader-name">${i.name}</span><span class="gd-sub">${i.value}</span></div>`).join('')}</div>`;
    };

    return gdSection('Injuries', `<div class="gd-cols">${injuries('away')}${injuries('home')}</div>`, 'ESPN')
        + gdSection('Leaders', `<div class="gd-cols">${leaders('away')}${leaders('home')}</div>`, 'this season');
}

// An archived season's graded line picks a picker, by the season's data: it
// never changes, and the Picks tab reads every season on each redraw.
const archivedTeamPicks = new WeakMap();   // season data -> { picker: [{ took, other, outcome }] }

/** One picker's graded line picks in a season: the team taken, the one they played, the outcome. */
function pickerTeamPicks(picker, season) {
    const archive = Number(season) === CURRENT_SEASON ? null : getSeasonData(season);
    const kept = archive && archivedTeamPicks.get(archive);
    if (kept?.[picker]) return kept[picker];
    const { first, last } = regularSeasonWeekRangeFor(season);
    const picks = gradedPicks(first, last, { pickers: [picker], season })
        .filter(row => row.lineOutcome)
        .map(row => ({
            took: normalizeTeamName(row.game[row.pick.line]),
            other: normalizeTeamName(row.game[row.pick.line === 'home' ? 'away' : 'home']),
            outcome: row.lineOutcome
        }));
    if (archive) archivedTeamPicks.set(archive, { ...kept, [picker]: picks });
    return picks;
}

/**
 * One picker's line picks over the given seasons: wins, losses and pushes
 * when they took `teamName` (or, with `against`, took whoever `teamName`
 * played), at the line each was graded at.
 */
function pickerTeamRecord(picker, teamName, seasons, { against = false } = {}) {
    const team = normalizeTeamName(teamName);
    const rec = { w: 0, l: 0, p: 0 };
    for (const season of seasons) {
        if (Number(season) !== CURRENT_SEASON && !getSeasonData(season)) continue;
        if (!getPickersForSeason(season).includes(picker)) continue;
        for (const { took, other, outcome } of pickerTeamPicks(picker, season)) {
            // Taking the team, or (against) taking whoever they played.
            if ((against ? other : took) !== team) continue;
            if (outcome === 'wins') rec.w++;
            else if (outcome === 'losses') rec.l++;
            else rec.p++;
        }
    }
    return rec;
}

/** A team as the Last five draws one: its logo and abbreviation, then any text ("+3.5"). */
function pickTeamBadge(name, text = '') {
    return `<span class="gd-l5-opp"><img class="gd-l5-opp-logo" src="${getTeamLogo(name)}" alt="" onerror="this.remove()">${getTeamAbbreviation(name)}${text ? ` <span class="gd-h2h-num">${text}</span>` : ''}</span>`;
}

/**
 * What everyone took on this game - every picker and Cowherd, before kickoff
 * too, which is the point: it is there for anyone who wants to fade the
 * group (the owner's choice, October 2026). Then the viewer's own record
 * picking each of the two teams, this season and all seasons.
 */
function picksPanelHtml(game, { live = false } = {}) {
    const week = currentWeek;
    // Live: the game as it stands (or its result once final), to mark each pick.
    const standing = live
        ? (getGameResult(game, getResultsForWeekAndSeason(week, currentSeason) || {}) || liveProvisionalResult(game))
        : null;
    const words = standing?.provisional
        ? { wins: 'covering', losses: 'losing', pushes: 'push' }
        : { wins: 'won', losses: 'lost', pushes: 'push' };
    const mark = (outcome, winner = false) => !outcome ? ''
        : `<span class="gd-pick-now ${outcome}">${winner && standing?.provisional ? { wins: 'winning', losses: 'losing', pushes: 'level' }[outcome] : words[outcome]}</span>`;
    const lineMark = pick => {
        if (!standing || !pick.line) return '';
        const ats = atsWinnerForPick(game, pick, standing);
        return mark(ats === null ? null : ats === 'push' ? 'pushes' : ats === pick.line ? 'wins' : 'losses');
    };
    const winnerMark = pick => standing && pick.winner ? mark(straightUpOutcome(pick.winner, standing), true) : '';
    const pickOf = picker => getPicksForGame(getPickerPicksForWeek(week, picker), game);
    const team = side => side ? game[side] : null;

    // The group's line picks, as a split bar in the teams' colours.
    const tally = { away: 0, home: 0 };
    let none = 0;
    PICKERS.forEach(p => { const s = pickOf(p).line; if (s) tally[s]++; else none++; });
    const taken = tally.away + tally.home;
    const colours = splitBarColours(game);
    const seg = (side, n, colour) =>
        `<span class="gd-seg${n > tally[side === 'away' ? 'home' : 'away'] ? ' lead' : ''}" style="flex-grow: ${Math.max(n, 0.15)}; background: ${colour}">${getTeamAbbreviation(game[side])} ${n}</span>`;
    const bar = taken
        ? `<div class="gd-bar">${seg('away', tally.away, colours.away)}${seg('home', tally.home, colours.home)}</div>`
        : gdEmpty('Nobody has picked this game yet.');

    // Only those who have picked this game: a row of "no pick yet" says
    // nothing the tally above does not (the owner's call).
    const rows = [...PICKERS, COWHERD].filter(p => {
        const pick = pickOf(p);
        return pick.line || (p !== COWHERD && pick.winner);
    }).map(p => {
        const pick = pickOf(p);
        const you = p === currentPicker;
        // As the Last five: the team's logo and abbreviation, with the line
        // the pick is graded at (a locked or Cowherd pick its own number).
        const lineText = pick.line ? signedSpreadDisplay({ ...game, ...lineForPick(game, pick) }, pick.line) : '';
        const ats = pick.line
            // One flex row, so the Blazin' star sits level with the badge
            // rather than on the text baseline. No "locked" tag (the owner's call).
            ? `<span class="gd-pick-line">${pickTeamBadge(game[pick.line], lineText)}${pick.blazin || p === COWHERD ? '<span class="gd-star" title="Blazin’ 5">&#9733;</span>' : ''}${lineMark(pick)}</span>`
            : `<span class="gd-sub">${p === COWHERD ? 'not in his 5' : 'no pick yet'}</span>`;
        const su = p === COWHERD || !team(pick.winner) ? '<span class="gd-sub">&ndash;</span>'
            : `<span class="gd-pick-line">${pickTeamBadge(team(pick.winner))}${winnerMark(pick)}</span>`;
        // The viewer's row is shaded; no "(you)" label (the owner's call).
        return `<tr class="${you ? 'you' : ''}"><td>${p}</td><td>${ats}</td><td>${su}</td></tr>`;
    }).join('');
    // No table at all when nobody has picked; the bar's line says so.
    const group = !rows ? bar : `
                ${taken ? bar : ''}
                <table class="gd-table gd-compact gd-picks${live ? ' gd-picks-live' : ''}">
                    <thead><tr><th></th><th>Line pick</th><th>Straight up</th></tr></thead>
                    <tbody>${rows}</tbody>
                </table>`;
    const groupNote = `${taken} of ${PICKERS.length} picked`;

    // Live, the group is the whole tab: records belong before kickoff.
    if (live) return gdSection('The group’s picks', group, groupNote);

    // The viewer's own record picking each team.
    let mine;
    if (!currentPicker || currentPicker === COWHERD) {
        mine = gdEmpty('Choose a picker to see your record picking these teams.');
    } else {
        const missing = AVAILABLE_SEASONS.filter(s => s !== CURRENT_SEASON && !getSeasonData(s)).length;
        // Taking the team and taking their opponent, so every one of their
        // games is counted somewhere: "Picking Packers 1-1" alone read as a
        // record over two games for someone who had picked all six.
        const cells = (side, against) => {
            const opts = { against };
            return `<td>${recordText(pickerTeamRecord(currentPicker, game[side], [CURRENT_SEASON], opts))}</td><td>${missing ? '&hellip;' : recordText(pickerTeamRecord(currentPicker, game[side], AVAILABLE_SEASONS, opts))}</td>`;
        };
        const rows = side => `<tr class="gd-rec-team"><td>Took the ${game[side]}</td>${cells(side, false)}</tr>`
            + `<tr><td>Against the ${game[side]}</td>${cells(side, true)}</tr>`;
        mine = `
                <table class="gd-table gd-compact gd-rec">
                    <thead><tr><th></th><th>${CURRENT_SEASON}</th><th>All seasons</th></tr></thead>
                    <tbody>${rows('away')}${rows('home')}</tbody>
                </table>
                <p class="gd-note">Every line pick in each team’s games, Blazin’ 5 or not, at the line each was graded at.</p>`;
    }

    return gdSection('The group’s picks', group, groupNote)
        + gdSection(currentPicker && currentPicker !== COWHERD ? `${currentPicker}’s record` : 'Your record', mine, 'all ATS picks');
}

// ---------------------------------------------------------------------------
// Live Game Details (December 2026, the owner's ask: "a go-to place for
// following games as a companion"). The Game Details popup, opened from a
// Live tab box on a game that has kicked off: the same hero, carrying the
// score, the clock, the ball and each side's timeouts, over four tabs of what
// is happening now rather than before kickoff:
//
// - Now: down and distance, the last play, who is covering the board line and
//   by how much, the total against its pace, DraftKings' line, win probability
//   (a bar and the game's chart) and the score by quarter.
// - Plays: the scoring plays, then every drive, newest first, each opening
//   onto its plays (the drive in progress open).
// - Stats: the team stats side by side, then the passing, rushing and
//   receiving leaders of each side.
// - Picks: the Picks tab's table, each pick marked as it stands.
//
// The clock, situation and timeouts come off the scoreboard the Live tab
// already polls (liveCacheEntry); everything else off the worker's
// /espn-live, ESPN's game summary trimmed from ~570 KB to ~50 KB and cached
// 20 seconds, fetched for the open game only, on the score poll's beat.
//
// On for everyone since 6 December 2026. Setting this to false puts the Live
// boxes back to their old layout and takes the button away.
// ---------------------------------------------------------------------------

const LIVE_DETAILS_ENABLED = true;
const LIVE_DETAILS_TABS = [['now', 'Now'], ['plays', 'Plays'], ['stats', 'Stats'], ['picks', 'Picks']];
// Whether the open popup is the live one, and its tab (remembered between games).
let gameDetailsLive = false;
let liveDetailsTab = 'now';
// Drives opened or closed by hand on the Plays tab, by driveKey: the popup
// is redrawn on every poll, and a drive being read must not snap shut.
const liveDriveToggles = new Map();

// The worker's /espn-live, per ESPN event id: { at, data } or { at, failed }.
const LIVE_SUMMARY_MAX_AGE_MS = 25 * 1000;
const LIVE_SUMMARY_RETRY_MS = 60 * 1000;
const liveSummaries = new Map();
const liveSummariesInFlight = new Set();

/**
 * ESPN's odds feed for a game, asked from the page itself: it refuses the
 * worker (403 from Cloudflare, found the day this went live) but answers a
 * browser, CORS included. A plain GET, so no preflight (which it refuses).
 * Null when it fails; the worker's line stands then.
 */
async function fetchEspnCoreOdds(id) {
    try {
        // ESPN marks the feed max-age=900, and both its own servers and the
        // browser keep a copy that long: the live line showed SF -8.5 against
        // DraftKings' -6.5 the day it went live. A new address every 10
        // seconds (`t`) gets past ESPN's copy, no-store past the browser's.
        // Both keep it a simple request.
        const t = Math.floor(Date.now() / 10000);
        const r = await fetch(`https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events/${encodeURIComponent(id)}/competitions/${encodeURIComponent(id)}/odds?t=${t}`, { cache: 'no-store' });
        return r.ok ? await r.json() : null;
    } catch {
        return null;
    }
}

/**
 * The line out of ESPN's odds feed, as the worker's liveOdds shapes it (keep
 * the two in step): DraftKings' live item once there is one, with the
 * pre-game DraftKings item's closing numbers as `kickoff`. Before the live
 * item appears, `fallback` (the worker's line, off the summary) stands.
 */
function liveOddsFromCore(core, fallback = null) {
    const items = core?.items || [];
    const live = items.find(i => /live/i.test(i?.provider?.name || ''));
    if (!live) return fallback;
    const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    const ml = (item, side) => num(item[`${side}TeamOdds`]?.moneyLine);
    const pre = items.find(i => i !== live && /draftkings/i.test(i?.provider?.name || '')) || null;
    return {
        provider: live.provider.name || '',
        live: true,
        details: live.details || '',
        spread: num(live.spread),
        total: num(live.overUnder),
        awayMoneyline: ml(live, 'away'),
        homeMoneyline: ml(live, 'home'),
        kickoff: pre ? { spread: num(pre.spread), total: num(pre.overUnder), awayMoneyline: ml(pre, 'away'), homeMoneyline: ml(pre, 'home') } : null,
    };
}

// ---------------------------------------------------------------------------
// With a stream delay, a summary can be shown only once a copy is that old, so
// Plays and Stats used to wait out the delay at every game opened. While a
// delay is set, every game under way is fetched on the score poll, popup open
// or not (about 3 KB each), and the copies are kept on the device for a
// reload: in Cache Storage, whose space is not localStorage's, which picks need.
// ---------------------------------------------------------------------------
const STREAM_SUMMARY_CACHE = 'nfl-stream-summaries';
const streamSummaryUrl = id => `/stream-summary/${encodeURIComponent(id)}`;

/** The copies of a game's summary an earlier visit kept, read once a visit. */
async function restoreLiveSummary(id, now = Date.now()) {
    if (typeof caches === 'undefined' || streamHistoryIsDemo()) return;
    try {
        const kept = await (await caches.open(STREAM_SUMMARY_CACHE)).match(streamSummaryUrl(id));
        const history = ((await kept?.json()) || []).filter(h => h?.data && h.at <= now
            && h.at > now - STREAM_DELAY_MAX_S * 1000 - 60000);
        if (!history.length || liveSummaries.has(id)) return;
        const last = history[history.length - 1];
        liveSummaries.set(id, { at: last.at, data: last.data, history });
        history.forEach(h => redrawWhenDelayed(id, h.at));
    } catch { /* none kept, or unreadable: start afresh */ }
}

function keepLiveSummary(id, history) {
    if (typeof caches === 'undefined' || streamHistoryIsDemo()) return;
    caches.open(STREAM_SUMMARY_CACHE)
        .then(cache => cache.put(streamSummaryUrl(id), new Response(JSON.stringify(history))))
        .catch(() => { /* a reload waits out the delay, then */ });
}

/** Redraw the open popup the moment a copy fetched at `at` comes due. */
function redrawWhenDelayed(id, at) {
    const due = at + streamDelayMs() - Date.now();
    if (due < 0) return;
    setTimeout(() => {
        if (gameDetailsLive && String(gameForDetails(gameDetailsKey)?.espnId) === String(id)) refreshGameDetails();
    }, due + 50);
}

/** On the score poll, with a delay set: every game under way, and once more as each ends. */
function preloadDelayedSummaries() {
    if (!streamDelayMs() || !LIVE_DETAILS_ENABLED || streamHistoryIsDemo()) return;
    for (const entry of Object.values(liveScoresLatest)) {
        const have = liveSummaries.get(entry.espnId);
        if (LIVE_IN_PROGRESS_STATUSES.includes(entry.status) || (entry.completed && have?.data)) {
            loadLiveSummary({ espnId: entry.espnId });
        }
    }
}

async function loadLiveSummary(game) {
    const id = game?.espnId;
    if (!id || liveSummariesInFlight.has(id)) return;
    if (!liveSummaries.has(id) && streamDelayMs()) {
        liveSummariesInFlight.add(id);
        await restoreLiveSummary(id);
        liveSummariesInFlight.delete(id);
        if (liveSummaries.has(id) && gameDetailsLive) refreshGameDetails();
    }
    const have = liveSummaries.get(id);
    // A finished game's summary does not change again.
    if (have?.data?.completed) return;
    if (have && Date.now() - have.at < (have.failed ? LIVE_SUMMARY_RETRY_MS : LIVE_SUMMARY_MAX_AGE_MS)) return;
    liveSummariesInFlight.add(id);
    try {
        // On the local server, scripts/serve.js answers /espn-live itself
        // (the worker's own code), so a real game can be tried before deploying.
        const base = IS_LOCALHOST ? '' : WORKER_PROXY_URL;
        const [response, coreOdds] = await Promise.all([
            fetch(`${base}/espn-live?event=${encodeURIComponent(id)}`),
            fetchEspnCoreOdds(id)
        ]);
        if (!response.ok) throw new Error(`the worker answered ${response.status}`);
        const at = Date.now(), data = await response.json();
        const odds = coreOdds ? liveOddsFromCore(coreOdds, data.odds) : null;
        if (odds) data.odds = odds;
        // Every copy is kept for a stream delay's sake (liveSummaryData).
        const history = [...(have?.history || []), { at, data }].filter(h => h.at > at - STREAM_DELAY_MAX_S * 1000 - 60000);
        liveSummaries.set(id, { at, data, history });
        if (streamDelayMs()) {
            keepLiveSummary(id, history);
            redrawWhenDelayed(id, at);
        }
    } catch (error) {
        console.warn('[Live details] Could not load the game:', error.message);
        // A copy already on screen stays there; it is asked for again next poll.
        liveSummaries.set(id, have?.data ? { ...have, at: Date.now() - LIVE_SUMMARY_MAX_AGE_MS } : { at: Date.now(), failed: true });
    } finally {
        liveSummariesInFlight.delete(id);
    }
    if (gameDetailsLive && String(gameForDetails(gameDetailsKey)?.espnId) === String(id)) {
        refreshGameDetails();
        if (liveSummaries.get(id)?.data && !liveSummaries.get(id).failed && !streamDelayMs()) pulseLiveUpdate(document.getElementById('game-details-body') || document);
    }
}

/**
 * A game's summary as the viewer should see it: the newest, or with a stream
 * delay the newest that is that old (null until one is). A summary with no
 * history (the local demo's) is shown as it is.
 */
function liveSummaryData(id) {
    const summary = liveSummaries.get(id);
    if (!summary?.data) return null;
    const delay = streamDelayMs();
    if (!delay || !summary.history) return summary.data;
    // Over on the delayed scoreboard too: nothing left to give away.
    if (liveEntryIn(liveScoresCache, { espnId: id })?.completed) return summary.data;
    let shown = null;
    for (const h of summary.history) if (h.at <= Date.now() - delay) shown = h.data;
    return shown;
}

/** The open live popup, on the score poll's beat: a fresh summary and a redraw. */
function refreshLiveGameDetails() {
    if (!gameDetailsLive || !gameDetailsKey) return;
    const game = gameForDetails(gameDetailsKey);
    if (game) loadLiveSummary(game);
    refreshGameDetails();
}

function setLiveDetailsTab(tab) {
    if (!LIVE_DETAILS_TABS.some(([id]) => id === tab)) return;
    liveDetailsTab = tab;
    refreshGameDetails();
}

/** Seconds played at a quarter and its clock ("12:36"). Overtime is 10 minutes. */
function liveGameSeconds(period, clock) {
    const q = Number(period) || 0;
    if (q < 1) return 0;
    const [m, s] = String(clock || '0:00').split(':').map(Number);
    const left = (Number(m) || 0) * 60 + (Number(s) || 0);
    const length = q > 4 ? 600 : 900;
    return Math.min(q - 1, 4) * 900 + Math.max(0, q - 5) * 600 + Math.max(0, length - left);
}

/** A home spread (-3: the home side gives three) as a team badge: "(logo) KC -1.5". */
function homeSpreadBadge(game, homeSpread) {
    if (!Number.isFinite(homeSpread)) return '&ndash;';
    if (homeSpread === 0) return 'PK';
    return homeSpread < 0 ? pickTeamBadge(game.home, `${homeSpread}`) : pickTeamBadge(game.away, `-${homeSpread}`);
}

/** Whether white text is hard to read on a colour (Saints gold, Steelers yellow). */
function isLightColour(colour) {
    const [r, g, b] = hexRgb(colour);
    return 0.299 * r + 0.587 * g + 0.114 * b > 160;
}

/** "+120" / "-140": a moneyline as it is quoted. */
function moneylineText(n) {
    return Number.isFinite(n) ? (n > 0 ? `+${n}` : String(n)) : '&ndash;';
}

/**
 * Who is covering the board line at this score: { side, by } with `by` the
 * margin against the number (0 a push), or null with no usable line.
 */
function liveCoverState(game, awayScore, homeScore) {
    if (!hasUsableSpread(game)) return null;
    const spread = Number(game.spread);
    const fav = game.favorite === 'away' ? 'away' : 'home';
    const dog = fav === 'away' ? 'home' : 'away';
    const scores = { away: Number(awayScore) || 0, home: Number(homeScore) || 0 };
    const over = scores[fav] - scores[dog] - spread;
    if (over === 0) return { side: null, by: 0 };
    return over > 0 ? { side: fav, by: over } : { side: dog, by: -over };
}

/** The live popup: the hero with the score, then the open tab. */
function liveDetailsHtml(game) {
    const live = getLiveGameStatus(game) || {};
    const detail = liveCacheEntry(game) || {};
    const data = liveSummaryData(game.espnId);
    const inProgress = isGameInProgress(game);
    const final = !inProgress && Boolean(live.status === 'STATUS_FINAL' || live.completed || data?.completed);
    // Held by the stream delay: no score yet, and never a 0-0 that isn't one.
    const held = Boolean(live.held);
    const score = side => Number(live[`${side}Score`] ?? data?.[side]?.score ?? 0);
    const other = side => side === 'away' ? 'home' : 'away';

    const timeouts = side => {
        const n = detail[`${side}Timeouts`];
        if (!inProgress || !Number.isFinite(n)) return '';
        return `<div class="gd-timeouts" title="${n} timeout${n === 1 ? '' : 's'} left">`
            + [0, 1, 2].map(i => `<span class="${i < n ? 'on' : ''}"></span>`).join('') + '</div>';
    };
    const team = side => {
        const won = final && score(side) > score(other(side));
        const ball = inProgress && detail.possession === side;
        return `
            <div class="gd-team${won ? ' gd-won' : ''}">
                <img class="gd-logo" src="${getTeamLogoOnDark(game[side])}" alt="${game[side]} logo" onerror="handleDarkLogoError(this, '${game[side]}')">
                <div class="gd-team-name">${game[side]}</div>
                <div class="gd-score">${held ? '&ndash;' : score(side)}</div>
                <div class="gd-ball-slot">${ball ? `<span title="${game[side]} have the ball">&#127944;</span>` : ''}</div>
                ${timeouts(side)}
            </div>`;
    };
    // ESPN's "6:42 - 3rd", read as "6:42 · 3rd".
    const status = final ? 'Final'
        : String(detail.statusDetail || liveClockLabel(live) || data?.detail || '').replace(' - ', ' &middot; ');
    const middle = `<div class="gd-vs gd-status${final ? '' : ' live'}">${final ? status : `<span class="gd-live-mark"><span class="live-pulse" aria-hidden="true"></span>Live</span><span class="gd-live-clock">${status}</span>`}</div>`;

    const tabs = LIVE_DETAILS_TABS.map(([id, label]) =>
        `<button type="button" class="gd-tab${id === liveDetailsTab ? ' active' : ''}" data-tab="${id}" role="tab" aria-selected="${id === liveDetailsTab}">${label}</button>`).join('');
    const summary = liveSummaries.get(game.espnId);
    const waiting = !summary ? gdEmpty('Loading from ESPN&hellip;')
        : !data && summary.failed ? gdEmpty('Couldn’t load from ESPN. It will try again.')
        : !data ? gdEmpty('Catching up to your stream delay&hellip;') : null;
    const panel = held && liveDetailsTab !== 'picks' ? gdEmpty(`Scores and plays show after your ${streamDelayText()} stream delay.`)
        : liveDetailsTab === 'plays' ? (waiting || livePlaysPanelHtml(game, data))
        : liveDetailsTab === 'stats' ? (waiting || liveStatsPanelHtml(game, data))
        : liveDetailsTab === 'picks' ? picksPanelHtml(game, { live: true })
        : liveNowPanelHtml(game, data, { inProgress, final, score, detail });

    return `
        <div class="gd-hero gd-live-hero">
            <button type="button" class="gd-close" aria-label="Close">&times;</button>
            ${inProgress ? '' : `<div class="gd-kicker">${detailsKickoff(game)}</div>`}
            <div class="gd-matchup">${team('away')}${middle}${team('home')}</div>
        </div>
        <div class="gd-tabs" role="tablist">${tabs}</div>
        <div class="gd-body" role="tabpanel">${panel}</div>`;
}

/** Now: the situation, the cover, the line, win probability, the quarters. */
function liveNowPanelHtml(game, data, { inProgress, final, score, detail }) {
    const sections = [];

    // On the field: down and distance at the spot, and the last play. Between
    // drives and at the half there is no down, and the row goes.
    if (inProgress) {
        const latest = data?.drives?.[0]?.plays?.[data.drives[0].plays.length - 1];
        const lastPlay = detail.lastPlay || latest?.text || '';
        const down = detail.downDistance || '';
        const ball = detail.possession ? pickTeamBadge(game[detail.possession]) : '';
        // "3rd & 4" in bold, the spot after it plain: one thing stands out.
        const [dd, spot] = down.split(/ at (.+)/);
        const rows = (down ? `<div class="gd-field-down">${ball}<strong>${dd}</strong>${spot ? `<span>at ${spot}</span>` : ''}</div>` : '')
            + fieldDiagramHtml(game, detail, data)
            + (lastPlay ? `<div class="gd-field-last"><span class="gd-field-label">Last play</span><span class="gd-field-play">${lastPlay}</span></div>` : '');
        if (rows) sections.push(gdSection('On the field', rows));
    }

    // The board line against the score: who is covering, and the total
    // against its pace (regulation only, from five minutes in).
    const a = score('away'), h = score('home');
    const cover = liveCoverState(game, a, h);
    const rows = [];
    if (cover) {
        const now = cover.side === null ? 'Push'
            : `<span class="gd-cover-now">${pickTeamBadge(game[cover.side])}<em>${final ? 'covered' : 'covering'} by ${cover.by}</em></span>`;
        const favored = game.favorite === 'away' ? 'away' : 'home';
        rows.push(`<tr><td>Spread</td><td>${pickTeamBadge(game[favored], signedSpreadDisplay(game, favored))}</td><td>${now}</td></tr>`);
    }
    const total = Number(game.overUnder);
    if (total > 0) {
        const points = a + h;
        const played = liveGameSeconds(detail.period ?? getLiveGameStatus(game)?.period, detail.clock ?? getLiveGameStatus(game)?.clock);
        let now;
        if (final) {
            now = points === total ? `${points} &middot; push` : `${points} &middot; ${points > total ? 'over' : 'under'} by ${Math.abs(points - total)}`;
        } else if (points > total) {
            now = `${points} &middot; over already`;
        } else {
            const pace = played >= 300 && played <= 3600 ? Math.round(points * 3600 / played) : null;
            now = `${points}${pace !== null ? ` &middot; <em class="gd-pace">pace ${pace}</em>` : ''}`;
        }
        rows.push(`<tr><td>Total</td><td>${total}</td><td>${now}</td></tr>`);
    }
    if (rows.length) {
        sections.push(gdSection('Against the line', `
                <table class="gd-table">
                    <thead><tr><th></th><th>Line</th><th>${final ? 'Final' : 'Now'}</th></tr></thead>
                    <tbody>${rows.join('')}</tbody>
                </table>`));
    }

    // DraftKings' line off ESPN: live while the game is on, when ESPN has one.
    const odds = data?.odds;
    // Beside it, the line as the game began: DraftKings' pre-game closing
    // numbers, which the worker sends as `kickoff`; without them, the board's
    // own line, which stops moving at kickoff (nothing writes a kicked-off
    // game's line). Spreads are home spreads.
    // Not once the game is over: Against the line has the line against the
    // final score, and the feed then has only its own pre-game number (it
    // read TB -6 after the Buccaneers won by 8, December 2026).
    if (!final && odds && (Number.isFinite(odds.spread) || Number.isFinite(odds.total))) {
        // Live: Kickoff and Now. With no live line (before DraftKings posts
        // one, or once it pulls it) only Kickoff, never a column of pre-game
        // numbers under a heading that reads as current.
        const live = Boolean(odds.live);
        // null and '' are no number, not 0.
        const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v));
        const k = odds.kickoff || {};
        const boardSpread = hasUsableSpread(game)
            ? (game.favorite === 'away' ? Math.abs(Number(game.spread)) : -Math.abs(Number(game.spread))) : NaN;
        const kickSpread = Number.isFinite(num(k.spread)) ? num(k.spread) : Number.isFinite(boardSpread) ? boardSpread : (live ? NaN : num(odds.spread));
        const kickTotal = Number.isFinite(num(k.total)) ? num(k.total) : Number(game.overUnder) > 0 ? Number(game.overUnder) : (live ? NaN : num(odds.total));
        // A number that has moved since kickoff is in bold, as the Line table does.
        const now = (html, moved) => live ? `<td>${moved ? `<strong>${html}</strong>` : html}</td>` : '';
        // A moneyline row a team, so the three columns fit a phone.
        const mlRow = side => {
            const fromWorker = num(k[`${side}Moneyline`]);
            const was = Number.isFinite(fromWorker) ? fromWorker : Number.isFinite(num(game[`${side}Moneyline`])) ? num(game[`${side}Moneyline`]) : (live ? NaN : num(odds[`${side}Moneyline`]));
            const is = live ? num(odds[`${side}Moneyline`]) : NaN;
            if (!live) return Number.isFinite(was) ? `<tr><td>${pickTeamBadge(game[side], 'ML')}</td><td>${moneylineText(was)}</td></tr>` : '';
            if (!Number.isFinite(is) && !Number.isFinite(was)) return '';
            // DraftKings pulls a side's moneyline when the result is all but
            // settled (the Broncos up 27-3, December 2026): "Off", not a
            // missing row, so the moneyline does not just vanish.
            const nowCell = Number.isFinite(is)
                ? now(moneylineText(is), Number.isFinite(was) && was !== is)
                : '<td class="gd-ml-off" title="DraftKings has taken it off the board">Off</td>';
            return `<tr><td>${pickTeamBadge(game[side], 'ML')}</td><td>${moneylineText(was)}</td>${nowCell}</tr>`;
        };
        const oddsRows = [
            Number.isFinite(live ? odds.spread : kickSpread) ? `<tr><td>Spread</td><td>${homeSpreadBadge(game, kickSpread)}</td>${now(homeSpreadBadge(game, odds.spread), Number.isFinite(kickSpread) && kickSpread !== odds.spread)}</tr>` : '',
            Number.isFinite(live ? odds.total : kickTotal) ? `<tr><td>Total</td><td>${Number.isFinite(kickTotal) ? kickTotal : '&ndash;'}</td>${now(odds.total, Number.isFinite(kickTotal) && kickTotal !== odds.total)}</tr>` : '',
            mlRow('away'), mlRow('home')
        ].join('');
        sections.push(gdSection(live ? 'Live line' : 'Line', `
                <table class="gd-table gd-compact gd-live-line">
                    <thead><tr><th></th><th>Kickoff</th>${live ? '<th>Now</th>' : ''}</tr></thead>
                    <tbody>${oddsRows}</tbody>
                </table>`,
        live ? (odds.provider || 'DraftKings') : 'DraftKings &middot; no live line right now'));
    }

    // Win probability: ESPN's model, the latest number as a bar in the
    // teams' colours, and the game so far as a chart.
    const curve = data?.probability || [];
    const latest = !final && Number.isFinite(detail.homeWinPct) ? detail.homeWinPct * 100
        : curve.length ? curve[curve.length - 1][1] : null;
    if (latest !== null && !final) {
        const home = Math.round(latest), away = 100 - home;
        const colours = splitBarColours(game);
        const seg = (side, pct, colour, other) =>
            `<span class="gd-seg${pct > other ? ' lead' : ''}${isLightColour(colour) ? ' on-light' : ''}" style="flex-grow: ${Math.max(pct, 1)}; background: ${colour}">${getTeamAbbreviation(game[side])} ${pct}%</span>`;
        sections.push(gdSection('Win probability', `
                <div class="gd-bar">${seg('away', away, colours.away, home)}${seg('home', home, colours.home, away)}</div>
                ${winProbabilityChartHtml(game, curve)}`, 'ESPN'));
    } else if (curve.length >= 2) {
        sections.push(gdSection('Win probability', winProbabilityChartHtml(game, curve), 'ESPN'));
    }

    // The score by quarter.
    const quarters = side => (data?.[side]?.quarters?.length ? data[side].quarters : detail[`${side}Quarters`]) || [];
    const count = Math.max(quarters('away').length, quarters('home').length);
    if (count > 0) {
        const head = Array.from({ length: Math.max(count, 4) }, (_, i) => `<th>${i < 4 ? i + 1 : (i === 4 ? 'OT' : `OT${i - 3}`)}</th>`).join('');
        const row = side => `<tr><td>${pickTeamBadge(game[side])}</td>`
            + Array.from({ length: Math.max(count, 4) }, (_, i) => `<td>${quarters(side)[i] ?? '&ndash;'}</td>`).join('')
            + `<td class="gd-q-total">${score(side)}</td></tr>`;
        sections.push(gdSection('Score by quarter', `
                <table class="gd-table gd-compact gd-quarters">
                    <thead><tr><th></th>${head}<th>T</th></tr></thead>
                    <tbody>${row('away')}${row('home')}</tbody>
                </table>`));
    }

    return sections.join('') || gdEmpty('Nothing to show for this game yet.');
}

/**
 * A spot ("DET 38", "50") in yards from the away team's goal line (0-100):
 * the away end zone is drawn on the left, as the header puts the away team.
 * Null for a spot that names neither team.
 */
function spotYardsFromAway(game, text) {
    const m = String(text || '').trim().match(/^([A-Z]{2,4})?\s*(\d{1,2})$/);
    if (!m) return null;
    const n = Number(m[2]);
    if (n === 50) return 50;
    if (m[1] === getTeamAbbreviation(game.away)) return n;
    if (m[1] === getTeamAbbreviation(game.home)) return 100 - n;
    return null;
}

/**
 * Where the ball is, in yards from the away goal line: read off the spot,
 * which names its side; ESPN's yardLine, counted from the home goal line,
 * only when there is no spot. Null when neither is known.
 */
function ballYardsFromAway(game, detail) {
    const fromSpot = spotYardsFromAway(game, detail?.possessionText);
    if (fromSpot !== null) return fromSpot;
    return Number.isFinite(detail?.yardLine) ? 100 - detail.yardLine : null;
}

// The field strip: 120 units across, end zones of 10 at each end.
const FIELD = { w: 400, h: 64, r: 10, mid: 27 };

/**
 * The field as it stands, dressed like the popup's header: a dark strip
 * with rounded ends, flat end zones in the teams' colours, faint yard lines
 * and numbers. On it, the drive so far as a pale bar from where it began,
 * the yards still to gain as an amber bar to an amber line, and the ball as
 * the team's logo in a white disc ringed in its colour, with a chevron the
 * way it is going. Only while a team has the ball and the spot is known.
 */
function fieldDiagramHtml(game, detail, data = null) {
    const at = ballYardsFromAway(game, detail);
    if (at === null || !detail?.possession) return '';
    const c = FIELD;
    const unit = c.w / 120;
    const x = yards => (yards + 10) * unit;
    const colours = splitBarColours(game);
    const side = detail.possession;
    // The away side attacks the home end zone, on the right.
    const dir = side === 'away' ? 1 : -1;
    const goalToGo = /goal/i.test(detail.downDistance || '');
    const gain = goalToGo ? (dir > 0 ? 100 : 0)
        : Number.isFinite(detail.distance) ? Math.max(0, Math.min(100, at + dir * detail.distance)) : null;
    // Where this drive began: the summary's drive in progress, when it is this team's.
    const drive = data?.drives?.[0];
    const from = drive?.current && drive.side === side ? spotYardsFromAway(game, drive.start) : null;

    const f = n => n.toFixed(1);
    // data-k names a moving part, so a redraw can slide it from where it was
    // (carryFieldMotion).
    const bar = (a, b, cls) => {
        const left = Math.min(x(a), x(b)), width = Math.abs(x(b) - x(a));
        return width < 0.5 ? '' : `<rect class="${cls}" data-k="${cls}" x="${f(left)}" y="${c.mid - 3}" width="${f(width)}" height="6" rx="3"/>`;
    };

    const marks = [];
    for (let y = 10; y < 100; y += 10) {
        marks.push(`<line class="gd-field-yard" x1="${f(x(y))}" x2="${f(x(y))}" y1="0" y2="${c.h}"/>`
            + `<text class="gd-field-num" x="${f(x(y))}" y="${c.h - 7}" text-anchor="middle">${y <= 50 ? y : 100 - y}</text>`);
    }
    for (let y = 5; y < 100; y += 10) {
        marks.push(`<line class="gd-field-yard minor" x1="${f(x(y))}" x2="${f(x(y))}" y1="0" y2="6"/>`
            + `<line class="gd-field-yard minor" x1="${f(x(y))}" x2="${f(x(y))}" y1="${c.h - 6}" y2="${c.h}"/>`);
    }
    const zone = (team, left) => `<rect x="${f(x(left))}" y="0" width="${f(10 * unit)}" height="${c.h}" fill="${colours[team]}"/>`
        + `<text class="gd-field-zone${isLightColour(colours[team]) ? ' on-light' : ''}" x="${f(x(left) + 5 * unit)}" y="${c.h / 2}" text-anchor="middle" dominant-baseline="central">${getTeamAbbreviation(game[team])}</text>`;

    const bx = x(at);
    // The ball's parts are drawn about 0 and moved as one, by translate.
    const chevron = [0, 6].map(o => {
        const cx = dir * (19 + o);
        return `<path class="gd-field-chevron" d="M${f(cx - dir * 3)},${c.mid - 5} L${f(cx + dir * 2)},${c.mid} L${f(cx - dir * 3)},${c.mid + 5}"/>`;
    }).join('');
    const team = game[side];

    return `
                <div class="gd-field">
                    <svg viewBox="0 0 ${c.w} ${c.h}" role="img" aria-label="${team} have the ball at ${detail.possessionText || 'the spot shown'}, going ${dir > 0 ? 'right' : 'left'}">
                        <defs><clipPath id="gd-field-clip"><rect width="${c.w}" height="${c.h}" rx="${c.r}"/></clipPath></defs>
                        <g clip-path="url(#gd-field-clip)">
                            <rect class="gd-field-track" width="${c.w}" height="${c.h}"/>
                            ${zone('away', -10)}${zone('home', 100)}
                            ${marks.join('')}
                            ${from !== null ? bar(from, at, 'gd-field-drive') : ''}
                            ${gain !== null ? bar(at, gain, 'gd-field-togo') : ''}
                            ${gain !== null && gain > 0 && gain < 100 ? `<line class="gd-field-gain" data-k="gain" x1="${f(x(gain))}" x2="${f(x(gain))}" y1="0" y2="${c.h}"/>` : ''}
                            <g data-k="ball" data-tx="${f(bx)}" transform="translate(${f(bx)} 0)">
                                <line class="gd-field-scrimmage" x1="0" x2="0" y1="0" y2="${c.h}"/>
                                ${chevron}
                                <circle class="gd-field-marker" cx="0" cy="${c.mid}" r="13" style="stroke: ${colours[side]}"/>
                                <image href="${getTeamLogo(team)}" x="-9" y="${c.mid - 9}" width="18" height="18"/>
                            </g>
                        </g>
                    </svg>
                </div>`;
}

/**
 * A redraw of the field slides it from the last one instead of jumping: each
 * moving part (data-k) in the new field starts at the old one's numbers and
 * eases to its own. A part with no old self just appears. Mid-slide, the
 * old numbers are wherever it had got to, so a quick second redraw carries on.
 */
const FIELD_SLIDE_MS = 700;

function carryFieldMotion(oldField, newField) {
    if (!oldField || !newField || typeof requestAnimationFrame !== 'function') return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const tweens = [];
    newField.querySelectorAll('[data-k]').forEach(el => {
        const was = oldField.querySelector(`[data-k="${el.dataset.k}"]`);
        if (!was) return;
        const attrs = el.dataset.k === 'ball' ? ['data-tx'] : ['x', 'width', 'x1', 'x2'];
        attrs.forEach(name => {
            const to = parseFloat(el.getAttribute(name)), from = parseFloat(was.getAttribute(name));
            if (Number.isFinite(to) && Number.isFinite(from) && Math.abs(to - from) > 0.1) tweens.push({ el, name, from, to });
        });
    });
    if (!tweens.length) return;
    const set = (t, v) => {
        if (t.name === 'data-tx') { t.el.setAttribute('data-tx', v.toFixed(1)); t.el.setAttribute('transform', `translate(${v.toFixed(1)} 0)`); }
        else t.el.setAttribute(t.name, v.toFixed(1));
    };
    tweens.forEach(t => set(t, t.from));
    const start = performance.now();
    const step = now => {
        const p = Math.min(1, (now - start) / FIELD_SLIDE_MS);
        const e = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        tweens.forEach(t => set(t, t.from + (t.to - t.from) * e));
        if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
}

/**
 * The beat of fresh data: every update dot on screen (.live-pulse, on the
 * Live boxes' clocks and the popup's Live mark) gives one pulse.
 */
function pulseLiveUpdate(scope = document) {
    if (!LIVE_DETAILS_ENABLED) return;
    scope.querySelectorAll?.('.live-pulse').forEach(el => {
        el.classList.remove('beat');
        void el.offsetWidth; // restart the animation
        el.classList.add('beat');
    });
}

// The win probability chart: the home side's chance at each play, 0-100,
// across the game's minutes, quarters marked. Top is the home team, bottom
// the away team, as ESPN draws it.
const WP_CHART = { w: 400, h: 150, left: 40, right: 58, top: 10, bottom: 22 };

function winProbabilityChartHtml(game, curve) {
    if (!curve || curve.length < 2) return '';
    const c = WP_CHART;
    const plotW = c.w - c.left - c.right, plotH = c.h - c.top - c.bottom;
    const end = Math.max(3600, curve[curve.length - 1][0]);
    const x = t => c.left + t / end * plotW;
    const y = v => c.top + (100 - v) / 100 * plotH;
    const d = curve.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
    const quarters = [];
    for (let q = 1; q * 900 < end + 1 && q <= 4; q++) {
        const qx = x((q - 1) * 900 + 450).toFixed(1);
        quarters.push(`<text class="gd-chart-tick" x="${qx}" y="${c.h - 6}" text-anchor="middle">Q${q}</text>`);
        if (q < 4 || end > 3600) {
            const lx = x(q * 900).toFixed(1);
            quarters.push(`<line class="gd-chart-grid" x1="${lx}" x2="${lx}" y1="${c.top}" y2="${c.h - c.bottom}"/>`);
        }
    }
    if (end > 3600) quarters.push(`<text class="gd-chart-tick" x="${x((3600 + end) / 2).toFixed(1)}" y="${c.h - 6}" text-anchor="middle">OT</text>`);
    const last = curve[curve.length - 1];
    const colours = splitBarColours(game);
    return `
                <div class="gd-wp-chart" data-points='${JSON.stringify(curve)}' data-end="${end}"
                    data-away="${getTeamAbbreviation(game.away)}" data-home="${getTeamAbbreviation(game.home)}">
                    <div class="gd-chart-title"><span class="gd-chart-name">Through the game</span><span class="gd-chart-tip" role="status"></span></div>
                    <svg viewBox="0 0 ${c.w} ${c.h}" role="img" aria-label="Win probability through the game: ${game.home} ${Math.round(last[1])}% now">
                        <line class="gd-chart-grid" x1="${c.left}" x2="${c.w - c.right}" y1="${y(50).toFixed(1)}" y2="${y(50).toFixed(1)}"/>
                        <text class="gd-chart-tick" x="${c.left - 6}" y="${y(100) + 8}" text-anchor="end">${getTeamAbbreviation(game.home)}</text>
                        <text class="gd-chart-tick" x="${c.left - 6}" y="${y(50).toFixed(1)}" text-anchor="end" dominant-baseline="middle">50%</text>
                        <text class="gd-chart-tick" x="${c.left - 6}" y="${y(0) - 2}" text-anchor="end">${getTeamAbbreviation(game.away)}</text>
                        <rect x="${c.left}" y="${c.top}" width="3" height="${(plotH / 2).toFixed(1)}" fill="${colours.home}"/>
                        <rect x="${c.left}" y="${(c.top + plotH / 2).toFixed(1)}" width="3" height="${(plotH / 2).toFixed(1)}" fill="${colours.away}"/>
                        ${quarters.join('')}
                        <path class="gd-chart-line" d="${d}"/>
                        <text class="gd-chart-end" x="${(x(last[0]) + 6).toFixed(1)}" y="${y(last[1]).toFixed(1)}" dominant-baseline="middle">${Math.round(last[1]) === 50 ? '50-50' : `${getTeamAbbreviation(last[1] > 50 ? game.home : game.away)} ${Math.round(Math.max(last[1], 100 - last[1]))}%`}</text>
                        <line class="gd-chart-cross" x1="0" x2="0" y1="${c.top}" y2="${c.h - c.bottom}"/>
                        <circle class="gd-chart-cross-dot" cx="0" cy="0" r="4"/>
                    </svg>
                </div>`;
}

/** "Q2 8:14" ("OT 6:30") for a number of seconds into the game. */
function gameTimeLabel(seconds) {
    const t = Math.max(0, Math.round(seconds));
    const ot = t >= 3600;
    const q = ot ? 5 : Math.min(4, Math.floor(t / 900) + 1);
    const left = ot ? Math.max(0, 600 - (t - 3600)) : Math.max(0, q * 900 - t);
    return `${ot ? 'OT' : `Q${q}`} ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

/**
 * The win probability crosshair at the pointer: the chance after the last
 * play before that moment, and the game clock then - "Q2 8:14 · DET 63%",
 * the side ahead named, or "50-50" when level.
 */
function showWinProbPoint(chart, clientX) {
    const svg = chart.querySelector('svg');
    const box = svg.getBoundingClientRect();
    const c = WP_CHART;
    const px = (clientX - box.left) / (box.width / c.w);
    const plotW = c.w - c.left - c.right, plotH = c.h - c.top - c.bottom;
    const points = JSON.parse(chart.dataset.points);
    const end = Number(chart.dataset.end);
    const t = (px - c.left) / plotW * end;
    // Off the plot, or past the last play: nothing to read there.
    if (px < c.left || t > points[points.length - 1][0] + 30) { hideWinProbPoint(chart); return; }
    let at = points[0];
    for (const p of points) if (p[0] <= t) at = p;
    const ax = c.left + at[0] / end * plotW;
    const ay = c.top + (100 - at[1]) / 100 * plotH;
    const cross = svg.querySelector('.gd-chart-cross');
    const dot = svg.querySelector('.gd-chart-cross-dot');
    cross.setAttribute('x1', ax); cross.setAttribute('x2', ax);
    dot.setAttribute('cx', ax); dot.setAttribute('cy', ay);
    const home = Math.round(at[1]);
    const lead = home === 50 ? '50-50'
        : home > 50 ? `${chart.dataset.home} ${home}%` : `${chart.dataset.away} ${100 - home}%`;
    chart.querySelector('.gd-chart-tip').textContent = `${gameTimeLabel(at[0])} · ${lead}`;
    chart.classList.add('hovering');
}

function hideWinProbPoint(chart) {
    const charts = chart ? [chart] : document.querySelectorAll('.gd-wp-chart.hovering');
    charts.forEach(ch => ch.classList.remove('hovering'));
}

/** A drive's key, steady across polls: who had it, and where and when it began. */
function driveKey(drive) {
    return `${drive.side}|${drive.q}|${drive.clock}|${drive.start}`;
}

/** Plays: the scoring plays, then every drive, newest first. */
function livePlaysPanelHtml(game, data) {
    const abbr = side => getTeamAbbreviation(game[side]);
    const scoring = (data.scoring || []).slice().reverse().map(p => `
                    <tr>
                        <td class="gd-play-when">${p.q > 4 ? 'OT' : `Q${p.q}`} ${p.clock}</td>
                        <td>${p.side ? pickTeamBadge(game[p.side]) : ''}</td>
                        <td class="gd-play-text">${p.text}</td>
                        <td class="gd-play-score">${abbr('away')} ${p.away}<br>${abbr('home')} ${p.home}</td>
                    </tr>`).join('');
    const scoringSection = gdSection('Scoring plays', scoring
        ? `<table class="gd-table gd-compact gd-plays"><tbody>${scoring}</tbody></table>`
        : gdEmpty('No points yet.'));

    const drives = (data.drives || []).map(drive => {
        const key = driveKey(drive);
        const open = liveDriveToggles.has(key) ? liveDriveToggles.get(key) : drive.current;
        const result = drive.current ? 'In progress' : (drive.result || '');
        const cls = drive.current ? 'current' : drive.score ? 'scored'
            : /interception|fumble|downs|safety/i.test(result) ? 'lost' : '';
        const plays = open ? `
                    <ol class="gd-drive-plays">${drive.plays.slice().reverse().map(p => `
                        <li class="${p.scoring ? 'scored' : p.turnover ? 'lost' : ''}">
                            ${p.down ? `<span class="gd-play-down">${p.down}${p.spot ? ` at ${p.spot}` : ''}</span>` : ''}
                            <span class="gd-play-meta">${p.q > 4 ? 'OT' : `Q${p.q}`} ${p.clock}</span>
                            <div>${p.text}</div>
                        </li>`).join('')}
                    </ol>` : '';
        return `
                <div class="gd-drive ${cls}">
                    <button type="button" class="gd-drive-head" data-drive="${key.replace(/"/g, '&quot;')}" aria-expanded="${open}">
                        ${drive.side ? pickTeamBadge(game[drive.side]) : ''}
                        <span class="gd-drive-result">${result}</span>
                        <span class="gd-drive-summary">${drive.summary}${drive.start ? ` &middot; from ${drive.start}` : ''}</span>
                    </button>${plays}
                </div>`;
    }).join('');

    return scoringSection + gdSection('Drives', drives || gdEmpty('No drives yet.'), drives ? 'newest first' : '');
}

// The box score columns shown for each category, by ESPN's labels.
const LIVE_PLAYER_COLUMNS = {
    passing: ['C/ATT', 'YDS', 'TD', 'INT'],
    rushing: ['CAR', 'YDS', 'TD'],
    receiving: ['REC', 'YDS', 'TD'],
};

/** Stats: the teams side by side, then each side's leaders by category. */
function liveStatsPanelHtml(game, data) {
    const teamRows = (data.stats || []).map(s =>
        `<tr><td>${s.away ?? ''}</td><td>${s.label}</td><td>${s.home ?? ''}</td></tr>`).join('');
    const teamSection = gdSection('Team stats', teamRows ? `
                <table class="gd-table gd-compact gd-team-stats">
                    <thead><tr><th>${pickTeamBadge(game.away)}</th><th></th><th>${pickTeamBadge(game.home)}</th></tr></thead>
                    <tbody>${teamRows}</tbody>
                </table>` : gdEmpty('No stats yet.'));

    const players = Object.entries(LIVE_PLAYER_COLUMNS).map(([category, columns]) => {
        const rows = ['away', 'home'].flatMap(side => {
            const cat = data.players?.[side]?.[category];
            if (!cat) return [];
            const at = columns.map(label => cat.labels.indexOf(label));
            return cat.rows.map(r => `<tr><td><span class="gd-player">${headshotHtml(r.headshot)}<span>${r.name}<span class="gd-player-team">${getTeamAbbreviation(game[side])}</span></span></span></td>`
                + at.map(i => `<td>${i >= 0 ? (r.stats[i] ?? '') : ''}</td>`).join('') + '</tr>');
        }).join('');
        if (!rows) return '';
        const title = category[0].toUpperCase() + category.slice(1);
        return gdSection(title, `
                <table class="gd-table gd-compact gd-box">
                    <thead><tr><th></th>${columns.map(c => `<th>${c}</th>`).join('')}</tr></thead>
                    <tbody>${rows}</tbody>
                </table>`);
    }).join('');

    return teamSection + players;
}

// The game list as last drawn, and which week and picker it showed
// (renderGames): an identical redraw is skipped, a same-view one does not animate.
let gamesListHtml = null;
let gamesListView = null;
// The `season|week` whose completed games are all shown (toggleCompletedGames),
// null while they are cut to one row.
let completedGamesOpen = null;

/**
 * Make Picks cuts the week's completed games to one row while there are games
 * still to pick, so those are quick to reach (December 2026, the owner's ask).
 * The button on the fade shows them all, and back.
 */
function toggleCompletedGames() {
    const view = `${currentSeason}|${currentWeek}`;
    completedGamesOpen = completedGamesOpen === view ? null : view;
    renderGames();
    const button = document.getElementById('completed-games-toggle');
    if (!button) return;
    button.focus({ preventScroll: true });
    // Closing from the bottom of the list would leave the page further down it.
    if (!completedGamesOpen) button.scrollIntoView({ block: 'center' });
}

function gameForDetails(key) {
    return (getGamesForWeekAndSeason(currentWeek, currentSeason) || []).find(g => pickKey(g) === key) || null;
}

/**
 * Open the popup on one game, from its card's Game Details button - or, with
 * `live`, from a Live tab box on a game that has kicked off (Live Game Details).
 */
function openGameDetails(key, { live = false } = {}) {
    const modal = document.getElementById('game-details-modal');
    const body = document.getElementById('game-details-body');
    const game = gameForDetails(key);
    if (!modal || !body || !game) return;
    if (key !== gameDetailsKey) { injuriesOpen.clear(); liveDriveToggles.clear(); }
    // A different game opens on the first tab (the owner's ask, December
    // 2026: it used to keep the tab of the game before). The same game
    // opened again keeps its tab.
    if (key !== gameDetailsLastKey) {
        gameDetailsTab = GAME_DETAILS_TABS[0][0];
        liveDetailsTab = LIVE_DETAILS_TABS[0][0];
        gameDetailsLastKey = key;
    }
    gameDetailsKey = key;
    gameDetailsLive = live && LIVE_DETAILS_ENABLED;
    if (gameDetailsLive) loadLiveSummary(game);
    body.innerHTML = gameDetailsHtml(game);
    modal.classList.add('show');
    // Back (a phone's button or swipe, the app's Back) closes the popup, not
    // the page or the app: the popup holds one history entry while it is open.
    if (!gameDetailsHistory) {
        try { window.history.pushState({ gameDetails: true }, ''); gameDetailsHistory = true; } catch (e) { /* no history: Back leaves as before */ }
    }
    // The live popup reads its own feed; the pre-game loads below are not drawn.
    if (gameDetailsLive) return;
    loadVenueForecast(game);
    loadLineHistory(currentWeek);
    if (splitsAreFinal(game)) loadSavedSplits(currentSeason);
    // Again when the log does not have the side held now: a pick changed
    // since the last load (it reaches the log a few seconds after the tap).
    const held = getPicksForGame(getPickerPicksForWeek(currentWeek, currentPicker), game)?.line;
    const logged = pickMoments.get(`${currentWeek}|${currentPicker}`)?.games?.[key];
    loadPickMoments(currentWeek, currentPicker, { force: Boolean(held) && logged?.side !== held });
    loadGameSummary(game);
    if ((gameDetailsTab === 'matchup' || gameDetailsTab === 'picks') && !archivesSettled) ensureArchivesLoaded().then(() => refreshGameDetails());
}

// Whether the popup's history entry is on the stack (see openGameDetails).
let gameDetailsHistory = false;

/**
 * Close the popup. Closed by the ×, a tap outside or Escape, it takes its own
 * history entry back off, so the next Back does what it did before the popup
 * opened; closed by Back (`fromHistory`), that entry is already gone.
 */
function closeGameDetails(fromHistory = false) {
    gameDetailsKey = null;
    gameDetailsLive = false;
    document.getElementById('game-details-modal')?.classList.remove('show');
    if (gameDetailsHistory) {
        gameDetailsHistory = false;
        if (!fromHistory) { try { window.history.back(); } catch (e) { /* nothing to undo */ } }
    }
}

/** New splits or scores while it is open: redraw it from the same game. */
function refreshGameDetails() {
    if (!gameDetailsKey) return;
    const body = document.getElementById('game-details-body');
    const game = gameForDetails(gameDetailsKey);
    if (!body || !game) return;
    // The open tab scrolls inside itself; a redraw on the same tab keeps
    // the reader where they were rather than jumping back to the top.
    const old = body.querySelector?.('.gd-body');
    const keep = old && body.dataset.tab === gameDetailsTab ? old.scrollTop : 0;
    const oldField = body.querySelector?.('.gd-field');
    body.innerHTML = gameDetailsHtml(game);
    if (oldField) carryFieldMotion(oldField, body.querySelector('.gd-field'));
    body.dataset.tab = gameDetailsTab;
    if (keep) { const next = body.querySelector?.('.gd-body'); if (next) next.scrollTop = keep; }
}

/** Close on the ×, a tap outside the card, or Escape. Wired once. */
function setupGameDetailsModal() {
    const modal = document.getElementById('game-details-modal');
    if (!modal || modal.dataset.wired) return;
    modal.dataset.wired = '1';
    // The × and the chart toggles are drawn with the popup's contents, so they
    // are caught here, on the popup itself.
    modal.addEventListener('click', event => {
        if (event.target === modal || event.target.closest('.gd-close')) { closeGameDetails(); return; }
        const toggle = event.target.closest('.gd-line-toggle');
        if (toggle) toggleLineChart(toggle.dataset.which);
        const tab = event.target.closest('.gd-tab');
        if (tab) {
            if (gameDetailsLive) setLiveDetailsTab(tab.dataset.tab);
            else setGameDetailsTab(tab.dataset.tab);
        }
        // A drive on the live Plays tab opens onto its plays, or closes.
        const drive = event.target.closest('.gd-drive-head');
        if (drive) {
            const head = drive.getAttribute('aria-expanded') === 'true';
            liveDriveToggles.set(drive.dataset.drive, !head);
            refreshGameDetails();
        }
        const more = event.target.closest('.gd-more');
        if (more) {
            const side = more.dataset.injuries;
            if (injuriesOpen.has(side)) injuriesOpen.delete(side); else injuriesOpen.add(side);
            refreshGameDetails();
        }
    });
    // The chart's crosshair follows a mouse, or a finger dragged along it.
    // Off the chart, it goes.
    const follow = event => {
        const chart = event.target.closest('.gd-chart');
        if (chart) showLineChartPoint(chart, event.clientX);
        else hideLineChartPoint();
        // The live popup's win probability chart, the same way.
        const wp = event.target.closest('.gd-wp-chart');
        if (wp) showWinProbPoint(wp, event.clientX);
        else hideWinProbPoint();
    };
    modal.addEventListener('pointermove', follow);
    modal.addEventListener('pointerdown', follow);
    document.addEventListener('keydown', event => { if (event.key === 'Escape' && gameDetailsKey) closeGameDetails(); });
    window.addEventListener('popstate', () => { if (gameDetailsKey) closeGameDetails(true); });
}

const PICK_OUTCOME_WORDS = { wins: 'Won', losses: 'Lost', pushes: 'Push' };

/**
 * A game that has kicked off, on Make Picks: a small box after the Live tab's
 * in place of the pick card, since there is nothing left to choose (December
 * 2026, the owner's pick over three rounds of mockups). The score between the
 * teams, then a panel for each of the shown picker's picks, in its outcome's
 * colour and marked Won, Lost or Push once the game is final. Graded by
 * gradePick, so a locked pick shows, and is scored at, the line it holds.
 */
function startedPickBoxHtml(game, pick, week = currentWeek) {
    const weekResults = getResultsForWeek(week);
    const past = isHistoricalSeason() || week < CURRENT_NFL_WEEK;
    const stored = weekResults[game.id] || weekResults[String(game.id)];
    // A past week never asks the scoreboard when it holds the result: by team
    // name alone, a rematch being played now would answer for the first game.
    const box = past && stored
        ? { state: 'final', status: 'Final', scored: stored, result: stored, detail: null, inProgress: false }
        : gameBoxStatus(game, weekResults);
    let { state, status } = box;
    if (state === 'upcoming') {
        // Kicked off, but no scoreboard has it under way yet.
        state = past ? 'final' : 'in-progress';
        status = past ? 'Final' : 'Started';
    }
    const { scored, result, detail, inProgress } = box;

    const graded = gradePick(week, game, currentPicker, pick, result || {});
    // With nobody chosen there is no one to have missed a pick.
    const noPick = currentPicker ? 'No pick' : '-';
    const panel = (label, text, outcome, star = false) => {
        const settled = result && text && outcome ? outcome : '';
        return `
                <div class="started-pick ${text ? settled : 'none'}">
                    <div class="started-pick-top">
                        <span class="started-pick-label">${label}</span>
                        ${settled ? `<span class="gd-pick-now ${settled}">${PICK_OUTCOME_WORDS[settled]}</span>` : ''}
                    </div>
                    <span class="started-pick-name" style="--chars: ${(text || noPick).length + (star ? 2 : 0)}">${text || noPick}${star ? ' <span class="gd-star" title="Blazin’ 5 pick">★</span>' : ''}</span>
                </div>`;
    };

    const lineText = !pick.line ? ''
        : hasUsableLine(graded.line.spread) ? describeLineForSide(game, pick.line, pick) : game[pick.line];
    let panels = panel('Line Pick', lineText, graded.lineOutcome, Boolean(pick.line && pick.blazin))
        + panel('Straight Up', pick.winner ? game[pick.winner] : '', graded.straightUp);
    if (isPlayoffWeek(week)) {
        const total = graded.line.overUnder || pick.totalLine;
        const ouText = pick.overUnder
            ? `${pick.overUnder === 'over' ? 'Over' : 'Under'}${total > 0 ? ` ${total}` : ''}` : '';
        panels += panel('Over/Under', ouText, graded.ou);
    }

    const team = side => `
                <div class="started-team ${side}">
                    <span class="started-crest">
                        <img src="${getTeamLogo(game[side])}" alt="${game[side]} logo" class="team-logo" onerror="handleLogoError(this, '${game[side]}')">
                        ${inProgress && detail?.possession === side ? `<span class="started-ball" title="${game[side]} have the ball">&#127944;</span>` : ''}
                    </span>
                    <span class="started-team-name">${game[side]}</span>
                </div>`;
    // The losing score is greyed once the game is over.
    const points = side => `<span${result && scored[`${side}Score`] < scored[`${otherSide(side)}Score`] ? ' class="behind"' : ''}>${scored[`${side}Score`]}</span>`;
    const downText = inProgress ? (detail?.downDistance || detail?.shortDownDistance || '') : '';
    const key = pickKey(game);

    return `
        <div class="live-game-box started-pick-box ${state}" data-pick-key="${key}">
            <div class="game-header live-box-header">
                <span class="live-status ${state}">${inProgress ? '<span class="live-pulse" aria-hidden="true"></span>' : ''}${status}</span>
                <button type="button" class="game-details-btn" data-pick-key="${key}">Game Details</button>
            </div>
            <div class="started-score">${team('away')}
                <div class="started-points">${scored ? `${points('away')}<i>&ndash;</i>${points('home')}` : '<i>@</i>'}</div>${team('home')}
            </div>
            ${downText ? `<div class="started-down">${downText}</div>` : ''}
            <div class="started-picks">${panels}
            </div>
        </div>`;
}

function renderGames() {
    const gamesList = document.getElementById('games-list');
    if (!gamesList) return;

    updateBlazinProgress();

    const weekGames = getGamesForWeekAndSeason(currentWeek, currentSeason);
    const pickerPicks = getPickerPicksForWeek(currentWeek, currentPicker);
    // For historical seasons, all weeks are historical; for current season, check against CURRENT_NFL_WEEK
    const isHistoricalWeek = isHistoricalSeason() || currentWeek < CURRENT_NFL_WEEK;

    if (weekGames.length === 0) {
        const isPlayoff = isPlayoffWeek(currentWeek);
        const weekName = isPlayoff ? getWeekDisplayName(currentWeek) : `Week ${getWeekDisplayName(currentWeek)}`;
        const subtitle = isPlayoff ? 'Playoff games will appear once the schedule is available.' : 'Game data can be added to NFL_GAMES_BY_WEEK in app.js';
        gamesListHtml = null;
        gamesListView = null;
        gamesList.innerHTML = `
            <div class="no-games-message">
                <p>No games for ${weekName}.</p>
                <p class="no-games-subtitle">${subtitle}</p>
            </div>
        `;
        return;
    }

    // Count current blazin picks for the week (only for regular season)
    const isPlayoff = isPlayoffWeek(currentWeek);
    const blazinCount = countBlazinPicks(currentWeek, currentPicker);

    // A game that has kicked off has nothing left to choose, so it gets the
    // small box (startedPickBoxHtml), in a grid of its own above the cards.
    const hasStarted = game => {
        const live = getLiveGameStatus(game);
        return isHistoricalWeek || isGameLocked(game)
            || Boolean(live && (live.status === 'STATUS_FINAL' || live.completed));
    };
    const started = weekGames.filter(hasStarted);
    const startedGrid = games => games.length === 0 ? '' : `
        <div class="live-games-list started-games">${games.map(game =>
            startedPickBoxHtml(game, getPicksForGame(pickerPicks, game))).join('')}
        </div>`;
    // Early in the week, after a slate (Thanksgiving, Christmas), the completed
    // games are cut to a row under a button, to get to the picks still to make.
    // Not while games are on (one being played, or Sunday's stretch or a day of
    // games, gaps included), nor with none left to pick: then every box shows,
    // in kickoff order.
    const weekResults = getResultsForWeek(currentWeek);
    const isFinal = game => gameBoxStatus(game, weekResults).state === 'final';
    const cutCompleted = started.length < weekGames.length && started.every(isFinal)
        && !isLiveStretch(Date.now(), currentWeek);
    const completed = cutCompleted ? started : [];
    const completedOpen = completedGamesOpen === `${currentSeason}|${currentWeek}`;
    const startedHtml = completed.length < 2 ? startedGrid(started)
        : `
        <div class="completed-games${completedOpen ? '' : ' cut'}${isPlayoff ? ' playoffs' : ''}">
            <div class="completed-games-clip">${startedGrid(completed)}</div>
            <button type="button" class="records-expand" id="completed-games-toggle" aria-expanded="${completedOpen}" onclick="toggleCompletedGames()">${completedOpen ? 'Show fewer' : 'Show all'} completed games</button>
        </div>`;

    const cardsHtml = startedHtml + weekGames.filter(game => !started.includes(game)).map(game => {
        // The storage key travels with the markup (data-pick-key) so click
        // handlers never have to re-derive it from the positional game id.
        const key = pickKey(game);
        const gamePicks = getPicksForGame(pickerPicks, game);
        const linePick = gamePicks.line;
        const winnerPick = gamePicks.winner;
        const isBlazin = gamePicks.blazin || false;
        // Truthiness, not !== undefined: picks restored from the sheet backup
        // carry every field as '' rather than omitting it, so an undefined
        // check counts a blank as a real pick and enables the B5 star.
        const hasLinePick = Boolean(linePick);
        const hasWinnerPick = Boolean(winnerPick);
        const hasBothPicks = hasLinePick && hasWinnerPick;

        // Frozen state. "Frozen" is a pre-kickoff choice by the picker, and a
        // frozen card is read-only. A game that has started is not drawn here.
        const frozen = isPickFrozen(gamePicks);
        const frozenLineLabel = frozen
            ? describeLineForSide(
                { ...game, spread: gamePicks.frozenSpread, favorite: gamePicks.frozenFavorite }, linePick)
            : '';
        const freezeState = frozen ? null : freezeEligibility(game, currentWeek, currentPicker);

        // Show loading indicator if spread is missing and still loading
        const spreadMissing = !hasUsableSpread(game);
        const awaySpreadDisplay = signedSpreadDisplay(game, 'away');
        const homeSpreadDisplay = signedSpreadDisplay(game, 'home');
        // The pick buttons quote the line the pick is graded at: a locked pick
        // keeps its own number after the board moves. The matchup header above
        // them stays on the board's current line.
        const pickLineGame = { ...game, ...lineForPick(game, gamePicks) };
        const awayPickSpread = signedSpreadDisplay(pickLineGame, 'away');
        const homePickSpread = signedSpreadDisplay(pickLineGame, 'home');
        // For game matchup line, show spread in parentheses only if available
        const awaySpreadWithParens = spreadMissing
            ? (spreadsLoading ? '<span class="spread-loading"></span>' : '')
            : `(${awaySpreadDisplay})`;
        const homeSpreadWithParens = spreadMissing
            ? (spreadsLoading ? '<span class="spread-loading"></span>' : '')
            : `(${homeSpreadDisplay})`;

        // Over/Under pick data (for playoffs)
        const ouPick = gamePicks.overUnder;
        // A locked pick shows the total it was locked at, which is what gradePick
        // scores. The backup carries that number in totalLine alone.
        const ouLine = (isPickFrozen(gamePicks) && ouPick && (gamePicks.frozenOverUnder || gamePicks.totalLine))
            || game.overUnder || gamePicks.totalLine || 0;

        const cardClasses = [
            'game-card',
            hasBothPicks ? 'has-pick' : (hasLinePick || hasWinnerPick ? 'has-partial-pick' : ''),
            frozen ? 'pick-frozen' : ''
        ].filter(Boolean).join(' ');

        // Blazin star button - disabled if frozen, no line pick, or already at 5 and not already selected
        const blazinDisabled = frozen || !hasLinePick || (!isBlazin && blazinCount >= MAX_BLAZIN_PICKS);
        const blazinTitle = blazinDisabled
            ? (frozen ? 'Pick is frozen'
                : !hasLinePick ? 'Make a line pick first'
                : `Maximum ${MAX_BLAZIN_PICKS} Blazin picks reached`)
            : (isBlazin ? 'Remove from Blazin 5' : 'Add to Blazin 5');

        return `
            <div class="${cardClasses}" data-game-id="${game.id}" data-pick-key="${key}" data-kickoff="${game.kickoff || ''}">
                <div class="game-header">
                    <span class="game-time">${cardKickoffLabel(game)}</span>
                    <button type="button" class="game-details-btn" data-pick-key="${key}">Game Details</button>
                </div>

                <div class="game-matchup-line">
                    <span class="away-team">
                        <img src="${getTeamLogo(game.away)}" alt="${game.away} logo" class="team-logo" onerror="handleLogoError(this, '${game.away}')">
                        ${game.away} ${awaySpreadWithParens}
                    </span>
                    <span class="at-symbol">@</span>
                    <span class="home-team">
                        <img src="${getTeamLogo(game.home)}" alt="${game.home} logo" class="team-logo" onerror="handleLogoError(this, '${game.home}')">
                        ${game.home} ${homeSpreadWithParens}
                    </span>
                </div>

                <div class="picks-row">
                    <div class="pick-type">
                        <span class="pick-label">Line Pick (ATS)</span>
                        <div class="pick-options">
                            <button class="pick-btn ${linePick === 'away' ? 'selected' : ''}"
                                    data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="line" data-team="away"
                                    ${frozen ? 'disabled' : ''}>
                                ${game.away} ${awayPickSpread}
                            </button>
                            <button class="pick-btn ${linePick === 'home' ? 'selected' : ''}"
                                    data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="line" data-team="home"
                                    ${frozen ? 'disabled' : ''}>
                                ${game.home} ${homePickSpread}
                            </button>
                        </div>
                    </div>
                    <div class="pick-type">
                        <span class="pick-label">Straight Up (Winner)</span>
                        <div class="pick-options">
                            <button class="pick-btn ${winnerPick === 'away' ? 'selected' : ''}"
                                    data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="winner" data-team="away"
                                    ${frozen ? 'disabled' : ''}>
                                ${game.away}
                            </button>
                            <button class="pick-btn ${winnerPick === 'home' ? 'selected' : ''}"
                                    data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="winner" data-team="home"
                                    ${frozen ? 'disabled' : ''}>
                                ${game.home}
                            </button>
                        </div>
                    </div>
                </div>

                <div class="game-footer">
                    <div class="game-location">
                        <span class="location-city">${game.location}</span>
                        <span class="location-stadium">${game.stadium}</span>
                    </div>
                    ${frozen ? `
                        <span class="freeze-state frozen" title="Locked at ${frozenLineLabel}">
                            Locked at ${frozenLineLabel}
                        </span>
                    ` : ''}
                    ${freezeState ? `
                        <button class="freeze-btn" data-game-id="${game.id}" data-pick-key="${key}"
                                ${freezeState.canFreeze ? '' : 'disabled'}
                                title="${freezeState.canFreeze ? `Lock this pick at ${describeLineForSide(game, linePick)} - the game becomes final` : freezeState.reason}">
                            Lock Pick
                        </button>
                    ` : ''}
                    ${isPlayoff ? `
                        <div class="ou-picker" data-game-id="${game.id}">
                            <span class="ou-label">O/U ${ouLine > 0 ? ouLine : 'TBD'}</span>
                            ${ouLine > 0 ? `
                                <button class="ou-btn ${ouPick === 'over' ? 'selected' : ''}"
                                        data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="overUnder" data-value="over"
                                        ${frozen ? 'disabled' : ''}>
                                    Over
                                </button>
                                <button class="ou-btn ${ouPick === 'under' ? 'selected' : ''}"
                                        data-game-id="${game.id}" data-pick-key="${key}" data-pick-type="overUnder" data-value="under"
                                        ${frozen ? 'disabled' : ''}>
                                    Under
                                </button>
                            ` : '<span class="ou-unavailable">Line TBD</span>'}
                        </div>
                    ` : `
                        <button class="blazin-star ${isBlazin ? 'active' : ''}"
                                data-game-id="${game.id}" data-pick-key="${key}"
                                ${blazinDisabled ? 'disabled' : ''}
                                title="${blazinTitle}">
                            <span class="blazin-label">B5</span>${isBlazin ? '★' : '☆'}
                        </button>
                    `}
                </div>
            </div>
        `;
    }).join('');

    // The page redraws the list each time a piece of data lands - half a
    // dozen times in its first five seconds - and every rebuilt card replayed
    // its slide-in, so the whole list blinked three or so times on opening.
    // A list that would come out the same is left alone, and only a new week
    // or picker slides in; a redraw of the same one swaps in place.
    const view = `${currentSeason}|${currentWeek}|${currentPicker}`;
    if (cardsHtml !== gamesListHtml) {
        gamesList.classList.toggle('settled', view === gamesListView);
        gamesList.innerHTML = cardsHtml;
        gamesListHtml = cardsHtml;
    }
    gamesListView = view;

    // Each card's Game Details button. One delegated listener on the list,
    // attached once: the cards are rebuilt on every render, the list is not.
    if (!gamesList.dataset.detailsButtons) {
        gamesList.dataset.detailsButtons = '1';
        gamesList.addEventListener('click', event => {
            const btn = event.target.closest('.game-details-btn');
            if (btn) openGameDetails(btn.dataset.pickKey);
        });
        setupGameDetailsModal();
    }
    // An open popup follows the data the cards were just drawn from.
    refreshGameDetails();

    // Add click handlers for pick buttons
    document.querySelectorAll('.pick-btn').forEach(btn => {
        btn.addEventListener('click', handlePickSelect);
    });

    // Add click handlers for blazin star buttons
    document.querySelectorAll('.freeze-btn').forEach(btn => {
        btn.addEventListener('click', handleFreezeClick);
    });

    document.querySelectorAll('.blazin-star').forEach(btn => {
        btn.addEventListener('click', handleBlazinToggle);
    });

    // Add click handlers for O/U buttons (playoffs)
    document.querySelectorAll('.ou-btn').forEach(btn => {
        btn.addEventListener('click', handleOUSelect);
    });

    // Setup keyboard navigation
    setupKeyboardNavigation();

    // Cowherd's entry panel is keyed to the same week and schedule, so it is
    // redrawn here rather than needing its own week-change hook.
    renderCowherdPanel();

    refreshCardSyncLines();
}

/**
 * Setup keyboard navigation for games list
 */
function setupKeyboardNavigation() {
    const gameCards = document.querySelectorAll('.game-card');
    if (gameCards.length === 0) return;

    // Make first game card focusable
    gameCards.forEach((card, idx) => {
        card.setAttribute('tabindex', idx === 0 ? '0' : '-1');
        card.dataset.gameIndex = idx;
    });

    // Add keyboard event listener to games list
    const gamesList = document.getElementById('games-list');
    if (!gamesList) return;

    gamesList.addEventListener('keydown', handleGameKeydown);
}

/**
 * Handle keyboard navigation in games list
 */
function handleGameKeydown(e) {
    const gameCards = Array.from(document.querySelectorAll('.game-card'));
    const focusedCard = document.activeElement.closest('.game-card');

    if (!focusedCard || !gameCards.includes(focusedCard)) return;

    const currentIndex = parseInt(focusedCard.dataset.gameIndex);
    const gameId = focusedCard.dataset.gameId;

    switch (e.key) {
        case 'ArrowUp':
            e.preventDefault();
            if (currentIndex > 0) {
                focusGameCard(gameCards[currentIndex - 1]);
            }
            break;

        case 'ArrowDown':
            e.preventDefault();
            if (currentIndex < gameCards.length - 1) {
                focusGameCard(gameCards[currentIndex + 1]);
            }
            break;

        case '1':
        case 'a':
        case 'A':
            // Select away team for line pick
            e.preventDefault();
            simulatePickClick(gameId, 'line', 'away');
            break;

        case '2':
        case 'h':
        case 'H':
            // Select home team for line pick
            e.preventDefault();
            simulatePickClick(gameId, 'line', 'home');
            break;

        case '3':
            // Select away team for winner pick
            e.preventDefault();
            simulatePickClick(gameId, 'winner', 'away');
            break;

        case '4':
            // Select home team for winner pick
            e.preventDefault();
            simulatePickClick(gameId, 'winner', 'home');
            break;
    }
}

/**
 * Focus a game card and update tabindex
 */
function focusGameCard(card) {
    document.querySelectorAll('.game-card').forEach(c => {
        c.setAttribute('tabindex', '-1');
    });
    card.setAttribute('tabindex', '0');
    card.focus();
}

/**
 * Simulate a pick button click
 */
function simulatePickClick(gameId, pickType, team) {
    const btn = document.querySelector(
        `.pick-btn[data-game-id="${gameId}"][data-pick-type="${pickType}"][data-team="${team}"]`
    );
    if (btn && !btn.disabled) {
        btn.click();
    }
}

/**
 * The tap-time check for the pick buttons and the Blazin' star: a locked pick
 * (Lock Pick) or a game that has kicked off cannot be changed, whatever state
 * the button happens to be in. Buttons are only disabled when a card is drawn
 * or by updateBlazinStarStates, so they can be stale: a game kicks off on an
 * open page, and the card is not redrawn until the next live-score poll.
 * Returns true, with a toast, when the edit is refused. Cowherd is never
 * refused: his picks are entered after the games (see "Entry never locks").
 */
function refusePickEdit(key, week = currentWeek, picker = currentPicker) {
    if (picker === COWHERD) return false;
    const game = getGamesForWeek(week).find(g => pickKey(g) === key);
    if (game && isGameLocked(game, week)) {
        showToast('This game has started, picks are locked', 'warning');
        return true;
    }
    if (isPickFrozen(getPickerPicksForWeek(week, picker)[key])) {
        showToast('This pick is locked', 'warning');
        return true;
    }
    return false;
}

/**
 * Drop a week's "intentionally cleared" flag, because it holds picks again.
 * True when there was one. While it stands, a load skips the picker's whole
 * week, so every way of making a pick has to lift it.
 */
function liftClearedFlag(week, picker) {
    if (!clearedPicks[week]?.[picker]) return false;
    delete clearedPicks[week][picker];
    localStorage.setItem(CLEARED_PICKS_KEY, JSON.stringify(clearedPicks));
    return true;
}

// Track last selected pick for animation
let lastSelectedPick = null;

/**
 * Handle pick selection (line or winner)
 */
function handlePickSelect(e) {
    e.preventDefault();
    e.stopPropagation();

    // Block edits for historical seasons
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return;
    }

    // Require a picker to be selected before making picks
    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return;
    }

    const btn = e.currentTarget;
    const gameId = btn.dataset.gameId;   // DOM addressing only - never a storage key
    const key = btn.dataset.pickKey;     // storage key, rendered onto the card
    const pickType = btn.dataset.pickType; // 'line' or 'winner'
    const team = btn.dataset.team; // 'away' or 'home'

    if (!key) return;
    if (refusePickEdit(key)) return;

    // The game object is still needed for the "picked the favorite" auto-winner rule
    const weekGames = getGamesForWeek(currentWeek);
    const game = weekGames.find(g => String(g.id) === gameId);

    // Ensure week and picker structure exists
    if (!allPicks[currentWeek]) {
        allPicks[currentWeek] = {};
    }
    if (!allPicks[currentWeek][currentPicker]) {
        allPicks[currentWeek][currentPicker] = {};
    }

    // Initialize game picks object if needed
    if (!allPicks[currentWeek][currentPicker][key]) {
        allPicks[currentWeek][currentPicker][key] = {};
    }

    // Get current selection state
    const currentSelection = allPicks[currentWeek][currentPicker][key][pickType];
    const isDeselecting = currentSelection === team;
    const otherTeam = team === 'home' ? 'away' : 'home';
    let autoSelectWinner = false;
    let unstarred = false;

    // Toggle selection
    if (isDeselecting) {
        delete allPicks[currentWeek][currentPicker][key][pickType];

        // A Blazin' 5 pick is a line pick with a star on it, so taking the line
        // away takes the star too. Left behind, the star kept counting toward
        // the five and synced as a starred pick with no side to it.
        if (pickType === 'line' && allPicks[currentWeek][currentPicker][key].blazin) {
            delete allPicks[currentWeek][currentPicker][key].blazin;
            unstarred = true;
        }

        // Clean up a game object that holds no actual picks any more. Checking
        // for real pick fields rather than an empty object matters because
        // pickedSpread/pickedFavorite are bookkeeping, not picks - left behind
        // they would keep a fully deselected game looking like a picked one.
        const remaining = allPicks[currentWeek][currentPicker][key];
        const stillPicked = remaining.line || remaining.winner
            || remaining.overUnder || remaining.blazin;
        if (!stillPicked) {
            delete allPicks[currentWeek][currentPicker][key];
        }
    } else {
        allPicks[currentWeek][currentPicker][key][pickType] = team;

        // Remember the line this pick was made at. Display only - a riding pick
        // is still graded against the current line - but without it there is no
        // way to show a player that the line has moved under them.
        if (pickType === 'line' && hasUsableSpread(game)) {
            allPicks[currentWeek][currentPicker][key].pickedSpread = Number(game.spread);
            allPicks[currentWeek][currentPicker][key].pickedFavorite = game.favorite;
        }

        // If picking a favorite on the line, automatically pick them to win
        if (pickType === 'line') {
            if (game && game.favorite === team) {
                // Picked the favorite to cover, auto-select them as winner
                allPicks[currentWeek][currentPicker][key].winner = team;
                autoSelectWinner = true;
            }
        }
    }

    liftClearedFlag(currentWeek, currentPicker);

    // Save to localStorage. The debounced sync reads the flag deleted just
    // above, so it carries the lift to the sheet with the picks.
    savePicksToStorage(false, false, currentWeek, currentPicker, [key]);

    // Check if all picks are complete for the week (only when making a pick, not deselecting)
    if (!isDeselecting) {
        checkAllPicksComplete();
    }

    // Update only the relevant buttons instead of re-rendering all games
    // Deselect the other team's button in the same row
    const otherBtn = document.querySelector(`.pick-btn[data-game-id="${gameId}"][data-pick-type="${pickType}"][data-team="${otherTeam}"]`);
    if (otherBtn) {
        otherBtn.classList.remove('selected');
    }

    // Toggle the clicked button
    if (isDeselecting) {
        btn.classList.remove('selected');
    } else {
        btn.classList.add('selected');
        btn.classList.add('just-selected');
        setTimeout(() => btn.classList.remove('just-selected'), 400);
    }

    // Handle auto-selection of winner button
    if (autoSelectWinner) {
        const winnerBtn = document.querySelector(`.pick-btn[data-game-id="${gameId}"][data-pick-type="winner"][data-team="${team}"]`);
        const otherWinnerBtn = document.querySelector(`.pick-btn[data-game-id="${gameId}"][data-pick-type="winner"][data-team="${otherTeam}"]`);
        if (winnerBtn) {
            winnerBtn.classList.add('selected');
        }
        if (otherWinnerBtn) {
            otherWinnerBtn.classList.remove('selected');
        }
    }

    // The star that went with a deselected line pick. updateBlazinStarStates
    // only enables and disables stars, and reads `active` off the button, so
    // it has to be switched off here first.
    if (unstarred) {
        const starBtn = document.querySelector(`.blazin-star[data-pick-key="${key}"]`);
        if (starBtn) {
            starBtn.classList.remove('active');
            starBtn.innerHTML = '<span class="blazin-label">B5</span>☆';
        }
    }

    // Update Blazin' 5 star buttons (enable/disable based on line picks)
    updateBlazinStarStates();
    updateFreezeControls();

    // Update scoring summary
    renderSuperBowlSummary();
}

/**
 * Refresh the Lock Pick buttons in place.
 *
 * renderGames works out each button's state once, when the card is drawn, and
 * handlePickSelect deliberately does NOT re-render - it updates the individual
 * buttons it touched. So without this a Lock button keeps whatever state it had
 * at draw time: completing a card leaves it stuck disabled, and emptying one
 * leaves it stuck enabled.
 *
 * Starring a game can change OTHER cards' eligibility too, via the Blazin'
 * allocation guard, so every button is recomputed rather than just one.
 */
function updateFreezeControls() {
    const buttons = document.querySelectorAll('.freeze-btn');
    if (buttons.length === 0) return;

    const weekGames = getGamesForWeek(currentWeek);
    const pickerPicks = getPickerPicksForWeek(currentWeek, currentPicker);
    buttons.forEach(btn => {
        const game = weekGames.find(g => pickKey(g) === btn.dataset.pickKey);
        if (!game) return;

        const { canFreeze, reason } = freezeEligibility(game, currentWeek, currentPicker);
        btn.disabled = !canFreeze;
        btn.title = canFreeze
            ? `Lock this pick at ${describeLineForSide(game, getPicksForGame(pickerPicks, game).line)} - the game becomes final`
            : reason;
    });
}

/**
 * Enable/disable every Blazin' 5 star for the current picker, based on the
 * 5-pick cap, whether the game has a line pick, and whether it is locked.
 * Reads picks by data-pick-key so it stays in step with how they are stored.
 */
function updateBlazinStarStates() {
    const pickerPicks = getPickerPicksForWeek(currentWeek, currentPicker);
    const blazinCount = countBlazinPicks(currentWeek, currentPicker);

    updateBlazinProgress();

    document.querySelectorAll('.blazin-star').forEach(starBtn => {
        const isActive = starBtn.classList.contains('active');
        const gameCard = starBtn.closest('.game-card');
        const isLocked = gameCard && gameCard.classList.contains('game-locked');
        const starGamePicks = pickerPicks[starBtn.dataset.pickKey] || {};
        const hasStarLinePick = Boolean(starGamePicks.line);

        // A locked pick (Lock Pick) is read-only, star included, exactly as
        // renderGames draws it. Before November 2026 this only knew about
        // kickoff, so any tap elsewhere switched a locked pick's star back on.
        if (isPickFrozen(starGamePicks)) {
            starBtn.disabled = true;
            starBtn.title = 'Pick is frozen';
        } else if (isLocked) {
            starBtn.disabled = true;
            starBtn.title = 'Game is locked';
        } else if (!hasStarLinePick && !isActive) {
            starBtn.disabled = true;
            starBtn.title = 'Make a line pick first';
        } else if (isActive) {
            starBtn.disabled = false;
            starBtn.title = 'Remove from Blazin 5';
        } else {
            starBtn.disabled = blazinCount >= 5;
            starBtn.title = blazinCount >= 5 ? 'Maximum 5 Blazin picks reached' : 'Add to Blazin 5';
        }
    });
}

// Track if we've already shown the "all picks complete" message for this week/picker
let allPicksCompleteShown = {};

/**
 * Check if all picks are complete for the current week and show confirmation
 */
function checkAllPicksComplete() {
    const weekGames = getGamesForWeek(currentWeek);
    if (!weekGames || weekGames.length === 0) return;

    const pickerPicks = allPicks[currentWeek]?.[currentPicker] || {};
    const key = `${currentWeek}-${currentPicker}`;

    // Count games with complete picks (both line and winner)
    let completeCount = 0;
    for (const game of weekGames) {
        const gamePicks = getPicksForGame(pickerPicks, game);
        if (gamePicks.line && gamePicks.winner) {
            completeCount++;
        }
    }

    // Check if all games are complete
    if (completeCount === weekGames.length) {
        // Only show the message once per week/picker combination
        if (!allPicksCompleteShown[key]) {
            allPicksCompleteShown[key] = true;
            showToast(`All ${weekGames.length} picks saved!`, 'success');
        }
    } else {
        // Reset the flag if picks become incomplete (user deselected something)
        allPicksCompleteShown[key] = false;
    }
}

/**
 * Handle Over/Under pick selection (playoffs)
 */
function handleOUSelect(e) {
    e.preventDefault();
    e.stopPropagation();

    // Block edits for historical seasons
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return;
    }

    // Require a picker to be selected before making picks
    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return;
    }

    const btn = e.currentTarget;
    const gameId = btn.dataset.gameId;   // DOM addressing only
    const key = btn.dataset.pickKey;     // storage key, rendered onto the card
    const value = btn.dataset.value; // 'over' or 'under'

    if (!key || btn.disabled) return;
    if (refusePickEdit(key)) return;

    // The game object is still needed to record the O/U line at time of pick
    const weekGames = getGamesForWeek(currentWeek);
    const game = weekGames.find(g => String(g.id) === gameId);

    // Initialize picks structure
    if (!allPicks[currentWeek]) {
        allPicks[currentWeek] = {};
    }
    if (!allPicks[currentWeek][currentPicker]) {
        allPicks[currentWeek][currentPicker] = {};
    }
    if (!allPicks[currentWeek][currentPicker][key]) {
        allPicks[currentWeek][currentPicker][key] = {};
    }

    // Get current selection
    const currentSelection = allPicks[currentWeek][currentPicker][key].overUnder;
    const isDeselecting = currentSelection === value;

    // Toggle selection
    if (isDeselecting) {
        delete allPicks[currentWeek][currentPicker][key].overUnder;
        delete allPicks[currentWeek][currentPicker][key].totalLine;
    } else {
        allPicks[currentWeek][currentPicker][key].overUnder = value;
        // Store the line at time of pick
        if (game && game.overUnder) {
            allPicks[currentWeek][currentPicker][key].totalLine = game.overUnder;
        }
    }

    liftClearedFlag(currentWeek, currentPicker);

    // Save to localStorage
    savePicksToStorage(false, false, currentWeek, currentPicker, [key]);

    // Update button states
    const otherValue = value === 'over' ? 'under' : 'over';
    const otherBtn = document.querySelector(`.ou-btn[data-game-id="${gameId}"][data-value="${otherValue}"]`);
    if (otherBtn) {
        otherBtn.classList.remove('selected');
    }

    if (isDeselecting) {
        btn.classList.remove('selected');
    } else {
        btn.classList.add('selected');
        btn.classList.add('just-selected');
        setTimeout(() => btn.classList.remove('just-selected'), 400);
    }

    // An O/U pick is part of a complete card in the playoffs, so it can change
    // whether this game may be locked.
    updateFreezeControls();

    // Update scoring summary
    renderSuperBowlSummary();
}

/**
 * Handle Blazin' 5 star toggle
 */
/** Freeze button on a game card. */
function handleFreezeClick(e) {
    e.preventDefault();
    e.stopPropagation();

    const btn = e.currentTarget;
    if (btn.disabled) return;

    const key = btn.dataset.pickKey;
    if (key) freezeGameByKey(key);
}

function handleBlazinToggle(e) {
    e.preventDefault();
    e.stopPropagation();

    // Block edits for historical seasons
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return;
    }

    // Require a picker to be selected before making picks
    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return;
    }

    const btn = e.currentTarget;
    // Must be the same key handlePickSelect writes the line pick under, or the
    // star lands on a separate entry and is lost on the next render.
    const key = btn.dataset.pickKey;

    if (!key || btn.disabled) return;
    if (refusePickEdit(key)) return;

    // Initialize picks structure
    if (!allPicks[currentWeek]) {
        allPicks[currentWeek] = {};
    }
    if (!allPicks[currentWeek][currentPicker]) {
        allPicks[currentWeek][currentPicker] = {};
    }
    if (!allPicks[currentWeek][currentPicker][key]) {
        allPicks[currentWeek][currentPicker][key] = {};
    }

    // Toggle blazin status
    const currentBlazin = allPicks[currentWeek][currentPicker][key].blazin || false;
    const newBlazin = !currentBlazin;
    allPicks[currentWeek][currentPicker][key].blazin = newBlazin;

    // Update just this button
    btn.classList.toggle('active', newBlazin);
    btn.innerHTML = `<span class="blazin-label">B5</span>${newBlazin ? '★' : '☆'}`;
    btn.title = newBlazin ? 'Remove from Blazin 5' : 'Add to Blazin 5';

    // The fifth star: keep the tally in view a while as confirmation before it
    // stops following the picker down the page. See updateBlazinProgress.
    if (newBlazin && blazinRemaining() === 0) {
        noteBlazinCompleted();
    }

    // Enable/disable the other star buttons based on the new count
    updateBlazinStarStates();
    // A star can make another card ineligible via the Blazin' allocation guard.
    updateFreezeControls();

    // Save to localStorage
    savePicksToStorage(false, false, currentWeek, currentPicker, [key]);
}

// ============================================
// PATTERN INSIGHTS ENGINE
// ============================================

/**
 * Check if a game is a primetime game (Thursday, Monday, or Sunday Night)
 */
function isPrimetimeGame(game) {
    if (!game.day || !game.time) return false;
    // Thursday Night Football
    if (game.day === 'Thursday') return true;
    // Monday Night Football
    if (game.day === 'Monday') return true;
    // Sunday Night Football (8:15 PM or 8:20 PM ET)
    if (game.day === 'Sunday' && game.time && game.time.includes('8:')) return true;
    // Saturday primetime (late games)
    if (game.day === 'Saturday' && game.time && game.time.includes('8:')) return true;
    return false;
}

/**
 * Pattern Detection Engine
 * Detects interesting picking patterns for analysis
 */
const PatternEngine = {
    /**
     * Detect all patterns for all pickers
     */
    detectAllPatterns: function() {
        const patterns = {};
        PICKERS.forEach(picker => {
            patterns[picker] = this.detectPatternsForPicker(picker);
        });
        return patterns;
    },

    /**
     * Detect patterns for a single picker
     */
    detectPatternsForPicker: function(picker) {
        return {
            teamPatterns: this.detectTeamPatterns(picker),
            primetimePattern: this.detectPrimetimePattern(picker)
        };
    },

    /**
     * Detect team-specific patterns, two for each team:
     *   - taking:  the picker's record when they took that team to cover
     *   - games:   their record in every game that team played, whichever
     *              side they took ("3-0-2 in Seahawks games")
     * A pick against the Seahawks counts toward the opponent's "taking"
     * record, so the two can disagree, and both are worth seeing.
     */
    detectTeamPatterns: function(picker) {
        const taking = {}; // { teamName: { wins, losses, pushes } }
        const games = {};
        const tally = (bucket, team, outcome) => {
            if (!bucket[team]) bucket[team] = { wins: 0, losses: 0, pushes: 0 };
            if (outcome === 'win') bucket[team].wins++;
            else if (outcome === 'loss') bucket[team].losses++;
            else bucket[team].pushes++;
        };

        // Iterate through all weeks
        for (let week = 1; week <= TOTAL_WEEKS; week++) {
            const weekGames = getGamesForWeek(week);
            const results = getResultsForWeek(week);
            const weekPicks = allPicks[week] && allPicks[week][picker];

            if (!weekGames || !results || !weekPicks) continue;

            weekGames.forEach(game => {
                const pick = getPicksForGame(weekPicks, game);
                if (!pick || !pick.line) return;

                const result = results[game.id];
                if (!result) return;

                const atsResult = atsWinnerForPick(game, pick, result);
                if (!atsResult) return;

                const outcome = pick.line === atsResult ? 'win' : (atsResult === 'push' ? 'push' : 'loss');
                const pickedTeam = pick.line === 'away' ? game.away : game.home;
                tally(taking, TEAM_NAME_MAP[pickedTeam] || pickedTeam, outcome);
                [game.away, game.home].forEach(team => tally(games, TEAM_NAME_MAP[team] || team, outcome));
            });
        }

        const patterns = [];
        const build = (bucket, kind) => Object.keys(bucket).forEach(team => {
            const stats = bucket[team];
            const total = stats.wins + stats.losses + stats.pushes;
            const percentage = total > 0 ? (stats.wins / (stats.wins + stats.losses || 1)) * 100 : 0;

            // Determine if interesting (min 3 games, notable deviation from 50%)
            const isInteresting = total >= 3 && (
                percentage <= 35 ||
                percentage >= 65 ||
                stats.wins === 0 ||
                stats.losses === 0
            );

            let sentiment = 'neutral';
            if (percentage < 40) sentiment = 'negative';
            else if (percentage > 60) sentiment = 'positive';

            let headline = `${picker} is ${stats.wins}-${stats.losses}`;
            if (stats.pushes > 0) headline += `-${stats.pushes}`;
            headline += kind === 'taking' ? ` taking the ${team}` : ` in ${team} games`;

            const slug = team.toLowerCase().replace(/[^a-z0-9]/g, '');
            patterns.push({
                id: kind === 'taking' ? `${picker.toLowerCase()}_team_${slug}` : `${picker.toLowerCase()}_games_${slug}`,
                type: 'team',
                kind,
                picker,
                team,
                wins: stats.wins,
                losses: stats.losses,
                pushes: stats.pushes,
                total,
                percentage: Math.round(percentage),
                headline,
                sentiment,
                isInteresting,
                context: { team },
                relevantTeams: [team]
            });
        });
        build(taking, 'taking');
        build(games, 'games');

        return patterns.sort((a, b) => b.total - a.total);
    },

    /**
     * Detect primetime performance pattern
     */
    detectPrimetimePattern: function(picker) {
        let wins = 0, losses = 0, pushes = 0;
        const games = [];

        // Iterate through all weeks
        for (let week = 1; week <= TOTAL_WEEKS; week++) {
            const weekGames = getGamesForWeek(week);
            const results = getResultsForWeek(week);
            const weekPicks = allPicks[week] && allPicks[week][picker];

            if (!weekGames || !results || !weekPicks) continue;

            weekGames.forEach(game => {
                if (!isPrimetimeGame(game)) return;

                const pick = getPicksForGame(weekPicks, game);
                if (!pick || !pick.line) return;

                const result = results[game.id];
                if (!result) return;

                const atsResult = atsWinnerForPick(game, pick, result);
                if (!atsResult) return;

                const outcome = pick.line === atsResult ? 'win' : (atsResult === 'push' ? 'push' : 'loss');
                if (outcome === 'win') wins++;
                else if (outcome === 'loss') losses++;
                else pushes++;

                games.push({
                    week,
                    gameId: game.id,
                    away: game.away,
                    home: game.home,
                    day: game.day,
                    time: game.time,
                    pick: pick.line,
                    outcome
                });
            });
        }

        const total = wins + losses + pushes;
        const percentage = total > 0 ? (wins / (wins + losses || 1)) * 100 : 0;

        // Interesting if 5+ games and deviation > 15% from 50%
        const isInteresting = total >= 5 && Math.abs(50 - percentage) > 15;

        let sentiment = 'neutral';
        if (percentage < 40) sentiment = 'negative';
        else if (percentage > 60) sentiment = 'positive';

        let headline = `${picker} is ${wins}-${losses}`;
        if (pushes > 0) headline += `-${pushes}`;
        headline += ` in primetime games`;

        return {
            id: `${picker.toLowerCase()}_primetime`,
            type: 'primetime',
            picker,
            wins,
            losses,
            pushes,
            total,
            percentage: Math.round(percentage),
            headline,
            sentiment,
            isInteresting,
            context: { gameType: 'primetime' },
            relevantTeams: [],
            games
        };
    }
};

/**
 * A cheap fingerprint of what PatternEngine reads - the games and results
 * loaded, and the picks - so its cache is thrown away the moment any of them
 * changes: a week of games arriving from ESPN, a result landing, a pick made.
 */
function patternDataSignature() {
    let games = 0;
    let results = 0;
    for (let week = 1; week <= TOTAL_WEEKS; week++) {
        games += (getGamesForWeek(week) || []).length;
        results += Object.keys(getResultsForWeek(week) || {}).length;
    }
    let picks = 0;
    try { picks = JSON.stringify(allPicks).length; } catch (e) { /* unchanged */ }
    return `${currentSeason}|${games}|${results}|${picks}`;
}

/**
 * Insights Manager - Caching and retrieval
 */
const InsightsManager = {
    cache: null,
    cacheTimestamp: null,
    byTeam: {},
    byType: {},
    CACHE_DURATION: 5 * 60 * 1000, // 5 minutes

    /**
     * Get all insights, regenerate if stale
     */
    getInsights: function(forceRefresh = false) {
        const now = Date.now();
        // Fresh only while the data under it is unchanged, as well as young.
        // Time alone was not enough: a page that drew Patterns while its weeks
        // were still loading cached "no patterns" and kept showing that for
        // five minutes after the games, results and picks had all arrived.
        const signature = patternDataSignature();
        if (!forceRefresh && this.cache && signature === this.cacheSignature
                && (now - this.cacheTimestamp) < this.CACHE_DURATION) {
            return this.cache;
        }

        console.log('Regenerating pattern insights...');
        this.cache = PatternEngine.detectAllPatterns();
        this.cacheTimestamp = now;
        this.cacheSignature = signature;
        this.buildIndexes();
        return this.cache;
    },

    /**
     * Build lookup indexes for quick access
     */
    buildIndexes: function() {
        this.byTeam = {};
        this.byType = {};

        Object.keys(this.cache).forEach(picker => {
            const pickerPatterns = this.cache[picker];

            // Index team patterns
            if (pickerPatterns.teamPatterns) {
                pickerPatterns.teamPatterns.forEach(pattern => {
                    // By type
                    if (!this.byType['team']) this.byType['team'] = [];
                    this.byType['team'].push(pattern);

                    // By team
                    (pattern.relevantTeams || []).forEach(team => {
                        const normalizedTeam = TEAM_NAME_MAP[team] || team;
                        if (!this.byTeam[normalizedTeam]) this.byTeam[normalizedTeam] = [];
                        this.byTeam[normalizedTeam].push(pattern);
                    });
                });
            }

            // Index primetime pattern
            if (pickerPatterns.primetimePattern) {
                if (!this.byType['primetime']) this.byType['primetime'] = [];
                this.byType['primetime'].push(pickerPatterns.primetimePattern);
            }
        });
    },

    /**
     * Get insights relevant to a specific game
     */
    getInsightsForGame: function(game) {
        this.getInsights(); // Ensure cache is fresh
        const insights = [];

        // Team insights for both teams
        [game.away, game.home].forEach(team => {
            const normalizedTeam = TEAM_NAME_MAP[team] || team;
            const teamInsights = (this.byTeam[normalizedTeam] || [])
                .filter(i => i.isInteresting);
            insights.push(...teamInsights);
        });

        // Primetime insights if applicable
        if (isPrimetimeGame(game)) {
            const primetimeInsights = (this.byType['primetime'] || [])
                .filter(i => i.isInteresting);
            insights.push(...primetimeInsights);
        }

        // Sort by most notable (negative first, then by deviation from 50%)
        return insights.sort((a, b) => {
            if (a.sentiment === 'negative' && b.sentiment !== 'negative') return -1;
            if (b.sentiment === 'negative' && a.sentiment !== 'negative') return 1;
            const marginA = Math.abs(50 - rankingScore(a));
            const marginB = Math.abs(50 - rankingScore(b));
            return marginB - marginA;
        });
    },

    /**
     * Get top insights for a picker
     */
    getTopInsightsForPicker: function(picker, limit = 5) {
        this.getInsights(); // Ensure cache is fresh
        const pickerPatterns = this.cache[picker];
        if (!pickerPatterns) return [];

        const allInsights = [
            ...(pickerPatterns.teamPatterns || []),
            pickerPatterns.primetimePattern
        ].filter(Boolean);

        return allInsights
            .filter(i => i.isInteresting)
            .sort((a, b) => {
                const marginA = Math.abs(50 - rankingScore(a));
                const marginB = Math.abs(50 - rankingScore(b));
                return marginB - marginA;
            })
            .slice(0, limit);
    },

    /**
     * Get all interesting insights
     */
    getAllInterestingInsights: function() {
        this.getInsights(); // Ensure cache is fresh
        const allInsights = [];

        Object.keys(this.cache).forEach(picker => {
            const pickerPatterns = this.cache[picker];
            if (pickerPatterns.teamPatterns) {
                allInsights.push(...pickerPatterns.teamPatterns.filter(p => p.isInteresting));
            }
            if (pickerPatterns.primetimePattern && pickerPatterns.primetimePattern.isInteresting) {
                allInsights.push(pickerPatterns.primetimePattern);
            }
        });

        return allInsights.sort((a, b) => {
            const marginA = Math.abs(50 - rankingScore(a));
            const marginB = Math.abs(50 - rankingScore(b));
            return marginB - marginA;
        });
    }
};

/**
 * Which side covered, against an explicitly supplied line.
 *
 * Takes the line rather than reading it off the game, because a pick can be
 * frozen at its own number: two players can be graded on different spreads
 * for the same game. Everything that scores a PICK goes through
 * atsWinnerForPick(); this is the shared arithmetic underneath it.
 *
 * NOTE: with a missing or non-numeric spread both comparisons are NaN and this
 * returns 'push' - a silent wrong answer, not an error. Callers must check
 * hasUsableSpread() / hasUsableLine() first on live data, where spreads arrive
 * asynchronously and may not have landed yet.
 */
function calculateATSWinnerFrom(spread, favorite, result) {
    if (!result) return null;

    // The underdog gets the points; the favourite gives them.
    const awayWithSpread = result.awayScore + (favorite === 'away' ? 0 : spread);
    const homeWithSpread = result.homeScore + (favorite === 'home' ? 0 : spread);

    if (awayWithSpread > homeWithSpread) return 'away';
    if (homeWithSpread > awayWithSpread) return 'home';
    return 'push';
}

/**
 * What everyone picked, under Make Picks in Super Bowl week. Every other week
 * had a scoring summary there until the owner had it removed (December 2026):
 * the Standings tab shows any one week's records.
 */
function renderSuperBowlSummary() {
    const isSuperBowl = currentWeek === LAST_PLAYOFF_WEEK;
    document.getElementById('super-bowl-summary')?.classList.toggle('hidden', !isSuperBowl);
    const scoringTable = document.getElementById('scoring-table');
    if (!isSuperBowl || !scoringTable) return;
    renderSuperBowlPicksSummary(scoringTable,
        getGamesForWeekAndSeason(currentWeek, currentSeason),
        getPicksForWeekAndSeason(currentWeek, currentSeason) || {},
        weeklyPicksCache[currentWeek]);
}

/**
 * Render Super Bowl picks summary - Shows what each picker has selected
 */
function renderSuperBowlPicksSummary(scoringTable, weekGames, weekPicks, cachedWeek) {
    if (weekGames.length === 0) {
        scoringTable.innerHTML = '<tbody><tr><td colspan="4" class="no-games-message">No game data available yet.</td></tr></tbody>';
        return;
    }

    const game = weekGames[0]; // Super Bowl is just one game

    let headerHtml = `
        <thead>
            <tr>
                <th>Picker</th>
                <th>Line Pick</th>
                <th>Winner</th>
                <th>Over/Under</th>
            </tr>
        </thead>
    `;

    let bodyHtml = '<tbody>';
    PICKERS.forEach(picker => {
        const pick = pickFromSources(game, weekPicks[picker], cachedWeek?.picks?.[picker]);
        // The line this pick is graded at: a locked pick keeps its own number.
        const line = lineForPick(game, pick);

        // Get line pick. The number comes through signedSpreadDisplay, so a
        // pick'em reads PK and a missing line is left off - it used to be
        // built by hand and printed "+null" and "-0".
        let atsDisplay = '-';
        if (pick.line) {
            const pickedTeam = pick.line === 'home' ? game.home : game.away;
            const spreadDisplay = signedSpreadDisplay({ ...game, ...line }, pick.line);
            atsDisplay = spreadDisplay ? `${pickedTeam} (${spreadDisplay})` : pickedTeam;
        }

        // Get winner pick
        let winnerDisplay = '-';
        if (pick.winner) {
            winnerDisplay = pick.winner === 'home' ? game.home : game.away;
        }

        // Get over/under pick
        const ouLine = hasUsableLine(line.overUnder) ? Number(line.overUnder) : (pick.totalLine || 0);
        let ouDisplay = '-';
        if (pick.overUnder && ouLine > 0) {
            ouDisplay = pick.overUnder === 'over' ? `Over ${ouLine}` : `Under ${ouLine}`;
        }

        bodyHtml += `
            <tr>
                <td style="font-weight: 600;">${picker}</td>
                <td style="font-weight: normal;">${atsDisplay}</td>
                <td style="font-weight: normal;">${winnerDisplay}</td>
                <td style="font-weight: normal;">${ouDisplay}</td>
            </tr>
        `;
    });
    bodyHtml += '</tbody>';

    scoringTable.innerHTML = headerHtml + bodyHtml;
}

/**
 * Clear current picker's picks for the current week (only unlocked games)
 */
function clearCurrentPickerPicks() {
    // Block edits for historical seasons
    if (isHistoricalSeason()) {
        showToast('Cannot edit picks for historical seasons', 'warning');
        return;
    }

    if (!currentPicker) {
        showToast('Please select a picker first', 'warning');
        return;
    }

    showConfirmModal(
        'Clear Picks',
        `Clear Week ${currentWeek} picks for ${currentPicker}? Picks for locked/completed games will be preserved.`,
        () => {
            // Save current picks for undo functionality
            const savedPicks = allPicks[currentWeek] && allPicks[currentWeek][currentPicker]
                ? JSON.parse(JSON.stringify(allPicks[currentWeek][currentPicker]))
                : {};
            const savedWeek = currentWeek;
            const savedPicker = currentPicker;
            // Only the games actually cleared get a sync line, here and on
            // undo - a locked or kicked-off pick is untouched by either.
            let clearedKeys = Object.keys(savedPicks);
            let keptPicks = false;

            if (allPicks[currentWeek] && allPicks[currentWeek][currentPicker]) {
                const games = getGamesForWeek(currentWeek);
                const preservedPicks = {};

                // Preserve picks for locked games, and for frozen ones - a
                // freeze is final, so Clear Picks must not undo it.
                games.forEach(game => {
                    const key = pickKey(game);
                    const existingPick = allPicks[currentWeek][currentPicker][key];

                    if (existingPick && (isGameLocked(game) || isPickFrozen(existingPick))) {
                        preservedPicks[key] = existingPick;
                    }
                });

                allPicks[currentWeek][currentPicker] = preservedPicks;
                clearedKeys = clearedKeys.filter(key => !(key in preservedPicks));
                keptPicks = Object.keys(preservedPicks).length > 0;
            }

            // Mark picks as intentionally cleared (prevents backup restore) -
            // but only a week with nothing left in it. The flag covers the
            // whole week, so with a started or locked pick kept, the next load
            // threw that pick away on every device, and the next save then
            // blanked it in the backup. The blank rows of the save below clear
            // the other games on their own.
            if (keptPicks) {
                if (liftClearedFlag(currentWeek, currentPicker)) {
                    syncClearedStatusToGoogleSheets(currentWeek, currentPicker, false);
                }
            } else {
                if (!clearedPicks[currentWeek]) {
                    clearedPicks[currentWeek] = {};
                }
                clearedPicks[currentWeek][currentPicker] = true;
                localStorage.setItem(CLEARED_PICKS_KEY, JSON.stringify(clearedPicks));

                // Sync cleared status to Google Sheets
                syncClearedStatusToGoogleSheets(currentWeek, currentPicker, true);
            }

            savePicksToStorage(false, false, currentWeek, currentPicker, clearedKeys);
            renderGames();
            renderSuperBowlSummary();

            // Show undo toast with 5 second window
            showUndoToast('Picks cleared', () => {
                // Restore the saved picks
                if (!allPicks[savedWeek]) {
                    allPicks[savedWeek] = {};
                }
                allPicks[savedWeek][savedPicker] = savedPicks;

                // Remove the cleared flag since we're restoring
                if (clearedPicks[savedWeek]) {
                    delete clearedPicks[savedWeek][savedPicker];
                    localStorage.setItem(CLEARED_PICKS_KEY, JSON.stringify(clearedPicks));
                    syncClearedStatusToGoogleSheets(savedWeek, savedPicker, false);
                }

                // Named explicitly: the undo can be tapped after moving on to
                // another week or picker.
                savePicksToStorage(false, false, savedWeek, savedPicker, clearedKeys);
                renderGames();
                renderSuperBowlSummary();
            });
        }
    );
}

/**
 * Reset all picks for all pickers
 */
function resetAllPicks() {
    if (confirm('Reset ALL picks for ALL pickers? This cannot be undone.')) {
        PICKERS.forEach(picker => {
            allPicks[picker] = {};
        });
        savePicksToStorage();
        renderGames();
        renderSuperBowlSummary();
    }
}

/**
 * Clear all local picks and reimport from Google Sheets
 * Run in console: clearAndReimportFromSheets()
 */
function clearAndReimportFromSheets() {
    if (confirm('Clear all local picks and reimport from Google Sheets? This will replace any picks you made locally.')) {
        // Clear localStorage
        localStorage.removeItem(PICKS_STORAGE_KEY);
        // Clear in-memory data
        allPicks = {};
        // Clear weekly cache to force re-fetch
        Object.keys(weeklyPicksCache).forEach(key => delete weeklyPicksCache[key]);
        // Reload the page to fetch fresh data from Google Sheets
        location.reload();
    }
}

/**
 * Export all picks to a text/CSV format
 */
function exportAllPicks() {
    const weekGames = getGamesForWeek(currentWeek);
    const weekPicks = allPicks[currentWeek] || {};

    let exportText = `Week ${currentWeek} Picks Export\n`;
    exportText += '='.repeat(25) + '\n\n';

    if (weekGames.length === 0) {
        exportText += 'No games data available for this week.\n';
    } else {
        PICKERS.forEach(picker => {
            exportText += `${picker}:\n`;
            exportText += '-'.repeat(40) + '\n';
            const pickerPicks = weekPicks[picker] || {};

            let completePicks = 0;
            let linePicks = 0;
            let winnerPicks = 0;

            weekGames.forEach(game => {
                const gamePicks = getPicksForGame(pickerPicks, game);
                const linePick = gamePicks.line;
                const winnerPick = gamePicks.winner;

                const lineTeam = linePick === 'away' ? game.away : linePick === 'home' ? game.home : null;
                const winnerTeam = winnerPick === 'away' ? game.away : winnerPick === 'home' ? game.home : null;

                // Calculate spread for display
                const spreadDisplay = linePick ? signedSpreadDisplay(game, linePick) : '';

                // Count picks
                if (linePick) linePicks++;
                if (winnerPick) winnerPicks++;
                if (linePick && winnerPick) completePicks++;

                exportText += `  ${game.away} @ ${game.home}\n`;
                exportText += `    Line (ATS): ${lineTeam || 'No pick'}${spreadDisplay ? ` (${spreadDisplay})` : ''}\n`;
                exportText += `    Winner:     ${winnerTeam || 'No pick'}\n`;
            });

            exportText += `\n  Summary: ${completePicks}/${weekGames.length} complete`;
            exportText += ` (Line: ${linePicks}, Winner: ${winnerPicks})\n\n`;
        });
    }

    // Create downloadable file
    const blob = new Blob([exportText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `week${currentWeek}_picks.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Copy current picker's picks to clipboard in a shareable format
 */
function copyPicksToClipboard() {
    const weekGames = getGamesForWeek(currentWeek);
    const weekPicks = allPicks[currentWeek] || {};
    const pickerPicks = weekPicks[currentPicker] || {};

    if (weekGames.length === 0) {
        showToast('No games available for this week');
        return;
    }

    let pickCount = 0;
    let text = `${currentPicker}'s Week ${currentWeek} Picks\n`;
    text += '━'.repeat(30) + '\n\n';

    weekGames.forEach(game => {
        const gamePicks = getPicksForGame(pickerPicks, game);

        if (gamePicks.line || gamePicks.winner) {
            pickCount++;
            text += `${game.away} @ ${game.home}\n`;

            if (gamePicks.line) {
                const lineTeam = gamePicks.line === 'away' ? game.away : game.home;
                const spreadStr = signedSpreadDisplay(game, gamePicks.line);
                text += spreadStr
                    ? `  ATS: ${lineTeam} (${spreadStr})\n`
                    : `  ATS: ${lineTeam}\n`;
            }

            if (gamePicks.winner) {
                const winnerTeam = gamePicks.winner === 'away' ? game.away : game.home;
                text += `  Winner: ${winnerTeam}\n`;
            }

            text += '\n';
        }
    });

    if (pickCount === 0) {
        showToast('No picks to copy');
        return;
    }

    text += `${pickCount}/${weekGames.length} games picked`;

    navigator.clipboard.writeText(text).then(() => {
        showToast('Picks copied! Ready to share.');
    }).catch(err => {
        console.error('Failed to copy:', err);
        showToast('Failed to copy picks');
    });
}

/**
 * Export all pickers' picks for the current week in WhatsApp-friendly format
 * Format: *PickerName* (bold) followed by each game on its own line
 */
function exportAllPicksToClipboard() {
    const text = exportAllPicksText();
    if (text === null) {
        showToast('No games available for this week');
        return;
    }

    navigator.clipboard.writeText(text).then(() => {
        showToast('All picks exported!', 'success');
    }).catch(err => {
        console.error('Failed to copy:', err);
        showToast('Failed to export picks');
    });
}

/**
 * The week's picks as Export All Picks copies them, or null when the week has
 * no games. Separate from the copying so the app's Admin Settings can copy it
 * and report there.
 */
function exportAllPicksText() {
    const weekGames = getGamesForWeek(currentWeek);
    const weekPicks = allPicks[currentWeek] || {};

    if (weekGames.length === 0) return null;

    const lines = [];
    const weekTitle = getWeekTitle(currentWeek, '').trim();
    lines.push(`*${weekTitle} Picks*`);
    lines.push('');

    // Loop through all pickers in alphabetical order
    PICKERS.forEach((picker, index) => {
        const pickerPicks = weekPicks[picker] || {};
        const gameLines = [];

        weekGames.forEach(game => {
            const gamePicks = getPicksForGame(pickerPicks, game);

            // Only include if there's at least a line pick
            if (gamePicks.line) {
                const parts = [];

                // Line pick with spread
                const lineTeam = gamePicks.line === 'away' ? game.away : game.home;
                // at the pick's own line: a locked pick keeps its number
                const spreadStr = signedSpreadDisplay({ ...game, ...lineForPick(game, gamePicks) }, gamePicks.line);
                parts.push(spreadStr ? `${lineTeam} (${spreadStr})` : lineTeam);

                // Winner pick
                if (gamePicks.winner) {
                    const winnerTeam = gamePicks.winner === 'away' ? game.away : game.home;
                    parts.push(`${winnerTeam} win`);
                }

                // Over/Under pick
                if (gamePicks.overUnder) {
                    parts.push(gamePicks.overUnder.charAt(0).toUpperCase() + gamePicks.overUnder.slice(1));
                }

                gameLines.push(parts.join(', '));
            }
        });

        // Add picker name with WhatsApp bold formatting
        lines.push(`*${picker}*`);

        if (gameLines.length > 0) {
            gameLines.forEach(gameLine => {
                lines.push(gameLine);
            });
        } else {
            lines.push('No picks yet');
        }

        // Add blank line between pickers (except after the last one)
        if (index < PICKERS.length - 1) {
            lines.push('');
        }
    });

    return lines.join('\n');
}

/**
 * Show a toast notification
 * @param {string} message - The message to display
 * @param {string} type - Optional type: 'success', 'error', 'warning' (default: neutral)
 */
function showToast(message, type = '') {
    // Remove existing toast if any
    const existingToast = document.querySelector('.toast');
    if (existingToast) {
        existingToast.remove();
    }

    const toast = document.createElement('div');
    toast.className = 'toast';
    if (type) {
        toast.classList.add(`toast-${type}`);
    }
    toast.textContent = message;
    document.body.appendChild(toast);

    // Trigger animation
    setTimeout(() => toast.classList.add('show'), 10);

    // Remove after delay
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 2500);
}

/**
 * Show a toast notification with an undo button
 * @param {string} message - The message to display
 * @param {Function} undoCallback - Function to call when undo is clicked
 * @param {number} duration - How long to show the toast (default 5000ms)
 */
function showUndoToast(message, undoCallback, duration = 5000) {
    // Remove existing toast if any
    const existingToast = document.querySelector('.toast');
    if (existingToast) {
        existingToast.remove();
    }

    const toast = document.createElement('div');
    toast.className = 'toast toast-undo';

    const messageSpan = document.createElement('span');
    messageSpan.textContent = message;

    const undoBtn = document.createElement('button');
    undoBtn.className = 'toast-undo-btn';
    undoBtn.textContent = 'Undo';
    undoBtn.setAttribute('aria-label', 'Undo action');

    let undoTimeoutId;
    let hideTimeoutId;

    const dismissToast = () => {
        clearTimeout(undoTimeoutId);
        clearTimeout(hideTimeoutId);
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    };

    undoBtn.addEventListener('click', () => {
        undoCallback();
        dismissToast();
        showToast('Action undone');
    });

    toast.appendChild(messageSpan);
    toast.appendChild(undoBtn);
    document.body.appendChild(toast);

    // Trigger animation
    setTimeout(() => toast.classList.add('show'), 10);

    // Remove after delay
    hideTimeoutId = setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, duration);
}

// Signature of the last payload successfully sent, per week and picker, so an
// unchanged slate is not written again. Re-renders, picker switches and
// background loads can all trigger a save without anything having changed.
const lastSyncedSignature = {};

// Every week+picker changed on this device and not yet confirmed written to the
// sheet, as { 'week|picker': version }. This is what the debounce sends.
//
// It used to send whatever currentPicker and currentWeek were when the timer
// FIRED. Pick three games, switch to another picker or tap next week inside the
// 5s, and the sync went out for the wrong slate - usually unchanged, so deduped
// to nothing - and the picks were never sent. The next load then took the sheet
// as the source of truth and they were gone. Recording the slate at the moment
// of the change is the fix; the debounce still batches a run of clicks.
//
// An entry stays until the sheet confirms the write, so a failure is retried
// rather than forgotten. It is persisted so that holds across a reload, and the
// backup loaders leave an unconfirmed slate alone: until it lands, this device
// holds the newer copy. The version is bumped on every change, and a success
// only clears the version it sent - a pick made while a write is in flight
// still goes out behind it.
//
// Localhost never sends (LOCAL_READ_ONLY), so it never queues either, and a
// queue left there from before is dropped as it loads. An entry that could
// never be confirmed kept "Saving pick…" up for good and hid the real pick
// behind whatever had been clicked while testing (December 2026).
const UNSYNCED_PICKS_KEY = `nfl_unsynced_picks_${CURRENT_SEASON}`;
if (LOCAL_READ_ONLY) {
    try { localStorage.removeItem(UNSYNCED_PICKS_KEY); } catch { /* nothing kept, then */ }
}
let unsyncedPicks = (() => {
    try {
        return JSON.parse(localStorage.getItem(UNSYNCED_PICKS_KEY)) || {};
    } catch {
        return {};
    }
})();

// Which games in each unconfirmed slate changed, for the line on their cards:
// { 'week|picker': [pickKey, ...] }, with '*' for a change to the whole slate
// (Clear Picks, an import). Display only - the sync still sends the whole week.
// A slate with no entry here (queued before this existed) counts as '*'.
const UNSYNCED_GAMES_KEY = `nfl_unsynced_games_${CURRENT_SEASON}`;
let unsyncedGames = (() => {
    try {
        const stored = JSON.parse(localStorage.getItem(UNSYNCED_GAMES_KEY)) || {};
        for (const slate of Object.keys(stored)) {
            if (!(slate in unsyncedPicks)) delete stored[slate];
        }
        return stored;
    } catch {
        return {};
    }
})();

// Backoff after a failed or deferred write, capped at the last step.
const SYNC_RETRY_MS = [15000, 30000, 60000, 120000, 300000];
let syncRetryAttempt = 0;
let syncRunning = false;
let syncAgain = false;
let syncFailureShown = false; // one warning per run of failures, not one per retry
let syncWantsToast = false;
let syncFailing = false; // the last write attempt failed; the card lines say so

function unsyncedKey(week, picker) {
    return `${week}|${picker}`;
}

function persistUnsynced() {
    try {
        localStorage.setItem(UNSYNCED_PICKS_KEY, JSON.stringify(unsyncedPicks));
        localStorage.setItem(UNSYNCED_GAMES_KEY, JSON.stringify(unsyncedGames));
    } catch (e) {
        console.warn('[Sync] Could not persist the unsynced list:', e);
    }
}

/** Is this slate changed here and not yet confirmed in the sheet? */
function isUnsynced(week, picker) {
    return unsyncedKey(week, picker) in unsyncedPicks;
}

function markUnsynced(week, picker, gameKeys = ['*']) {
    if (LOCAL_READ_ONLY || week == null || !picker) return;
    const key = unsyncedKey(week, picker);
    unsyncedPicks[key] = (unsyncedPicks[key] || 0) + 1;
    unsyncedGames[key] = [...new Set([...(unsyncedGames[key] || []), ...gameKeys])];
    persistUnsynced();
}

/** Is this game's pick changed here and not yet confirmed in the sheet? */
function isGamePendingSync(week, picker, gameKey) {
    const slate = unsyncedKey(week, picker);
    if (!(slate in unsyncedPicks)) return false;
    const games = unsyncedGames[slate];
    return !games || games.includes('*') || games.includes(gameKey);
}

/**
 * The line across the top of a game card while its pick is on its way to the
 * sheet: green while sending, amber and pulsing after a failed write, full and
 * "Pick saved" once confirmed, then gone. A pick stuck on this phone keeps its line
 * up, which is the point: in October 2026 one sat unsent overnight and nothing
 * on screen said so after the first failure toast.
 *
 * The line follows the two waits it is standing in for. The debounce is known
 * exactly, so the line runs steadily to CARD_SYNC_WAIT_PCT as it counts down.
 * A new pick restarts that countdown for everything queued, so every line
 * already running rolls back to CARD_SYNC_RESTART_PCT and fills again. The
 * write is not known - about 2s at best, 5-8s often - so the line then creeps
 * on towards CARD_SYNC_SEND_PCT, and only the sheet's confirmation fills it.
 *
 * Each line's movement is stored as a straight segment (from, to, when), not
 * read off the page, because a re-render rebuilds the cards: a rebuilt card
 * redraws its line from the segment and carries on where it was.
 */
const CARD_SYNC_WAIT_PCT = 75;
const CARD_SYNC_SEND_PCT = 95;
const CARD_SYNC_SEND_MS = 8000;
const CARD_SYNC_RESTART_PCT = 10;
const CARD_SYNC_ROLLBACK_MS = 250;
const cardSyncSegments = {};
let syncDueAt = 0;          // when the scheduled write fires
let syncSendingAt = 0;      // when the write in flight started; 0 when none is
let cardSyncRestart = false; // a new pick restarted the countdown: roll lines back

function cardSyncPct(seg, now) {
    if (now <= seg.fromAt) return seg.fromPct;
    if (now >= seg.toAt) return seg.toPct;
    return seg.fromPct + (seg.toPct - seg.fromPct) * (now - seg.fromAt) / (seg.toAt - seg.fromAt);
}

/** Where a pending line should be heading right now, as [percent, time]. */
function cardSyncTarget(current, now) {
    if (syncFailing && !syncSendingAt) return [current, now];
    if (syncSendingAt) return [Math.max(current, CARD_SYNC_SEND_PCT), syncSendingAt + CARD_SYNC_SEND_MS];
    return [Math.max(current, CARD_SYNC_WAIT_PCT), Math.max(syncDueAt, now)];
}

function drawCardSyncFill(fill, seg, now, rollback = false) {
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    clearTimeout(fill.rollbackTimer);
    if (rollback && !reduceMotion) {
        // Slide back to the restart point, then carry on from there.
        fill.style.transition = `width ${CARD_SYNC_ROLLBACK_MS}ms ease-out`;
        fill.style.width = `${seg.fromPct}%`;
        fill.rollbackTimer = setTimeout(() => drawCardSyncFill(fill, seg, Date.now()), CARD_SYNC_ROLLBACK_MS);
        return;
    }
    fill.style.transition = 'none';
    fill.style.width = `${reduceMotion ? seg.toPct : cardSyncPct(seg, now)}%`;
    const remaining = seg.toAt - now;
    if (!reduceMotion && remaining > 0) {
        void fill.offsetWidth;
        fill.style.transition = `width ${remaining}ms linear`;
        fill.style.width = `${seg.toPct}%`;
    }
}

function refreshCardSyncLines() {
    if (typeof document === 'undefined' || !document.querySelectorAll || !currentPicker) return;
    const slate = unsyncedKey(currentWeek, currentPicker);
    const now = Date.now();
    const restart = cardSyncRestart;
    cardSyncRestart = false;

    document.querySelectorAll('.game-card[data-pick-key], .started-pick-box[data-pick-key]').forEach(card => {
        const gameKey = card.dataset.pickKey;
        const id = `${slate}|${gameKey}`;
        let line = card.querySelector(':scope > .card-sync');

        if (isGamePendingSync(currentWeek, currentPicker, gameKey)) {
            let redraw = false;
            if (!line || line.classList.contains('is-done')) {
                line?.remove();
                line = document.createElement('div');
                line.className = 'card-sync';
                line.setAttribute('role', 'status');
                line.innerHTML = '<div class="card-sync-track"><div class="card-sync-fill"></div></div>'
                    + '<span class="card-sync-label"></span>';
                card.prepend(line);
                redraw = true;
            }
            const seg = cardSyncSegments[id] ||= { fromPct: 0, fromAt: now, toPct: 0, toAt: now };
            let current = cardSyncPct(seg, now);
            let startAt = now;
            const rollback = restart && current > CARD_SYNC_RESTART_PCT;
            if (rollback) {
                current = CARD_SYNC_RESTART_PCT;
                startAt = now + CARD_SYNC_ROLLBACK_MS;
            }
            const [toPct, toAt] = cardSyncTarget(current, startAt);
            if (rollback || toPct !== seg.toPct || toAt !== seg.toAt) {
                cardSyncSegments[id] = { fromPct: current, fromAt: startAt, toPct, toAt };
                redraw = true;
            }
            if (redraw) drawCardSyncFill(line.querySelector('.card-sync-fill'), cardSyncSegments[id], now, rollback);

            line.classList.toggle('is-retrying', syncFailing);
            line.querySelector('.card-sync-label').textContent =
                syncFailing ? 'Pick not saved yet · retrying' : 'Saving pick…';
        } else {
            delete cardSyncSegments[id];
            if (line && !line.classList.contains('is-done')) {
                const fill = line.querySelector('.card-sync-fill');
                fill.style.transition = 'width 0.25s ease-out';
                fill.style.width = '100%';
                line.classList.remove('is-retrying');
                line.classList.add('is-done');
                line.querySelector('.card-sync-label').textContent = 'Pick saved';
                setTimeout(() => line.classList.add('is-leaving'), 1200);
                setTimeout(() => line.remove(), 1500);
            }
        }
    });
}

function scheduleSync(delay) {
    if (pendingSyncTimeout) clearTimeout(pendingSyncTimeout);
    syncDueAt = Date.now() + delay;
    pendingSyncTimeout = setTimeout(() => {
        pendingSyncTimeout = null;
        flushPendingSync();
    }, delay);
    refreshCardSyncLines();
}

/**
 * Send every unconfirmed slate now instead of waiting out the debounce.
 * `keepalive` is for the tab being hidden, when an ordinary fetch is often
 * cancelled before it lands.
 */
async function flushPendingSync({ keepalive = false } = {}) {
    if (LOCAL_READ_ONLY) return;
    if (pendingSyncTimeout) {
        clearTimeout(pendingSyncTimeout);
        pendingSyncTimeout = null;
    }
    if (!APPS_SCRIPT_URL) return;
    if (syncRunning) {
        syncAgain = true;
        // The page is being hidden with a write still out. Waiting for it
        // means waiting on a page that may not come back: an app swiped away
        // now is gone before that write returns, and the "send again" above
        // would never run. So the queue goes out now as well. The write in
        // flight left first and reaches the sheet first, so this newer
        // snapshot lands on top of it.
        if (keepalive) sendQueuedSlates({ keepalive: true });
        return;
    }
    syncRunning = true;
    syncSendingAt = Date.now();
    refreshCardSyncLines();
    const displayToast = syncWantsToast;
    syncWantsToast = false;

    let outstanding = false;
    let failed = false;
    try {
        ({ outstanding, failed } = await sendQueuedSlates({ keepalive, displayToast }));
    } finally {
        syncRunning = false;
    }

    if (failed && !syncFailureShown) {
        syncFailureShown = true;
        showToast("Couldn't save picks to Google Sheets. They're kept on this device and will retry.", 'error');
    } else if (!outstanding && syncFailureShown) {
        syncFailureShown = false;
        showToast('Picks saved to Google Sheets');
    }

    syncSendingAt = 0;
    syncFailing = failed;
    refreshCardSyncLines();

    if (syncAgain) {
        syncAgain = false;
        scheduleSync(0);
    } else if (outstanding) {
        const delay = SYNC_RETRY_MS[Math.min(syncRetryAttempt, SYNC_RETRY_MS.length - 1)];
        syncRetryAttempt++;
        scheduleSync(delay);
    } else {
        syncRetryAttempt = 0;
    }
}

/**
 * One pass over the queue: send each unconfirmed slate, and clear the ones
 * the sheet now holds. Returns whether anything is still outstanding and
 * whether a write failed.
 *
 * As the page is hidden (`keepalive`), every slate goes out at once. One
 * after another, the second would wait on the first's reply, which a closing
 * page may not live to see; different slates are different rows, so their
 * order does not matter.
 */
async function sendQueuedSlates({ keepalive = false, displayToast = false } = {}) {
    let outstanding = false;
    let failed = false;
    const sendSlate = async ([key, version]) => {
        const cut = key.indexOf('|');
        const week = Number(key.slice(0, cut));
        const picker = key.slice(cut + 1);

        // Hidden before the sheet has been read: a whole-week snapshot is
        // not safe yet (see syncPicksToGoogleSheets), but the games changed
        // here are. This is the Thursday case - open the app, pick the one
        // game, close it inside the read - which otherwise left the pick on
        // the phone until it was next opened. The slate stays queued either
        // way, and the whole week goes out once the read lands.
        if (keepalive && !backupMergedOnce) {
            await syncPicksToGoogleSheets(false, picker, week, {
                keepalive, onlyGames: unsyncedGames[key] || ['*']
            });
            outstanding = true;
            return;
        }

        const outcome = await syncPicksToGoogleSheets(displayToast, picker, week, { keepalive });
        if (outcome === 'sent' || outcome === 'unchanged') {
            if (unsyncedPicks[key] === version) {
                delete unsyncedPicks[key];
                delete unsyncedGames[key];
            }
        } else {
            // 'deferred' (schedule not loaded) or 'failed': try again later.
            outstanding = true;
            if (outcome === 'failed') failed = true;
        }
    };

    const slates = Object.entries(unsyncedPicks);
    if (keepalive) {
        await Promise.all(slates.map(sendSlate));
    } else {
        for (const slate of slates) await sendSlate(slate);
    }
    persistUnsynced();
    return { outstanding, failed };
}

/**
 * Save picks to localStorage and queue the changed slate for the sheet.
 * @param {boolean} showSyncToast - Whether to show a toast on successful sync
 * @param {boolean} skipSync - If true, skip syncing to Google Sheets (used when loading from backup)
 * @param {string|number} week - The week that changed; the one on screen by default
 * @param {string} picker - The picker whose picks changed; the one on screen by default
 * @param {string[]} gameKeys - The games that changed, for their cards' sync line; the whole slate by default
 */
function savePicksToStorage(showSyncToast = false, skipSync = false, week = currentWeek, picker = currentPicker, gameKeys = ['*']) {
    localStorage.setItem(PICKS_STORAGE_KEY, JSON.stringify(allPicks));
    // A pick click updates its card's buttons in place, so the list on screen
    // no longer matches the last drawn one: the next renderGames must rebuild.
    gamesListHtml = null;

    // Debounce sync to Google Sheets (skip if we're just loading data)
    if (APPS_SCRIPT_URL && !skipSync) {
        markUnsynced(week, picker, gameKeys);
        // The countdown restarts for everything queued, and a fresh attempt is
        // coming whatever the last one did, so every line starts over in green.
        cardSyncRestart = true;
        syncFailing = false;
        if (showSyncToast) syncWantsToast = true;
        syncRetryAttempt = 0;
        scheduleSync(SYNC_DEBOUNCE_MS); // also starts this game's sync line
    }
}

/**
 * Sync one picker's picks for one week to Google Sheets.
 *
 * Defaults to the current picker and week. The pick UI no longer relies on
 * that: flushPendingSync() names the slate that actually changed.
 *
 * Returns 'sent' or 'unchanged' when the sheet holds this slate, 'deferred'
 * when it could not be built yet (schedule not loaded), or 'failed'.
 *
 * `onlyGames` sends just those games' rows instead of the whole week, for a
 * page hidden before the sheet has been read. It is safe where the snapshot
 * is not because the sheet folds rows one game at a time (foldPickRow, per
 * game key): a row replaces only its own game's, so a write with no other
 * game in it cannot blank one. It never claims the slate is saved - it
 * returns 'partial' on success - and leaves the cleared flag out, which
 * doPost only writes when it is a boolean. ['*'] (Clear Picks, an import)
 * has no games to name and is deferred.
 */
async function syncPicksToGoogleSheets(displayToast = true, picker = currentPicker, week = currentWeek, { keepalive = false, onlyGames = null } = {}) {
    if (LOCAL_READ_ONLY) { localReadOnlyNote(); return 'unchanged'; }
    if (!APPS_SCRIPT_URL) {
        return 'unchanged';
    }

    const weekPicks = allPicks[week]?.[picker] || {};
    const weekGames = getGamesForWeekAndSeason(week, currentSeason) || [];

    // A sync writes a SNAPSHOT of the whole week, one row per game, blank
    // where there is no pick - not just the games that currently have one.
    //
    // The Backup sheet is append-only and the reader takes the newest sync
    // batch as the client's full state. A game left out of the batch has no
    // newest row, so the reader falls back to an older one and the pick comes
    // back from the dead on the next load. Deselecting a game clears its entry
    // entirely, which is exactly the case that used to go unsent.
    //
    // So the week's schedule, not the picks object, drives the payload. Bail if
    // the schedule has not loaded: writing blanks for games we cannot see would
    // tombstone real picks.
    if (weekGames.length === 0) {
        console.warn(`[Sync] No schedule for week ${week}, skipping sync`);
        return 'deferred';
    }

    // The same goes for picks this device has not seen. Until the backup has
    // been read once, this device's copy of the week is missing everything
    // already saved from elsewhere, and the snapshot would write blanks over
    // all of it. October 2026: a pick made on a freshly opened page erased the
    // picker's own pick from the night before. Wait for the read, which merges
    // the sheet's picks around this device's changes and then sends.
    if (!backupMergedOnce && !onlyGames) {
        console.warn(`[Sync] Backup not read yet, holding week ${week} for ${picker}`);
        if (initialLoadComplete && !backupFetchInFlight) {
            backupFetchedThisSession = false;
            loadAllPicksFromBackup();
        }
        return 'deferred';
    }

    // A blank row in the snapshot is a tombstone, and foldPickRow gives a
    // frozen row precedence over any later row that lacks the freeze - so an
    // unstamped tombstone loses to the very row it is meant to retire.
    //
    // For a player that never matters: a frozen pick is read-only, so it cannot
    // be deselected and a later blank really is a stale tab. Every Cowherd pick
    // is stored frozen (that is how his own line is carried) while staying
    // editable, so without this his picks could be added but never removed -
    // a corrected week would resurrect the pick it replaced on the next load.
    //
    // Stamping his tombstones puts them in the same class as the rows they
    // replace, so the newest batch wins on timestamp as intended. The stamp is
    // taken from his own picks rather than from the clock, so an unchanged
    // payload stays byte-identical and lastSyncedSignature still dedupes it.
    const tombstoneStamp = picker === COWHERD
        ? (Object.values(weekPicks).map(p => p.frozenAt).filter(Boolean).sort().pop()
            || new Date().toISOString())
        : '';

    const knownKeys = new Set(weekGames.map(g => pickKey(g)));
    for (const storedKey of Object.keys(weekPicks)) {
        if (!knownKeys.has(storedKey)) {
            console.warn(`[Sync] Pick key with no matching game in week ${week}, not synced: ${storedKey}`);
        }
    }

    if (onlyGames?.includes('*')) return 'deferred';
    const gamesToSend = onlyGames
        ? weekGames.filter(game => onlyGames.includes(pickKey(game)))
        : weekGames;
    if (gamesToSend.length === 0) return 'deferred';

    const formattedPicks = gamesToSend.map(game => {
        const pickData = weekPicks[pickKey(game)] || {};

        // The spread columns record the line this pick is GRADED against, not
        // whatever the game currently shows - so a frozen pick carries its own
        // number into the sheet and the row stays a faithful record of it.
        // A game with no line yet must write a BLANK spread cell, not 0: 0 is a
        // real pick'em, and a fake one persisted here would be read back as a
        // line and scored as one for ever.
        const line = lineForPick(game, pickData);
        const graded = hasUsableLine(line.spread) ? Number(line.spread) : null;
        const awaySpread = graded === null ? '' : (line.favorite === 'away' ? -graded : graded);
        const homeSpread = graded === null ? '' : (line.favorite === 'home' ? -graded : graded);

        // Convert 'away'/'home' to actual team names; blank means "no pick",
        // which is what makes this row a tombstone.
        const lineTeam = pickData.line ? (pickData.line === 'away' ? game.away : game.home) : '';
        const winnerTeam = pickData.winner ? (pickData.winner === 'away' ? game.away : game.home) : '';

        return {
            gameId: pickKey(game),
            away: game.away,
            home: game.home,
            awaySpread: awaySpread,
            homeSpread: homeSpread,
            linePick: lineTeam,
            winnerPick: winnerTeam,
            blazin: pickData.blazin || false,
            overUnder: pickData.overUnder || '',
            totalLine: pickData.totalLine || '',
            frozenAt: frozenCellForPick(pickData) || tombstoneStamp
        };
    });

    // Nothing to do if this is byte-for-byte what was last written. Without
    // this, a couple of clicks a few seconds apart write the whole week twice.
    const signature = JSON.stringify(formattedPicks);
    const signatureKey = `${week}|${picker}`;
    if (!onlyGames && lastSyncedSignature[signatureKey] === signature) {
        console.log(`[Sync] Week ${week} unchanged since last sync, skipping`);
        return 'unchanged';
    }

    const payload = {
        week: toSheetWeek(week),
        picker: picker,
        picks: formattedPicks,
        // Report the flag as it actually stands, rather than asserting a
        // constant. This sync lands 5s after whatever scheduled it, so the
        // hardcoded false it used to send arrived after Clear Picks had
        // written true and switched the guard back off - the guard whose only
        // job is telling another device not to restore the week just cleared.
        //
        // Reading the flag keeps both directions right: a clear reinforces it,
        // and the pick that lifts it locally lifts it here too, so a device
        // that picks without having seen the clear still un-clears the week
        // instead of having its picks suppressed on the next load.
        cleared: Boolean(clearedPicks[week]?.[picker])
    };
    if (onlyGames) delete payload.cleared;

    console.log('[Sync] Syncing picks to Google Sheets:', payload);

    try {
        // Use worker proxy to avoid CORS issues
        const response = await fetch(`${WORKER_PROXY_URL}/sync`, {
            method: 'POST',
            // text/plain makes this a "simple" request: no CORS preflight,
            // so one round trip instead of two, and nothing for a closing
            // page's keepalive send to stall on. The body is still JSON; the
            // worker reads it as text and forwards it as application/json.
            headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
            body: JSON.stringify(payload),
            keepalive
        });

        const responseText = await response.text();
        console.log('[Sync] Response:', responseText);

        let result;
        try {
            result = JSON.parse(responseText);
        } catch (e) {
            console.error('[Sync] Failed to parse response:', e);
            if (displayToast) {
                showToast('Sync failed: Invalid response', 'error');
            }
            return 'failed';
        }

        // The Apps Script says success for the request as a whole even when
        // savePicks() refused it (no week or picker) and wrote nothing, so an
        // error reported against the picks themselves is a failure too. Only
        // an explicit error counts: requiring a row count instead would turn
        // every save into a retry, writing the week again each time, if the
        // deployed script ever replies in a different shape than the repo copy.
        const picksError = result.results?.picks?.error;
        if (result.success && !picksError && onlyGames) {
            console.log('[Sync] Sent ' + gamesToSend.length + ' changed game(s) for week ' + week + ' ahead of the backup read');
            return 'partial';
        }
        if (result.success && !picksError) {
            // Only remember it once the write actually landed, so a failure
            // retries rather than being skipped as a duplicate.
            lastSyncedSignature[signatureKey] = signature;
            console.log('[Sync] Picks synced to Google Sheets');
            if (displayToast) {
                showToast('Picks saved to Google Sheets');
            }
            return 'sent';
        }
        const failure = result.error || picksError;
        console.error('[Sync] Sync failed:', failure);
        if (displayToast) {
            showToast('Sync failed: ' + (failure || 'Unknown error'), 'error');
        }
        return 'failed';
    } catch (error) {
        console.error('[Sync] Failed to sync picks to Google Sheets:', error);
        if (displayToast) {
            showToast('Failed to sync to Google Sheets', 'error');
        }
        return 'failed';
    }
}

/**
 * Sync cleared status to Google Sheets
 * This tells the backup whether picks were intentionally cleared
 */
async function syncClearedStatusToGoogleSheets(week, picker, cleared) {
    if (LOCAL_READ_ONLY) return;
    if (!APPS_SCRIPT_URL) {
        return;
    }

    const payload = {
        week: toSheetWeek(week),
        picker: picker,
        cleared: cleared
    };

    console.log('[Sync] Syncing cleared status to Google Sheets:', payload);

    try {
        const response = await fetch(`${WORKER_PROXY_URL}/sync`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const result = await response.json();
        if (result.success) {
            console.log(`[Sync] Cleared status synced for ${picker} week ${week}: ${cleared}`);
        } else {
            console.warn('[Sync] Failed to sync cleared status:', result.error);
        }
    } catch (error) {
        console.warn('[Sync] Failed to sync cleared status:', error.message);
    }
}

/**
 * The part of a week's saved lines that may still be written to the sheet:
 * games that have not kicked off. A kicked-off game's line in the sheet is the
 * one it is graded at, and this device's copy of it can be hours old. A page
 * left open since before a line move would otherwise put the old number back
 * the next time it refreshed the later games: Bengals -6.5 at kickoff went back
 * to -7 at 2:43pm, and the two unlocked picks on it were graded a push.
 */
function spreadsStillOpen(week, weekSpreads) {
    const games = NFL_GAMES_BY_WEEK[week] || [];
    const open = {};
    Object.entries(weekSpreads || {}).forEach(([key, line]) => {
        const game = games.find(g => `${g.away.toLowerCase()}_${g.home.toLowerCase()}` === key);
        if (game && lineStillOpen(game, week)) open[key] = line;
    });
    return open;
}

/**
 * Sync spreads to Google Sheets for backup
 * This ensures spreads are preserved even if localStorage is cleared
 */
async function syncSpreadsToGoogleSheets() {
    if (LOCAL_READ_ONLY) return;
    const savedSpreads = getSavedSpreads();

    // Sync spreads for current week and next week
    const weeksToSync = [currentWeek];
    if (currentWeek < LAST_PLAYOFF_WEEK) {
        weeksToSync.push(currentWeek + 1);
    }

    for (const week of weeksToSync) {
        const weekSpreads = spreadsStillOpen(week, savedSpreads[week]);
        if (Object.keys(weekSpreads).length === 0) {
            continue;
        }

        const payload = {
            week: toSheetWeek(week),
            spreads: weekSpreads
        };

        try {
            const response = await fetch(`${WORKER_PROXY_URL}/sync`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            const result = await response.json();
            if (result.success && result.results?.spreads) {
                console.log(`[Spreads Sync] Week ${week}: ${result.results.spreads.message}`);
            }
        } catch (error) {
            console.warn(`[Spreads Sync] Failed to sync week ${week} spreads:`, error.message);
        }
    }
}

/**
 * Load spreads from Google Sheets backup.
 *
 * The sheet is authoritative for every week, future ones included. It is
 * rewritten by whichever device last hit the Odds API, so it is never older
 * than this device's own copy - and it is where a manual correction lands.
 * Future weeks used to keep the local value instead ("avoids unnecessary
 * overwrites"), which meant a line captured for next week never moved on this
 * device until it triggered an API refresh itself. That is how one screen
 * showed the pre-injury Seahawks -10 all Sunday while the sheet said -3.5.
 *
 * Returns { spreads, lastUpdated } or null if failed
 */
async function loadSpreadsFromGoogleSheets(week) {
    try {
        console.log(`[Spreads Load] Fetching spreads for week ${week} from Google Sheets...`);
        const response = await fetch(`${WORKER_PROXY_URL}/sync?action=spreads&week=${toSheetWeek(week)}`);
        const result = await response.json();

        if (result.spreads && Object.keys(result.spreads).length > 0) {
            sheetLinesRead.add(String(week));
            console.log(`[Spreads Load] Loaded ${result.count} spreads for week ${week} from Google Sheets (last updated: ${result.lastUpdated || 'unknown'})`);

            const saved = getSavedSpreads();
            if (!saved[week]) {
                saved[week] = {};
            }

            for (const [key, data] of Object.entries(result.spreads)) {
                saved[week][key] = data;
            }

            localStorage.setItem(SAVED_SPREADS_KEY, JSON.stringify(saved));
            return { spreads: result.spreads, lastUpdated: result.lastUpdated };
        }
    } catch (error) {
        console.warn(`[Spreads Load] Failed to load week ${week} spreads from Google Sheets:`, error.message);
    }
    return null;
}

/**
 * Load picks from Google Sheets backup
 * Called during initialization to restore picks if localStorage is empty for a picker
 */
async function loadPicksFromGoogleSheets(week, picker) {
    // Skip playoff weeks that have historical data - historical data is authoritative
    const weekNum = parseInt(week);
    if (weekNum >= 19 && typeof HISTORICAL_PICKS !== 'undefined' && HISTORICAL_PICKS[week]) {
        console.log(`[Picks Load] Skipping playoff week ${week} - using historical data`);
        return null;
    }

    try {
        console.log(`[Picks Load] Attempting to load picks for ${picker} week ${week} from Google Sheets...`);
        const response = await fetch(`${WORKER_PROXY_URL}/sync?action=picks&week=${toSheetWeek(week)}&picker=${encodeURIComponent(picker)}`);
        const result = await response.json();

        if (result.error) {
            console.warn(`[Picks Load] Error from Google Sheets:`, result.error);
            return null;
        }

        // Changed here and not yet written: this device holds the newer copy.
        // Checked after the fetch, since a pick can be made while it is out.
        if (isUnsynced(week, picker)) {
            console.log(`[Picks Load] ${picker} week ${week} has unsynced local changes, keeping them`);
            return null;
        }

        // Check if picks were intentionally cleared (from Google Sheets)
        if (result.cleared) {
            console.log(`[Picks Load] ${picker} week ${week} was intentionally cleared (from Google Sheets), skipping restore`);
            // Update local cleared status to match
            if (!clearedPicks[week]) {
                clearedPicks[week] = {};
            }
            clearedPicks[week][picker] = true;
            localStorage.setItem(CLEARED_PICKS_KEY, JSON.stringify(clearedPicks));
            return null;
        }

        if (result.picks && Object.keys(result.picks).length > 0) {
            console.log(`[Picks Load] Loaded ${result.count} picks for ${picker} week ${week} from Google Sheets`);

            // Merge into allPicks - prefer backup data over historical data
            if (!allPicks[week]) {
                allPicks[week] = {};
            }
            if (!allPicks[week][picker]) {
                allPicks[week][picker] = {};
            }

            for (const [rawKey, pickData] of Object.entries(result.picks)) {
                // Overwrite with backup data (backup is source of truth)
                allPicks[week][picker][normalizePickKey(rawKey)] = fromSheetPick(pickData);
            }

            // Save to localStorage for future loads (skip sync - we just loaded from backup)
            savePicksToStorage(false, true);
            return result.picks;
        } else {
            console.log(`[Picks Load] No picks found for ${picker} week ${week} in Google Sheets`);
        }
    } catch (error) {
        console.warn(`[Picks Load] Failed to load ${picker} week ${week} picks from Google Sheets:`, error.message);
    }
    return null;
}

/**
 * Load ALL picks from Google Sheets backup in one API call
 * This fetches picks for all weeks and all pickers at once
 */
/**
 * How long the page has to have gone without a picks fetch before coming back
 * to it fetches again.
 *
 * The backup is read once when the page opens, and a phone that is switched
 * away from and back to - or a home-screen shortcut - resumes that page rather
 * than loading it again. So a page opened on Thursday morning showed Thursday
 * morning's picks all weekend, and a pick Sean or Daniel made in between only
 * appeared after a forced reload, which read as the pick having failed to save.
 *
 * Five minutes rather than every return: a quick hop to another app and back
 * should not cost a sheet read, and the sheet is slow enough under load.
 */
const PICKS_REFRESH_AFTER_MS = 5 * 60 * 1000;
let lastBackupFetchAt = 0;
let backupFetchInFlight = false;
let backupMergedOnce = false; // the sheet's picks have been read and merged at least once

/**
 * The page is back on screen in a later NFL week than it was opened in: load
 * it afresh. CURRENT_NFL_WEEK is worked out once, as the page loads, and a
 * phone resumes a page rather than reloading it, so a page opened on Monday
 * night stayed on the finished week all Tuesday, with the new week not even in
 * the dropdown (reported December 2026, week 17). A reload rather than moving
 * the week along, because everything on the page is built from that constant.
 * Unsent picks are kept on the device and go out once the page is back.
 *
 * Offline it stays as it is: an old week beats a page that cannot load.
 *
 * @returns {boolean} whether the page is reloading
 */
function reloadIfWeekTurned(now = new Date()) {
    if (navigator.onLine === false) return false;
    if (calculateCurrentNFLWeek(now) === CURRENT_NFL_WEEK) return false;
    console.log('[Week] The NFL week has turned since this page was opened, reloading');
    location.reload();
    return true;
}

/**
 * Re-read the backup if the last read is older than PICKS_REFRESH_AFTER_MS.
 * Runs when the page comes back on screen. It is the same loader the page
 * opens with, so the protection for a slate this device has not finished
 * writing applies unchanged: its picks are kept and sent, not overwritten.
 *
 * @returns {boolean} whether a fetch was started
 */
function refreshPicksIfStale(now = Date.now()) {
    // Before the first load settles, boot is still doing this itself.
    if (!initialLoadComplete || backupFetchInFlight) return false;
    if (now - lastBackupFetchAt < PICKS_REFRESH_AFTER_MS) return false;
    console.log('[Picks Load] Page is back after a while, fetching picks again');
    backupFetchedThisSession = false;
    loadAllPicksFromBackup();
    return true;
}

async function loadAllPicksFromBackup() {
    // Only fetch from Google Sheets once per session to avoid excessive API calls.
    // refreshPicksIfStale() lifts this when the page returns after a while.
    if (backupFetchedThisSession) {
        console.log('[Picks Load] Backup already fetched this session, skipping');
        return;
    }

    // Mark as fetched immediately to prevent duplicate calls
    backupFetchedThisSession = true;
    lastBackupFetchAt = Date.now();
    backupFetchInFlight = true;
    console.log('[Picks Load] Starting backup fetch from Google Sheets...');

    try {
        // Ask for this season only. The sheet is never pruned, so without the
        // filter every load also downloads and parses every past season, which
        // the merge loop below then discards. An older Apps Script deployment
        // ignores the parameter and returns everything, which still works.
        const response = await fetch(
            `${WORKER_PROXY_URL}/sync?action=allpicks&season=${CURRENT_SEASON}`);
        console.log('[Picks Load] Got response, parsing JSON...');
        const result = await response.json();
        console.log('[Picks Load] Response:', result);

        if (result.error) {
            console.warn('[Picks Load] Error from Google Sheets:', result.error);
            return;
        }

        // Reset local clearedPicks to match server state exactly
        // This ensures "No" entries on server remove local "Yes" entries.
        // A slate changed here and not yet written keeps its local flag and its
        // local picks: until the write lands, this device holds the newer copy,
        // and the pending sync carries both to the sheet.
        const localCleared = clearedPicks;
        clearedPicks = {};
        for (const week in localCleared) {
            for (const picker in localCleared[week]) {
                if (isUnsynced(week, picker)) {
                    if (!clearedPicks[week]) clearedPicks[week] = {};
                    clearedPicks[week][picker] = localCleared[week][picker];
                }
            }
        }
        if (result.cleared) {
            for (const sheetWeek in result.cleared) {
                const weekNum = fromSheetWeek(sheetWeek);
                if (weekNum === null) continue; // row belongs to another season
                const week = String(weekNum);
                if (!clearedPicks[week]) {
                    clearedPicks[week] = {};
                }
                for (const picker in result.cleared[sheetWeek]) {
                    if (isUnsynced(week, picker)) continue;
                    clearedPicks[week][picker] = true;
                    // Also clear local picks to match server state
                    if (allPicks[weekNum]?.[picker]) {
                        console.log(`[Picks Load] Clearing local picks for ${picker} week ${week} (server says cleared)`);
                        delete allPicks[weekNum][picker];
                    }
                    if (allPicks[week]?.[picker]) {
                        delete allPicks[week][picker];
                    }
                }
            }
        }
        localStorage.setItem(CLEARED_PICKS_KEY, JSON.stringify(clearedPicks));
        console.log('[Picks Load] Synced clearedPicks from server:', clearedPicks);

        // Merge picks from backup into allPicks
        if (result.picks) {
            let totalPicks = 0;
            for (const sheetWeek in result.picks) {
                const weekNum = fromSheetWeek(sheetWeek);
                if (weekNum === null) continue; // row belongs to another season
                const week = String(weekNum);

                // Skip playoff weeks that have historical data - historical data is authoritative
                if (weekNum >= 19 && typeof HISTORICAL_PICKS !== 'undefined' && HISTORICAL_PICKS[week]) {
                    continue;
                }

                for (const picker in result.picks[sheetWeek]) {
                    if (isUnsynced(week, picker)) {
                        // Keep this device's changes, which are newer than the
                        // sheet, but only those: every game it has not touched
                        // takes the sheet's pick. Keeping the whole local week
                        // is what let a pick made before this read erase the
                        // rest of the week. A whole-week change (or a queue from
                        // before games were tracked) still keeps everything.
                        const changed = unsyncedGames[unsyncedKey(week, picker)];
                        if (!changed || changed.includes('*')) {
                            console.log(`[Picks Load] ${picker} week ${week} has unsynced local changes, keeping them`);
                            continue;
                        }
                        if (!allPicks[weekNum]) allPicks[weekNum] = {};
                        if (!allPicks[weekNum][picker]) allPicks[weekNum][picker] = {};
                        for (const rawKey in result.picks[sheetWeek][picker]) {
                            const key = normalizePickKey(rawKey);
                            if (changed.includes(key)) continue;
                            allPicks[weekNum][picker][key] = fromSheetPick(result.picks[sheetWeek][picker][rawKey]);
                            totalPicks++;
                        }
                        console.log(`[Picks Load] ${picker} week ${week}: kept ${changed.length} unsynced game(s), took the rest from the sheet`);
                        continue;
                    }

                    // Skip if user intentionally cleared picks for this week/picker
                    if (clearedPicks[week]?.[picker]) {
                        console.log(`[Picks Load] ${picker} week ${week} was cleared, skipping`);
                        continue;
                    }

                    if (!allPicks[weekNum]) {
                        allPicks[weekNum] = {};
                    }
                    if (!allPicks[weekNum][picker]) {
                        allPicks[weekNum][picker] = {};
                    }

                    // Overwrite with backup data (backup is source of truth).
                    // Keys are re-normalized because the sheet builds them from
                    // raw team names without going through TEAM_NAME_MAP.
                    for (const rawKey in result.picks[sheetWeek][picker]) {
                        const key = normalizePickKey(rawKey);
                        allPicks[weekNum][picker][key] = fromSheetPick(result.picks[sheetWeek][picker][rawKey]);
                        totalPicks++;
                    }
                }
            }
            console.log(`[Picks Load] Loaded ${totalPicks} picks across ${result.weekCount} weeks from Google Sheets backup`);

            // Save to localStorage (skip sync - we just loaded from backup)
            savePicksToStorage(false, true);
        } else {
            console.log('[Picks Load] No picks in response');
        }
        backupMergedOnce = true;

    } catch (error) {
        console.error('[Picks Load] Failed to load picks from Google Sheets backup:', error);
    } finally {
        backupFetchInFlight = false;
    }

    // Anything left unconfirmed by an earlier visit - a failed write, or a tab
    // closed inside the debounce - goes out now rather than waiting for the
    // next pick. A slate whose schedule is not in yet defers and retries.
    // If the sheet has never been read, sending would be held anyway, so wait
    // out the retry backoff instead: the held send asks for the read again,
    // and going straight back round would hammer a sheet that is not answering.
    if (Object.keys(unsyncedPicks).length > 0) {
        scheduleSync(backupMergedOnce ? 0
            : SYNC_RETRY_MS[Math.min(syncRetryAttempt, SYNC_RETRY_MS.length - 1)]);
    }

    // Draw what landed, rather than leaving it sitting in memory until the
    // slowest of the background loads settles. This is the only source for a
    // pick made anywhere but this browser - all of Cowherd’s, on every device
    // but the one they were typed into - so the wait was the difference
    // between his five being up and the panel looking empty.
    //
    // Not gated on having merged anything: a week the sheet has cleared is
    // also news. Guarded on initialLoadComplete because changeWeek() awaits
    // this before its own render during boot.
    if (initialLoadComplete) renderActiveTab();
}

/**
 * Results the sheet sent for a week whose schedule had not loaded yet, kept by
 * matchup key until it has.
 *
 * NFL_RESULTS_BY_WEEK is keyed by game id, so a result can only be filed once
 * its week's games exist. The sheet read and the schedule preload run
 * concurrently, so for a past week the results usually arrive first - and they
 * used to be dropped on the floor, which left backfillResults() believing the
 * sheet held nothing and rewriting a whole week of results on every page load.
 */
let pendingSheetResults = {};

/**
 * File one result from the sheet against its game, or park it until the week's
 * schedule is in.
 *
 * @returns {boolean} whether it was filed
 */
function fileSheetResult(week, rawKey, data, games = getGamesForWeek(week)) {
    // normalizePickKey/pickKey, not a raw toLowerCase comparison: the Apps
    // Script composes its key from the team-name columns without going through
    // TEAM_NAME_MAP, so an alias on either side would never match.
    const gameKey = normalizePickKey(rawKey);
    const game = (games || []).find(g => pickKey(g) === gameKey);

    if (!game) {
        if (!pendingSheetResults[week]) pendingSheetResults[week] = {};
        pendingSheetResults[week][gameKey] = data;
        return false;
    }

    if (!NFL_RESULTS_BY_WEEK[week]) NFL_RESULTS_BY_WEEK[week] = {};
    NFL_RESULTS_BY_WEEK[week][game.id] = {
        winner: data.winner,
        awayScore: data.awayScore,
        homeScore: data.homeScore
    };
    if (pendingSheetResults[week]) delete pendingSheetResults[week][gameKey];
    return true;
}

/**
 * File everything that was parked, now that more schedules are loaded.
 *
 * Must run before backfillResults(), which works out what the sheet is missing
 * from what has been filed.
 */
function applyPendingSheetResults() {
    let filed = 0;
    for (const week of Object.keys(pendingSheetResults)) {
        const weekNum = Number(week);
        const games = getGamesForWeek(weekNum);
        if (!games || games.length === 0) continue;
        for (const [gameKey, data] of Object.entries(pendingSheetResults[week])) {
            if (fileSheetResult(weekNum, gameKey, data, games)) filed++;
        }
    }
    if (filed > 0) {
        console.log(`[Results Load] Filed ${filed} parked result(s) once their schedules loaded`);
    }
    return filed;
}

/**
 * Load ALL results from Google Sheets backup in one API call
 * This fetches results for all weeks at once and merges into NFL_RESULTS_BY_WEEK
 */
async function loadAllResultsFromBackup() {
    // Only fetch from Google Sheets once per session
    if (resultsFetchedThisSession) {
        console.log('[Results Load] Results already fetched this session, skipping');
        return;
    }

    resultsFetchedThisSession = true;
    console.log('[Results Load] Starting results fetch from Google Sheets...');

    try {
        const response = await fetch(`${WORKER_PROXY_URL}/sync?action=allresults`);
        const result = await response.json();

        if (result.error) {
            console.warn('[Results Load] Error from Google Sheets:', result.error);
            return;
        }

        if (result.results && Object.keys(result.results).length > 0) {
            let totalResults = 0;
            let parked = 0;
            for (const sheetWeek in result.results) {
                const weekNum = fromSheetWeek(sheetWeek);
                if (weekNum === null) continue; // row belongs to another season

                // Hoisted: the lookup used to rebuild the week's game list once
                // per result row.
                const games = getGamesForWeek(weekNum);

                for (const gameKey in result.results[sheetWeek]) {
                    // Parked rather than discarded when the week's schedule is
                    // not in yet; applyPendingSheetResults() files it after.
                    if (fileSheetResult(weekNum, gameKey, result.results[sheetWeek][gameKey], games)) {
                        totalResults++;
                    } else {
                        parked++;
                    }
                }
            }
            const parkedNote = parked > 0 ? `, ${parked} awaiting their schedules` : '';
            console.log(`[Results Load] Loaded ${totalResults} results across ${result.weekCount} weeks from Google Sheets backup${parkedNote}`);
        } else {
            console.log('[Results Load] No results in response');
        }
    } catch (error) {
        console.error('[Results Load] Failed to load results from Google Sheets backup:', error);
    }

    // Same reason as the picks load: draw it now rather than when the slowest
    // sibling in the background block settles. Results are not cached locally,
    // so every load starts with none of them - which is what keeps Cowherd out
    // of the Blazin’ 5 table, since cowherdBelongsIn() wants a scored pick and
    // an unscored season gives him none.
    if (initialLoadComplete) renderActiveTab();
}

/**
 * Sync game results to Google Sheets when games finish
 * @param {number} week - The week number
 * @param {string} source - Source of the results (e.g., 'ESPN')
 */
/**
 * Persist any newly final results for one week. Called as live scores refresh,
 * so a game is written to the sheet within a poll of going final.
 */
async function syncResultsToGoogleSheets(week, source = 'ESPN') {
    if (!APPS_SCRIPT_URL) return 0;
    return postResultsToSheet(week, unstoredResultsForWeek(week), source);
}

/**
 * Load picks from localStorage
 */
function loadPicksFromStorage() {
    const saved = localStorage.getItem(PICKS_STORAGE_KEY);
    if (saved) {
        try {
            const parsed = JSON.parse(saved);

            // Check if it's the new week-based format (keys are numbers) or old format (keys are picker names)
            const keys = Object.keys(parsed);
            const isNewFormat = keys.length > 0 && !isNaN(parseInt(keys[0]));

            if (isNewFormat) {
                // New format: { week: { picker: { gameId: picks } } }
                Object.keys(parsed).forEach(week => {
                    const weekNum = parseInt(week);
                    // Skip playoff weeks that have historical data - historical data is authoritative
                    // This means games are complete and results are final
                    if (weekNum >= 19 && typeof HISTORICAL_PICKS !== 'undefined' && HISTORICAL_PICKS[week]) {
                        return;
                    }
                    if (!allPicks[weekNum]) {
                        allPicks[weekNum] = {};
                    }
                    Object.keys(parsed[week]).forEach(picker => {
                        // Cowherd's come from the backup, except a week whose
                        // save has not landed: this is then the only copy, and
                        // without it the retry sends blanks over his five.
                        if (PICKERS.includes(picker) || (picker === COWHERD && isUnsynced(weekNum, picker))) {
                            allPicks[weekNum][picker] = parsed[week][picker];
                        }
                    });
                });
            } else {
                // Old format: { picker: { gameId: picks } } - migrate to week 15
                PICKERS.forEach(picker => {
                    if (parsed[picker]) {
                        if (!allPicks[15]) {
                            allPicks[15] = {};
                        }
                        allPicks[15][picker] = {};
                        Object.keys(parsed[picker]).forEach(gameId => {
                            const pick = parsed[picker][gameId];
                            if (typeof pick === 'string') {
                                allPicks[15][picker][gameId] = { line: pick };
                            } else if (typeof pick === 'object' && pick !== null) {
                                allPicks[15][picker][gameId] = pick;
                            }
                        });
                    }
                });
                // Save migrated data (no toast, skip sync for migration)
                savePicksToStorage(false, true);
            }
        } catch (e) {
            console.error('Failed to load picks from storage, clearing...', e);
            localStorage.removeItem(PICKS_STORAGE_KEY);
        }
    }
}

/**
 * Show loading state with skeleton screens
 */
function showLoadingState() {
    const loadingState = document.getElementById('loading-state');
    const skeletonGames = document.getElementById('skeleton-games');
    const skeletonLeaderboard = loadingState?.querySelector('.skeleton-leaderboard');

    if (loadingState) {
        loadingState.classList.remove('hidden');

        // Show appropriate skeleton based on active tab
        if (currentCategory === 'make-picks') {
            if (skeletonGames) skeletonGames.style.display = 'grid';
            if (skeletonLeaderboard) skeletonLeaderboard.style.display = 'none';
        } else {
            if (skeletonGames) skeletonGames.style.display = 'none';
            if (skeletonLeaderboard) skeletonLeaderboard.style.display = 'grid';
        }

        // Reset progress
        updateLoadingProgress(0, 'Loading dashboard data...');
    }
}

/**
 * Update loading progress indicator
 * @param {number} percent - Progress percentage (0-100)
 * @param {string} message - Status message to display
 */
function updateLoadingProgress(percent, message) {
    const progressFill = document.getElementById('loading-progress-fill');
    const progressText = document.getElementById('loading-progress-text');

    if (progressFill) {
        progressFill.style.width = `${percent}%`;
    }
    if (progressText && message) {
        progressText.textContent = message;
    }
}

/**
 * Hide loading state
 */
function hideLoadingState() {
    const loadingState = document.getElementById('loading-state');
    if (loadingState) {
        // Complete the progress bar before hiding
        updateLoadingProgress(100, 'Ready!');

        // Brief delay to show completion, then hide
        setTimeout(() => {
            loadingState.classList.add('hidden');
        }, 200);
    }
}

/**
 * Show error state
 */
function showErrorState(message) {
    hideLoadingState();
    const errorState = document.getElementById('error-state');
    const errorMessage = document.getElementById('error-message');
    if (errorState) {
        errorState.classList.remove('hidden');
        if (errorMessage && message) {
            errorMessage.textContent = message;
        }
    }
}

/**
 * Hide error state
 */
function hideErrorState() {
    const errorState = document.getElementById('error-state');
    if (errorState) {
        errorState.classList.add('hidden');
    }
}

/**
 * Get the maximum week that can be navigated to
 * This is either CURRENT_NFL_WEEK or the next week if all current games are complete
 */
function getMaxNavigableWeek() {
    let maxWeek = Math.min(CURRENT_NFL_WEEK, LAST_PLAYOFF_WEEK);

    // If all games in the date-based current week are complete, allow navigation to next week
    if (areAllGamesCompleted(CURRENT_NFL_WEEK) && CURRENT_NFL_WEEK < LAST_PLAYOFF_WEEK) {
        maxWeek = Math.min(CURRENT_NFL_WEEK + 1, LAST_PLAYOFF_WEEK);
    }

    return maxWeek;
}

/**
 * Update week UI after navigation
 */
function updateWeekUI() {
    const weekDropdown = document.getElementById('week-dropdown');
    if (weekDropdown) weekDropdown.value = currentWeek;

    const picksWeekNum = document.getElementById('picks-week-num');
    if (picksWeekNum) picksWeekNum.textContent = getWeekTitle(currentWeek, 'Picks');

    renderGames();
    renderSuperBowlSummary();
}

/**
 * Show confirmation modal
 */
let modalConfirmCallback = null;
let modalDontShowKey = null;

/**
 * @param {object} [options]
 * @param {string} [options.confirmLabel] text for the confirm button
 * @param {string} [options.dontShowKey] localStorage key for a
 *        "Don't show this again" checkbox. Omit it and the checkbox is hidden.
 */
function showConfirmModal(title, message, onConfirm, options = {}) {
    const modal = document.getElementById('confirm-modal');
    const modalTitle = document.getElementById('modal-title');
    const modalMessage = document.getElementById('modal-message');
    if (!modal || !modalTitle || !modalMessage) return false;

    modalTitle.textContent = title;
    modalMessage.textContent = message;

    const confirmBtn = document.getElementById('modal-confirm-btn');
    if (confirmBtn) confirmBtn.textContent = options.confirmLabel || 'Confirm';

    // The checkbox is shared, so it has to be reset every time or a previous
    // dialog's tick would silently apply to this one.
    const row = document.getElementById('modal-dont-show-row');
    const box = document.getElementById('modal-dont-show');
    modalDontShowKey = options.dontShowKey || null;
    if (box) box.checked = false;
    if (row) row.classList.toggle('hidden', !modalDontShowKey);

    modalConfirmCallback = onConfirm;
    modal.classList.add('show');
    return true;
}

const SUPPRESSED_CONFIRMS_KEY = 'nfl_suppressed_confirms';

/** Has the user ticked "don't show this again" for this dialog? */
function isConfirmSuppressed(key) {
    if (!key) return false;
    try {
        const raw = localStorage.getItem(SUPPRESSED_CONFIRMS_KEY);
        return Boolean(raw && JSON.parse(raw)[key]);
    } catch (e) {
        return false;
    }
}

function suppressConfirm(key) {
    if (!key) return;
    try {
        const raw = localStorage.getItem(SUPPRESSED_CONFIRMS_KEY);
        const map = raw ? JSON.parse(raw) : {};
        map[key] = true;
        localStorage.setItem(SUPPRESSED_CONFIRMS_KEY, JSON.stringify(map));
    } catch (e) {
        console.warn('[Confirm] Could not save preference:', e);
    }
}

/**
 * Ask the user to confirm something, then run onConfirm.
 *
 * Uses the in-page modal, which is what carries the "don't show this again"
 * checkbox. Falls back to the native confirm() when the modal markup is not
 * present, so the flow still works if the dialog is missing.
 *
 * Returns true if onConfirm ran synchronously, false if it was deferred to the
 * modal or declined.
 */
function requestConfirmation(title, message, options, onConfirm) {
    if (options && options.dontShowKey && isConfirmSuppressed(options.dontShowKey)) {
        onConfirm();
        return true;
    }
    if (showConfirmModal(title, message, onConfirm, options)) {
        return false;
    }
    if (confirm(`${title}\n\n${message}`)) {
        onConfirm();
        return true;
    }
    return false;
}

function hideConfirmModal() {
    const modal = document.getElementById('confirm-modal');
    if (modal) {
        modal.classList.remove('show');
    }
    modalConfirmCallback = null;
    modalDontShowKey = null;
}

function setupConfirmModal() {
    document.getElementById('modal-cancel-btn')?.addEventListener('click', hideConfirmModal);
    document.getElementById('modal-confirm-btn')?.addEventListener('click', () => {
        // Only remember the preference when the action is actually confirmed -
        // ticking the box and then cancelling should not suppress anything.
        const box = document.getElementById('modal-dont-show');
        if (modalDontShowKey && box?.checked) {
            suppressConfirm(modalDontShowKey);
        }
        if (modalConfirmCallback) {
            modalConfirmCallback();
        }
        hideConfirmModal();
    });

    // Close on overlay click
    document.getElementById('confirm-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'confirm-modal') {
            hideConfirmModal();
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            const modal = document.getElementById('confirm-modal');
            if (modal && modal.classList.contains('show')) {
                hideConfirmModal();
            }
        }
    });
}

/**
 * Setup first-visit onboarding overlay
 */
function setupOnboarding() {
    const ONBOARDING_KEY = 'nfl-picks-onboarding-seen';
    const overlay = document.getElementById('onboarding-overlay');
    const closeBtn = document.getElementById('onboarding-close-btn');
    const dontShowCheckbox = document.getElementById('onboarding-dont-show');

    if (!overlay || !closeBtn) return;

    // Check if user has seen onboarding before
    const hasSeenOnboarding = localStorage.getItem(ONBOARDING_KEY) === 'true';

    if (!hasSeenOnboarding) {
        // Show onboarding after a brief delay to let page load
        setTimeout(() => {
            overlay.classList.add('show');
        }, 500);
    }

    // Close button handler
    closeBtn.addEventListener('click', () => {
        overlay.classList.remove('show');

        // Save preference if checkbox is checked
        if (dontShowCheckbox && dontShowCheckbox.checked) {
            localStorage.setItem(ONBOARDING_KEY, 'true');
        }
    });

    // Close on overlay click (outside modal)
    overlay.addEventListener('click', (e) => {
        if (e.target === overlay) {
            overlay.classList.remove('show');
            if (dontShowCheckbox && dontShowCheckbox.checked) {
                localStorage.setItem(ONBOARDING_KEY, 'true');
            }
        }
    });

    // Close on Escape key
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && overlay.classList.contains('show')) {
            overlay.classList.remove('show');
            if (dontShowCheckbox && dontShowCheckbox.checked) {
                localStorage.setItem(ONBOARDING_KEY, 'true');
            }
        }
    });
}

/**
 * Export picks to JSON file
 */
function exportPicks() {
    const data = {
        exportDate: new Date().toISOString(),
        picks: allPicks
    };

    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nfl-picks-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    showToast('Picks exported successfully');
}

/**
 * Import picks from JSON file
 */
function importPicks(file) {
    const reader = new FileReader();
    reader.onload = (e) => {
        try {
            const data = JSON.parse(e.target.result);
            if (data.picks) {
                // Merge imported picks with existing
                Object.keys(data.picks).forEach(week => {
                    if (!allPicks[week]) allPicks[week] = {};
                    Object.keys(data.picks[week]).forEach(picker => {
                        if (!allPicks[week][picker]) allPicks[week][picker] = {};
                        Object.assign(allPicks[week][picker], data.picks[week][picker]);
                    });
                });
                savePicksToStorage();
                renderGames();
                renderSuperBowlSummary();
                showToast('Picks imported successfully');
            } else {
                showToast('Invalid file format');
            }
        } catch (err) {
            showToast('Failed to import picks');
            console.error('Import error:', err);
        }
    };
    reader.readAsText(file);
}

function setupExportImport() {
    document.getElementById('export-picks-btn')?.addEventListener('click', exportPicks);
    document.getElementById('import-picks-btn')?.addEventListener('click', () => {
        document.getElementById('import-file-input')?.click();
    });
    document.getElementById('import-file-input')?.addEventListener('change', (e) => {
        if (e.target.files[0]) {
            importPicks(e.target.files[0]);
            e.target.value = ''; // Reset for next import
        }
    });
}


/**
 * Setup retry button for error state
 */
function setupRetryButton() {
    document.getElementById('retry-btn')?.addEventListener('click', () => {
        hideErrorState();
        showLoadingState();
        loadFromGoogleSheets();
    });
}

/**
 * Collapsible Sections
 * Allows users to collapse/expand chart and insight sections
 */
const COLLAPSED_SECTIONS_KEY = 'collapsedSections';

function getCollapsedSections() {
    try {
        const saved = localStorage.getItem(COLLAPSED_SECTIONS_KEY);
        return saved ? JSON.parse(saved) : {};
    } catch (e) {
        return {};
    }
}

function saveCollapsedSections(sections) {
    localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify(sections));
}

function toggleSection(sectionId) {
    const section = document.querySelector(`[data-section="${sectionId}"]`);
    if (!section) return;

    const isCollapsed = section.classList.toggle('collapsed');

    // Update icon
    const icon = section.querySelector('.collapse-toggle-icon');
    if (icon) {
        icon.textContent = isCollapsed ? '+' : '−';
    }

    // Save state to localStorage. Both states, not just the collapsed one:
    // deleting the key left a section that starts collapsed in its markup
    // unable to be opened for good, since the next load would find nothing
    // saved and fall back to the markup again.
    const collapsedSections = getCollapsedSections();
    collapsedSections[sectionId] = isCollapsed;
    saveCollapsedSections(collapsedSections);
}

function initCollapsibleSections() {
    const collapsedSections = getCollapsedSections();

    // Apply saved states, opening as well as closing: a section whose markup
    // starts it collapsed has to be able to stay open once it is opened.
    // Anything with nothing saved keeps whatever its markup says.
    Object.entries(collapsedSections).forEach(([sectionId, isCollapsed]) => {
        const section = document.querySelector(`[data-section="${sectionId}"]`);
        if (!section) return;

        section.classList.toggle('collapsed', Boolean(isCollapsed));
        const icon = section.querySelector('.collapse-toggle-icon');
        if (icon) {
            icon.textContent = isCollapsed ? '+' : '\u2212';
        }
    });
}

/**
 * Pull to Refresh
 * Mobile gesture to refresh live scores
 */
function setupPullToRefresh() {
    const pullIndicator = document.getElementById('pull-to-refresh');
    if (!pullIndicator) return;

    // Only enable on touch devices
    if (!('ontouchstart' in window)) return;

    const textEl = pullIndicator.querySelector('.pull-to-refresh-text');
    const PULL_THRESHOLD = 80; // Pixels to pull before refresh triggers
    const MAX_PULL = 120; // Maximum pull distance

    let startY = 0;
    let currentY = 0;
    let isPulling = false;
    let isRefreshing = false;

    function canPull() {
        // Only allow pull when at top of page - and never under an open popup,
        // where a downward drag is scrolling the popup, not the page.
        return window.scrollY <= 0 && !document.querySelector('.modal-overlay.show');
    }

    function handleTouchStart(e) {
        if (isRefreshing || !canPull()) return;
        startY = e.touches[0].clientY;
        isPulling = false;
    }

    function handleTouchMove(e) {
        if (isRefreshing) return;

        currentY = e.touches[0].clientY;
        const pullDistance = currentY - startY;

        // Only pull when scrolled to top and pulling down
        if (pullDistance > 0 && canPull()) {
            // Prevent default only when we're actually pulling
            if (pullDistance > 10) {
                e.preventDefault();
                isPulling = true;

                // Apply resistance to pull
                const resistedPull = Math.min(pullDistance * 0.5, MAX_PULL);

                pullIndicator.classList.add('pulling');
                pullIndicator.style.setProperty('--pull-height', `${resistedPull}px`);

                // Update text and state based on pull distance
                if (resistedPull >= PULL_THRESHOLD) {
                    pullIndicator.classList.add('ready');
                    if (textEl) textEl.textContent = 'Release to refresh';
                } else {
                    pullIndicator.classList.remove('ready');
                    if (textEl) textEl.textContent = 'Pull to refresh';
                }
            }
        }
    }

    function handleTouchEnd() {
        if (isRefreshing) return;

        const pullDistance = currentY - startY;
        const resistedPull = Math.min(pullDistance * 0.5, MAX_PULL);

        if (isPulling && resistedPull >= PULL_THRESHOLD) {
            // Trigger refresh
            triggerRefresh();
        } else {
            // Reset without refresh
            resetPullIndicator();
        }

        isPulling = false;
        startY = 0;
        currentY = 0;
    }

    async function triggerRefresh() {
        isRefreshing = true;
        pullIndicator.classList.remove('pulling', 'ready');
        pullIndicator.classList.add('refreshing');
        pullIndicator.style.removeProperty('--pull-height');
        if (textEl) textEl.textContent = 'Refreshing...';

        try {
            // Refresh live scores
            await fetchLiveScores();
            renderGames();
            renderSuperBowlSummary();

            // Show success briefly
            if (textEl) textEl.textContent = 'Updated!';
            await new Promise(resolve => setTimeout(resolve, 500));
        } catch (error) {
            console.error('Pull to refresh failed:', error);
            if (textEl) textEl.textContent = 'Refresh failed';
            await new Promise(resolve => setTimeout(resolve, 1000));
        }

        resetPullIndicator();
        isRefreshing = false;
    }

    function resetPullIndicator() {
        pullIndicator.classList.remove('pulling', 'ready', 'refreshing');
        pullIndicator.style.removeProperty('--pull-height');
        if (textEl) textEl.textContent = 'Pull to refresh';
    }

    // Add touch listeners with passive: false for touchmove to allow preventDefault
    document.addEventListener('touchstart', handleTouchStart, { passive: true });
    document.addEventListener('touchmove', handleTouchMove, { passive: false });
    document.addEventListener('touchend', handleTouchEnd, { passive: true });
}

// Initialize when DOM is ready
/**
 * Publish the sticky tab bar's height as --tabs-height, so anything that parks
 * under it (the Blazin' 5 counter) lands flush instead of guessing at a number
 * that changes with the viewport. On a phone the bar is at the bottom, and it is
 * the room the page leaves for it.
 */
function trackTabsHeight() {
    const tabs = document.querySelector('.category-tabs');
    if (!tabs) return;

    const measure = () => {
        const height = Math.round(tabs.getBoundingClientRect().height);
        if (height > 0) document.documentElement.style.setProperty('--tabs-height', height + 'px');
    };

    measure();
    if (typeof ResizeObserver === 'function') {
        new ResizeObserver(measure).observe(tabs);
    } else {
        window.addEventListener('resize', measure);
    }
}

document.addEventListener('DOMContentLoaded', init);

/**
 * Export current data to historical-data.js format
 * Call this from the browser console after data loads: exportHistoricalData()
 */
window.exportHistoricalData = function() {
    const output = {
        games: {},
        results: {},
        picks: {}
    };

    // Export games
    for (let week = 1; week <= 18; week++) {
        const games = NFL_GAMES_BY_WEEK[week];
        if (games && games.length > 0) {
            output.games[week] = games.map(g => ({
                id: g.id,
                away: g.away,
                home: g.home,
                // null, not 0: an archived season must not come back with its
                // missing lines indistinguishable from its pick'ems.
                spread: hasUsableLine(g.spread) ? Number(g.spread) : null,
                favorite: hasUsableLine(g.spread) ? (g.favorite || null) : null,
                // The Record Book orders games by kickoff to count streaks.
                ...(g.kickoff ? { kickoff: g.kickoff } : {}),
                ...(Number(g.overUnder) > 0 ? { overUnder: Number(g.overUnder) } : {})
            }));
        }
    }

    // Export results
    for (let week = 1; week <= 18; week++) {
        const results = NFL_RESULTS_BY_WEEK[week];
        if (results && Object.keys(results).length > 0) {
            output.results[week] = {};
            for (const gameId in results) {
                const r = results[gameId];
                output.results[week][gameId] = {
                    awayScore: r.awayScore,
                    homeScore: r.homeScore,
                    winner: r.winner
                };
            }
        }
    }

    // Export picks (merge allPicks and weeklyPicksCache)
    for (let week = 1; week <= 18; week++) {
        output.picks[week] = {};

        // Cowherd included: his picks are stored like anyone else's, and a
        // snapshot without them loses the week's Blazin' 5 opposition.
        PICKERS_WITH_COWHERD.forEach(picker => {
            const pickerPicks = allPicks[week]?.[picker] || {};
            const cachedPicks = weeklyPicksCache[week]?.picks?.[picker] || {};

            // Merge both sources
            const mergedPicks = {};

            // First add from allPicks
            for (const gameId in pickerPicks) {
                const pick = pickerPicks[gameId];
                mergedPicks[gameId] = {
                    line: pick.line,
                    winner: pick.winner
                };
                // This export is a field whitelist, so anything not copied here
                // is lost when the season is archived.
                if (pick.overUnder) mergedPicks[gameId].overUnder = pick.overUnder;
                if (pick.totalLine) mergedPicks[gameId].totalLine = pick.totalLine;
                if (pick.frozenAt) {
                    mergedPicks[gameId].frozenAt = pick.frozenAt;
                    mergedPicks[gameId].frozenSpread = pick.frozenSpread;
                    mergedPicks[gameId].frozenFavorite = pick.frozenFavorite;
                    if (pick.frozenOverUnder !== undefined) {
                        mergedPicks[gameId].frozenOverUnder = pick.frozenOverUnder;
                    }
                }
                if (pick.blazin) {
                    mergedPicks[gameId].blazin = true;
                    if (pick.blazinTeam) mergedPicks[gameId].blazinTeam = pick.blazinTeam;
                }
            }

            // Then merge from cache (may have blazin info)
            for (const gameId in cachedPicks) {
                const pick = cachedPicks[gameId];
                if (!mergedPicks[gameId]) {
                    mergedPicks[gameId] = {
                        line: pick.line,
                        winner: pick.winner
                    };
                }
                if (pick.blazin) {
                    mergedPicks[gameId].blazin = true;
                    if (pick.blazinTeam) mergedPicks[gameId].blazinTeam = pick.blazinTeam;
                }
            }

            if (Object.keys(mergedPicks).length > 0) {
                output.picks[week][picker] = mergedPicks;
            }
        });
    }

    // Generate JavaScript code
    let jsCode = `// In-season snapshot of the ${CURRENT_SEASON} season's games/results/picks.
// Auto-generated with exportHistoricalData() on ${new Date().toISOString().split('T')[0]}
// HISTORICAL_DATA_SEASON lets app.js clear this data automatically once the season rolls over.

const HISTORICAL_DATA_SEASON = ${CURRENT_SEASON};

const HISTORICAL_GAMES = ${JSON.stringify(output.games, null, 4)};

const HISTORICAL_RESULTS = ${JSON.stringify(output.results, null, 4)};

const HISTORICAL_PICKS = ${JSON.stringify(output.picks, null, 4)};

// Note: The merge logic is now handled directly in app.js
// Historical data is merged when app.js loads (before init())
`;

    console.log('=== COPY EVERYTHING BELOW THIS LINE ===');
    console.log(jsCode);
    console.log('=== COPY EVERYTHING ABOVE THIS LINE ===');

    // Also copy to clipboard if possible
    if (navigator.clipboard) {
        navigator.clipboard.writeText(jsCode).then(() => {
            console.log('Code copied to clipboard!');
        }).catch(err => {
            console.log('Could not copy to clipboard:', err);
        });
    }

    return output;
};

/**
 * Print this season's Cowherd block for the offseason archive, ready to paste
 * into historical-<year>.js next to SEASON_<year>_DATA.
 *
 * The archives store his Blazin' 5 as a week-by-week record rather than as
 * picks, which is the one piece of the rollover that cannot be derived once
 * the season's picks are cleared. Run it in the browser console before then.
 */
window.exportCowherdResults = function() {
    const weekly = cowherdWeeklyResults(CURRENT_SEASON);
    if (!weekly) {
        console.log(`No Cowherd picks scored for ${CURRENT_SEASON} yet.`);
        return null;
    }

    const total = totalCowherdRecord(weekly);
    const jsCode = `// Cowherd's ${CURRENT_SEASON} Blazin' 5 results `
        + `(${total.wins}-${total.losses}${total.pushes ? `-${total.pushes}` : ''})\n`
        + `const COWHERD_${CURRENT_SEASON}_RESULTS = ${JSON.stringify(weekly, null, 2)};\n\n`
        + `if (typeof window !== 'undefined') {\n`
        + `    window.COWHERD_${CURRENT_SEASON}_RESULTS = COWHERD_${CURRENT_SEASON}_RESULTS;\n}`;

    console.log('=== COPY EVERYTHING BELOW THIS LINE ===');
    console.log(jsCode);
    console.log('=== COPY EVERYTHING ABOVE THIS LINE ===');
    if (navigator.clipboard) {
        navigator.clipboard.writeText(jsCode).catch(() => {});
    }
    return weekly;
};

/**
 * Export 2024 season data from the 2024 Google Sheet
 * Run this in the browser console: await export2024SeasonData()
 */
window.export2024SeasonData = async function() {
    const SHEET_2024_ID = '129rK45ReRLEbOpFvhFJ1gWLKlXnbbbe29hi53O7EGoQ';

    // GIDs for each week tab in the 2024 sheet
    const WEEK_GIDS_2024 = {
        1: '1734615654',
        2: '1689030244',
        3: '1682701664',
        4: '64532151',
        5: '1746053715',
        6: '198483855',
        7: '1162901378',
        8: '2082913151',
        9: '1101281524',
        10: '238951705',
        11: '323147745',
        12: '1165295828',
        13: '1809558420',
        14: '1764593710',
        15: '1886857596',
        16: '1562551321',
        17: '235789853',
        18: '2065335001',
        playoffs: '1441027737'
    };

    const output = {
        games: {},
        results: {},
        picks: {}
    };

    console.log('=== Exporting 2024 Season Data ===');

    // Fetch each regular season week
    for (let week = 1; week <= 18; week++) {
        const gid = WEEK_GIDS_2024[week];
        console.log(`Fetching week ${week}...`);

        try {
            const url = `https://docs.google.com/spreadsheets/d/${SHEET_2024_ID}/export?format=csv&gid=${gid}`;
            const response = await fetch(`${WORKER_PROXY_URL}/sheets?url=${encodeURIComponent(url)}`);

            if (!response.ok) {
                console.warn(`Failed to fetch week ${week}: ${response.status}`);
                continue;
            }

            const csvText = await response.text();
            const weekData = parseWeeklyPicksCSV(csvText, week);

            if (weekData) {
                output.games[week] = weekData.games || [];
                output.results[week] = weekData.results || {};
                output.picks[week] = weekData.picks || {};
                console.log(`  Week ${week}: ${weekData.games?.length || 0} games`);
            }
        } catch (err) {
            console.error(`Error fetching week ${week}:`, err);
        }
    }

    // Fetch playoffs (single tab with all playoff games)
    console.log('Fetching playoffs...');
    try {
        const playoffsGid = WEEK_GIDS_2024.playoffs;
        const url = `https://docs.google.com/spreadsheets/d/${SHEET_2024_ID}/export?format=csv&gid=${playoffsGid}`;
        const response = await fetch(`${WORKER_PROXY_URL}/sheets?url=${encodeURIComponent(url)}`);

        if (response.ok) {
            const csvText = await response.text();
            // Log the raw CSV so we can see the playoff format
            console.log('Playoff CSV preview (first 2000 chars):');
            console.log(csvText.substring(0, 2000));
            console.log('');
            console.log('Playoff data will need manual parsing - see CSV above');
        }
    } catch (err) {
        console.error('Error fetching playoffs:', err);
    }

    // Generate the JavaScript file content
    const jsCode = `// Historical NFL Picks Data - 2024 Season
// Auto-generated on ${new Date().toISOString().split('T')[0]}

const SEASON_2024_DATA = {
    games: ${JSON.stringify(output.games, null, 4)},
    results: ${JSON.stringify(output.results, null, 4)},
    picks: ${JSON.stringify(output.picks, null, 4)}
};

window.SEASON_2024_DATA = SEASON_2024_DATA;
`;

    console.log('');
    console.log('=== COPY EVERYTHING BELOW THIS LINE ===');
    console.log(jsCode);
    console.log('=== COPY EVERYTHING ABOVE THIS LINE ===');

    // Copy to clipboard
    if (navigator.clipboard) {
        try {
            await navigator.clipboard.writeText(jsCode);
            console.log('');
            console.log('Code copied to clipboard! Save it as historical-2024.js');
        } catch (err) {
            console.log('Could not copy to clipboard:', err);
        }
    }

    return output;
};
