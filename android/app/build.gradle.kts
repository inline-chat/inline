plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "chat.inline.android"
    defaultConfig {
        applicationId = "chat.inline.android"
        // `bun run android alpha` counts the commits, so that each build is newer than the one before.
        versionCode = providers.gradleProperty("inline.build").getOrElse("1").toInt()
        versionName = "0.1.0"
        buildConfigField("String", "COMMIT", "\"${providers.gradleProperty("inline.commit").getOrElse("")}\"")
        // Google's project for push, a different app in it for each build type: "project application key sender". They are in every APK
        // and open nothing by themselves. Without one the app stays connected by itself instead. `-Pinline.push=…` tries another one.
        buildConfigField("String", "PUSH", "\"${providers.gradleProperty("inline.push").getOrElse("")}\"")
        // 32-bit phones too: cheap ones still ship that way.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
    }
    buildFeatures { buildConfig = true }

    buildTypes {
        debug {
            // `-Pinline.beside=x` makes an app of its own, for a phone that has this one with an account in it.
            applicationIdSuffix = ".debug" + providers.gradleProperty("inline.beside").getOrElse("")
            // en-XA and ar-XB: made-up languages, long and from right to left, that show what isn't ready for real ones.
            isPseudoLocalesEnabled = true
            // A server on this computer, through `adb reverse`. `-Pinline.server=https://…` picks another one.
            buildConfigField("String", "SERVER", "\"${providers.gradleProperty("inline.server").getOrElse("http://localhost:8000")}\"")
        }
        release {
            buildConfigField("String", "SERVER", "\"https://api.inline.chat\"")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "rules.pro")
        }
        // For testers: the release build as an app of its own, beside the real one that comes later. `bun run android alpha` signs it with a key that isn't in the repository.
        create("alpha") {
            initWith(getByName("release"))
            applicationIdSuffix = ".alpha"
            matchingFallbacks += "release"
        }
        // The release build, signed with this computer's debug key, for trying speed on a real phone. It offers a made-up account beside signing in.
        create("demo") {
            initWith(getByName("release"))
            applicationIdSuffix = ".demo" + providers.gradleProperty("inline.beside").getOrElse("")
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
        }
    }
    // The made-up account exists in debug and demo builds only.
    sourceSets {
        getByName("debug") { kotlin.directories.add("src/withDemo/kotlin") }
        getByName("demo") { kotlin.directories.add("src/withDemo/kotlin") }
        getByName("release") { kotlin.directories.add("src/withoutDemo/kotlin") }
        getByName("alpha") { kotlin.directories.add("src/withoutDemo/kotlin") }
    }
    lint { disable += listOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", /* We go without core-ktx. */ "UseKtx") }
}

dependencies {
    implementation(project(":core"))
    implementation(project(":timeline"))
    implementation(project(":ui"))
    implementation(platform(libs.compose.bom))
    implementation(libs.compose.foundation)
    implementation(libs.activity.compose)
    implementation(libs.navigation3.ui)
    implementation(libs.lifecycle.runtime.compose)
    implementation(libs.coroutines.android)
    // Without what counts and measures. The rest is what Google's push service needs.
    implementation(libs.firebase.messaging) { exclude(group = "com.google.firebase", module = "firebase-core"); exclude(group = "com.google.firebase", module = "firebase-analytics"); exclude(group = "com.google.firebase", module = "firebase-measurement-connector") }

    debugImplementation(testFixtures(project(":core")))
    "demoImplementation"(testFixtures(project(":core")))

    testImplementation(kotlin("test-junit"))
    testImplementation(testFixtures(project(":core")))
}
