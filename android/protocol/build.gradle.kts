import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.wire)
}

java { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
kotlin { compilerOptions { jvmTarget = JvmTarget.JVM_17; suppressWarnings = true } } // only generated code here

// core.proto names no package, which Kotlin needs. It is added to a copy in build/, so proto/ stays as it is.
val schema = tasks.register<Sync>("schema") {
    from(rootDir.resolve("../proto")) { include("core.proto") }
    into(layout.buildDirectory.dir("schema"))
    filter { if (it.startsWith("syntax =")) "$it\noption java_package = \"chat.inline.protocol\";" else it }
}

wire {
    sourcePath { srcDir(layout.buildDirectory.dir("schema").get().asFile.path) }
    kotlin { }
}
tasks.matching { it.name.startsWith("generate") && it.name.endsWith("Protos") }.configureEach { dependsOn(schema) }

dependencies { api(libs.wire.runtime) }
