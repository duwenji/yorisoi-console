pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositories {
        mavenCentral()
        // Astronomy Engine (kit-calendar's, for the preparer's samples) is only on JitPack; nothing else is taken from there.
        exclusiveContent {
            forRepository { maven("https://jitpack.io") }
            filter { includeGroup("io.github.cosinekitty") }
        }
        // core-format from yorisoi-platform, the prompt packs from yorisoi-sanpoguide, yorisoi-cycleguide and yorisoi-tabiguide. Reading GitHub Packages needs a token with read:packages: $GITHUB_TOKEN in CI,
        // or gpr.user / gpr.key in ~/.gradle/gradle.properties. Without one, only locally published
        // ones are used (asking without a token fails).
        val gprUser = providers.gradleProperty("gpr.user").orElse(providers.environmentVariable("GITHUB_ACTOR")).orNull
        val gprKey = providers.gradleProperty("gpr.key").orElse(providers.environmentVariable("GITHUB_TOKEN")).orNull
        if (gprUser != null && gprKey != null) {
            maven {
                name = "yorisoiPlatform"
                url = uri("https://maven.pkg.github.com/duwenji/yorisoi-platform")
                credentials {
                    username = gprUser
                    password = gprKey
                }
                content { includeGroup("io.github.duwenji.yorisoi") }
            }
            maven {
                name = "yorisoiSanpoguide"
                url = uri("https://maven.pkg.github.com/duwenji/yorisoi-sanpoguide")
                credentials {
                    username = gprUser
                    password = gprKey
                }
                content { includeGroup("io.github.duwenji.yorisoi.sanpoguide") }
            }
            maven {
                name = "yorisoiCycleguide"
                url = uri("https://maven.pkg.github.com/duwenji/yorisoi-cycleguide")
                credentials {
                    username = gprUser
                    password = gprKey
                }
                content { includeGroup("io.github.duwenji.yorisoi.cycleguide") }
            }
            maven {
                name = "yorisoiTabiguide"
                url = uri("https://maven.pkg.github.com/duwenji/yorisoi-tabiguide")
                credentials {
                    username = gprUser
                    password = gprKey
                }
                content { includeGroup("io.github.duwenji.yorisoi.tabiguide") }
            }
        }
        // Built locally (`./gradlew publishToMavenLocal` in yorisoi-platform, yorisoi-sanpoguide, yorisoi-cycleguide and yorisoi-tabiguide).
        mavenLocal {
            content {
                includeGroup("io.github.duwenji.yorisoi")
                includeGroup("io.github.duwenji.yorisoi.sanpoguide")
                includeGroup("io.github.duwenji.yorisoi.cycleguide")
                includeGroup("io.github.duwenji.yorisoi.tabiguide")
            }
        }
    }
}

rootProject.name = "validator"
