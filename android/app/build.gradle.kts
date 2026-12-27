plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "chat.inline.android"
    defaultConfig {
        applicationId = "chat.inline.android"
        versionCode = 1
        versionName = "0.1.0"
        // 32-bit phones too: cheap ones still ship that way.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
    }
    buildFeatures { buildConfig = true }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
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
        // The release build, signed with this computer's debug key, for trying speed on a real phone. It offers a made-up account beside signing in.
        create("demo") {
            initWith(getByName("release"))
            applicationIdSuffix = ".demo"
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += "release"
        }
    }
    // The made-up account exists in debug and demo builds only.
    sourceSets {
        getByName("debug") { kotlin.directories.add("src/withDemo/kotlin") }
        getByName("demo") { kotlin.directories.add("src/withDemo/kotlin") }
        getByName("release") { kotlin.directories.add("src/withoutDemo/kotlin") }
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

    debugImplementation(testFixtures(project(":core")))
    "demoImplementation"(testFixtures(project(":core")))

    testImplementation(kotlin("test-junit"))
    testImplementation(testFixtures(project(":core")))
}
