# WebRTC is accessed through JNI and reflection (stats); keep all of it.
-keep class org.webrtc.** { *; }
-dontwarn org.webrtc.**

# OkHttp platform warnings on older Android
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# Keep line numbers for diagnostics
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
