package com.siow.mobile.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.siow.mobile.R

/**
 * Siow identity — "Ink & Saffron".
 *
 * A warm, editorial dark palette: obsidian ink surfaces, alabaster type, a
 * restrained saffron accent for primary actions and a cool mint secondary for
 * links, presence and live/voice states. The app is dark-first; all colours
 * live here so every screen stays coherent.
 */
object SiowColors {
    val Bg = Color(0xFF090B0F)
    val Surface = Color(0xFF10141A)
    val Surface2 = Color(0xFF171C24)
    val Surface3 = Color(0xFF202733)
    val Outline = Color(0xFF2A3341)
    val OutlineSoft = Color(0xFF1B222C)

    /** Primary brand accent — warm saffron. Use [AccentInk] on top of it. */
    val Accent = Color(0xFFF0B45A)
    /** Secondary accent — Persian mint. Good for links, hashtags and live states. */
    val Accent2 = Color(0xFF63D4C5)
    val AccentSoft = Color(0x26F0B45A)
    val Accent2Soft = Color(0x1F63D4C5)
    /** Text / icon colour that passes contrast on saffron surfaces. */
    val AccentInk = Color(0xFF1B1305)

    val Text = Color(0xFFF5F1E8)
    val TextDim = Color(0xFFC1C8D1)
    val Muted = Color(0xFF8792A1)
    /** Error / destructive text & icons on dark surfaces. */
    val Danger = Color(0xFFFF6B78)
    /** Filled destructive surfaces — deep enough for white foreground text. */
    val DangerSolid = Color(0xFFC63A4C)
    val OnDanger = Color(0xFFFFF3F4)
    val Success = Color(0xFF5FD6A1)
    val Warning = Color(0xFFF3C36B)
    val Idle = Color(0xFFF0B45A)
    val Offline = Color(0xFF5D6877)

    /** Scrim for overlays / dialogs. */
    val Scrim = Color(0xCC05070A)

    val BrandBrush: Brush = Brush.linearGradient(listOf(Color(0xFFF7C873), Color(0xFFE99A55)))
    val BrandBrushSoft: Brush = Brush.linearGradient(listOf(Color(0x33F0B45A), Color(0x1F63D4C5)))
    val OwnBubble: Brush = Brush.linearGradient(listOf(Color(0xFF3A2B16), Color(0xFF20302F)))
    val BackdropBrush: Brush = Brush.verticalGradient(listOf(Color(0xFF111722), Bg, Bg))
}

/** Shared corner shapes for the Siow surface system. */
object SiowShapes {
    val Card = RoundedCornerShape(22.dp)
    val Panel = RoundedCornerShape(18.dp)
    val Row = RoundedCornerShape(16.dp)
    val Field = RoundedCornerShape(16.dp)
    val Button = RoundedCornerShape(16.dp)
    val Tile = RoundedCornerShape(14.dp)
    val Bubble = RoundedCornerShape(20.dp)
    val Pill = RoundedCornerShape(50)
}

/** Vazirmatn — designed for Persian, with balanced Latin glyphs. */
val SiowFontFamily = FontFamily(
    Font(R.font.vazirmatn_regular, FontWeight.Normal),
    Font(R.font.vazirmatn_medium, FontWeight.Medium),
    Font(R.font.vazirmatn_semibold, FontWeight.SemiBold),
    Font(R.font.vazirmatn_bold, FontWeight.Bold),
)

fun parseHexColor(hex: String?, fallback: Color = SiowColors.Accent): Color {
    val raw = hex?.trim()?.removePrefix("#") ?: return fallback
    if (raw.length != 6 && raw.length != 8) return fallback
    return try {
        val v = raw.toLong(16)
        if (raw.length == 6) Color(0xFF000000L or v) else Color(v)
    } catch (_: Throwable) {
        fallback
    }
}

@Composable
fun hexColor(hex: String?, fallback: Color = SiowColors.Accent): Color =
    remember(hex, fallback) { parseHexColor(hex, fallback) }

fun presenceColor(presence: String, online: Boolean): Color {
    val p = presence.lowercase()
    if (!online) return SiowColors.Offline
    return when (p) {
        "dnd" -> SiowColors.Danger
        "idle" -> SiowColors.Idle
        "invisible", "offline" -> SiowColors.Offline
        else -> SiowColors.Success
    }
}

fun presenceKey(online: Boolean, presence: String): String {
    // Matches the desktop client: a specific public presence wins, "offline"
    // (or absent) falls back to the live online flag so stale/incomplete
    // presence strings never make an offline member look available.
    val p = presence.trim().lowercase()
    val key = if (p.isNotEmpty() && p != "offline") p else if (online) "online" else "offline"
    return "presence.$key"
}

private val SiowTypography = Typography(
    displaySmall = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Bold, fontSize = 32.sp, lineHeight = 40.sp),
    headlineLarge = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Bold, fontSize = 28.sp, lineHeight = 36.sp),
    headlineMedium = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Bold, fontSize = 24.sp, lineHeight = 32.sp),
    headlineSmall = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Bold, fontSize = 21.sp, lineHeight = 28.sp),
    titleLarge = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Bold, fontSize = 19.sp, lineHeight = 26.sp),
    titleMedium = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, lineHeight = 22.sp),
    titleSmall = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.SemiBold, fontSize = 13.sp, lineHeight = 19.sp),
    bodyLarge = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Normal, fontSize = 15.sp, lineHeight = 23.sp),
    bodyMedium = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Normal, fontSize = 14.sp, lineHeight = 21.sp),
    bodySmall = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Normal, fontSize = 12.sp, lineHeight = 18.sp),
    labelLarge = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, lineHeight = 20.sp),
    labelMedium = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.SemiBold, fontSize = 12.sp, lineHeight = 17.sp),
    labelSmall = TextStyle(fontFamily = SiowFontFamily, fontWeight = FontWeight.Medium, fontSize = 11.sp, lineHeight = 15.sp),
)

@Composable
fun SiowTheme(content: @Composable () -> Unit) {
    val scheme = darkColorScheme(
        primary = SiowColors.Accent,
        onPrimary = SiowColors.AccentInk,
        primaryContainer = Color(0xFF3A2C15),
        onPrimaryContainer = Color(0xFFFFE4BC),
        secondary = SiowColors.Accent2,
        onSecondary = Color(0xFF04201D),
        secondaryContainer = Color(0xFF173A38),
        onSecondaryContainer = Color(0xFFCFFBF4),
        tertiary = SiowColors.Success,
        onTertiary = Color(0xFF04251A),
        background = SiowColors.Bg,
        onBackground = SiowColors.Text,
        surface = SiowColors.Surface,
        onSurface = SiowColors.Text,
        surfaceVariant = SiowColors.Surface2,
        onSurfaceVariant = SiowColors.TextDim,
        surfaceContainerLowest = SiowColors.Bg,
        surfaceContainerLow = SiowColors.Surface,
        surfaceContainer = SiowColors.Surface,
        surfaceContainerHigh = SiowColors.Surface2,
        surfaceContainerHighest = SiowColors.Surface3,
        outline = SiowColors.Outline,
        outlineVariant = SiowColors.OutlineSoft,
        error = SiowColors.Danger,
        onError = Color(0xFF2A070B),
        errorContainer = Color(0xFF4A1B22),
        onErrorContainer = Color(0xFFFFD9DD),
        scrim = SiowColors.Scrim,
    )
    MaterialTheme(colorScheme = scheme, typography = SiowTypography, content = content)
}
