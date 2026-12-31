plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android { namespace = "chat.inline.ui" }

dependencies {
    api(platform(libs.compose.bom))
    api(libs.compose.foundation)

    testImplementation(kotlin("test-junit"))
}
