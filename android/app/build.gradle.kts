import java.util.Properties

plugins {
    id("com.android.application")
}

// Signing credentials live in keystore/keystore.properties (not hardcoded here).
val keystoreDir = rootProject.file("keystore")
val keystoreProps = Properties().apply {
    val f = File(keystoreDir, "keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "com.minsoojun.krxstockdashboard"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.minsoojun.krxstockdashboard"
        minSdk = 24
        targetSdk = 36
        versionCode = 4
        versionName = "1.3"
    }

    signingConfigs {
        create("release") {
            storeFile = File(keystoreDir, keystoreProps.getProperty("storeFile", "release-key.jks"))
            storePassword = keystoreProps.getProperty("storePassword")
            keyAlias = keystoreProps.getProperty("keyAlias", "krxdashboard")
            keyPassword = keystoreProps.getProperty("keyPassword")
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
        debug {
            signingConfig = signingConfigs.getByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    androidResources {
        // Keep everything under assets/www (default ignore pattern drops files starting with '_').
        ignoreAssetsPattern = "!.svn:!.git:!.ds_store:!*.scc:.*:!CVS:!thumbs.db:!picasa.ini:!*~"
    }
}

// kotlin-stdlib >= 1.8 already contains the jdk7/jdk8 extensions; drop the old split
// artifacts pulled in transitively (security-crypto/tink) to avoid duplicate classes.
configurations.all {
    exclude(group = "org.jetbrains.kotlin", module = "kotlin-stdlib-jdk7")
    exclude(group = "org.jetbrains.kotlin", module = "kotlin-stdlib-jdk8")
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.6.1")
    // OnBackPressedDispatcher -> OnBackInvokedCallback bridge (predictive back, Android 13+/16).
    implementation("androidx.activity:activity:1.9.3")
    implementation("androidx.core:core:1.12.0")
    implementation("androidx.webkit:webkit:1.10.0")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    // Google Play In-App Updates: 새 버전이 Play에 올라오면 앱 실행 시 자동으로 업데이트 화면을 띄움
    implementation("com.google.android.play:app-update:2.1.0")
}
