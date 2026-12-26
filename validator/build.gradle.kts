import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// The machine review (ARCH-001 A-11): a Lambda that checks an uploaded package with the very code
// the app uses (yorisoi core-format), and renders the review samples with SanpoGuide's prompt pack
// (API-001 C-1). Published by yorisoi-platform and yorisoi-sanpoguide.
plugins {
    kotlin("jvm") version "2.2.0"
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

/** One version for every yorisoi library: the preparer's tools failed at run time when kit-agent-tools was older than the rest. */
val yorisoi = "2.132.3"

dependencies {
    implementation("io.github.duwenji.yorisoi:core-format:$yorisoi")
    implementation("io.github.duwenji.yorisoi.sanpoguide:prompts:6.3.4")
    implementation("io.github.duwenji.yorisoi.cycleguide:prompts:0.25.4")
    implementation("io.github.duwenji.yorisoi.tabiguide:prompts:0.5.4")
    // The preparer as the apps run it, for the review's samples (DES-016 G-4・G-7, platform AGENT A-54).
    implementation("io.github.duwenji.yorisoi:kit-agent:$yorisoi")
    implementation("io.github.duwenji.yorisoi:kit-agent-tools:$yorisoi")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
    // core-format leaves org.json to its users (Android ships one).
    implementation("org.json:json:20240303")
    implementation("com.amazonaws:aws-lambda-java-core:1.4.0")
    implementation("com.amazonaws:aws-lambda-java-events:3.16.1")
    implementation(platform("software.amazon.awssdk:bom:2.55.11"))
    implementation("software.amazon.awssdk:s3") {
        exclude(group = "software.amazon.awssdk", module = "netty-nio-client")
        exclude(group = "software.amazon.awssdk", module = "apache-client")
    }
    implementation("software.amazon.awssdk:bedrockruntime") {
        exclude(group = "software.amazon.awssdk", module = "netty-nio-client")
        exclude(group = "software.amazon.awssdk", module = "apache-client")
    }
    implementation("software.amazon.awssdk:ssm") {
        exclude(group = "software.amazon.awssdk", module = "netty-nio-client")
        exclude(group = "software.amazon.awssdk", module = "apache-client")
    }
    implementation("software.amazon.awssdk:dynamodb") {
        exclude(group = "software.amazon.awssdk", module = "netty-nio-client")
        exclude(group = "software.amazon.awssdk", module = "apache-client")
    }
    // The JDK's HTTP client: smaller and quicker to start than Apache or Netty.
    implementation("software.amazon.awssdk:url-connection-client")

    testImplementation("junit:junit:4.13.2")
    // Only to check the relay's copy of the tools' definitions is core-agent's own (platform AGENT A-45).
    testImplementation("io.github.duwenji.yorisoi:core-agent:$yorisoi")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}

// A test reads the versions out of this file: without this, a change here alone leaves the tests «up to date».
tasks.test { inputs.file("build.gradle.kts") }

/** The Lambda deployment package: classes at the root, dependencies in lib/. */
val lambdaZip by tasks.registering(Zip::class) {
    archiveFileName.set("validator.zip")
    destinationDirectory.set(layout.buildDirectory.dir("lambda"))
    // Only the class files: the task's own outputs also hold the compiler's caches (caches-jvm).
    from(tasks.compileKotlin.flatMap { it.destinationDirectory })
    // The same code gives the same zip, so cdk diff shows a change only when the code changed.
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
    from(tasks.processResources)
    into("lib") { from(configurations.runtimeClasspath) }
}
tasks.build { dependsOn(lambdaZip) }
