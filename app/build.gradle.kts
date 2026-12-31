plugins { id("com.android.application"); id("org.jetbrains.kotlin.android") }
android {
    namespace = "com.moh8880.wasla"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.moh8880.wasla"; minSdk = 29; targetSdk = 34
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt(); versionName = "1.0"
    }
    signingConfigs {
        create("release") {
            storeFile = file(System.getenv("KEYSTORE_FILE") ?: "missing.jks")
            storePassword = System.getenv("KEYSTORE_PASSWORD"); keyAlias = "wasla"; keyPassword = System.getenv("KEYSTORE_PASSWORD")
        }
    }
    buildTypes { release { isMinifyEnabled = false; signingConfig = signingConfigs.getByName(if (System.getenv("KEYSTORE_PASSWORD").isNullOrEmpty()) "debug" else "release") } }
    // نفس شاشة الويب بالظبط، متخزنة جوه التطبيق
    sourceSets { getByName("main") { assets.srcDir("../docs") } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.work:work-runtime-ktx:2.9.1")
    implementation("com.google.android.gms:play-services-auth:21.2.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}
