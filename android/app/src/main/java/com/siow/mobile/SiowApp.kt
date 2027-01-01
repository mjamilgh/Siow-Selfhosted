package com.siow.mobile

import android.app.Application
import android.os.Build
import coil.ImageLoader
import coil.ImageLoaderFactory
import coil.decode.GifDecoder
import coil.decode.ImageDecoderDecoder
import coil.disk.DiskCache
import coil.memory.MemoryCache
import com.siow.mobile.data.ApiClient
import com.siow.mobile.data.Prefs
import com.siow.mobile.data.Store
import com.siow.mobile.service.Notifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

/** Process-wide dependency container shared by the Activity, service and Store. */
class AppContainer(app: Application) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val prefs: Prefs = Prefs(app)
    val store: Store = Store(app, prefs, scope)
    val notifier: Notifier get() = store.notifier
}

class SiowApp : Application(), ImageLoaderFactory {

    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        Notifier.ensureChannels(this)
        container = AppContainer(this)
        container.store.boot()
    }

    /**
     * Image loader for avatars, attachments and custom emoji. It uses the same
     * hardened HTTP client as the API layer (no redirects, system TLS only) and
     * only ever receives URLs built by the app for its own server origin.
     */
    override fun newImageLoader(): ImageLoader {
        val builder = ImageLoader.Builder(this)
            .okHttpClient { ApiClient.http }
            .crossfade(true)
            .memoryCache { MemoryCache.Builder(this).maxSizePercent(0.22).build() }
            .diskCache {
                DiskCache.Builder()
                    .directory(cacheDir.resolve("image_cache"))
                    .maxSizeBytes(160L * 1024 * 1024)
                    .build()
            }
            .components {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    add(ImageDecoderDecoder.Factory())
                }
                add(GifDecoder.Factory())
            }
        return builder.build()
    }
}
