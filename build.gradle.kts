import java.io.File

plugins {
    application
}

group = "NormalManV2"
version = "2.0.2-beta.1"

repositories {
    mavenCentral()
}

dependencies {
    implementation("com.formdev:flatlaf:3.7.2")
    implementation("com.google.code.gson:gson:2.13.2")
    runtimeOnly("org.xerial:sqlite-jdbc:3.47.0.0")
    testImplementation(platform("org.junit:junit-bom:6.0.0"))
    testImplementation("org.junit.jupiter:junit-jupiter")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

application {
    mainClass.set("NormalManV2.Main")
}

java {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
}

tasks.test {
    useJUnitPlatform()
}

val desktopMain = "NormalManV2.DesktopAudit"

tasks.jar {
    manifest.attributes["Implementation-Version"] = project.version.toString()
}

tasks.register<JavaExec>("runDesktop") {
    group = "application"
    description = "Runs the WINTERCORE desktop application."
    classpath = sourceSets.main.get().runtimeClasspath
    mainClass.set(desktopMain)
    systemProperty("wintercore.version", project.version.toString())
}

val cliDistribution = tasks.named<Sync>("installDist")
val desktopLibraries = cliDistribution.map { it.destinationDir.resolve("lib") }
val appJar = tasks.named<Jar>("jar").flatMap { it.archiveFileName }
val installerDirectory = providers.gradleProperty("windowsInstallerOutput")
    .map { project.file(it) }
    .orElse(layout.buildDirectory.dir("installer").map { it.asFile })
val installerIcon = layout.projectDirectory.file("packaging/nwmin.ico")
val installerVersion = version.toString().substringBefore('-')
val packagingJdk = providers.environmentVariable("JAVA_HOME").orElse(providers.systemProperty("java.home"))

tasks.register<Exec>("windowsInstaller") {
    group = "distribution"
    description = "Builds a Windows MSI with a bundled Java runtime."
    dependsOn(cliDistribution)
    doFirst {
        check(System.getProperty("os.name").startsWith("Windows")) { "Build the MSI on Windows." }
        val jpackage = File(packagingJdk.get(), "bin/jpackage.exe")
        check(jpackage.isFile) { "Set JAVA_HOME to a JDK that includes jpackage." }
        val jdkRelease = File(packagingJdk.get(), "release")
        check(jdkRelease.isFile && jdkRelease.readLines().any {
            it.startsWith("JAVA_VERSION=\"21.") || it == "JAVA_VERSION=\"21\""
        }) { "Set JAVA_HOME to a Java 21 JDK." }
        commandLine(
            jpackage.absolutePath,
            "--type", "msi",
            "--name", "WINTERCORE",
            "--vendor", "Nuclear Winter Mining INC",
            "--icon", installerIcon.asFile.absolutePath,
            "--app-version", installerVersion,
            "--input", desktopLibraries.get().absolutePath,
            "--main-jar", appJar.get(),
            "--main-class", desktopMain,
            "--add-modules", "java.desktop,java.net.http,java.prefs,java.sql,jdk.httpserver,jdk.crypto.ec",
            "--dest", installerDirectory.get().absolutePath,
            "--win-per-user-install",
            "--win-menu",
            "--win-upgrade-uuid", "71073092-30f9-433d-ac16-41e283f9ca19"
        )
    }
}
