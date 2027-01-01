//! Server-side localization for Siow Music bot replies. The requesting
//! client's language (`fa` or `en`) is sent with each command and the chosen
//! text is stored with the bot chat message, so it renders identically on
//! every client and survives reloads. UI chrome remains localized client-side
//! through the frontend i18n dictionaries.

use super::models::MusicSearchResultDto;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BotLang {
    En,
    Fa,
}

impl BotLang {
    pub fn from_code(code: &str) -> Self {
        if code.trim().to_ascii_lowercase().starts_with("fa") {
            Self::Fa
        } else {
            Self::En
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::En => "en",
            Self::Fa => "fa",
        }
    }
}

fn template(lang: BotLang, key: &str) -> &'static str {
    match (lang, key) {
        // ------------------------------------------------------------ help
        (BotLang::En, "help") => "Siow Music commands\n\
/play <song, artist or URL> — search online catalogs and play, queue, or play a direct audio URL\n\
/search <text> — list playable, licensed results without playing\n\
/play <number> — play or queue a result from your last search\n\
/radio <station or query> — search public internet radio stations\n\
/queue — show the current track and queue\n\
/nowplaying (or /np) — show the current track, provider and license\n\
/pause — pause playback\n\
/resume — resume playback\n\
/skip (or /next) — skip to the next queued track\n\
/stop — stop playback and remove the bot from voice\n\
/clear — clear the queue\n\
/remove <number> — remove a queued track by its /queue number\n\
/volume <0-100> — set the shared playback volume\n\
/shuffle — toggle shuffle for the queue\n\
/repeat off|one|all — set the repeat mode\n\
/join — bring Siow Music into your voice channel\n\
/leave — make Siow Music leave the voice channel\n\
/help — show this help\n\
Only public-domain, CC0, CC BY and CC BY-SA audio is offered; each result shows its provider and license. Commands are never posted as chat messages.",
        (BotLang::Fa, "help") => "دستورهای Siow Music\n\
/play <نام آهنگ، خواننده یا نشانی> — جست‌وجو در کاتالوگ‌های آنلاین و پخش، افزودن به صف یا پخش نشانی مستقیم صوتی\n\
/search <متن> — نمایش فهرست نتیجه‌های قابل‌پخش و دارای مجوز بدون پخش\n\
/play <شماره> — پخش یا افزودن نتیجهٔ جست‌وجوی قبلی به صف\n\
/radio <نام ایستگاه یا عبارت> — جست‌وجوی ایستگاه‌های رادیوی اینترنتی عمومی\n\
/queue — نمایش آهنگ فعلی و صف\n\
/nowplaying (یا /np) — نمایش آهنگ فعلی، منبع و مجوز\n\
/pause — توقف موقت پخش\n\
/resume — ادامهٔ پخش\n\
/skip (یا /next) — رد کردن آهنگ و رفتن به آهنگ بعدی صف\n\
/stop — توقف پخش و خروج ربات از ویس\n\
/clear — پاک کردن صف\n\
/remove <شماره> — حذف آهنگ صف بر اساس شمارهٔ /queue\n\
/volume <۰ تا ۱۰۰> — تنظیم بلندی صدای مشترک پخش\n\
/shuffle — روشن یا خاموش کردن پخش درهم صف\n\
/repeat off|one|all — تنظیم حالت تکرار\n\
/join — آوردن Siow Music به کانال ویس شما\n\
/leave — خارج کردن Siow Music از کانال ویس\n\
/help — نمایش همین راهنما\n\
فقط آثار مالکیت عمومی، CC0، CC BY و CC BY-SA ارائه می‌شوند؛ منبع و مجوز هر نتیجه نمایش داده می‌شود. دستورها هرگز به‌عنوان پیام چت منتشر نمی‌شوند.",

        // ------------------------------------------------------------ errors
        (BotLang::En, "err.unknown_command") => "Unknown command: /{name}. Type /help to see the available music commands.",
        (BotLang::Fa, "err.unknown_command") => "دستور ناشناخته: /{name}. برای دیدن دستورهای موسیقی /help را بزنید.",
        (BotLang::En, "err.empty_command") => "Type /help to see the available music commands.",
        (BotLang::Fa, "err.empty_command") => "برای دیدن دستورهای موسیقی /help را بزنید.",
        (BotLang::En, "err.usage") => "Usage: {usage}",
        (BotLang::Fa, "err.usage") => "روش استفاده: {usage}",
        (BotLang::En, "usage.play") => "/play <song, artist, number or URL>",
        (BotLang::Fa, "usage.play") => "/play <نام آهنگ، خواننده، شماره یا نشانی>",
        (BotLang::En, "usage.search") => "/search <text>",
        (BotLang::Fa, "usage.search") => "/search <متن>",
        (BotLang::En, "usage.radio") => "/radio <station or query>",
        (BotLang::Fa, "usage.radio") => "/radio <نام ایستگاه یا عبارت>",
        (BotLang::En, "usage.volume") => "/volume <0-100>",
        (BotLang::Fa, "usage.volume") => "/volume <۰ تا ۱۰۰>",
        (BotLang::En, "usage.remove") => "/remove <number>",
        (BotLang::Fa, "usage.remove") => "/remove <شماره>",
        (BotLang::En, "usage.repeat") => "/repeat off|one|all",
        (BotLang::Fa, "usage.repeat") => "/repeat off|one|all",
        (BotLang::En, "usage.shuffle") => "/shuffle [on|off]",
        (BotLang::Fa, "usage.shuffle") => "/shuffle [on|off]",
        (BotLang::En, "err.command_too_long") => "That command is too long.",
        (BotLang::Fa, "err.command_too_long") => "این دستور بیش از حد طولانی است.",
        (BotLang::En, "err.query_too_long") => "That text is too long. Keep it under {max} characters.",
        (BotLang::Fa, "err.query_too_long") => "متن بیش از حد طولانی است. آن را کمتر از {max} نویسه نگه دارید.",
        (BotLang::En, "err.query_invalid") => "That text contains characters that are not allowed.",
        (BotLang::Fa, "err.query_invalid") => "این متن شامل نویسه‌های غیرمجاز است.",
        (BotLang::En, "err.url_too_long") => "That URL is too long.",
        (BotLang::Fa, "err.url_too_long") => "نشانی اینترنتی بیش از حد طولانی است.",
        (BotLang::En, "err.forbidden") => "You do not have access to music in that channel.",
        (BotLang::Fa, "err.forbidden") => "شما به موسیقی در آن کانال دسترسی ندارید.",
        (BotLang::En, "err.channel_not_found") => "That channel is not available.",
        (BotLang::Fa, "err.channel_not_found") => "آن کانال در دسترس نیست.",
        (BotLang::En, "err.no_voice") => "Join a voice channel first, or run this command from a voice channel.",
        (BotLang::Fa, "err.no_voice") => "ابتدا وارد یک کانال ویس شوید یا این دستور را از داخل کانال ویس اجرا کنید.",
        (BotLang::En, "err.no_session") => "There is no active music session in that voice channel.",
        (BotLang::Fa, "err.no_session") => "در آن کانال ویس هیچ نشست موسیقی فعالی وجود ندارد.",
        (BotLang::En, "err.nothing_playing") => "Nothing is playing right now.",
        (BotLang::Fa, "err.nothing_playing") => "در حال حاضر چیزی در حال پخش نیست.",
        (BotLang::En, "err.no_search") => "There are no active search results for this channel. Run /search <text> first.",
        (BotLang::Fa, "err.no_search") => "برای این کانال نتیجهٔ جست‌وجوی فعالی وجود ندارد. ابتدا /search <متن> را اجرا کنید.",
        (BotLang::En, "err.search_expired") => "Those search results have expired. Run /search again.",
        (BotLang::Fa, "err.search_expired") => "مدت اعتبار نتیجه‌های جست‌وجو تمام شده است. دوباره /search را اجرا کنید.",
        (BotLang::En, "err.bad_index") => "Choose a result number between 1 and {max}.",
        (BotLang::Fa, "err.bad_index") => "یک شمارهٔ نتیجه بین ۱ تا {max} انتخاب کنید.",
        (BotLang::En, "err.volume_range") => "Volume must be a whole number between 0 and 100.",
        (BotLang::Fa, "err.volume_range") => "بلندی صدا باید عددی صحیح بین ۰ تا ۱۰۰ باشد.",
        (BotLang::En, "err.repeat_mode") => "Repeat mode must be off, one or all.",
        (BotLang::Fa, "err.repeat_mode") => "حالت تکرار باید off، one یا all باشد.",
        (BotLang::En, "err.remove_index") => "Choose a queue item number between 1 and {max}.",
        (BotLang::Fa, "err.remove_index") => "یک شمارهٔ آهنگ در صف بین ۱ تا {max} انتخاب کنید.",
        (BotLang::En, "err.queue_empty") => "The queue is empty.",
        (BotLang::Fa, "err.queue_empty") => "صف خالی است.",
        (BotLang::En, "err.duplicate") => "That track is already playing or in the queue.",
        (BotLang::Fa, "err.duplicate") => "این آهنگ هم‌اکنون در حال پخش یا در صف است.",
        (BotLang::En, "err.queue_full") => "The queue is full (maximum {max} tracks).",
        (BotLang::Fa, "err.queue_full") => "صف پر است (حداکثر {max} آهنگ).",
        (BotLang::En, "err.no_results") => "No playable, properly licensed audio was found for \"{query}\". Try another search, a direct audio URL, or /radio <station>.",
        (BotLang::Fa, "err.no_results") => "برای «{query}» هیچ صوت قابل‌پخش با مجوز مشخص پیدا نشد. جست‌وجوی دیگری، نشانی مستقیم صوت یا /radio <ایستگاه> را امتحان کنید.",
        (BotLang::En, "err.providers_unavailable") => "Online music discovery is unavailable right now (providers did not respond). You can still use /play <direct audio URL> or /radio <station>.",
        (BotLang::Fa, "err.providers_unavailable") => "جست‌وجوی آنلاین موسیقی در حال حاضر در دسترس نیست (سرویس‌دهنده‌ها پاسخ ندادند). همچنان می‌توانید از /play <نشانی مستقیم صوت> یا /radio <ایستگاه> استفاده کنید.",
        (BotLang::En, "err.no_radio_results") => "No playable public radio stations were found for \"{query}\". Try another station name or a direct audio URL with /play <URL>.",
        (BotLang::Fa, "err.no_radio_results") => "برای «{query}» هیچ ایستگاه رادیوی عمومی قابل‌پخشی پیدا نشد. نام ایستگاه دیگری یا نشانی مستقیم صوت را با /play <نشانی> امتحان کنید.",
        (BotLang::En, "err.radio_unavailable") => "Radio station discovery is unavailable right now. Try again later or use /play <direct audio URL>.",
        (BotLang::Fa, "err.radio_unavailable") => "جست‌وجوی ایستگاه رادیو در حال حاضر در دسترس نیست. بعداً تلاش کنید یا از /play <نشانی مستقیم صوت> استفاده کنید.",
        (BotLang::En, "err.voice_busy") => "Another voice room is already active on this server. Join that room or try again later.",
        (BotLang::Fa, "err.voice_busy") => "اتاق ویس دیگری در این سرور فعال است. به همان اتاق بپیوندید یا بعداً تلاش کنید.",
        (BotLang::En, "err.voice_full") => "The voice room is full.",
        (BotLang::Fa, "err.voice_full") => "اتاق ویس پر است.",
        (BotLang::En, "err.too_many_sessions") => "The server has reached the maximum number of concurrent music sessions.",
        (BotLang::Fa, "err.too_many_sessions") => "سرور به بیشترین تعداد نشست‌های هم‌زمان موسیقی رسیده است.",
        (BotLang::En, "err.rate_limited") => "You are using music commands too quickly. Please wait a moment and try again.",
        (BotLang::Fa, "err.rate_limited") => "شما دستورهای موسیقی را بیش از حد سریع می‌فرستید. لطفاً کمی صبر کنید و دوباره تلاش کنید.",
        (BotLang::En, "err.internal") => "Something went wrong while handling that command. Please try again.",
        (BotLang::Fa, "err.internal") => "هنگام پردازش این دستور خطایی رخ داد. لطفاً دوباره تلاش کنید.",
        (BotLang::En, "err.source.invalid_url") => "That audio URL is not valid.",
        (BotLang::Fa, "err.source.invalid_url") => "نشانی صوت معتبر نیست.",
        (BotLang::En, "err.source.blocked_host") => "That host is local, internal or otherwise not allowed. Only public audio hosts are permitted.",
        (BotLang::Fa, "err.source.blocked_host") => "این میزبان محلی، داخلی یا غیرمجاز است. فقط میزبان‌های عمومی صوت مجاز هستند.",
        (BotLang::En, "err.source.blocked_address") => "That URL points to a private, loopback or reserved address and is blocked.",
        (BotLang::Fa, "err.source.blocked_address") => "این نشانی به یک آدرس خصوصی، بازگشتی یا رزروشده اشاره می‌کند و مسدود است.",
        (BotLang::En, "err.source.insecure_scheme") => "Only HTTPS audio URLs are allowed by default. Plain HTTP requires the host to be allowlisted by the server owner.",
        (BotLang::Fa, "err.source.insecure_scheme") => "به‌طور پیش‌فرض فقط نشانی‌های HTTPS مجاز هستند. HTTP ساده نیازمند قرار گرفتن میزبان در فهرست مجاز مدیر سرور است.",
        (BotLang::En, "err.source.unsupported_scheme") => "That URL scheme is not supported. Use an https:// audio link.",
        (BotLang::Fa, "err.source.unsupported_scheme") => "این نوع نشانی پشتیبانی نمی‌شود. از پیوند صوتی https:// استفاده کنید.",
        (BotLang::En, "err.source.redirect_blocked") => "The audio source tried to redirect to a blocked or invalid address.",
        (BotLang::Fa, "err.source.redirect_blocked") => "منبع صوت تلاش کرد به نشانی مسدود یا نامعتبر هدایت شود.",
        (BotLang::En, "err.source.insecure_redirect") => "The audio source tried to downgrade from HTTPS to HTTP and was blocked.",
        (BotLang::Fa, "err.source.insecure_redirect") => "منبع صوت تلاش کرد از HTTPS به HTTP تنزل کند و مسدود شد.",
        (BotLang::En, "err.source.timeout") => "The audio source timed out.",
        (BotLang::Fa, "err.source.timeout") => "منبع صوت بیش از حد منتظر ماند و زمان تمام شد.",
        (BotLang::En, "err.source.unsupported_content_type") => "That URL did not return a supported audio stream or file.",
        (BotLang::Fa, "err.source.unsupported_content_type") => "این نشانی جریان یا پروندهٔ صوتی پشتیبانی‌شده‌ای برنگرداند.",
        (BotLang::En, "err.source.not_found") => "The audio source was not found (404).",
        (BotLang::Fa, "err.source.not_found") => "منبع صوت پیدا نشد (۴۰۴).",
        (BotLang::En, "err.source.http_error") => "The audio source returned an HTTP error.",
        (BotLang::Fa, "err.source.http_error") => "منبع صوت خطای HTTP برگرداند.",
        (BotLang::En, "err.source.empty_source") => "The audio source is empty.",
        (BotLang::Fa, "err.source.empty_source") => "منبع صوت خالی است.",
        (BotLang::En, "err.source.source_too_large") => "The audio file exceeds the server's maximum allowed size.",
        (BotLang::Fa, "err.source.source_too_large") => "پروندهٔ صوتی از بیشترین اندازهٔ مجاز سرور بزرگ‌تر است.",
        (BotLang::En, "err.source.fetch_failed") => "The audio source could not be opened.",
        (BotLang::Fa, "err.source.fetch_failed") => "منبع صوت باز نشد.",
        (BotLang::En, "err.source.connect_failed") => "Could not connect to the audio source.",
        (BotLang::Fa, "err.source.connect_failed") => "اتصال به منبع صوت برقرار نشد.",
        (BotLang::En, "err.source.client_error") => "The audio source could not be opened.",
        (BotLang::Fa, "err.source.client_error") => "منبع صوت باز نشد.",
        (BotLang::En, "err.source.unsupported_format") => "The audio format is not supported.",
        (BotLang::Fa, "err.source.unsupported_format") => "قالب صوت پشتیبانی نمی‌شود.",
        (BotLang::En, "err.source.invalid_audio") => "The source did not contain decodable audio.",
        (BotLang::Fa, "err.source.invalid_audio") => "منبع حاوی صوت قابل‌رمزگشایی نبود.",
        (BotLang::En, "err.source.network_error") => "The audio stream was interrupted by a network error.",
        (BotLang::Fa, "err.source.network_error") => "جریان صوت به دلیل خطای شبکه قطع شد.",

        // ------------------------------------------------------- success replies
        (BotLang::En, "joined") => "Joined voice channel \"{channel}\". Play something with /play <song or URL> or /radio <station>.",
        (BotLang::Fa, "joined") => "به کانال ویس «{channel}» پیوستم. با /play <نام آهنگ یا نشانی> یا /radio <ایستگاه> چیزی پخش کنید.",
        (BotLang::En, "left") => "Left the voice channel and stopped playback.",
        (BotLang::Fa, "left") => "از کانال ویس خارج شدم و پخش متوقف شد.",
        (BotLang::En, "stopped") => "Stopped playback, cleared the queue and left the voice channel.",
        (BotLang::Fa, "stopped") => "پخش متوقف شد، صف پاک شد و از کانال ویس خارج شدم.",
        (BotLang::En, "paused") => "Paused: {title}. Use /resume to continue.",
        (BotLang::Fa, "paused") => "موقتاً متوقف شد: {title}. برای ادامه /resume را بزنید.",
        (BotLang::En, "resumed") => "Resumed: {title}.",
        (BotLang::Fa, "resumed") => "پخش ادامه یافت: {title}.",
        (BotLang::En, "skipped") => "Skipped: {title}.",
        (BotLang::Fa, "skipped") => "رد شد: {title}.",
        (BotLang::En, "skipped_none") => "Skipped. Nothing is queued; playback is idle.",
        (BotLang::Fa, "skipped_none") => "رد شد. چیزی در صف نیست و پخش در حالت بی‌کاری است.",
        (BotLang::En, "track_starting") => "Loading: {track}. I will confirm once real audio starts.",
        (BotLang::Fa, "track_starting") => "در حال بارگذاری: {track}. پس از شروع پخش واقعی صوت تأیید می‌کنم.",
        (BotLang::En, "track_queued") => "Added to queue (#{position}): {track}.",
        (BotLang::Fa, "track_queued") => "به صف اضافه شد (#{position}): {track}.",
        (BotLang::En, "now_playing") => "Now playing: {track}.",
        (BotLang::Fa, "now_playing") => "در حال پخش: {track}.",
        (BotLang::En, "track_failed") => "Could not play {track}: {reason}",
        (BotLang::Fa, "track_failed") => "پخش {track} ممکن نشد: {reason}",
        (BotLang::En, "queue_removed") => "Removed from queue: {track}.",
        (BotLang::Fa, "queue_removed") => "از صف حذف شد: {track}.",
        (BotLang::En, "queue_cleared") => "Cleared {count} queued track(s).",
        (BotLang::Fa, "queue_cleared") => "{count} آهنگ از صف پاک شد.",
        (BotLang::En, "volume_set") => "Volume set to {volume}%.",
        (BotLang::Fa, "volume_set") => "بلندی صدا روی {volume}٪ تنظیم شد.",
        (BotLang::En, "shuffle_on") => "Shuffle is now on.",
        (BotLang::Fa, "shuffle_on") => "پخش درهم اکنون روشن است.",
        (BotLang::En, "shuffle_off") => "Shuffle is now off.",
        (BotLang::Fa, "shuffle_off") => "پخش درهم اکنون خاموش است.",
        (BotLang::En, "repeat_set") => "Repeat mode set to {mode}.",
        (BotLang::Fa, "repeat_set") => "حالت تکرار روی {mode} تنظیم شد.",

        // ------------------------------------------------------------- queue / np
        (BotLang::En, "queue_empty") => "The queue is empty. Use /play <song or URL> or /radio <station> to start.",
        (BotLang::Fa, "queue_empty") => "صف خالی است. برای شروع از /play <نام آهنگ یا نشانی> یا /radio <ایستگاه> استفاده کنید.",
        (BotLang::En, "queue_header") => "Queue ({count} waiting) — volume {volume}% · shuffle {shuffle} · repeat {repeat}",
        (BotLang::Fa, "queue_header") => "صف ({count} در انتظار) — بلندی صدا {volume}٪ · درهم {shuffle} · تکرار {repeat}",
        (BotLang::En, "queue_current") => "Current: {track}",
        (BotLang::Fa, "queue_current") => "فعلی: {track}",
        (BotLang::En, "now_playing_pending") => "Selected track (playback not confirmed yet): {track}\nStatus: {status} · Volume: {volume}% · Queue: {queued}",
        (BotLang::Fa, "now_playing_pending") => "آهنگ انتخاب‌شده (پخش هنوز تأیید نشده): {track}\nوضعیت: {status} · بلندی صدا: {volume}٪ · صف: {queued}",
        (BotLang::En, "queue_item") => "{index}. {track}",
        (BotLang::Fa, "queue_item") => "{index}. {track}",
        (BotLang::En, "queue_more") => "…and {count} more queued track(s).",
        (BotLang::Fa, "queue_more") => "…و {count} آهنگ دیگر در صف.",
        (BotLang::En, "now_playing_detail") => "Now playing: {track}\nStatus: {status} · Volume: {volume}% · Queue: {queued}",
        (BotLang::Fa, "now_playing_detail") => "در حال پخش: {track}\nوضعیت: {status} · بلندی صدا: {volume}٪ · صف: {queued}",
        (BotLang::En, "now_playing_idle") => "Nothing is playing in this voice channel. Use /play <song or URL> or /radio <station>.",
        (BotLang::Fa, "now_playing_idle") => "در این کانال ویس چیزی در حال پخش نیست. از /play <نام آهنگ یا نشانی> یا /radio <ایستگاه> استفاده کنید.",

        // -------------------------------------------------------------- search
        (BotLang::En, "search_header") => "Search results for \"{query}\" — {count} playable match(es). Use /play <number> to choose; results expire in {minutes} minute(s).",
        (BotLang::Fa, "search_header") => "نتیجه‌های جست‌وجو برای «{query}» — {count} مورد قابل‌پخش. برای انتخاب /play <شماره> را بزنید؛ اعتبار نتیجه‌ها {minutes} دقیقه است.",
        (BotLang::En, "search_header_single") => "Found one playable match for \"{query}\" (use /play 1 to choose it):",
        (BotLang::Fa, "search_header_single") => "یک نتیجهٔ قابل‌پخش برای «{query}» پیدا شد (برای انتخاب /play 1 را بزنید):",
        (BotLang::En, "radio_header") => "Radio stations for \"{query}\" — {count} stream(s). Use /play <number> to choose; results expire in {minutes} minute(s).",
        (BotLang::Fa, "radio_header") => "ایستگاه‌های رادیو برای «{query}» — {count} جریان. برای انتخاب /play <شماره> را بزنید؛ اعتبار نتیجه‌ها {minutes} دقیقه است.",
        (BotLang::En, "radio_header_single") => "Found one radio station for \"{query}\" (use /play 1 to listen):",
        (BotLang::Fa, "radio_header_single") => "یک ایستگاه رادیو برای «{query}» پیدا شد (برای شنیدن /play 1 را بزنید):",
        (BotLang::En, "result.searching") => "Searching online catalogs…",
        (BotLang::Fa, "result.searching") => "در حال جست‌وجو در کاتالوگ‌های آنلاین…",

        // ------------------------------------------------------------ labels
        (BotLang::En, "label.provider") => "Provider",
        (BotLang::Fa, "label.provider") => "منبع",
        (BotLang::En, "label.license") => "License",
        (BotLang::Fa, "label.license") => "مجوز",
        (BotLang::En, "label.playable") => "Playable",
        (BotLang::Fa, "label.playable") => "قابل پخش",
        (BotLang::En, "label.yes") => "yes",
        (BotLang::Fa, "label.yes") => "بله",
        (BotLang::En, "label.no") => "no",
        (BotLang::Fa, "label.no") => "خیر",
        (BotLang::En, "label.verified") => "verified",
        (BotLang::Fa, "label.verified") => "تأییدشده",
        (BotLang::En, "label.unverified") => "not verified",
        (BotLang::Fa, "label.unverified") => "تأییدنشده",
        (BotLang::En, "label.unknown") => "unknown",
        (BotLang::Fa, "label.unknown") => "نامشخص",
        (BotLang::En, "label.untitled") => "Untitled",
        (BotLang::Fa, "label.untitled") => "بدون عنوان",
        (BotLang::En, "label.direct") => "Direct URL",
        (BotLang::Fa, "label.direct") => "نشانی مستقیم",
        (BotLang::En, "label.voice_channel") => "voice channel",
        (BotLang::Fa, "label.voice_channel") => "کانال ویس",
        (BotLang::En, "label.requested_by") => "requested by {name}",
        (BotLang::Fa, "label.requested_by") => "به درخواست {name}",
        (BotLang::En, "label.duration") => "{m}:{s}",
        (BotLang::Fa, "label.duration") => "{m}:{s}",
        (BotLang::En, "label.no_artist") => "Unknown artist",
        (BotLang::Fa, "label.no_artist") => "خوانندهٔ نامشخص",
        (BotLang::En, "label.radio_license") => "Public internet radio stream — license not verified by Siow",
        (BotLang::Fa, "label.radio_license") => "جریان رادیوی اینترنتی عمومی — مجوز توسط Siow تأیید نشده است",
        (BotLang::En, "label.direct_license") => "User-supplied URL — license not verified by Siow",
        (BotLang::Fa, "label.direct_license") => "نشانی ارائه‌شده توسط کاربر — مجوز توسط Siow تأیید نشده است",

        // ------------------------------------------------------------ status
        (BotLang::En, "status.idle") => "idle",
        (BotLang::Fa, "status.idle") => "بی‌کار",
        (BotLang::En, "status.loading") => "loading",
        (BotLang::Fa, "status.loading") => "در حال بارگذاری",
        (BotLang::En, "status.buffering") => "buffering",
        (BotLang::Fa, "status.buffering") => "در حال بافر",
        (BotLang::En, "status.playing") => "playing",
        (BotLang::Fa, "status.playing") => "در حال پخش",
        (BotLang::En, "status.paused") => "paused",
        (BotLang::Fa, "status.paused") => "متوقف موقت",
        (BotLang::En, "status.error") => "error",
        (BotLang::Fa, "status.error") => "خطا",
        (BotLang::En, "shuffle.on") => "on",
        (BotLang::Fa, "shuffle.on") => "روشن",
        (BotLang::En, "shuffle.off") => "off",
        (BotLang::Fa, "shuffle.off") => "خاموش",
        (BotLang::En, "repeat.off") => "off",
        (BotLang::Fa, "repeat.off") => "خاموش",
        (BotLang::En, "repeat.one") => "one",
        (BotLang::Fa, "repeat.one") => "یک آهنگ",
        (BotLang::En, "repeat.all") => "all",
        (BotLang::Fa, "repeat.all") => "همه",

        // ------------------------------------------------------------ providers
        (BotLang::En, "provider.archive") => "Internet Archive",
        (BotLang::Fa, "provider.archive") => "Internet Archive",
        (BotLang::En, "provider.commons") => "Wikimedia Commons",
        (BotLang::Fa, "provider.commons") => "Wikimedia Commons",
        (BotLang::En, "provider.jamendo") => "Jamendo",
        (BotLang::Fa, "provider.jamendo") => "Jamendo",
        (BotLang::En, "provider.radio") => "Radio Browser",
        (BotLang::Fa, "provider.radio") => "Radio Browser",
        (BotLang::En, "provider.direct") => "Direct URL",
        (BotLang::Fa, "provider.direct") => "نشانی مستقیم",
        _ => "",
    }
}

/// Renders a localized template, replacing `{key}` placeholders.
pub fn t(lang: BotLang, key: &str, args: &[(&str, &str)]) -> String {
    let mut out = template(lang, key).to_string();
    if out.is_empty() {
        // Fall back to English so a missing translation never yields an empty
        // bot message; tests assert every used key exists in both languages.
        out = template(BotLang::En, key).to_string();
        if out.is_empty() {
            out = key.to_string();
        }
    }
    for (k, v) in args {
        out = out.replace(&format!("{{{k}}}"), v);
    }
    out
}

pub fn lang_name(lang: BotLang) -> &'static str {
    match lang {
        BotLang::En => "en",
        BotLang::Fa => "fa",
    }
}

/// Localized display name for a music provider id (falls back to the raw id
/// for forward-compatible unknown values).
pub fn provider_display(lang: BotLang, provider_id: &str) -> String {
    let text = match provider_id {
        "archive" => template(lang, "provider.archive"),
        "commons" => template(lang, "provider.commons"),
        "jamendo" => template(lang, "provider.jamendo"),
        "radio" => template(lang, "provider.radio"),
        "direct" => template(lang, "provider.direct"),
        _ => "",
    };
    if text.is_empty() {
        provider_id.to_string()
    } else {
        text.to_string()
    }
}

/// Localized repeat-mode display label.
pub fn repeat_display(lang: BotLang, mode: &str) -> String {
    let text = match mode {
        "off" => template(lang, "repeat.off"),
        "one" => template(lang, "repeat.one"),
        "all" => template(lang, "repeat.all"),
        _ => "",
    };
    if text.is_empty() {
        mode.to_string()
    } else {
        text.to_string()
    }
}

/// Localized status label (`idle`, `loading`, `buffering`, `playing`,
/// `paused`, `error`).
pub fn status_display(lang: BotLang, status: &str) -> String {
    let text = match status {
        "idle" => template(lang, "status.idle"),
        "loading" => template(lang, "status.loading"),
        "buffering" => template(lang, "status.buffering"),
        "playing" => template(lang, "status.playing"),
        "paused" => template(lang, "status.paused"),
        "error" => template(lang, "status.error"),
        _ => "",
    };
    if text.is_empty() {
        status.to_string()
    } else {
        text.to_string()
    }
}

/// Localized message for an audio source / playback error code.
pub fn source_error(lang: BotLang, code: &str) -> String {
    let key = match code {
        "invalid_url" => "err.source.invalid_url",
        "blocked_host" => "err.source.blocked_host",
        "blocked_address" => "err.source.blocked_address",
        "insecure_scheme" => "err.source.insecure_scheme",
        "unsupported_scheme" => "err.source.unsupported_scheme",
        "redirect_blocked" => "err.source.redirect_blocked",
        "insecure_redirect" => "err.source.insecure_redirect",
        "timeout" => "err.source.timeout",
        "unsupported_content_type" => "err.source.unsupported_content_type",
        "not_found" => "err.source.not_found",
        "http_error" => "err.source.http_error",
        "empty_source" => "err.source.empty_source",
        "source_too_large" => "err.source.source_too_large",
        "fetch_failed" => "err.source.fetch_failed",
        "connect_failed" => "err.source.connect_failed",
        "client_error" => "err.source.client_error",
        "unsupported_format" => "err.source.unsupported_format",
        "invalid_audio" => "err.source.invalid_audio",
        "network_error" => "err.source.network_error",
        "internal" | "internal_error" => "err.internal",
        _ => "err.source.fetch_failed",
    };
    template(lang, key).to_string()
}

/// True when `code` maps to a specific localized audio-source error message.
pub fn is_source_error_code(code: &str) -> bool {
    matches!(
        code,
        "invalid_url"
            | "blocked_host"
            | "blocked_address"
            | "insecure_scheme"
            | "unsupported_scheme"
            | "redirect_blocked"
            | "insecure_redirect"
            | "timeout"
            | "unsupported_content_type"
            | "not_found"
            | "http_error"
            | "empty_source"
            | "source_too_large"
            | "fetch_failed"
            | "connect_failed"
            | "client_error"
            | "unsupported_format"
            | "invalid_audio"
            | "network_error"
    )
}

/// Truncates `text` to at most `max_chars` characters, appending an ellipsis
/// when content was dropped.
pub fn ellipsize(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let take = max_chars.saturating_sub(1);
    let mut out: String = text.chars().take(take).collect();
    out.push('…');
    out
}

pub fn format_duration(ms: Option<u64>) -> Option<String> {
    let ms = ms?;
    let total_secs = ms / 1000;
    let mins = total_secs / 60;
    let secs = total_secs % 60;
    Some(format!("{mins}:{secs:02}"))
}

/// Human-readable "Title — Artist" plus provider / license annotations.
pub fn format_track(
    lang: BotLang,
    title: &str,
    artist: &str,
    provider: Option<&str>,
    license: Option<&str>,
    license_url: Option<&str>,
    duration_ms: Option<u64>,
) -> String {
    let clean_title = if title.trim().is_empty() {
        t(lang, "label.untitled", &[])
    } else {
        ellipsize(title.trim(), 96)
    };
    let mut parts = vec![clean_title];
    if !artist.trim().is_empty() {
        parts.push(ellipsize(artist.trim(), 64));
    }
    if let Some(d) = format_duration(duration_ms) {
        parts.push(d);
    }
    let mut out = parts.join(" — ");
    let mut meta: Vec<String> = Vec::new();
    if let Some(p) = provider.filter(|p| !p.is_empty()) {
        meta.push(format!("{}: {}", t(lang, "label.provider", &[]), p));
    }
    if let Some(l) = license.filter(|l| !l.is_empty()) {
        let link = license_url
            .filter(|u| !u.is_empty())
            .map(|u| format!(" ({u})"))
            .unwrap_or_default();
        meta.push(format!("{}: {}{}", t(lang, "label.license", &[]), l, link));
    }
    if !meta.is_empty() {
        out.push_str(" · ");
        out.push_str(&meta.join(" · "));
    }
    out
}

/// Formats one numbered search result with title, creator, optional duration,
/// provider, license label/URL and playability.
pub fn format_search_line(lang: BotLang, item: &MusicSearchResultDto) -> String {
    let title = if item.title.trim().is_empty() {
        t(lang, "label.untitled", &[])
    } else {
        ellipsize(item.title.trim(), 80)
    };
    let artist = if item.artist.trim().is_empty() {
        t(lang, "label.no_artist", &[])
    } else {
        ellipsize(item.artist.trim(), 56)
    };
    let duration = format_duration(item.duration_ms)
        .map(|d| format!(" · {d}"))
        .unwrap_or_default();
    let verified = if item.license_verified {
        t(lang, "label.verified", &[])
    } else {
        t(lang, "label.unverified", &[])
    };
    let license_link = item
        .license_url
        .as_deref()
        .filter(|u| !u.is_empty())
        .map(|u| format!(" ({u})"))
        .unwrap_or_default();
    let playable = if item.playable {
        t(lang, "label.yes", &[])
    } else {
        t(lang, "label.no", &[])
    };
    format!(
        "{index}. {title} — {artist}{duration}\n   {provider_label}: {provider} · {license_label}: {license} ({verified}){license_link} · {playable_label}: {playable}",
        index = item.index,
        title = title,
        artist = artist,
        duration = duration,
        provider_label = t(lang, "label.provider", &[]),
        provider = item.provider,
        license_label = t(lang, "label.license", &[]),
        license = item.license,
        verified = verified,
        license_link = license_link,
        playable_label = t(lang, "label.playable", &[]),
        playable = playable,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_template_exists_in_both_languages_and_has_content() {
        let keys = [
            "help",
            "err.unknown_command",
            "err.empty_command",
            "err.usage",
            "usage.play",
            "usage.search",
            "usage.radio",
            "usage.volume",
            "usage.remove",
            "usage.repeat",
            "usage.shuffle",
            "err.command_too_long",
            "err.query_too_long",
            "err.query_invalid",
            "err.url_too_long",
            "err.forbidden",
            "err.channel_not_found",
            "err.no_voice",
            "err.no_session",
            "err.nothing_playing",
            "err.no_search",
            "err.search_expired",
            "err.bad_index",
            "err.volume_range",
            "err.repeat_mode",
            "err.remove_index",
            "err.queue_empty",
            "err.duplicate",
            "err.queue_full",
            "err.no_results",
            "err.providers_unavailable",
            "err.no_radio_results",
            "err.radio_unavailable",
            "err.voice_busy",
            "err.voice_full",
            "err.too_many_sessions",
            "err.rate_limited",
            "err.internal",
            "err.source.invalid_url",
            "err.source.blocked_host",
            "err.source.blocked_address",
            "err.source.insecure_scheme",
            "err.source.unsupported_scheme",
            "err.source.redirect_blocked",
            "err.source.insecure_redirect",
            "err.source.timeout",
            "err.source.unsupported_content_type",
            "err.source.not_found",
            "err.source.http_error",
            "err.source.empty_source",
            "err.source.source_too_large",
            "err.source.fetch_failed",
            "err.source.connect_failed",
            "err.source.client_error",
            "err.source.unsupported_format",
            "err.source.invalid_audio",
            "err.source.network_error",
            "joined",
            "left",
            "stopped",
            "paused",
            "resumed",
            "skipped",
            "skipped_none",
            "track_starting",
            "track_queued",
            "now_playing",
            "track_failed",
            "queue_removed",
            "queue_cleared",
            "volume_set",
            "shuffle_on",
            "shuffle_off",
            "repeat_set",
            "queue_empty",
            "queue_header",
            "queue_current",
            "queue_item",
            "queue_more",
            "now_playing_detail",
            "now_playing_pending",
            "now_playing_idle",
            "search_header",
            "search_header_single",
            "radio_header",
            "radio_header_single",
            "result.searching",
            "label.provider",
            "label.license",
            "label.playable",
            "label.yes",
            "label.no",
            "label.verified",
            "label.unverified",
            "label.unknown",
            "label.untitled",
            "label.direct",
            "label.voice_channel",
            "label.requested_by",
            "label.no_artist",
            "label.radio_license",
            "label.direct_license",
            "status.idle",
            "status.loading",
            "status.buffering",
            "status.playing",
            "status.paused",
            "status.error",
            "shuffle.on",
            "shuffle.off",
            "repeat.off",
            "repeat.one",
            "repeat.all",
            "provider.archive",
            "provider.commons",
            "provider.jamendo",
            "provider.radio",
            "provider.direct",
        ];
        for key in keys {
            for lang in [BotLang::En, BotLang::Fa] {
                let text = template(lang, key);
                assert!(!text.is_empty(), "missing template {key} for {lang:?}");
            }
        }
    }

    #[test]
    fn languages_are_distinct_and_farsi_is_rtl_text() {
        let en = template(BotLang::En, "help");
        let fa = template(BotLang::Fa, "help");
        assert_ne!(en, fa);
        assert!(en.contains("/play"));
        assert!(fa.contains("/play"));
        // Persian text contains Arabic-script characters.
        assert!(fa.chars().any(|c| ('\u{0600}'..='\u{06FF}').contains(&c)));
        assert_eq!(BotLang::from_code("fa"), BotLang::Fa);
        assert_eq!(BotLang::from_code("fa-IR"), BotLang::Fa);
        assert_eq!(BotLang::from_code("en"), BotLang::En);
        assert_eq!(BotLang::from_code(""), BotLang::En);
        assert_eq!(BotLang::from_code("de"), BotLang::En);
    }

    #[test]
    fn placeholder_substitution_works_for_both_languages() {
        let en = t(BotLang::En, "err.volume_range", &[]);
        assert!(en.contains("0 and 100"));
        let fa = t(BotLang::Fa, "err.unknown_command", &[("name", "dance")]);
        assert!(fa.contains("/dance"));
        assert!(!fa.contains("{name}"));
        let line = format_search_line(
            BotLang::En,
            &MusicSearchResultDto {
                index: 2,
                provider: "Internet Archive".into(),
                title: "Etude".into(),
                artist: "Ada".into(),
                duration_ms: Some(125_000),
                license: "CC BY 4.0".into(),
                license_url: Some("https://creativecommons.org/licenses/by/4.0/".into()),
                license_verified: true,
                playable: true,
                is_radio: false,
            },
        );
        assert!(line.starts_with("2. Etude — Ada · 2:05"));
        assert!(line.contains("Provider: Internet Archive"));
        assert!(line.contains("License: CC BY 4.0 (verified)"));
        assert!(line.contains("Playable: yes"));
    }
}
