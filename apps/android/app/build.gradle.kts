import java.io.File
import java.security.MessageDigest
import java.util.Properties

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
  alias(libs.plugins.ksp)
}

// 只打包与核心库共用的成品课名目录，其他契约和样例不进应用。
val lessonResources = layout.buildDirectory.dir("generated/lesson-catalog").get().asFile
val copyLessonCatalog = tasks.register<Sync>("copyLessonCatalog") {
  from(rootProject.file("../../contracts/lesson-catalog.json"))
  into(lessonResources)
}

// 仅 Debug 可用本机外置语音包（不提交 Git）：命令行 -PvoicePackDir=... 优先（传空字符串可显式关闭），其次读 local.properties 的 yangxia.voicePackDir。
val cliVoicePackDir = providers.gradleProperty("voicePackDir").orNull
val localVoicePackDir = providers.fileContents(rootProject.layout.projectDirectory.file("local.properties"))
  .asText.orNull?.let { content ->
    Properties().apply { content.reader().use(::load) }
      .getProperty("yangxia.voicePackDir")?.trim()?.takeIf { it.isNotEmpty() }
  }
// 双音色仅从本人另行核定的目录显式选用，忽略本机单包默认值。主资源中的兜底音轨保持原样。
val dualVoiceDir = providers.gradleProperty("dualVoiceDir").orNull?.trim()?.takeIf { it.isNotEmpty() }
val voicePackDir = if (dualVoiceDir == null) (cliVoicePackDir ?: localVoicePackDir)?.trim()?.takeIf { it.isNotEmpty() } else null
val voicePackAssets = if (voicePackDir != null) layout.buildDirectory.dir("generated/voicePackAssets") else null
if (voicePackDir != null && voicePackAssets != null) {
  val root = rootProject.file(voicePackDir)
  // 与发布预检使用同一解析器和原音轨预算。Release 不检查也不读取本机试听素材。
  val verifier = rootProject.file("../../scripts/android-voice-pack.ts")
  val staged = layout.buildDirectory.dir("intermediates/checkedVoicePack").get().asFile
  val validateVoicePack = tasks.register<Exec>("validateVoicePack") {
    inputs.files(verifier, rootProject.file("../../packages/course-core/src/voice.ts"),
      root.resolve("audio_manifest.json"), root.resolve("audio_pcm.gz"),
      layout.projectDirectory.file("src/main/assets/audio/audio_manifest.json"),
      layout.projectDirectory.file("src/main/assets/audio/audio_pcm.gz"))
    outputs.files(staged.resolve("audio_manifest.json"), staged.resolve("audio_pcm.gz"))
    commandLine("node", verifier.absolutePath, "--stage", root.absolutePath, staged.absolutePath)
  }
  val prepareVoicePack = tasks.register<Sync>("prepareVoicePack") {
    dependsOn(validateVoicePack)
    from(staged) { include("audio_manifest.json", "audio_pcm.gz") }
    into(voicePackAssets.map { it.dir("audio") })
  }
  tasks.matching { it.name in setOf("preDebugBuild", "mergeDebugAssets", "generateDebugAssets") }
    .configureEach { dependsOn(prepareVoicePack) }
  tasks.withType<Test>().matching { it.name == "testDebugUnitTest" }.configureEach {
    inputs.dir(voicePackAssets)
    dependsOn(prepareVoicePack)
    systemProperty("voicePackAssets", voicePackAssets.get().dir("audio").asFile.absolutePath)
  }
}

val dualVoiceAssets = if (dualVoiceDir != null) layout.buildDirectory.dir("generated/dualVoiceAssets") else null
if (dualVoiceDir != null && dualVoiceAssets != null) {
  val root = File(dualVoiceDir)
  val verifier = rootProject.file("../../scripts/stage-dual-voice.ts")
  val staged = layout.buildDirectory.dir("intermediates/checkedDualVoicePack").get().asFile
  val assets = listOf("female", "male").flatMap { voice ->
    listOf("$voice/audio_manifest.json", "$voice/audio_pcm.gz")
  }
  val conflict = !cliVoicePackDir.isNullOrBlank()
  val validateDualVoicePack = tasks.register<Exec>("validateDualVoicePack") {
    doFirst {
      require(root.isAbsolute) { "dualVoiceDir 必须是个人采用目录的绝对路径" }
      require(!conflict) { "不能同时指定单音色与双音色目录" }
    }
    inputs.files(verifier, rootProject.file("../../scripts/android-voice-pack.ts"),
      rootProject.file("../../scripts/voice-io.ts"), rootProject.file("../../packages/course-core/src/voice.ts"),
      layout.projectDirectory.file("src/main/assets/audio/audio_manifest.json"),
      layout.projectDirectory.file("src/main/assets/audio/audio_pcm.gz"), root.resolve("adoption.json"))
    inputs.files(assets.map { root.resolve(it.replace("/", "/android/")) })
    outputs.files(assets.map { staged.resolve(it) })
    // 即使上轮构建成功，也要重新核对采用记录、来源和文件集合。
    outputs.upToDateWhen { false }
    outputs.doNotCacheIf("本机个人采用记录必须每次核对") { true }
    commandLine("node", verifier.absolutePath, root.absolutePath, staged.absolutePath)
  }
  val prepareDualVoicePack = tasks.register<Sync>("prepareDualVoicePack") {
    dependsOn(validateDualVoicePack)
    from(staged) { include(assets); into("audio") }
    into(dualVoiceAssets)
    includeEmptyDirs = false
    outputs.upToDateWhen { false }
  }
  tasks.matching { it.name in setOf("preDebugBuild", "mergeDebugAssets", "generateDebugAssets") }
    .configureEach { dependsOn(prepareDualVoicePack) }
  tasks.withType<Test>().matching { it.name == "testDebugUnitTest" }.configureEach {
    dependsOn(prepareDualVoicePack)
    inputs.dir(dualVoiceAssets)
    systemProperty("dualVoiceAssets", dualVoiceAssets.get().dir("audio").asFile.absolutePath)
  }
}

// 仅显式提供的本机试听目录进入 Debug。白名单外的录音单、干声、工程文件等一律不复制。
val previewDir = providers.gradleProperty("relaxationDir").orNull
val previewAssets = layout.buildDirectory.dir("generated/previewAssets")
if (previewDir != null) {
  val root = file(previewDir)
  require(root.isDirectory) { "找不到本机试听目录" }
  val tracks = listOf("睡前三行日记", "睡前身体扫描", "晨间呼吸锚定")
  val allowed = tracks.flatMap { listOf("$it.mp3", "$it.srt") } +
      listOf("试听甲.mp3", "试听乙.mp3", "SHA256SUMS")
  val prepare = tasks.register<Sync>("prepareRelaxationPreview") {
    from(root) {
      include(allowed)
      into("relaxation")
    }
    includeEmptyDirs = false
    into(previewAssets)
  }
  tasks.matching { it.name == "preDebugBuild" }.configureEach { dependsOn(prepare) }
  tasks.withType<Test>().matching { it.name == "testDebugUnitTest" }.configureEach {
    inputs.dir(previewAssets)
    dependsOn(prepare)
    systemProperty("previewAssets", previewAssets.get().dir("relaxation").asFile.absolutePath)
  }
}

android {
  namespace = "com.yangxia.app"
  compileSdk = 36

  defaultConfig {
    applicationId = "com.yangxia.app"
    minSdk = 26
    targetSdk = 35
    versionCode = 3
    versionName = "2.0.0-alpha"
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
  }

  buildTypes {
    release {
      isMinifyEnabled = false
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  // 真机界面核对（androidTest）用的样例：黄金课程和动作示意动图，取自 contracts/fixtures，只进测试包
  sourceSets {
    if (previewDir != null) getByName("debug").assets.directories.add(previewAssets.get().asFile.path)
    if (dualVoiceAssets != null) getByName("debug").assets.directories.add(dualVoiceAssets.get().asFile.path)
    if (voicePackAssets != null) {
      getByName("debug").assets.directories.add(voicePackAssets.get().asFile.path)
    }
    getByName("main").resources.directories.add(lessonResources.path)
    getByName("androidTest") {
      assets.srcDir("../../../contracts/fixtures")
    }
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

// Room 导出数据库结构（app/schemas/），以后的迁移照它写、照它测
ksp {
  arg("room.schemaLocation", "$projectDir/schemas")
}

kotlin {
  jvmToolchain(17)
}

// 架构 6.3：本地 JVM 单测（macOS ARM64 / Linux）将 quickjs-kt-android 替换为 quickjs-kt-jvm，
// 使 ./gradlew testDebugUnitTest 直接用真实 QuickJS 跑通 contracts/fixtures/golden-player.json！
configurations.configureEach {
  if (name.endsWith("UnitTestRuntimeClasspath") || name.endsWith("UnitTestCompileClasspath")) {
    resolutionStrategy.dependencySubstitution {
      substitute(module("io.github.dokar3:quickjs-kt-android"))
        .using(module("io.github.dokar3:quickjs-kt-jvm:${libs.versions.quickjs.get()}"))
        .because("JVM unit tests run on host OS instead of Android ART")
    }
  }
}

// 强校验：确保 assets/player-runtime.js 与 packages/course-core/dist/player-runtime.js 字节完全一致（兼容 Gradle 9 Configuration Cache）
abstract class VerifyPlayerRuntimeAssetTask : DefaultTask() {
  @get:InputFile
  abstract val assetFile: RegularFileProperty

  @get:Optional
  @get:InputFile
  abstract val coreDistFile: RegularFileProperty

  @TaskAction
  fun verify() {
    val a = assetFile.get().asFile
    require(a.exists()) { "缺少 assets/player-runtime.js，请先执行 npm run build:player 并复制" }
    val c = coreDistFile.orNull?.asFile
    if (c != null && c.exists()) {
      fun sha256(f: java.io.File): String =
        MessageDigest.getInstance("SHA-256").digest(f.readBytes()).joinToString("") { "%02x".format(it) }
      val hAsset = sha256(a)
      val hCore = sha256(c)
      require(hAsset == hCore) {
        "assets/player-runtime.js ($hAsset) 与 packages/course-core/dist/player-runtime.js ($hCore) 不一致！"
      }
    }
  }
}

val verifyPlayerRuntimeAsset = tasks.register<VerifyPlayerRuntimeAssetTask>("verifyPlayerRuntimeAsset") {
  assetFile.set(layout.projectDirectory.file("src/main/assets/player-runtime.js"))
  val core = rootProject.file("../../packages/course-core/dist/player-runtime.js")
  if (core.exists()) coreDistFile.set(core)
}

tasks.named("preBuild") {
  dependsOn(verifyPlayerRuntimeAsset, copyLessonCatalog)
}

dependencies {
  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  // Core & Lifecycle
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.androidx.activity.compose)

  // Compose Material 3
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  debugImplementation(libs.androidx.compose.ui.tooling)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  // QuickJS 播放核心引擎（复用 @yangxia/course-core/player）
  implementation(libs.quickjs.kt)

  // 网络（三层明文私网防线 + JSON）
  implementation(libs.okhttp)
  implementation(libs.kotlinx.serialization.json)

  // 本地存储（Room 按 profileId 分区 + DataStore 设备偏好）
  implementation(libs.androidx.room.runtime)
  implementation(libs.androidx.room.ktx)
  ksp(libs.androidx.room.compiler)
  implementation(libs.androidx.datastore.preferences)

  // 动作示意 Lottie + 离线二维码扫码（零 GMS 依赖，适配 LineageOS Mi 6）
  implementation(libs.lottie.compose)
  implementation(libs.zxing.android.embedded)

  // JVM 单元测试
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)

  // 真机 Instrumented 测试
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)
  androidTestImplementation(libs.kotlinx.coroutines.test)
}
