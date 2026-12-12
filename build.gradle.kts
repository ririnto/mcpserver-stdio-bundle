plugins {
    kotlin("jvm") version "2.4.21"
    id("com.gradleup.shadow") version "9.6.1"
}

group = "com.jetbrains.intellij.mcpserver"

repositories {
    mavenCentral()
    maven("https://www.jetbrains.com/intellij-repository/releases")
    maven("https://packages.jetbrains.team/maven/p/ij/intellij-dependencies")
}

val mcpVersion: String = findProperty("mcpVersion") as? String
    ?: error("Missing -PmcpVersion=... (example: -PmcpVersion=253.28294.334)")

val useStdioBridge = mcpVersion.startsWith("263.")

dependencies {
    implementation("com.jetbrains.intellij.mcpserver:mcpserver-stdio:$mcpVersion")
    if (useStdioBridge) {
        implementation("io.ktor:ktor-http-jvm:3.6.0") {
            isTransitive = false
        }
    }
}

tasks {
    jar {
        enabled = false
    }
    shadowJar {
        isZip64 = true
        archiveBaseName.set("mcpserver-stdio")
        archiveClassifier.set("bundle")
        archiveVersion.set(mcpVersion)
        mergeServiceFiles()
        manifest {
            attributes["Main-Class"] = if (useStdioBridge) {
                "io.github.ririnto.StdioBridge"
            } else {
                "com.intellij.mcpserver.stdio.McpStdioRunnerKt"
            }
        }
    }
    test {
        useJUnitPlatform()
    }
    build {
        dependsOn(shadowJar)
    }
}

kotlin {
    jvmToolchain(if (useStdioBridge) 25 else 21)
    if (useStdioBridge) {
        sourceSets.named("main") {
            kotlin.srcDir("src/263/kotlin")
        }
    }
}
