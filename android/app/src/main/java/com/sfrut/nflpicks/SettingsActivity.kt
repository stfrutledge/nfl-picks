package com.sfrut.nflpicks

import android.Manifest
import android.app.TimePickerDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// ---------------------------------------------------------------------------
// The site's look, in Compose. Colours are styles.css's :root and
// [data-theme="dark"] tokens; type is Inter, as on the site.
// ---------------------------------------------------------------------------

private val Inter = FontFamily(
    Font(R.font.inter_400, FontWeight.Normal),
    Font(R.font.inter_500, FontWeight.Medium),
    Font(R.font.inter_600, FontWeight.SemiBold),
    Font(R.font.inter_700, FontWeight.Bold),
    Font(R.font.inter_800, FontWeight.ExtraBold),
    Font(R.font.inter_900, FontWeight.Black)
)

private data class SiteColors(
    val page: Color,        // --bg-secondary
    val card: Color,        // --bg-primary
    val hover: Color,       // --bg-hover
    val text: Color,        // --text-primary
    val textSecondary: Color,
    val textLight: Color,
    val border: Color,      // --border-color
    val green: Color,       // --accent-green
    val red: Color,         // --accent-red
    val button: Color,      // .btn-primary background
)

private val LightColors = SiteColors(
    page = Color(0xFFF8F9FA), card = Color.White, hover = Color(0xFFF0F1F3),
    text = Color(0xFF0A0A0A), textSecondary = Color(0xFF4A4A4A), textLight = Color(0xFF6B7280),
    border = Color(0xFFE5E7EB), green = Color(0xFF059669), red = Color(0xFFDC2626),
    button = Color(0xFF0A0A0A)
)

private val DarkColors = SiteColors(
    page = Color(0xFF0A0A0A), card = Color(0xFF111111), hover = Color(0xFF252525),
    text = Color(0xFFF5F5F5), textSecondary = Color(0xFFA3A3A3), textLight = Color(0xFF737373),
    border = Color(0xFF2A2A2A), green = Color(0xFF10B981), red = Color(0xFFEF4444),
    button = Color(0xFF013369)
)

private val HeaderBlack = Color(0xFF0A0A0A)   // --bg-dark
private val NflBlue = Color(0xFF013369)       // --nfl-blue

private val LocalSite = staticCompositionLocalOf { LightColors }

/** A game clock out of typed digits: "206" is "2:06", "45" is "45" until there is a minute. */
internal fun clockText(typed: String): String {
    val digits = typed.filter { it in '0'..'9' }.trimStart('0').take(4)
    return if (digits.length < 3) digits else digits.dropLast(2) + ":" + digits.takeLast(2)
}

/** Seconds left on a clock as clockText writes it, or null when it is not one. */
internal fun clockSeconds(text: String): Int? {
    if (text.isEmpty()) return null
    val parts = text.split(":")
    val seconds = parts.last().toIntOrNull()?.takeIf { it < 60 } ?: return null
    val minutes = if (parts.size > 1) parts[0].toIntOrNull() ?: return null else 0
    return minutes * 60 + seconds
}

/** `.picker-selector label`: small, uppercase, letter-spaced, grey. */
@Composable
private fun Label(text: String, modifier: Modifier = Modifier) {
    Text(
        text.uppercase(), modifier,
        style = TextStyle(
            fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.sp,
            letterSpacing = 0.08.em, color = LocalSite.current.textSecondary
        )
    )
}

@Composable
private fun Body(text: String, color: Color = LocalSite.current.textSecondary, size: TextUnit = 14.sp) {
    Text(text, style = TextStyle(fontFamily = Inter, fontSize = size, lineHeight = 20.sp, color = color))
}

/** A card, as the week and picker selectors: 8dp corners, a 1dp border. */
@Composable
private fun Card(content: @Composable () -> Unit) {
    val site = LocalSite.current
    Column(
        Modifier
            .fillMaxWidth()
            .background(site.card, RoundedCornerShape(8.dp))
            .border(1.dp, site.border, RoundedCornerShape(8.dp))
            .padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) { content() }
}

/** `.btn .btn-primary`: black, square-ish, uppercase. */
@Composable
private fun PrimaryButton(text: String, enabled: Boolean = true, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val site = LocalSite.current
    Box(
        modifier
            .background(if (enabled) site.button else site.border, RoundedCornerShape(4.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 28.dp, vertical = 14.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text.uppercase(),
            style = TextStyle(
                fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 14.sp,
                letterSpacing = 0.05.em, color = if (enabled) Color.White else site.textLight
            )
        )
    }
}

/** An input in the site's dropdown style: a 2dp border, 4dp corners, label above. */
@Composable
private fun Field(
    label: String, value: String, onChange: (String) -> Unit,
    secret: Boolean = false, lines: Int = 1
) {
    val site = LocalSite.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Label(label)
        BasicTextField(
            value = value,
            onValueChange = onChange,
            singleLine = lines == 1,
            minLines = lines,
            visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = if (secret) KeyboardOptions(keyboardType = KeyboardType.Password) else KeyboardOptions.Default,
            textStyle = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = site.text),
            cursorBrush = SolidColor(site.text),
            modifier = Modifier
                .fillMaxWidth()
                .background(site.card, RoundedCornerShape(4.dp))
                .border(2.dp, site.border, RoundedCornerShape(4.dp))
                .padding(horizontal = 14.dp, vertical = 12.dp)
        )
    }
}

/**
 * Who this phone belongs to, whether notifications are on, and - on the
 * admin's phone only - a box for messaging the whole group. Styled as the site
 * is, so stepping out of it into Settings does not feel like another app.
 */
class SettingsActivity : ComponentActivity() {

    companion object {
        /** In: the page's Odds API credits line, for the admin tools. */
        const val EXTRA_QUOTA = "quota"
        /** Out: an admin action for MainActivity to have the page run. */
        const val EXTRA_ADMIN_ACTION = "adminAction"
        /** The actions the page's runAppAdminAction() knows. */
        val ADMIN_ACTIONS = setOf("refresh-spreads", "export-picks")
    }

    private lateinit var prefs: Prefs
    private var notificationsOn by mutableStateOf(false)

    /** The site's theme (null follows the phone); state, so this screen changes colour as it is chosen. */
    private var themeDark by mutableStateOf<Boolean?>(null)

    /** Close Settings and have the site run one of its admin actions. */
    private fun runOnSite(action: String) {
        setResult(RESULT_OK, Intent().putExtra(EXTRA_ADMIN_ACTION, action))
        finish()
    }

    private val askNotifications =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { refreshNotifications() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        themeDark = prefs.siteDark
        refreshNotifications()
        // Draw behind the bars: the black header runs up under the status bar.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        // The page runs under the navigation bar too, so its buttons need to be
        // dark on the light page and light on the dark one.
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        setContent {
            // The site's theme, not just the phone's: its toggle can override.
            val dark = themeDark ?: isSystemInDarkTheme()
            val view = LocalView.current
            SideEffect {
                WindowCompat.getInsetsController(window, view).isAppearanceLightNavigationBars = !dark
            }
            CompositionLocalProvider(LocalSite provides if (dark) DarkColors else LightColors) {
                SettingsScreen()
            }
        }
    }

    override fun onResume() {
        super.onResume()
        refreshNotifications()
    }

    private fun refreshNotifications() {
        notificationsOn = NotificationManagerCompat.from(this).areNotificationsEnabled()
    }

    private fun turnOnNotifications() {
        val permissionMissing = Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        // The system only shows the permission prompt so many times; after the
        // first refusal, or with notifications switched off in system settings,
        // the system screen is the only way back on.
        if (permissionMissing && !prefs.askedForNotifications) {
            prefs.askedForNotifications = true
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        )
    }

    @Composable
    private fun SettingsScreen() {
        val site = LocalSite.current
        var picker by remember { mutableStateOf(prefs.picker) }
        // First launch: the screen is a welcome, not a settings page.
        val firstRun = remember { prefs.picker == null }
        var showAdmin by remember { mutableStateOf(false) }
        var showChangeLog by remember { mutableStateOf(false) }

        // Admin Settings and the change log are pages of their own; back returns to this one.
        BackHandler(enabled = showAdmin) { showAdmin = false }
        BackHandler(enabled = showChangeLog) { showChangeLog = false }
        if (showAdmin) {
            AdminScreen(onBack = { showAdmin = false })
            return
        }
        if (showChangeLog) {
            ChangeLogScreen(onBack = { showChangeLog = false })
            return
        }

        Column(
            Modifier
                .fillMaxSize()
                .background(site.page)
        ) {
            Header(if (firstRun) "Welcome" else "App Settings")

            Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Text(
                    "WHO ARE YOU?",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Black, fontSize = 22.sp,
                        letterSpacing = 0.01.em, color = site.text),
                    modifier = Modifier.padding(top = 8.dp)
                )
                Body("The site opens as this picker on this phone. You can still look at anyone's picks.")

                Card {
                    Label("Picks for")
                    PICKERS.forEach { name ->
                        PickerOption(name, selected = picker == name) {
                            picker = name
                            prefs.picker = name
                        }
                    }
                }

                var allOn by remember { mutableStateOf(prefs.notificationsAllOn) }
                Card {
                    Label("Notifications")
                    when {
                        !NflPicksApp.pushConfigured ->
                            Body("This build of the app has no notification service set up.")
                        // The phone allows them; this switch is the app's own on/off.
                        notificationsOn -> ToggleRow(
                            "Notifications",
                            if (allOn) "On for this phone. Choose which ones below."
                            else "Off. You won't see any notifications.",
                            allOn
                        ) { allOn = it; prefs.notificationsAllOn = it }
                        else -> {
                            StatusLine(on = false, "Off. You won't see any notifications.")
                            PrimaryButton("Turn on notifications") { turnOnNotifications() }
                        }
                    }
                }

                if (NflPicksApp.pushConfigured && allOn) NotificationChoices()

                ThemeChoice()

                OpeningTabChoice()

                TimeZoneChoice()

                WeatherChoice()

                TabChoices()

                StreamDelayChoice()

                // Anyone can choose Stephen - there are no logins - so the
                // admin page asks for the admin key before it shows anything.
                if (picker == ADMIN_PICKER) {
                    Card {
                        Label("Admin")
                        Body(
                            if (prefs.adminUnlocked) "Spreads, export, unlocking picks and messaging the group."
                            else "Needs the admin key."
                        )
                        PrimaryButton("Admin Settings  ›", modifier = Modifier.fillMaxWidth()) {
                            showAdmin = true
                        }
                    }
                }

                Card {
                    Label("What's new")
                    Body("What has been fixed and added on the site.")
                    PrimaryButton("Change log  ›", modifier = Modifier.fillMaxWidth()) {
                        showChangeLog = true
                    }
                }

                PrimaryButton(
                    if (picker == null) "Choose a picker first" else if (firstRun) "Let's go" else "Done",
                    enabled = picker != null,
                    modifier = Modifier.fillMaxWidth()
                ) { finish() }

                Text(
                    "VERSION ${packageManager.getPackageInfo(packageName, 0).versionName}",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 11.sp,
                        letterSpacing = 0.12.em, color = site.textLight),
                    modifier = Modifier.align(Alignment.CenterHorizontally).padding(bottom = 8.dp)
                )
            }
        }
    }

    /**
     * Which notifications this phone shows, and when. All of it is applied on
     * the phone (Delivery.decide): nothing here is sent anywhere, so it takes
     * effect for the very next notification.
     */
    @Composable
    private fun NotificationChoices() {
        val site = LocalSite.current
        val on = remember { mutableStateMapOf<Category, Boolean>().apply {
            Category.entries.forEach { put(it, prefs.categoryOn(it)) }
        } }
        var spoilerFree by remember { mutableStateOf(prefs.spoilerFree) }
        var quietOn by remember { mutableStateOf(prefs.quietOn) }
        var quietStart by remember { mutableStateOf(prefs.quietStart) }
        var quietEnd by remember { mutableStateOf(prefs.quietEnd) }

        Card {
            Label("Send me")
            Category.entries.forEach { category ->
                ToggleRow(category.label, category.description, on[category] == true) {
                    on[category] = it
                    prefs.setCategoryOn(category, it)
                }
            }
        }

        Card {
            Label("Spoilers")
            ToggleRow(
                "Spoiler-free results",
                if (spoilerFree) "Results notifications say only that results are in. No names or scores."
                else "Results notifications show everyone's record.",
                spoilerFree
            ) { spoilerFree = it; prefs.spoilerFree = it }
            Body("The app itself still shows scores when you open it.", color = site.textLight, size = 12.sp)
        }

        Card {
            Label("Quiet hours")
            ToggleRow(
                "Hold notifications overnight",
                if (quietOn) "Anything arriving between these times is shown when they end, in this phone's time zone."
                else "Notifications are shown as soon as they arrive.",
                quietOn
            ) { quietOn = it; prefs.quietOn = it }
            if (quietOn) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TimeBox("From", quietStart, Modifier.weight(1f)) { quietStart = it; prefs.quietStart = it }
                    TimeBox("Until", quietEnd, Modifier.weight(1f)) { quietEnd = it; prefs.quietEnd = it }
                }
            }
        }
    }

    /** The site's theme and this screen's: the header's dark mode button changes the same thing. */
    @Composable
    private fun ThemeChoice() {
        val choose = { dark: Boolean? -> themeDark = dark; prefs.chooseTheme(dark) }
        Card {
            Label("Theme")
            PickerOption("System (same as this phone)", selected = themeDark == null) { choose(null) }
            PickerOption("Light", selected = themeDark == false) { choose(false) }
            PickerOption("Dark", selected = themeDark == true) { choose(true) }
        }
    }

    /** The tab the app starts on. Read by the page as it loads, so it counts from the next start. */
    @Composable
    private fun OpeningTabChoice() {
        var tab by remember { mutableStateOf(prefs.openingTab) }
        val choose = { id: String -> tab = id; prefs.openingTab = id }
        Card {
            Label("Opening tab")
            Body("The tab the app starts on. Automatic is Make Picks, or Live while games are on: from Sunday's first kickoff to the end of the week, and on any other day with two or more games.")
            PickerOption("Automatic", selected = tab == "auto") { choose("auto") }
            PickerOption("Make Picks", selected = tab == "make-picks") { choose("make-picks") }
            PickerOption("Standings", selected = tab == "standings") { choose("standings") }
        }
    }

    /**
     * °F or °C for the weather in the site's Game Details. Rows in the picker
     * list's style: one of two, the chosen one dark-bordered with a tick.
     */
    @Composable
    private fun WeatherChoice() {
        var unit by remember { mutableStateOf(prefs.temperatureUnit) }
        Card {
            Label("Weather")
            Body("Temperatures in Game Details.")
            PickerOption("Fahrenheit (°F)", selected = unit == "F") { unit = "F"; prefs.temperatureUnit = "F" }
            PickerOption("Celsius (°C)", selected = unit == "C") { unit = "C"; prefs.temperatureUnit = "C" }
        }
    }

    /**
     * Tabs the site shows only on a schedule, kept up all the time instead.
     * Applied when Settings closes (MainActivity calls appTabSettingsChanged).
     */
    @Composable
    private fun TabChoices() {
        var live by remember { mutableStateOf(prefs.alwaysShowLive) }
        var guess by remember { mutableStateOf(prefs.alwaysShowGuess) }
        Card {
            Label("Tabs")
            ToggleRow(
                "Always show Live",
                if (live) "The Live tab is always there."
                else "Shown from an hour before the week's first game until the last one ends.",
                live
            ) { live = it; prefs.alwaysShowLive = it }
            ToggleRow(
                "Always show Guess Lines",
                if (guess) "The Guess Lines tab is always there."
                else "Shown from the end of Sunday night's game until the end of Monday night's.",
                guess
            ) { guess = it; prefs.alwaysShowGuess = it }
        }
    }

    /**
     * How far behind live scores run, for watching on a stream: worked out by
     * Sync to my stream, or − and + to the next 30 seconds, Off to 10 minutes.
     * App only; the website is real time.
     */
    @Composable
    private fun StreamDelayChoice() {
        val site = LocalSite.current
        var delay by remember { mutableStateOf(prefs.streamDelay) }
        var syncing by remember { mutableStateOf(false) }
        val set = { seconds: Int -> delay = seconds.coerceIn(0, STREAM_DELAY_MAX); prefs.streamDelay = delay }
        Card {
            Label("Stream delay")
            Body("Watching on a stream that runs behind? Live scores, plays and results wait this long, so nothing is spoiled.")
            Row(
                Modifier.fillMaxWidth().padding(top = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                SmallButton("−", enabled = delay > 0) { set((delay - 1) / 30 * 30) }
                Text(
                    if (delay == 0) "Off (real time)" else "%d:%02d behind".format(delay / 60, delay % 60),
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 16.sp, color = site.text)
                )
                SmallButton("+", enabled = delay < STREAM_DELAY_MAX) { set((delay / 30 + 1) * 30) }
            }
            if (syncing) StreamSync { set(it) }
            else PrimaryButton("Sync to my stream", modifier = Modifier.fillMaxWidth()) { syncing = true }
        }
    }

    /**
     * Works out the delay: type a game clock, tap Now as the stream reaches
     * it. The page behind Settings knows when it was sent that clock.
     */
    @Composable
    private fun StreamSync(onSynced: (Int) -> Unit) {
        val site = LocalSite.current
        val scope = rememberCoroutineScope()
        var found by remember { mutableStateOf<SyncGames?>(null) }
        var gameId by remember { mutableStateOf<String?>(null) }
        var quarter by remember { mutableStateOf<Int?>(null) }
        var clock by remember { mutableStateOf(TextFieldValue("")) }
        var busy by remember { mutableStateOf(false) }
        var problem by remember { mutableStateOf<String?>(null) }
        var status by remember { mutableStateOf<Pair<Boolean, String>?>(null) }

        // Asked again every few seconds: that is what has the page read the scores often.
        LaunchedEffect(Unit) {
            while (true) {
                PageBridge.streamSyncGames { reply ->
                    when (reply) {
                        PageBridge.Reply.NoPage ->
                            problem = "The site isn't open behind Settings. Close Settings, let the page load, then come back."
                        PageBridge.Reply.OldPage ->
                            problem = "The site on this phone is out of date. Close Settings, reload the page, then come back."
                        is PageBridge.Reply.Ok -> { problem = null; found = reply.value }
                    }
                }
                delay(5_000)
            }
        }

        val games = found?.games.orEmpty()
        val game = games.firstOrNull { it.id == gameId } ?: games.singleOrNull()
        val time = clockSeconds(clock.text)?.takeIf { it <= if (quarter == 5) 600 else 900 }

        fun sync(id: String, q: Int, text: String) {
            val pressedAt = System.currentTimeMillis()
            busy = true
            status = null
            scope.launch {
                // The scores may be a few seconds from that clock: ask again until they are there.
                var answer: SyncAnswer? = null
                var failed: String? = null
                for (attempt in 1..6) {
                    PageBridge.streamSync(id, q, text, pressedAt) { reply ->
                        when (reply) {
                            is PageBridge.Reply.Ok -> answer = reply.value
                            else -> failed = "The site closed. Reopen it and try again."
                        }
                    }
                    delay(if (attempt == 1) 500 else 4_000)
                    if (failed != null || answer?.wait == false) break
                }
                busy = false
                val got = answer
                status = when {
                    failed != null -> false to failed.orEmpty()
                    got == null || got.wait ->
                        false to "ESPN isn't at that time yet, so either your stream is ahead of it and needs no delay, or the quarter or clock is wrong."
                    !got.ok -> false to got.message
                    else -> {
                        onSynced(got.seconds)
                        true to if (got.seconds == 0) "Synced. Your stream isn't behind, so there's no delay."
                        else "Synced. Your stream is ${got.seconds / 60}:${"%02d".format(got.seconds % 60)} behind."
                    }
                }
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            when {
                problem != null -> Body(problem.orEmpty(), color = site.red)
                found?.loaded != true -> Body("Loading the games…")
                games.isEmpty() -> Body("No games are being played right now. You can sync once one is.")
                else -> {
                    if (games.size > 1) {
                        Label("The game you're watching")
                        games.forEach { g ->
                            PickerOption(g.name, selected = g.id == game?.id) { gameId = g.id; status = null }
                        }
                    }
                    Body("Type a game clock a little ahead of your stream, then tap Now when your stream gets to it. It works best while the clock is running.")
                    Label("Quarter")
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("1st", "2nd", "3rd", "4th", "OT").forEachIndexed { i, name ->
                            val chosen = quarter == i + 1
                            Text(
                                name,
                                Modifier
                                    .weight(1f)
                                    .background(if (chosen) site.hover else site.card, RoundedCornerShape(4.dp))
                                    .border(2.dp, if (chosen) site.text else site.border, RoundedCornerShape(4.dp))
                                    .clickable { quarter = i + 1 }
                                    .padding(vertical = 12.dp),
                                style = TextStyle(fontFamily = Inter, fontSize = 15.sp, textAlign = TextAlign.Center,
                                    fontWeight = if (chosen) FontWeight.Bold else FontWeight.SemiBold, color = site.text)
                            )
                        }
                    }
                    Label("Clock (minutes and seconds)")
                    BasicTextField(
                        value = clock,
                        // Digits only, as a number pad has no colon: 206 reads 2:06.
                        onValueChange = { typed ->
                            val text = clockText(typed.text)
                            clock = TextFieldValue(text, TextRange(text.length))
                        },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        textStyle = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 20.sp, color = site.text),
                        cursorBrush = SolidColor(site.text),
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(site.card, RoundedCornerShape(4.dp))
                            .border(2.dp, site.border, RoundedCornerShape(4.dp))
                            .padding(horizontal = 14.dp, vertical = 12.dp)
                    )
                    val q = quarter
                    PrimaryButton(
                        if (busy) "Working it out…" else "Now",
                        enabled = !busy && game != null && q != null && time != null,
                        modifier = Modifier.fillMaxWidth()
                    ) { if (game != null && q != null) sync(game.id, q, "${(time ?: 0) / 60}:${"%02d".format((time ?: 0) % 60)}") }
                }
            }
            status?.let { (ok, text) -> StatusLine(on = ok, text) }
        }
    }

    /** The time zone for every kickoff time on the site, in the picker list's style. */
    @Composable
    private fun TimeZoneChoice() {
        var zone by remember { mutableStateOf(prefs.timeZone) }
        Card {
            Label("Time zone")
            Body("Kickoff times and every other time on the site.")
            TIME_ZONES.forEach { option ->
                PickerOption(option.name, selected = zone == option.id) { zone = option.id; prefs.timeZone = option.id }
            }
        }
    }

    /** A setting that is on or off: name and explanation, with the site's green for on. */
    @Composable
    private fun ToggleRow(title: String, detail: String, checked: Boolean, onChange: (Boolean) -> Unit) {
        val site = LocalSite.current
        Row(
            Modifier
                .fillMaxWidth()
                .clickable { onChange(!checked) }
                .padding(vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(Modifier.weight(1f).padding(end = 12.dp)) {
                Text(title, style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold,
                    fontSize = 15.sp, color = site.text))
                Body(detail, size = 13.sp)
            }
            Switch(
                checked = checked,
                onCheckedChange = onChange,
                colors = SwitchDefaults.colors(
                    checkedTrackColor = site.green,
                    checkedThumbColor = Color.White,
                    uncheckedTrackColor = site.border,
                    uncheckedThumbColor = Color.White,
                    uncheckedBorderColor = site.border
                )
            )
        }
    }

    /** A time of day in the site's input style; tapping it opens the clock. */
    @Composable
    private fun TimeBox(label: String, minuteOfDay: Int, modifier: Modifier = Modifier, onChange: (Int) -> Unit) {
        val site = LocalSite.current
        Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Label(label)
            Text(
                QuietHours.format(minuteOfDay),
                style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 17.sp, color = site.text),
                modifier = Modifier
                    .fillMaxWidth()
                    .background(site.card, RoundedCornerShape(4.dp))
                    .border(2.dp, site.border, RoundedCornerShape(4.dp))
                    .clickable {
                        TimePickerDialog(
                            this@SettingsActivity,
                            { _, hour, minute -> onChange(hour * 60 + minute) },
                            minuteOfDay / 60, minuteOfDay % 60, true
                        ).show()
                    }
                    .padding(horizontal = 14.dp, vertical = 12.dp)
            )
        }
    }

    /** The site's header: black, the shield, a heavy uppercase title, a green line under it. */
    @Composable
    private fun Header(subtitle: String) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(HeaderBlack)
                .drawBehind {
                    // header { border-bottom: 3px solid var(--nfl-blue) }
                    val y = size.height - 1.5.dp.toPx()
                    drawLine(NflBlue, Offset(0f, y), Offset(size.width, y), 3.dp.toPx())
                }
                .statusBarsPadding()
                .padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 19.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Image(painterResource(R.drawable.nfl_shield), contentDescription = "NFL", Modifier.size(44.dp))
            Spacer(Modifier.width(16.dp))
            Column {
                Text(
                    "NFL PICKS DASHBOARD",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Black, fontSize = 20.sp,
                        letterSpacing = 0.02.em, color = Color.White)
                )
                Text(
                    subtitle.uppercase(),
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 12.sp,
                        letterSpacing = 0.12.em, color = Color(0xFF10B981)),
                    modifier = Modifier.padding(top = 4.dp)
                )
            }
        }
    }

    /** One picker, as a selectable row: a 2dp border that goes dark and gains a tick when chosen. */
    @Composable
    private fun PickerOption(name: String, selected: Boolean, onClick: () -> Unit) {
        val site = LocalSite.current
        Row(
            Modifier
                .fillMaxWidth()
                .background(if (selected) site.hover else site.card, RoundedCornerShape(4.dp))
                .border(BorderStroke(2.dp, if (selected) site.text else site.border), RoundedCornerShape(4.dp))
                .clickable(onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                name,
                Modifier.weight(1f),
                style = TextStyle(fontFamily = Inter, fontSize = 16.sp,
                    fontWeight = if (selected) FontWeight.Bold else FontWeight.SemiBold, color = site.text)
            )
            if (selected) {
                Text("✓", style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Black,
                    fontSize = 18.sp, color = site.green))
            }
        }
    }

    @Composable
    private fun StatusLine(on: Boolean, text: String) {
        val site = LocalSite.current
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(10.dp).background(if (on) site.green else site.red, RoundedCornerShape(5.dp)))
            Spacer(Modifier.width(10.dp))
            Body(text, color = site.text)
        }
    }

    /**
     * The admin actions that used to sit under Stephen's picks. Each closes
     * Settings and runs on the site, which shows its own progress and result.
     */
    @Composable
    private fun AdminToolsCard() {
        var quota by remember { mutableStateOf(intent.getStringExtra(EXTRA_QUOTA).orEmpty()) }
        // The action the page is running for us, and how the last one went.
        var running by remember { mutableStateOf<String?>(null) }
        var result by remember { mutableStateOf<AdminResult?>(null) }

        // Hear the page's answer for as long as this card is on screen.
        DisposableEffect(Unit) {
            PageBridge.onAdminResult = { answer ->
                if (answer.action == running) {
                    running = null
                    result = answer
                    if (answer.quota.isNotBlank()) quota = answer.quota
                }
            }
            onDispose { PageBridge.onAdminResult = null }
        }

        // A page that never answers - an old cached copy of the site, or one
        // still loading - must not leave the button spinning for ever.
        LaunchedEffect(running) {
            val waiting = running ?: return@LaunchedEffect
            delay(45_000)
            if (running == waiting) {
                running = null
                result = AdminResult(waiting, false, "No answer from the site. Close Settings and check the page.", "")
            }
        }

        fun run(action: String) {
            result = null
            // The page normally stays open behind Settings. If Android has
            // closed it, fall back to closing Settings and running it there.
            running = action
            val asked = PageBridge.runAdminAction(action) { started ->
                // An old page can only click its own buttons: let it, on screen.
                if (!started) {
                    running = null
                    runOnSite(action)
                }
            }
            if (!asked) {
                running = null
                runOnSite(action)
            }
        }

        Card {
            Label("Admin tools")
            Body(
                if (quota.isNotBlank()) quota
                else "Odds API credits show once the site has fetched odds."
            )
            PrimaryButton(
                if (running == "refresh-spreads") "Refreshing spreads..." else "Refresh spreads from API",
                enabled = running == null,
                modifier = Modifier.fillMaxWidth()
            ) { run("refresh-spreads") }
            PrimaryButton(
                if (running == "export-picks") "Exporting..." else "Export all picks",
                enabled = running == null,
                modifier = Modifier.fillMaxWidth()
            ) { run("export-picks") }
            result?.let { StatusLine(on = it.ok, it.message) }
            Body("Export copies the week on screen, ready to paste into WhatsApp.")
        }

        Card {
            Label("Testing")
            var devSite by remember { mutableStateOf(prefs.devSite) }
            ToggleRow(
                "Load the site from this PC",
                if (devSite) "The app loads the copy on the PC (plugged in by USB, adb reverse tcp:8000 tcp:8000, the site served on port 8000). Picks can't be saved from it. Turn off to go back to the live site."
                else "The live site, as everyone sees it.",
                devSite
            ) { devSite = it; prefs.devSite = it }
        }
    }

    /** What an unlock will undo, for the confirmation: whose picks, which games. */
    private data class UnlockAsk(val week: Int, val picker: String, val picks: List<LockedPick>)

    /**
     * The week's locked picks, by picker, with a way to unlock them - for a
     * card locked by mistake, usually under the wrong picker on a shared phone.
     * The list and the unlock are the site's own (appLockedPicks /
     * appUnlockPicks), run on the page open behind Settings, so the change is
     * saved and synced exactly as a lock is.
     */
    @Composable
    private fun UnlockPicksCard() {
        val site = LocalSite.current
        var week by remember { mutableStateOf<LockedWeek?>(null) }
        var problem by remember { mutableStateOf<String?>(null) }
        var busy by remember { mutableStateOf(false) }
        var status by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
        var asking by remember { mutableStateOf<UnlockAsk?>(null) }
        // Closed until wanted: it is a fix-up tool, not something used every visit.
        var expanded by remember { mutableStateOf(false) }

        fun load() {
            PageBridge.lockedPicks { reply ->
                when (reply) {
                    PageBridge.Reply.NoPage ->
                        problem = "The site isn't open behind Settings. Close Settings, let the page load, then come back."
                    PageBridge.Reply.OldPage ->
                        problem = "The site on this phone is out of date. Close Settings, reload the page, then come back."
                    is PageBridge.Reply.Ok -> { problem = null; week = reply.value }
                }
            }
        }
        LaunchedEffect(Unit) { load() }

        fun unlock(ask: UnlockAsk) {
            busy = true
            status = null
            PageBridge.unlockPicks(ask.week, ask.picker, ask.picks.map { it.key }) { reply ->
                busy = false
                status = when (reply) {
                    PageBridge.Reply.NoPage -> false to "The site closed. Reopen it and try again."
                    PageBridge.Reply.OldPage -> false to "The site on this phone is out of date. Reload it and try again."
                    is PageBridge.Reply.Ok -> reply.value
                }
                load()
            }
        }

        Card {
            // The heading opens and closes the card; closed, it still says how many are locked.
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(Modifier.weight(1f)) {
                    Label(week?.let { "Unlock picks · ${it.label}" } ?: "Unlock picks")
                    val locked = week?.takeUnless { it.historical }?.groups?.sumOf { it.picks.size }
                    if (!expanded && locked != null) {
                        Body(
                            when (locked) { 0 -> "No locked picks"; 1 -> "1 locked pick"; else -> "$locked locked picks" },
                            size = 13.sp
                        )
                    }
                }
                Text(
                    if (expanded) "▾" else "▸",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 18.sp,
                        color = site.textSecondary)
                )
            }
            if (!expanded) return@Card
            Body("For a pick locked by mistake, such as under the wrong picker. The picks stay; they go back to riding the line.")
            val current = week
            when {
                problem != null -> StatusLine(on = false, problem!!)
                current == null -> Body("Loading...")
                current.historical -> Body("That's a past season. Picks there can't be changed.")
                current.groups.isEmpty() -> Body("No locked picks this week.", color = site.text)
                else -> current.groups.forEach { group ->
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(group.picker, Modifier.weight(1f), style = TextStyle(fontFamily = Inter,
                                fontWeight = FontWeight.Bold, fontSize = 16.sp, color = site.text))
                            if (group.picks.size > 1) {
                                SmallButton("Unlock all ${group.picks.size}", enabled = !busy) {
                                    asking = UnlockAsk(current.week, group.picker, group.picks)
                                }
                            }
                        }
                        group.picks.forEach { pick ->
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .border(1.dp, site.border, RoundedCornerShape(4.dp))
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(Modifier.weight(1f).padding(end = 12.dp)) {
                                    Text(pick.game, style = TextStyle(fontFamily = Inter,
                                        fontWeight = FontWeight.SemiBold, fontSize = 15.sp, color = site.text))
                                    Body(if (pick.started) "${pick.line} · started" else pick.line, size = 13.sp)
                                }
                                SmallButton("Unlock", enabled = !busy) {
                                    asking = UnlockAsk(current.week, group.picker, listOf(pick))
                                }
                            }
                        }
                    }
                }
            }
            if (busy) Body("Unlocking...")
            status?.let { (ok, text) -> StatusLine(on = ok, text) }
        }

        asking?.let { ask ->
            val one = ask.picks.singleOrNull()
            ConfirmDialog(
                title = if (one != null) "Unlock ${ask.picker}'s pick?" else "Unlock all ${ask.picks.size} of ${ask.picker}'s picks?",
                message = (if (one != null) "${one.game}, locked at ${one.line}.\n\n" else "") +
                    "The picks stay as they are but go back to riding the line: graded at the current line, " +
                    "and changeable again until kickoff.",
                confirm = if (one != null) "Unlock" else "Unlock ${ask.picks.size}",
                onDismiss = { asking = null }
            ) {
                asking = null
                unlock(ask)
            }
        }
    }

    /** A compact `.btn-small`: the primary button's look at row size. */
    @Composable
    private fun SmallButton(text: String, enabled: Boolean = true, onClick: () -> Unit) {
        val site = LocalSite.current
        Box(
            Modifier
                .background(if (enabled) site.button else site.border, RoundedCornerShape(4.dp))
                .clickable(enabled = enabled, onClick = onClick)
                .padding(horizontal = 14.dp, vertical = 9.dp),
            contentAlignment = Alignment.Center
        ) {
            Text(
                text.uppercase(),
                style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.sp,
                    letterSpacing = 0.05.em, color = if (enabled) Color.White else site.textLight)
            )
        }
    }

    /** The site's confirm modal: title, message, Cancel and a confirm button. */
    @Composable
    private fun ConfirmDialog(title: String, message: String, confirm: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
        val site = LocalSite.current
        Dialog(onDismissRequest = onDismiss) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(site.card, RoundedCornerShape(8.dp))
                    .border(1.dp, site.border, RoundedCornerShape(8.dp))
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp)
            ) {
                Text(title, style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold,
                    fontSize = 18.sp, color = site.text))
                Body(message)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End)) {
                    Text(
                        "CANCEL",
                        style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 14.sp,
                            letterSpacing = 0.05.em, color = site.text),
                        modifier = Modifier
                            .border(2.dp, site.border, RoundedCornerShape(4.dp))
                            .clickable(onClick = onDismiss)
                            .padding(horizontal = 18.dp, vertical = 12.dp)
                    )
                    Box(
                        Modifier
                            .background(site.red, RoundedCornerShape(4.dp))
                            .clickable(onClick = onConfirm)
                            .padding(horizontal = 18.dp, vertical = 12.dp)
                    ) {
                        Text(confirm.uppercase(), style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold,
                            fontSize = 14.sp, letterSpacing = 0.05.em, color = Color.White))
                    }
                }
            }
        }
    }

    /**
     * The change log: what has been fixed and added on the site, newest first.
     * It is read from the site's changelog.json each time it opens, so it is
     * always current and anyone can see it.
     */
    @Composable
    private fun ChangeLogScreen(onBack: () -> Unit) {
        val site = LocalSite.current
        var entries by remember { mutableStateOf<List<ChangeLogEntry>?>(null) }
        var failed by remember { mutableStateOf(false) }
        var attempt by remember { mutableStateOf(0) }

        LaunchedEffect(attempt) {
            failed = false
            val fetched = withContext(Dispatchers.IO) { ChangeLog.fetch() }
            if (fetched == null) failed = true else entries = fetched
        }

        Column(
            Modifier
                .fillMaxSize()
                .background(site.page)
        ) {
            Header("Change log")
            Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Text(
                    "‹  BACK",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 13.sp,
                        letterSpacing = 0.08.em, color = site.textSecondary),
                    modifier = Modifier.clickable(onClick = onBack).padding(vertical = 4.dp)
                )

                val shown = entries
                when {
                    shown != null -> shown.forEach { entry ->
                        Card {
                            Label(entry.date)
                            entry.items.forEach { item ->
                                Row {
                                    Body("•", color = site.text)
                                    Spacer(Modifier.width(10.dp))
                                    Body(item, color = site.text)
                                }
                            }
                        }
                    }
                    failed -> Card {
                        StatusLine(on = false, "Couldn't load the change log. Check your connection.")
                        PrimaryButton("Try again", modifier = Modifier.fillMaxWidth()) { attempt++ }
                    }
                    else -> Body("Loading...")
                }
            }
        }
    }

    /**
     * Admin Settings: the admin tools and messaging the group, behind the
     * admin key. The key is checked against a SHA-256 built into the APK
     * (Prefs.isAdminKey), so the page opens for nobody who merely picked
     * Stephen. Once a correct key is in, this phone stays unlocked.
     */
    @Composable
    private fun AdminScreen(onBack: () -> Unit) {
        val site = LocalSite.current
        var unlocked by remember { mutableStateOf(prefs.adminUnlocked) }

        Column(
            Modifier
                .fillMaxSize()
                .background(site.page)
        ) {
            Header("Admin Settings")
            Column(
                Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .navigationBarsPadding()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)
            ) {
                Text(
                    "‹  BACK",
                    style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.Bold, fontSize = 13.sp,
                        letterSpacing = 0.08.em, color = site.textSecondary),
                    modifier = Modifier.clickable(onClick = onBack).padding(vertical = 4.dp)
                )

                if (!unlocked) {
                    UnlockCard(onUnlocked = { unlocked = true })
                } else {
                    AdminToolsCard()
                    UnlockPicksCard()
                    AdminCard()
                    if (NflPicksApp.pushConfigured) TestCard()
                    Text(
                        "LOCK ADMIN ON THIS PHONE",
                        style = TextStyle(fontFamily = Inter, fontWeight = FontWeight.SemiBold, fontSize = 12.sp,
                            letterSpacing = 0.08.em, color = site.textLight),
                        modifier = Modifier
                            .align(Alignment.CenterHorizontally)
                            .clickable {
                                prefs.adminKey = ""
                                unlocked = false
                            }
                            .padding(8.dp)
                    )
                }
            }
        }
    }

    /**
     * One of each kind of notification, sent to this phone only. The results
     * and reminder tests are built by the worker from the real picks, lines
     * and scores - the same code the schedule sends with - so they check the
     * real thing, not a made-up sample. Each goes through this phone's rules
     * (category switches, spoiler-free, quiet hours) as the real one would.
     */
    @Composable
    private fun TestCard() {
        val key = remember { prefs.adminKey }
        var sending by remember { mutableStateOf<Category?>(null) }
        var status by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
        val scope = rememberCoroutineScope()

        /** Why a sent test might not appear straight away, or at all. */
        fun caveat(category: Category): String? = when {
            !prefs.categoryOn(category) -> "${category.label} is switched off, so it won't show"
            prefs.quietOn && QuietHours.isQuiet(
                java.time.LocalTime.now().let { it.hour * 60 + it.minute }, prefs.quietStart, prefs.quietEnd) ->
                "it's quiet hours, so it'll show at ${QuietHours.format(prefs.quietEnd)}"
            else -> null
        }

        fun run(category: Category, send: suspend () -> Pair<Boolean, String?>) {
            sending = category
            status = null
            scope.launch {
                val (ok, note) = withContext(Dispatchers.IO) { send() }
                sending = null
                status = when {
                    !ok -> false to (note ?: "Something went wrong.")
                    note != null -> true to note                       // nothing to send, and why
                    else -> true to (caveat(category)?.let { "Sent to this phone, but $it." } ?: "Sent to this phone.")
                }
            }
        }

        Card {
            Label("Test on this phone")
            Body("Sends to this phone only - nobody else sees it. Results and reminders use this week's real picks and scores.")
            PrimaryButton(if (sending == Category.MESSAGES) "Sending..." else "Test message",
                enabled = sending == null, modifier = Modifier.fillMaxWidth()) {
                run(Category.MESSAGES) {
                    val error = Notify.sendTest(key, Category.MESSAGES, "NFL Picks", "A test message from Admin Settings.")
                    (error == null) to error
                }
            }
            PrimaryButton(if (sending == Category.BLAZIN_RESULTS) "Grading this week..." else "Test Blazin’ results",
                enabled = sending == null, modifier = Modifier.fillMaxWidth()) {
                run(Category.BLAZIN_RESULTS) { Notify.sendPreview(key, Category.BLAZIN_RESULTS) }
            }
            PrimaryButton(if (sending == Category.PICK_REMINDERS) "Checking picks..." else "Test pick reminder",
                enabled = sending == null, modifier = Modifier.fillMaxWidth()) {
                run(Category.PICK_REMINDERS) { Notify.sendPreview(key, Category.PICK_REMINDERS) }
            }
            status?.let { (ok, text) -> StatusLine(on = ok, text) }
            Body("The reminder test lists everyone with picks to make; a real reminder shows each person only their own.",
                color = LocalSite.current.textLight, size = 12.sp)
        }
    }

    @Composable
    private fun UnlockCard(onUnlocked: () -> Unit) {
        val site = LocalSite.current
        var key by remember { mutableStateOf("") }
        var wrong by remember { mutableStateOf(false) }
        Card {
            Label("Admin key")
            Body("Admin Settings is for Stephen only. Enter the admin key to open it on this phone.")
            Field("Key", key, { key = it; wrong = false }, secret = true)
            PrimaryButton("Unlock", enabled = key.isNotBlank(), modifier = Modifier.fillMaxWidth()) {
                if (prefs.isAdminKey(key)) {
                    prefs.adminKey = key
                    onUnlocked()
                } else {
                    wrong = true
                }
            }
            if (wrong) StatusLine(on = false, "That key isn't right.")
        }
    }

    @Composable
    private fun AdminCard() {
        val site = LocalSite.current
        val key = remember { prefs.adminKey }
        var title by remember { mutableStateOf("NFL Picks") }
        var body by remember { mutableStateOf("") }
        var sending by remember { mutableStateOf(false) }
        var status by remember { mutableStateOf<Pair<Boolean, String>?>(null) }
        val scope = rememberCoroutineScope()

        Card {
            Label("Message the group")
            Body("Goes to every phone with the app and notifications on.")
            Field("Title", title, { title = it })
            Field("Message", body, { body = it }, lines = 3)
            PrimaryButton(
                if (sending) "Sending..." else "Send to the group",
                enabled = !sending && key.isNotBlank() && body.isNotBlank(),
                modifier = Modifier.fillMaxWidth()
            ) {
                sending = true
                status = null
                scope.launch {
                    val error = withContext(Dispatchers.IO) {
                        Notify.send(key.trim(), title.ifBlank { "NFL Picks" }, body.trim())
                    }
                    sending = false
                    status = if (error == null) true to "Sent." else false to error
                    if (error == null) body = ""
                }
            }
            status?.let { (ok, text) -> StatusLine(on = ok, text) }
            Spacer(Modifier.height(0.dp))
        }
    }
}
