#!/usr/bin/env bash
# Builds the signed release APK *and* Android App Bundle (AAB, for Google Play) for
# 주식관리 대시보드 (com.minsoojun.krxstockdashboard), both signed with keystore/release-key.jks.
#
# Toolchain: JDK 17, Gradle 8.14.8, AGP 8.13.2, compileSdk/targetSdk 36 (Android 16), build-tools 36.1.0.
set -euo pipefail

export JAVA_HOME="/usr/local/google/home/minsoojun/.local/jdk-17"
export ANDROID_HOME="/usr/local/google/home/minsoojun/.local/android-sdk"
export PATH="${JAVA_HOME}/bin:/usr/local/google/home/minsoojun/.local/gradle-8.14.8/bin:${PATH}"

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_TOOLS_VERSION="36.1.0"
BUILD_TOOLS="${ANDROID_HOME}/build-tools/${BUILD_TOOLS_VERSION}"
DRIVE_FOLDER_ID="1J7yxIojPBhQw8KqBZVa_Ox_Tp71PU-nE"

cd "${PROJECT_DIR}"

if [[ ! -f keystore/release-key.jks || ! -f keystore/keystore.properties ]]; then
  echo "ERROR: keystore/release-key.jks or keystore/keystore.properties missing" >&2
  exit 1
fi
if [[ ! -f app/src/main/assets/www/index.html ]]; then
  echo "WARNING: app/src/main/assets/www/index.html not found (app will fall back to bridge_test.html if present)" >&2
fi

# Make sure the API 36 platform + build-tools are installed (one-time; needs network).
if [[ ! -d "${ANDROID_HOME}/platforms/android-36" || ! -x "${BUILD_TOOLS}/apksigner" ]]; then
  echo "== installing platforms;android-36 build-tools;${BUILD_TOOLS_VERSION} =="
  yes | "${ANDROID_HOME}/cmdline-tools/latest/bin/sdkmanager" --sdk_root="${ANDROID_HOME}" \
    "platforms;android-36" "build-tools;${BUILD_TOOLS_VERSION}" >/dev/null
fi

gradle clean assembleRelease bundleRelease --no-daemon -q

VER_NAME=$(grep -oP 'versionName\s*=\s*"\K[^"]+' app/build.gradle.kts)
VER_CODE=$(grep -oP 'versionCode\s*=\s*\K[0-9]+' app/build.gradle.kts)
OUT_APK="${PROJECT_DIR}/dist/krx-stock-dashboard-v${VER_NAME}.apk"
OUT_AAB="${PROJECT_DIR}/dist/krx-stock-dashboard-v${VER_NAME}.aab"

mkdir -p "${PROJECT_DIR}/dist"
cp -f app/build/outputs/apk/release/app-release.apk "${OUT_APK}"
cp -f app/build/outputs/bundle/release/app-release.aab "${OUT_AAB}"

echo "== apksigner verify (APK) =="
"${BUILD_TOOLS}/apksigner" verify --verbose --print-certs "${OUT_APK}" \
  | grep -E "Verified using|Signer #1 certificate (DN|SHA-256)|Number of signers" || true
"${BUILD_TOOLS}/apksigner" verify "${OUT_APK}"

echo "== jarsigner verify (AAB) =="
# Expected (benign) jarsigner warnings for an AGP-signed AAB: self-signed cert / no PKIX chain,
# no timestamp, and "Manifest is missing when reading via JarInputStream" (AGP's zip writer does
# not put META-INF/MANIFEST.MF first). Play only requires a valid JAR signature by the upload key.
AAB_VERIFY=$(jarsigner -verify "${OUT_AAB}" 2>&1 || true)
if echo "${AAB_VERIFY}" | grep -q "^jar verified\."; then
  echo "jar verified. (AAB JAR signature OK)"
else
  echo "${AAB_VERIFY}" | grep -vE "^- Entry" >&2
  echo "ERROR: AAB signature verification failed" >&2
  exit 1
fi

APK_SHA=$("${BUILD_TOOLS}/apksigner" verify --print-certs "${OUT_APK}" \
  | grep -oP 'Signer #1 certificate SHA-256 digest: \K[0-9a-f]+')
AAB_SHA=$(keytool -printcert -jarfile "${OUT_AAB}" \
  | grep -oP 'SHA256: \K[0-9A-F:]+' | head -1 | tr -d ':' | tr 'A-F' 'a-f')
echo "APK signer SHA-256: ${APK_SHA}"
echo "AAB signer SHA-256: ${AAB_SHA}"
if [[ -z "${APK_SHA}" || "${APK_SHA}" != "${AAB_SHA}" ]]; then
  echo "ERROR: APK and AAB are not signed with the same certificate" >&2
  exit 1
fi

echo "== badging (APK) =="
BADGING=$("${BUILD_TOOLS}/aapt2" dump badging "${OUT_APK}")
echo "${BADGING}" | grep -E "^package:|^application-label:|^sdkVersion|^targetSdkVersion|^uses-permission" || true
echo "${BADGING}" | grep -q "targetSdkVersion:'36'" \
  || { echo "ERROR: targetSdkVersion is not 36" >&2; exit 1; }
echo "${BADGING}" | grep -q "versionCode='${VER_CODE}'" \
  || { echo "ERROR: versionCode mismatch (expected ${VER_CODE})" >&2; exit 1; }

echo "== output =="
ls -lh "${OUT_APK}" "${OUT_AAB}"
echo "APK: ${OUT_APK}"
echo "AAB: ${OUT_AAB}  (upload this one to Google Play Console)"
echo "NOTE: Bump versionCode & versionName in app/build.gradle.kts for each release. Upload target (coordinator only): Google Drive folder ${DRIVE_FOLDER_ID}."
