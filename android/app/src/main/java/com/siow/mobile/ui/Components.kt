package com.siow.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Info
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.BottomSheetDefaults
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.siow.mobile.SiowApp
import com.siow.mobile.data.Toast
import com.siow.mobile.data.ToastKind
import com.siow.mobile.util.Strings

val LocalLang = compositionLocalOf { "fa" }

@Composable
fun tr(key: String, vararg args: Pair<String, Any?>): String = Strings.t(LocalLang.current, key, *args)

@Composable
fun appContainer(): com.siow.mobile.AppContainer =
    (LocalContext.current.applicationContext as SiowApp).container

data class PresenceInfo(val online: Boolean, val presence: String)

/** Picks a legible foreground (WCAG-aware crossover) for an arbitrary accent fill. */
fun contentColorOn(color: Color): Color =
    if (color.luminance() > 0.22f) SiowColors.AccentInk else Color.White

/** Left-to-right isolate wrapper so "@handle" never flips to "handle@" inside RTL text. */
fun atHandle(username: String): String = "\u2066@$username\u2069"

/** Full-bleed atmospheric backdrop: obsidian ink with restrained saffron / mint light pools. */
@Composable
fun SiowBackdrop(modifier: Modifier = Modifier) {
    Canvas(modifier.fillMaxSize()) {
        drawRect(SiowColors.Bg)
        val w = size.width
        val h = size.height
        val c1 = Offset(w * 0.12f, h * 0.02f)
        val r1 = w * 0.95f
        drawCircle(
            brush = Brush.radialGradient(
                colors = listOf(SiowColors.Accent.copy(alpha = 0.13f), Color.Transparent),
                center = c1,
                radius = r1,
            ),
            radius = r1,
            center = c1,
        )
        val c2 = Offset(w * 0.95f, h * 0.38f)
        val r2 = w * 0.8f
        drawCircle(
            brush = Brush.radialGradient(
                colors = listOf(SiowColors.Accent2.copy(alpha = 0.09f), Color.Transparent),
                center = c2,
                radius = r2,
            ),
            radius = r2,
            center = c2,
        )
    }
}

/** Brand mark + "Siow" lockup used on boot, sign-in and headers. */
@Composable
fun SiowWordmark(
    modifier: Modifier = Modifier,
    markSize: Dp = 36.dp,
    textSize: androidx.compose.ui.unit.TextUnit = 24.sp,
) {
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SiowBrandMark(size = markSize, corner = markSize * 0.32f)
        Text(
            text = tr("app_name"),
            style = MaterialTheme.typography.headlineSmall.copy(fontSize = textSize, letterSpacing = 0.2.sp),
            fontWeight = FontWeight.Bold,
            color = SiowColors.Text,
            maxLines = 1,
        )
    }
}

/**
 * The Siow mark: a rounded ink tile holding a hand-drawn "signal S" in the
 * saffron-to-apricot brand gradient with a small mint presence dot.
 */
@Composable
fun SiowBrandMark(
    modifier: Modifier = Modifier,
    size: Dp = 44.dp,
    corner: Dp = 14.dp,
    dim: Boolean = false,
) {
    val shape = RoundedCornerShape(corner)
    Box(
        modifier = modifier
            .size(size)
            .alpha(if (dim) 0.65f else 1f)
            .clip(shape)
            .background(SiowColors.Surface2)
            .border(1.dp, SiowColors.Accent.copy(alpha = 0.32f), shape),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.fillMaxSize()) {
            val w = this.size.width
            val h = this.size.height
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(SiowColors.Accent.copy(alpha = 0.24f), Color.Transparent),
                    center = Offset(w * 0.22f, h * 0.16f),
                    radius = w * 0.9f,
                ),
                radius = w * 0.9f,
                center = Offset(w * 0.22f, h * 0.16f),
            )
            val stroke = Stroke(width = w * 0.105f, cap = StrokeCap.Round, join = StrokeJoin.Round)
            val s = Path().apply {
                moveTo(w * 0.68f, h * 0.33f)
                cubicTo(w * 0.61f, h * 0.19f, w * 0.33f, h * 0.18f, w * 0.31f, h * 0.37f)
                cubicTo(w * 0.29f, h * 0.52f, w * 0.70f, h * 0.46f, w * 0.69f, h * 0.64f)
                cubicTo(w * 0.68f, h * 0.83f, w * 0.38f, h * 0.82f, w * 0.31f, h * 0.68f)
            }
            drawPath(
                path = s,
                brush = Brush.linearGradient(
                    colors = listOf(Color(0xFFF9D083), Color(0xFFE79752)),
                    start = Offset(0f, 0f),
                    end = Offset(w, h),
                ),
                style = stroke,
            )
            drawCircle(
                color = SiowColors.Accent2,
                radius = w * 0.058f,
                center = Offset(w * 0.76f, h * 0.25f),
            )
        }
    }
}

@Composable
fun PresenceDot(
    online: Boolean,
    presence: String,
    size: Dp = 12.dp,
    modifier: Modifier = Modifier,
    ringColor: Color = SiowColors.Surface,
) {
    Box(
        modifier
            .size(size)
            .clip(CircleShape)
            .background(presenceColor(presence, online))
            .border(2.dp, ringColor, CircleShape)
    )
}

@Composable
fun SiowAvatar(
    initials: String,
    colorHex: String?,
    accentHex: String?,
    avatarUrl: String?,
    size: Dp,
    modifier: Modifier = Modifier,
    presence: PresenceInfo? = null,
    onClick: (() -> Unit)? = null,
    shape: Shape = CircleShape,
) {
    val container = appContainer()
    val url = remember(avatarUrl, container.store) { container.store.fileUrl(avatarUrl) }
    val c1 = hexColor(colorHex, SiowColors.Accent)
    val c2 = hexColor(accentHex ?: colorHex, SiowColors.Accent2)
    val textSize = when {
        size >= 88.dp -> 30.sp
        size >= 64.dp -> 22.sp
        size >= 44.dp -> 16.sp
        size >= 34.dp -> 12.sp
        else -> 10.sp
    }
    Box(modifier.size(size)) {
        val inner = Modifier
            .fillMaxSize()
            .clip(shape)
            .background(Brush.linearGradient(listOf(c1, c2)))
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        Box(inner, contentAlignment = Alignment.Center) {
            Text(
                text = initials,
                color = Color.White,
                fontWeight = FontWeight.Bold,
                fontSize = textSize,
                maxLines = 1,
                textAlign = TextAlign.Center,
            )
            if (url != null) {
                AsyncImage(
                    model = ImageRequest.Builder(LocalContext.current).data(url).crossfade(true).build(),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(shape),
                )
            }
        }
        // A fine inner highlight keeps avatars crisp against dark surfaces.
        Box(
            Modifier
                .fillMaxSize()
                .border(1.dp, Color.White.copy(alpha = 0.10f), shape)
        )
        if (presence != null) {
            PresenceDot(
                online = presence.online,
                presence = presence.presence,
                size = if (size >= 44.dp) 14.dp else 11.dp,
                ringColor = SiowColors.Surface,
                modifier = Modifier.align(Alignment.BottomEnd),
            )
        }
    }
}

@Composable
fun IconTile(
    icon: ImageVector,
    contentDescription: String?,
    tint: Color,
    modifier: Modifier = Modifier,
    size: Dp = 42.dp,
    corner: Dp = 13.dp,
    background: Color = tint.copy(alpha = 0.12f),
    borderColor: Color = Color.Transparent,
) {
    val shape = RoundedCornerShape(corner)
    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(background)
            .then(if (borderColor != Color.Transparent) Modifier.border(1.dp, borderColor, shape) else Modifier),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = contentDescription, tint = tint, modifier = Modifier.size(size * 0.48f))
    }
}

/** 48dp touch target with a 40dp visual tile. */
@Composable
fun SiowIconButton(
    icon: ImageVector,
    contentDescription: String?,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    tint: Color = SiowColors.TextDim,
    background: Color = Color.Transparent,
    borderColor: Color = Color.Transparent,
    shape: Shape = RoundedCornerShape(14.dp),
) {
    Box(
        modifier = modifier
            .size(48.dp)
            .alpha(if (enabled) 1f else 0.45f)
            .clip(shape)
            .clickable(enabled = enabled, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(40.dp)
                .clip(shape)
                .background(background)
                .then(if (borderColor != Color.Transparent) Modifier.border(1.dp, borderColor, shape) else Modifier),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = contentDescription, tint = tint, modifier = Modifier.size(21.dp))
        }
    }
}

@Composable
fun SiowCard(
    modifier: Modifier = Modifier,
    shape: Shape = SiowShapes.Card,
    color: Color = SiowColors.Surface,
    borderColor: Color = SiowColors.OutlineSoft,
    contentPadding: PaddingValues = PaddingValues(0.dp),
    onClick: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = modifier
            .clip(shape)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        shape = shape,
        color = color,
        contentColor = SiowColors.Text,
        border = BorderStroke(1.dp, borderColor),
        tonalElevation = 0.dp,
    ) {
        Column(Modifier.padding(contentPadding), content = content)
    }
}

@Composable
fun Pill(
    text: String,
    color: Color = SiowColors.Accent,
    modifier: Modifier = Modifier,
    filled: Boolean = false,
    leading: (@Composable () -> Unit)? = null,
) {
    val content = if (filled) contentColorOn(color) else color
    Surface(
        modifier = modifier,
        shape = SiowShapes.Pill,
        color = if (filled) color else color.copy(alpha = 0.13f),
        contentColor = content,
        border = if (filled) null else BorderStroke(1.dp, color.copy(alpha = 0.18f)),
        tonalElevation = 0.dp,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (leading != null) leading()
            Text(
                text = text,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun UnreadBadge(count: Long, mention: Boolean = false, modifier: Modifier = Modifier) {
    if (count <= 0) return
    val label = if (count > 99) "99+" else count.toString()
    val bg = if (mention) SiowColors.DangerSolid else SiowColors.Accent
    val fg = if (mention) SiowColors.OnDanger else SiowColors.AccentInk
    Box(
        modifier
            .height(21.dp)
            .widthIn(min = 21.dp)
            .clip(RoundedCornerShape(11.dp))
            .background(bg)
            .padding(horizontal = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = fg,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Bold,
        )
    }
}

@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier, trailing: (@Composable () -> Unit)? = null) {
    val en = LocalLang.current == "en"
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(top = 14.dp, bottom = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            Modifier
                .width(3.dp)
                .height(13.dp)
                .clip(RoundedCornerShape(2.dp))
                .background(SiowColors.Accent)
        )
        Text(
            text = if (en) text.uppercase() else text,
            style = MaterialTheme.typography.labelMedium,
            color = SiowColors.TextDim,
            fontWeight = FontWeight.SemiBold,
            letterSpacing = if (en) 0.9.sp else 0.sp,
            modifier = Modifier.weight(1f),
        )
        if (trailing != null) trailing()
    }
}

@Composable
fun EmptyState(
    icon: ImageVector,
    title: String,
    body: String? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 28.dp, vertical = 36.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(contentAlignment = Alignment.Center) {
            Box(
                Modifier
                    .size(92.dp)
                    .clip(CircleShape)
                    .background(SiowColors.Surface)
                    .border(1.dp, SiowColors.OutlineSoft, CircleShape)
            )
            Box(
                Modifier
                    .size(66.dp)
                    .clip(RoundedCornerShape(22.dp))
                    .background(SiowColors.AccentSoft)
                    .border(1.dp, SiowColors.Accent.copy(alpha = 0.22f), RoundedCornerShape(22.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(icon, contentDescription = null, tint = SiowColors.Accent, modifier = Modifier.size(30.dp))
            }
        }
        Spacer(Modifier.height(18.dp))
        Text(title, style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center)
        if (!body.isNullOrBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(
                body,
                style = MaterialTheme.typography.bodyMedium,
                color = SiowColors.TextDim,
                textAlign = TextAlign.Center,
            )
        }
        if (actionLabel != null && onAction != null) {
            Spacer(Modifier.height(18.dp))
            SiowButton(text = actionLabel, onClick = onAction, modifier = Modifier.widthIn(max = 280.dp))
        }
    }
}

@Composable
fun LoadingState(text: String? = null, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.5.dp, modifier = Modifier.size(30.dp))
        if (!text.isNullOrBlank()) {
            Spacer(Modifier.height(12.dp))
            Text(text, style = MaterialTheme.typography.bodyMedium, color = SiowColors.TextDim)
        }
    }
}

@Composable
fun ErrorState(text: String, onRetry: (() -> Unit)? = null, retryLabel: String = tr("retry"), modifier: Modifier = Modifier) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 24.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier
                .size(58.dp)
                .clip(RoundedCornerShape(19.dp))
                .background(SiowColors.Danger.copy(alpha = 0.12f))
                .border(1.dp, SiowColors.Danger.copy(alpha = 0.22f), RoundedCornerShape(19.dp)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = SiowColors.Danger, modifier = Modifier.size(28.dp))
        }
        Spacer(Modifier.height(12.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = SiowColors.TextDim, textAlign = TextAlign.Center)
        if (onRetry != null) {
            Spacer(Modifier.height(14.dp))
            SiowOutlineButton(text = retryLabel, onClick = onRetry)
        }
    }
}

@Composable
fun InlineError(text: String, modifier: Modifier = Modifier) {
    Surface(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = SiowColors.Danger.copy(alpha = 0.10f),
        contentColor = Color(0xFFFFC4CA),
        border = BorderStroke(1.dp, SiowColors.Danger.copy(alpha = 0.24f)),
        tonalElevation = 0.dp,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = SiowColors.Danger, modifier = Modifier.size(18.dp))
            Text(text, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
        }
    }
}

@Composable
fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedBorderColor = SiowColors.Accent.copy(alpha = 0.85f),
    unfocusedBorderColor = SiowColors.Outline,
    disabledBorderColor = SiowColors.OutlineSoft,
    errorBorderColor = SiowColors.Danger,
    focusedLabelColor = SiowColors.Accent,
    unfocusedLabelColor = SiowColors.Muted,
    cursorColor = SiowColors.Accent,
    focusedContainerColor = SiowColors.Surface2,
    unfocusedContainerColor = SiowColors.Surface2,
    disabledContainerColor = SiowColors.Surface2.copy(alpha = 0.5f),
    errorContainerColor = SiowColors.Surface2,
    focusedTextColor = SiowColors.Text,
    unfocusedTextColor = SiowColors.Text,
    disabledTextColor = SiowColors.Muted,
    focusedPlaceholderColor = SiowColors.Muted,
    unfocusedPlaceholderColor = SiowColors.Muted,
)

@Composable
fun SiowField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String? = null,
    enabled: Boolean = true,
    singleLine: Boolean = true,
    maxLines: Int = if (singleLine) 1 else 6,
    leadingIcon: (@Composable () -> Unit)? = null,
    trailingIcon: (@Composable () -> Unit)? = null,
    keyboardType: KeyboardType = KeyboardType.Text,
    keyboardOptions: KeyboardOptions = KeyboardOptions(keyboardType = keyboardType),
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    isError: Boolean = false,
    shape: Shape = SiowShapes.Field,
    textStyle: TextStyle = MaterialTheme.typography.bodyMedium,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        modifier = modifier,
        enabled = enabled,
        label = label?.let { { Text(it) } },
        placeholder = placeholder?.let { { Text(it) } },
        singleLine = singleLine,
        maxLines = maxLines,
        leadingIcon = leadingIcon,
        trailingIcon = trailingIcon,
        isError = isError,
        shape = shape,
        textStyle = textStyle,
        visualTransformation = visualTransformation,
        keyboardOptions = keyboardOptions,
        keyboardActions = keyboardActions,
        colors = fieldColors(),
    )
}

@Composable
fun SiowButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
    icon: ImageVector? = null,
    accent: Color = SiowColors.Accent,
) {
    val fg = contentColorOn(accent)
    Button(
        onClick = onClick,
        modifier = modifier.height(50.dp),
        enabled = enabled && !loading,
        shape = SiowShapes.Button,
        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 0.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = accent,
            contentColor = fg,
            disabledContainerColor = SiowColors.Surface2,
            disabledContentColor = SiowColors.Muted,
        ),
    ) {
        if (loading) {
            CircularProgressIndicator(color = fg, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
        } else if (icon != null) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(18.dp))
        }
        if (loading || icon != null) Spacer(Modifier.width(8.dp))
        Text(text, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun SiowOutlineButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    icon: ImageVector? = null,
    tint: Color = SiowColors.Text,
    borderColor: Color = SiowColors.Outline,
) {
    OutlinedButton(
        onClick = onClick,
        modifier = modifier.height(48.dp),
        enabled = enabled,
        shape = SiowShapes.Button,
        border = BorderStroke(1.dp, if (enabled) borderColor else SiowColors.OutlineSoft),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = tint, disabledContentColor = SiowColors.Muted),
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(8.dp))
        }
        Text(text, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun SiowScreenHeader(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    titleStyle: TextStyle = MaterialTheme.typography.headlineMedium,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (leading != null) leading()
        Column(Modifier.weight(1f)) {
            Text(
                text = title,
                style = titleStyle,
                color = SiowColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = SiowColors.Muted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(top = 1.dp),
                )
            }
        }
        if (trailing != null) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                trailing()
            }
        }
    }
}

@Composable
fun SiowSubHeader(
    title: String,
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    subtitleColor: Color = SiowColors.Muted,
    leading: (@Composable () -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Surface(
        color = SiowColors.Surface,
        contentColor = SiowColors.Text,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(start = 6.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                SiowIconButton(
                    icon = Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = tr("back"),
                    onClick = onBack,
                    tint = SiowColors.Text,
                    background = SiowColors.Surface2,
                    borderColor = SiowColors.OutlineSoft,
                )
                if (leading != null) {
                    Spacer(Modifier.width(2.dp))
                    leading()
                }
                Column(
                    Modifier
                        .weight(1f)
                        .padding(start = 4.dp, end = 4.dp)
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                        color = SiowColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!subtitle.isNullOrBlank()) {
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = subtitleColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, content = actions)
            }
            HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
        }
    }
}

@Composable
fun ConfirmDialog(
    title: String,
    body: String? = null,
    confirmLabel: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
    destructive: Boolean = true,
    dismissLabel: String = tr("cancel"),
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = SiowColors.Surface,
        titleContentColor = SiowColors.Text,
        textContentColor = SiowColors.TextDim,
        shape = RoundedCornerShape(24.dp),
        icon = {
            Box(
                Modifier
                    .size(46.dp)
                    .clip(RoundedCornerShape(15.dp))
                    .background((if (destructive) SiowColors.Danger else SiowColors.Accent).copy(alpha = 0.13f))
                    .border(1.dp, (if (destructive) SiowColors.Danger else SiowColors.Accent).copy(alpha = 0.24f), RoundedCornerShape(15.dp)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.Default.ErrorOutline,
                    contentDescription = null,
                    tint = if (destructive) SiowColors.Danger else SiowColors.Accent,
                    modifier = Modifier.size(23.dp),
                )
            }
        },
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = if (body != null) ({ Text(body, style = MaterialTheme.typography.bodyMedium) }) else null,
        confirmButton = {
            Button(
                onClick = onConfirm,
                shape = RoundedCornerShape(13.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (destructive) SiowColors.DangerSolid else SiowColors.Accent,
                    contentColor = if (destructive) SiowColors.OnDanger else SiowColors.AccentInk,
                ),
                modifier = Modifier.height(44.dp),
            ) {
                Text(confirmLabel, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        },
        dismissButton = {
            OutlinedButton(
                onClick = onDismiss,
                shape = RoundedCornerShape(13.dp),
                border = BorderStroke(1.dp, SiowColors.Outline),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                modifier = Modifier.height(44.dp),
            ) {
                Text(dismissLabel, color = SiowColors.TextDim, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        },
    )
}

@Composable
fun TextInputDialog(
    title: String,
    label: String,
    initial: String,
    confirmLabel: String,
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
    singleLine: Boolean = false,
    maxLength: Int? = null,
    hint: String? = null,
    enabled: Boolean = true,
    placeholder: String? = null,
) {
    var value by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = SiowColors.Surface,
        titleContentColor = SiowColors.Text,
        textContentColor = SiowColors.TextDim,
        shape = RoundedCornerShape(24.dp),
        title = { Text(title, style = MaterialTheme.typography.titleLarge) },
        text = {
            Column {
                SiowField(
                    value = value,
                    onValueChange = { v -> value = if (maxLength != null) v.take(maxLength) else v },
                    label = label,
                    placeholder = placeholder,
                    singleLine = singleLine,
                    maxLines = if (singleLine) 1 else 8,
                    enabled = enabled,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (hint != null) {
                    Spacer(Modifier.height(6.dp))
                    Text(hint, style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(value) },
                enabled = enabled && value.trim().isNotEmpty(),
                shape = RoundedCornerShape(13.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = SiowColors.Accent,
                    contentColor = SiowColors.AccentInk,
                    disabledContainerColor = SiowColors.Surface2,
                    disabledContentColor = SiowColors.Muted,
                ),
                modifier = Modifier.height(44.dp),
            ) {
                Text(confirmLabel, fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        },
        dismissButton = {
            OutlinedButton(
                onClick = onDismiss,
                shape = RoundedCornerShape(13.dp),
                border = BorderStroke(1.dp, SiowColors.Outline),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                modifier = Modifier.height(44.dp),
            ) {
                Text(tr("cancel"), color = SiowColors.TextDim, fontWeight = FontWeight.SemiBold)
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SiowSheet(
    title: String?,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = state,
        containerColor = SiowColors.Surface,
        contentColor = SiowColors.Text,
        scrimColor = Color(0xB805070A),
        dragHandle = {
            Box(Modifier.padding(top = 10.dp, bottom = 8.dp)) {
                BottomSheetDefaults.DragHandle(width = 38.dp, height = 4.dp, color = SiowColors.Surface3)
            }
        },
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        // Must run inside the sheet content: Material3 derives the dialog's system-bar
        // appearance from contentColor (light text -> light nav bar). Force dark bars
        // with a transparent background so no pale strip shows under the sheet.
        SheetSystemBars()
        if (title != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 20.dp, end = 8.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(title, style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Default.Close, contentDescription = tr("close"), tint = SiowColors.TextDim, modifier = Modifier.size(20.dp))
                }
            }
        } else {
            Spacer(Modifier.height(4.dp))
        }
        Column(Modifier.navigationBarsPadding(), content = content)
    }
}

/** Keeps the sheet's own dialog window edge-to-edge with light system-bar icons on dark. */
@Composable
private fun SheetSystemBars() {
    val view = LocalView.current
    SideEffect {
        val window = (view as? DialogWindowProvider)?.window
            ?: (view.parent as? DialogWindowProvider)?.window
            ?: return@SideEffect
        @Suppress("DEPRECATION")
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.isNavigationBarContrastEnforced = false
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightNavigationBars = false
            isAppearanceLightStatusBars = false
        }
    }
}

@Composable
fun ToastHost(toasts: List<Toast>, onDismiss: (Long) -> Unit, modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        for (t in toasts.takeLast(3)) {
            val accent = when (t.kind) {
                ToastKind.ERROR -> SiowColors.Danger
                ToastKind.OK -> SiowColors.Success
                ToastKind.INFO -> SiowColors.Accent2
            }
            val icon = when (t.kind) {
                ToastKind.ERROR -> Icons.Default.ErrorOutline
                ToastKind.OK -> Icons.Default.CheckCircle
                ToastKind.INFO -> Icons.Default.Info
            }
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = SiowColors.Surface3,
                contentColor = SiowColors.Text,
                border = BorderStroke(1.dp, SiowColors.Outline),
                shadowElevation = 8.dp,
                modifier = Modifier
                    .widthIn(max = 440.dp)
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(16.dp))
                    .clickable { onDismiss(t.id) },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        Modifier
                            .size(28.dp)
                            .clip(RoundedCornerShape(9.dp))
                            .background(accent.copy(alpha = 0.14f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(16.dp))
                    }
                    Text(t.text, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                }
            }
        }
    }
}

/** Full-screen dim scrim + centered/bottom content used for lightweight custom overlays. */
@Composable
fun Scrim(onDismiss: () -> Unit, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Box(
        modifier = modifier
            .fillMaxSize()
            .background(SiowColors.Scrim)
            .clickable(onClick = onDismiss),
    ) { content() }
}
