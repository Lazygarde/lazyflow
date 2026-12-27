#!/bin/sh
# Builds stepgate.app and puts it into ~/Applications (or the folder given). Needs the Xcode command line tools.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd -P)
into=${1:-"$HOME/Applications"}
node=$(command -v node)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/stepgate.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$work/icon.iconset"

swiftc -O -swift-version 5 -o "$app/Contents/MacOS/stepgate" "$root/mac/main.swift"

"$app/Contents/MacOS/stepgate" --icon "$work/icon.png"
for size in 16 32 128 256 512; do
  sips -z $size $size "$work/icon.png" --out "$work/icon.iconset/icon_${size}x${size}.png" >/dev/null
  sips -z $((size * 2)) $((size * 2)) "$work/icon.png" --out "$work/icon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns -o "$app/Contents/Resources/icon.icns" "$work/icon.iconset"

plist="$app/Contents/Info.plist"
plutil -create xml1 "$plist"
put() { plutil -insert "$1" "-$2" "$3" "$plist"; }
put CFBundleIdentifier string local.stepgate
put CFBundleName string stepgate
put CFBundleExecutable string stepgate
put CFBundleIconFile string icon
put CFBundlePackageType string APPL
put CFBundleShortVersionString string "$(node -p "require('$root/package.json').version")"
put CFBundleVersion string 1
put CFBundleDevelopmentRegion string vi
put LSMinimumSystemVersion string 14.0
put NSHighResolutionCapable bool YES
put NSAppTransportSecurity json '{"NSAllowsLocalNetworking": true}'
put NSDesktopFolderUsageDescription string "stepgate runs its server from its source folder."
put NSDocumentsFolderUsageDescription string "stepgate runs its server from its source folder."
# An app opened from the Finder has no shell PATH.
put WFNode string "$node"
put WFCli string "$root/bin/wf.mjs"

codesign --force --sign - "$app"
mkdir -p "$into"
rm -rf "$into/stepgate.app"
ditto "$app" "$into/stepgate.app"
echo "$into/stepgate.app"
