# Install Stock Management on Android and iPhone

The mobile app is packaged as native apps. Android and iPhone do not share one
installer file: Android uses an APK, while iPhone requires an Apple-signed app
distributed through TestFlight or the App Store.

## Android

The debug APK can be built from the project directory:

```sh
npm install
npm run mobile:android:debug
```

The installable APK is written to
`release/Stock Management-Android-debug.apk`. Copy that file to the Android
phone and open it to install. Android may ask once to allow installing apps
from that source. This debug APK is suitable for direct testing; a production
release should use a private signing key and a release build.

The build requires Java 21 and the Android SDK (platform and build tools for
the installed Capacitor version). Android Studio can install/configure these
tools.

## iPhone

An iPhone install requires an iOS build signed by Apple. The generated iOS
project must be built on a Mac with Xcode and an Apple Developer signing
account, then distributed through TestFlight or the App Store. This Linux
workspace cannot produce a signed iPhone installer.

## Sync

The app stores inventory locally and queues changes while offline. To share
inventory between devices, configure the same Supabase project and organization
in the app on each device, and sign in with an account that belongs to that
organization. Before syncing, run the current
[`supabase/schema.sql`](./supabase/schema.sql) in the Supabase SQL Editor.
