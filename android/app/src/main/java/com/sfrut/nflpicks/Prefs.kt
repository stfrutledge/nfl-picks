package com.sfrut.nflpicks

import android.content.Context

/** The five pickers, in the order the site lists them. Cowherd is not a person with a phone. */
val PICKERS = listOf("Daniel", "Dylan", "Jason", "Sean", "Stephen")

/** Who can send messages to the group: the same rule as the site's admin-only buttons. */
const val ADMIN_PICKER = "Stephen"

const val SITE_URL = "https://stfrutledge.github.io/nfl-picks/"
const val WORKER_URL = "https://nfl-picks-proxy.stfrutledge.workers.dev"
/**
 * The site served from the admin's PC, for trying a change on a phone before
 * it goes live (Admin Settings > Load the site from this PC). The phone reaches
 * it as its own localhost through `adb reverse tcp:8000 tcp:8000`.
 */
const val DEV_SITE_URL = "http://localhost:8000/"

/** Everyone's phone subscribes to this one FCM topic, so a message to it reaches the group. */
const val GROUP_TOPIC = "group"

/** What Settings > Opening tab offers; the site's appOpeningTab knows the same ids. */
val OPENING_TABS = listOf("auto", "make-picks", "standings")

/** The longest stream delay, in seconds: 10 minutes (the site's STREAM_DELAY_MAX_S). */
const val STREAM_DELAY_MAX = 600

/**
 * What this phone remembers. No login: a picker is just a name chosen in
 * Settings, the same trust the site already runs on.
 */
class Prefs(context: Context) {
    private val prefs = context.getSharedPreferences("nflpicks", Context.MODE_PRIVATE)

    var picker: String?
        get() = prefs.getString("picker", null)
        set(value) = prefs.edit().putString("picker", value).apply()

    /**
     * The worker's NOTIFY_SECRET, typed in once on the admin's phone. It is
     * never built into the APK, which goes to everyone.
     */
    var adminKey: String
        get() = prefs.getString("adminKey", "") ?: ""
        set(value) = prefs.edit().putString("adminKey", value.trim()).apply()

    /**
     * Whether a key is the admin key: its SHA-256 against the one built in
     * from admin.properties. A build without that hash accepts any key, and
     * the worker - which checks the real secret - is then the only gate.
     */
    fun isAdminKey(key: String): Boolean {
        val expected = BuildConfig.ADMIN_KEY_SHA256
        val trimmed = key.trim()
        if (trimmed.isEmpty()) return false
        if (expected.isEmpty()) return true
        val digest = java.security.MessageDigest.getInstance("SHA-256")
            .digest(trimmed.toByteArray())
            .joinToString("") { "%02x".format(it) }
        return java.security.MessageDigest.isEqual(digest.toByteArray(), expected.lowercase().toByteArray())
    }

    /** This phone has the admin key, so Admin Settings opens without asking. */
    val adminUnlocked: Boolean
        get() = isAdminKey(adminKey)

    /**
     * The site's saved theme toggle as last read off the page: true dark,
     * false light, null never set (Settings then follows the phone, as the
     * site does).
     */
    var siteDark: Boolean?
        get() = if (prefs.contains("siteDark")) prefs.getBoolean("siteDark", false) else null
        set(value) = prefs.edit().apply {
            if (value == null) remove("siteDark") else putBoolean("siteDark", value)
        }.apply()

    /**
     * The exact address of the last page that loaded in full. Every load has
     * its own address (MainActivity.load), and the WebView's cache keeps pages
     * by address, so this is how an offline start finds the last one.
     */
    var lastPageUrl: String?
        get() = prefs.getString("lastPageUrl", null)
        set(value) = prefs.edit().putString("lastPageUrl", value).apply()

    /**
     * Temperatures in the site's Game Details, "F" or "C". Fahrenheit by
     * default, as ESPN gives them; the page asks for it each time it draws one
     * (Bridge.temperatureUnit), so a change shows without a reload.
     */
    var temperatureUnit: String
        get() = if (prefs.getString("temperatureUnit", "F") == "C") "C" else "F"
        set(value) = prefs.edit().putString("temperatureUnit", if (value == "C") "C" else "F").apply()

    /**
     * The time zone the site draws kickoffs in, an id from TIME_ZONES. Eastern
     * by default, as the site has always shown them; the page asks for it as
     * it draws (Bridge.timeZone) and is redrawn when Settings changes it.
     */
    var timeZone: String
        get() = prefs.getString("timeZone", null)?.takeIf { id -> TIME_ZONES.any { it.id == id } }
            ?: TIME_ZONES.first().id
        set(value) = prefs.edit().putString("timeZone", value).apply()

    /**
     * Seconds to hold back live scores, for someone watching on a stream that
     * runs behind the broadcast (Settings > Stream delay): 0 (real time, the
     * default) to 10 minutes in 30-second steps. The page asks for it
     * (Bridge.streamDelay) and is told when Settings changes it. App only: the
     * website is always real time.
     */
    var streamDelay: Int
        get() = (prefs.getInt("streamDelay", 0) / 30 * 30).coerceIn(0, STREAM_DELAY_MAX)
        set(value) = prefs.edit().putInt("streamDelay", (value / 30 * 30).coerceIn(0, STREAM_DELAY_MAX)).apply()

    /**
     * Keep the site's Live tab up all the time (Settings > Tabs), instead of
     * only while the week's games are on. Off by default; the page asks for
     * it (Bridge.alwaysShowLive) and is told when Settings changes it.
     */
    var alwaysShowLive: Boolean
        get() = prefs.getBoolean("alwaysShowLive", false)
        set(value) = prefs.edit().putBoolean("alwaysShowLive", value).apply()

    /**
     * Keep the Guess Lines tab up all the time, instead of only from the end
     * of Sunday night's game to the end of Monday night's. Off by default.
     */
    var alwaysShowGuess: Boolean
        get() = prefs.getBoolean("alwaysShowGuess", false)
        set(value) = prefs.edit().putBoolean("alwaysShowGuess", value).apply()

    /**
     * The tab the site opens on (Settings > Opening tab): "auto" (Make Picks,
     * or Live on a Sunday), "make-picks" or "standings". The page asks for it
     * once as it loads (Bridge.openingTab).
     */
    var openingTab: String
        get() = prefs.getString("openingTab", null)?.takeIf { it in OPENING_TABS } ?: OPENING_TABS.first()
        set(value) = prefs.edit().putString("openingTab", value).apply()

    /**
     * A theme chosen in Settings that the page has not taken yet: "system",
     * "light" or "dark". The page's own saved theme stays the record, so its
     * header toggle and Settings change the same thing.
     */
    val themeWaiting: Boolean
        get() = prefs.contains("themeForPage")

    /** true dark, false light, null follows the phone. */
    fun chooseTheme(dark: Boolean?) {
        siteDark = dark
        val theme = when (dark) { null -> "system"; true -> "dark"; false -> "light" }
        prefs.edit().putString("themeForPage", theme).apply()
    }

    /** Hand the waiting theme over, once; empty when there is none. */
    fun takeTheme(): String {
        val theme = prefs.getString("themeForPage", null) ?: return ""
        prefs.edit().remove("themeForPage").apply()
        return theme
    }

    /** Whether Settings has already shown the system's permission prompt. */
    var askedForNotifications: Boolean
        get() = prefs.getBoolean("askedForNotifications", false)
        set(value) = prefs.edit().putBoolean("askedForNotifications", value).apply()

    // --- Notification settings: every category on, spoiler-free, quiet
    // midnight to 9am. The defaults the group agreed; each phone can change.

    fun categoryOn(category: Category): Boolean = prefs.getBoolean("notify.${category.id}", true)
    fun setCategoryOn(category: Category, on: Boolean) =
        prefs.edit().putBoolean("notify.${category.id}", on).apply()

    var spoilerFree: Boolean
        get() = prefs.getBoolean("notify.spoilerFree", true)
        set(value) = prefs.edit().putBoolean("notify.spoilerFree", value).apply()

    /** Load the site from the admin's PC ([DEV_SITE_URL]) instead of the live one. Off by default. */
    var devSite: Boolean
        get() = prefs.getBoolean("devSite", false)
        set(value) = prefs.edit().putBoolean("devSite", value).apply()

    var quietOn: Boolean
        get() = prefs.getBoolean("notify.quietOn", true)
        set(value) = prefs.edit().putBoolean("notify.quietOn", value).apply()

    /** Minutes after midnight. */
    var quietStart: Int
        get() = prefs.getInt("notify.quietStart", 0)
        set(value) = prefs.edit().putInt("notify.quietStart", value).apply()

    var quietEnd: Int
        get() = prefs.getInt("notify.quietEnd", 9 * 60)
        set(value) = prefs.edit().putInt("notify.quietEnd", value).apply()

    /** Everything Delivery.decide needs to know about this phone. */
    fun deliverySettings() = DeliverySettings(
        picker = picker,
        enabled = Category.entries.filter { categoryOn(it) }.toSet(),
        spoilerFree = spoilerFree,
        quietOn = quietOn,
        quietStart = quietStart,
        quietEnd = quietEnd,
        allOn = notificationsAllOn
    )

    /**
     * Settings > Notifications' switch: off and this phone shows nothing, held
     * ones included (they are decided again when they run). The phone stays
     * subscribed and the categories keep their choices, so on brings back
     * exactly what was there.
     */
    var notificationsAllOn: Boolean
        get() = prefs.getBoolean("notificationsAllOn", true)
        set(value) = prefs.edit().putBoolean("notificationsAllOn", value).apply()

    var subscribed: Boolean
        get() = prefs.getBoolean("subscribed", false)
        set(value) = prefs.edit().putBoolean("subscribed", value).apply()
}
