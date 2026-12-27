pluginManagement {
    repositories { google(); mavenCentral(); gradlePluginPortal() }
}
plugins {
    id("com.android.settings") version "9.5.3"
}
dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories { google(); mavenCentral() }
}

// The Android versions of every module. minSdk 30 is Android 11.
android {
    compileSdk { version = release(37) { minorApiLevel = 2 } }
    minSdk { version = release(30) }
    targetSdk { version = release(37) }
}

rootProject.name = "inline-android"
include(":protocol", ":core", ":ui", ":timeline", ":app")
