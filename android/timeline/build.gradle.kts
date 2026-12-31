plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.kotlin.compose)
}

android { namespace = "chat.inline.timeline" }

dependencies {
    // Colors, faces and icons.
    implementation(project(":ui"))
    implementation(libs.recyclerview)

    testImplementation(kotlin("test-junit"))
}
