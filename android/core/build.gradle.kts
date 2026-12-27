import java.time.Duration
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.ksp)
    `java-test-fixtures`
}

java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_17 } }

ksp { arg("room.schemaLocation", "$projectDir/schemas") }

dependencies {
    api(project(":protocol"))
    api(libs.room.runtime)
    api(libs.coroutines.core)
    implementation(libs.sqlite.bundled)
    api(libs.okhttp)
    implementation(libs.serialization.json)
    ksp(libs.room.compiler)

    testFixturesImplementation(libs.coroutines.core)

    testImplementation(kotlin("test-junit5"))
    testImplementation(libs.coroutines.test)
    testImplementation(libs.okhttp.mockwebserver)
}

tasks.test {
    useJUnitPlatform()
    // The tests run on a made-up clock. One that takes minutes is stuck.
    timeout = Duration.ofMinutes(5)
    maxParallelForks = 2
    // What every client of the protocol has to make of the same input.
    val vectors = rootDir.resolve("../packages/protocol/vectors/inline-protocol-v1.json")
    systemProperty("inline.vectors", vectors.path); inputs.file(vectors)
    // For LiveTest, which scripts/verify/scenarios/android-core.ts runs, and for more rounds of RandomSyncTest.
    listOf("INLINE_TEST_SERVER", "INLINE_TEST_FILES", "INLINE_TEST_MARK", "INLINE_TEST_REALTIME", "INLINE_FIRST", "INLINE_SEEDS", "INLINE_THREADS").forEach { name -> providers.environmentVariable(name).orNull?.let { environment(name, it); inputs.property(name, it.hashCode()) } }
}
