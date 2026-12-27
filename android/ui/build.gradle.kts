plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android { namespace = "chat.inline.ui" }

dependencies {
    api(platform(libs.compose.bom))
    api(libs.compose.foundation)
    // For what is hard to get right and hardly seen, such as sheets and switches. They take our colors.
    implementation(libs.compose.material3)
    implementation(libs.core.ktx)

    testImplementation(kotlin("test-junit"))
}
