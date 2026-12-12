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

val compileLauncher by tasks.registering(JavaCompile::class) {
    source("src/launcher/java")
    classpath = files()
    options.release.set(17)
    destinationDirectory.set(layout.buildDirectory.dir("classes/launcher"))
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
        from(compileLauncher)
        manifest {
            attributes["Main-Class"] = "io.github.ririnto.Launcher"
            attributes["Implementation-Version"] = mcpVersion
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
