#!/usr/bin/env bash
# Generate the Flutter platform boilerplate (gradle wrapper, Xcode project,
# launcher icons) around the Wave Music sources. `flutter create` never
# overwrites files that already exist, so our AndroidManifest, build.gradle.kts,
# Kotlin/C++ engine, AppDelegate.swift and Info.plist are kept.
set -euo pipefail
cd "$(dirname "$0")"
command -v flutter >/dev/null || { echo "Install Flutter first: https://docs.flutter.dev/get-started/install"; exit 1; }
flutter create --org com.wavemusic --project-name wave_music --platforms android,ios .
# flutter create writes a sample test that references a counter app; ours has none.
rm -f test/widget_test.dart
# Its template MainActivity lives in another package; ours is com.wavemusic.app.MainActivity.
rm -rf android/app/src/main/kotlin/com/wavemusic/wave_music
# Older templates add a Groovy build file next to our Kotlin DSL one.
[ -f android/app/build.gradle ] && rm -f android/app/build.gradle
# Bundle id: the template derives com.wavemusic.waveMusic from the project name.
if [ -f ios/Runner.xcodeproj/project.pbxproj ]; then
  sed -i.bak 's/com\.wavemusic\.waveMusic/com.wavemusic.app/g' ios/Runner.xcodeproj/project.pbxproj && rm -f ios/Runner.xcodeproj/project.pbxproj.bak
fi
flutter pub get
echo
echo "Done. Next:"
echo "  Android: flutter run --release      (device with USB debugging)"
echo "  iOS:     cd ios && pod install && open Runner.xcworkspace   (set your signing team), then flutter run --release"
