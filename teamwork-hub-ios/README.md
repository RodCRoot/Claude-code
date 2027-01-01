# Teamwork Sync (iPhone app)

A small iPhone app that reads the workouts in Apple Health (the ones an Apple Watch records, and any
other workout Apple Health holds) and sends a summary of each one to the gym's Teamwork Hub.

It talks to the Hub only through the four routes described in
[`teamwork-hub/docs/DEVICE-API.md`](../teamwork-hub/docs/DEVICE-API.md). That document is the contract;
this app follows it and does not change it.

**State of this folder, said plainly:** the app is written and everything that can be checked on a
Linux machine has been checked (see "Checks"). It has **never been built for an iPhone and never run
on one**. The section "Not verified until the first build" lists what that leaves open.

## What the app does

1. **Not connected.** A short explanation and three fields: the pairing code, the Hub's address, and
   a name for this phone ("iPhone" unless changed). Opening a link of the form `teamworkhub://pair?code=…&hub=…` (the QR code on the Hub's
   Watch page, scanned with the iPhone Camera) fills the code and the address. The person taps Connect and is asked
   "Connect to <host>?" before anything is sent. An address that is not `https` is refused (a debug
   build also accepts `http://localhost`). There is no camera inside the app.
2. **Apple Health.** After pairing, the app explains what it will read, then iOS shows its own
   permission sheet. iOS never tells an app whether reading was allowed, so when no workouts are
   found the app says where to check the permission instead of claiming anything.
3. **Connected.** "Connected for <first name> at <gym>", the time of the last successful sync, how
   many workouts the last sync sent, "Sync now" and "Disconnect". It also says so when the gym has
   paused syncing, when the Hub no longer knows this phone (the saved key is deleted), when the Hub
   cannot be reached (it retries), and when the phone's clock is ahead.
4. **Sync.** Exactly the loop in section 11 of the contract: workouts since the last sync, oldest
   first, at most 100 per request, the bookmark moves only after the Hub has answered every request,
   rejected items are not sent again, deletions are sent, waiting times after errors are respected.
5. **In the background.** It asks Apple Health to wake it when a workout is saved, and it syncs every
   time it is opened. See "Background sync" for what iOS does and does not promise.

It only reads. It asks for workouts and the five measurements that belong to them (heart rate, active
energy, and walking + running, cycling and swimming distance). It asks for no write
access, no location, no notifications, and it contains no analytics, crash reporting or advertising
code. There is no account and no sign-in: the pairing code is the only link to a person.

## How it is built

| Choice | What | Why |
| --- | --- | --- |
| Framework | Expo SDK 58 (`expo ~58.1.3`), React Native 0.88.2, React 19.3.0, TypeScript 6.0 | The stable Expo SDK at the time of writing; `npx expo-doctor` agrees with every version. |
| HealthKit | `@kingstinct/react-native-healthkit` 16.2.0 with `react-native-nitro-modules` 0.37 | The library named in the decision record. Written against its installed type definitions and Swift source, not from memory. |
| Keychain | `expo-secure-store` | Holds the device key and the Hub address. |
| App storage | `expo-file-system` | One small JSON file with the sync bookmark and waiting times. No key, no health data. |
| Native project | Continuous Native Generation | There is no `ios/` folder in the repository. The cloud build generates it from `app.json`. |
| Build and delivery | EAS Build and EAS Submit to TestFlight | No Mac and no Xcode needed by the owner. |
| Package manager | npm, with its own `package-lock.json` | This folder is separate from the Hub (which uses pnpm). |

Minimum iOS version: 16.4 (the Expo SDK's default). iPhone only.

### Where the name and identifiers live

**One place: [`app.json`](app.json).**

| Setting | Value | Key in `app.json` |
| --- | --- | --- |
| Name under the icon | Teamwork Sync | `expo.name` |
| Bundle identifier | `com.teamworkbloomington.hubsync` | `expo.ios.bundleIdentifier` |
| Link scheme | `teamworkhub` | `expo.scheme` |
| Health permission texts | two sentences | the HealthKit plugin entry under `expo.plugins` |
| Privacy manifest | what leaves the phone, and why | `expo.ios.privacyManifests` |

The code reads the scheme from `app.json`, and `tests/config.test.ts` fails if any of these change
without the test being changed too. The bundle identifier cannot be changed after the app exists in
App Store Connect, so settle it before the first build. The icon (`assets/icon.png`) is a
placeholder.

[`eas.json`](eas.json) has one build profile, `production`: store distribution (the kind TestFlight
needs) with the build number kept and increased by EAS. It holds no account detail.

### Layout

```
app.json, eas.json      configuration
index.ts, App.tsx       start-up and the choice of screen
src/core/               all the logic, plain TypeScript, no iPhone code (tested here)
src/native/             thin adapters: HealthKit, Keychain, state file, background wake
src/ui/                 the three screens and their parts
tests/                  unit tests (vitest)
scripts/                the contract check against a real local Hub
```

`src/core` reaches the outside world only through four small interfaces (`HealthSource`, `HubClient`,
`SecureStore`/`StateStore`, `Clock`), so the whole sync loop runs in tests with fakes. An eslint rule
and a test both stop `src/core` from importing React Native, Expo or the HealthKit library.

## Checks

Run from this folder after `npm ci` (Node 22).

| Command | What it proves | Result on 2026-12-16 |
| --- | --- | --- |
| `npm run check` | `tsc --noEmit`, `eslint .`, `vitest run` | no type errors, no lint errors, 11 test files, 199 tests passed |
| `npx expo-doctor` | versions and configuration agree with the SDK | 20/20 checks passed |
| `npx expo config --type introspect` | the configuration resolves; shows the final Info.plist values and entitlements | exit 0 |
| `EXPO_OFFLINE=1 CI=1 npx expo export --platform ios` | Metro can bundle the whole app for iOS | 723 modules, one Hermes bundle (output deleted) |
| `npm run contract -- …` | the real client and sync engine against a real local Hub | 69 passed, 0 failed (see below) |

### What the generated iPhone project contains

`CI=1 npx expo prebuild --platform ios --no-install` works on Linux. It was run in a throwaway copy
outside the repository, inspected, and deleted. It contained:

- **Info.plist:** display name `Teamwork Sync`; URL schemes `teamworkhub` and
  `com.teamworkbloomington.hubsync`; `NSHealthShareUsageDescription` and
  `NSHealthUpdateUsageDescription` (the two sentences in `app.json`); `ITSAppUsesNonExemptEncryption`
  false; App Transport Security with `NSAllowsArbitraryLoads` false and `NSAllowsLocalNetworking`
  true; a `UIApplicationSceneManifest` (the scene life cycle that Xcode 27 build images expect);
  portrait only. **Not present:** `UIBackgroundModes`, any location, camera, motion, Face ID,
  Bluetooth or tracking usage text.
- **Entitlements:** exactly `com.apple.developer.healthkit` and
  `com.apple.developer.healthkit.background-delivery`.
- **Project:** bundle identifier `com.teamworkbloomington.hubsync`, deployment target 16.4, iPhone
  only (`TARGETED_DEVICE_FAMILY = 1`), Hermes.
- **PrivacyInfo.xcprivacy:** no tracking; collected data types Fitness and Health, linked to the
  person, purpose "app functionality"; required-reason entries copied from the manifests the
  installed libraries ship (UserDefaults CA92.1; file timestamp C617.1, 0A2A.1, 3B52.1; system boot
  time 35F9.1; disk space E174.1, 85F4.1).

`npx expo config --type introspect` prints a looser App Transport Security block
(`NSAllowsArbitraryLoads: true`) than the project that prebuild actually writes. The prebuild output
above is the one that counts, and the app itself refuses any Hub address that is not `https` in a
release build.

`npm audit` reports 3 moderate findings, all the same `minimatch` advisory inside `@expo/fingerprint`,
a build-time tool that is not part of the app on the phone. The only fix npm offers is a downgrade of
Expo, so it is left as it is.

### Contract check against a real local Hub

`scripts/contract-check.ts` runs the app's real Hub client and sync engine in Node against a Hub
started on this machine. Apple Health is replaced by a fake with made-up workouts; nothing else is
faked. It prints one line per check and never a code, a key or a request body.

Only ever point it at a local Hub with the demo data. It creates and deletes workouts for the demo
athlete.

```bash
# once: two databases of your own, and a Hub .env that points at them (never commit that .env)
createdb teamwork_hub_ios      && psql teamwork_hub_ios      -c 'CREATE EXTENSION IF NOT EXISTS btree_gist'
createdb teamwork_hub_ios_test && psql teamwork_hub_ios_test -c 'CREATE EXTENSION IF NOT EXISTS btree_gist'
# in teamwork-hub/.env: DATABASE_URL -> teamwork_hub_ios, TEST_DATABASE_URL -> teamwork_hub_ios_test,
#                       APP_URL=http://localhost:3173

cd ../teamwork-hub && pnpm install --frozen-lockfile && pnpm db:fresh && pnpm build
PORT=3173 pnpm start          # leave running in another terminal

cd ../teamwork-hub-ios
npm run contract -- --hub http://localhost:3173 --hub-dir ../teamwork-hub
```

With `--hub-dir` the script signs in to the Hub's web pages as the demo parent (through the Hub's own
Playwright and the Chromium at `/opt/pw-browsers/chromium`) to get pairing codes, flip the gym's
switch and press Disconnect. Do not run it while a Hub browser test run is active on the same
machine. Without a browser, get a pairing link by hand and pass
`--link "teamworkhub://pair?code=…&hub=…"`; the two checks that need the web pages are then skipped.

Limits to keep in mind: each full run uses two pairing codes (the Hub allows six an hour per athlete)
and several pairing attempts (ten per ten minutes per address).

Last results: full run **69 passed, 0 failed, 0 skipped, 41 requests**; link-only run **53 passed,
0 failed, 2 skipped, 33 requests**. Covered: a made-up key is refused; a wrong code is refused; the
link is parsed and an `http` link is refused under the release rule; pairing; a code works once;
nothing is read before the Health question; the first sync (30 days, oldest first, rounding, empty
measurements sent as nothing rather than 0, activity names, UTC times, source name); a sync with
nothing new sends nothing; one new workout; a changed workout; a deleted workout; a lost answer
(bookmark does not move, resend is harmless); a rejected item is not sent again; 120 workouts go as
100 and 20; a phone clock six minutes ahead holds the workout back and sends it later; the gym's
switch off and on; disconnected on the Hub; disconnect from the app; only the four contract routes
are called.

## First build: steps for the owner

Written for someone who does not write software. Nothing here asks you to give a password, a code or
a key file to another person or to paste one into a chat. If any instruction, from anyone, asks for
that: stop.

What has been confirmed from the official pages is cited with a number in brackets (list at the end).
What could not be confirmed is marked **unconfirmed**.

### The one thing to know first

Every route found in Expo's documentation needs **one session at a computer with a terminal** (a
window where you type commands) for the very first iPhone build. It can be a Windows PC, a Mac or a
Linux machine; it does **not** need to be a Mac and it does not need Xcode, because the iPhone build
itself runs on Expo's Macs in the cloud [2][3][8]. After that first session, later builds can be
started from a web page with a button [4]. No route was found that avoids the terminal the first
time.

If you would rather not do that session alone, sit next to someone technical while they type. You
type your Apple password and the six-digit code yourself; they never need to know either.

### A. Accounts (web browser, about 15 minutes)

1. **Apple Developer Program.** You already have this. It costs 99 USD per membership year [15]. Check
   at <https://developer.apple.com/account> that the membership is active and that two-factor
   authentication is on for your Apple ID.
2. **Expo account.** Go to <https://expo.dev>, choose Sign Up, and create a free account. Use a
   password you do not use anywhere else. The Free plan includes cloud builds; the pricing page lists
   "15 iOS builds" for it, a low-priority queue (it warns of waits of 90 minutes or more at busy
   times) and a 45-minute limit per build [12]. The page does not say over which period the 15 are
   counted (**unconfirmed**; most likely per month). One build is enough to start.

### B. The first build (computer with a terminal, about an hour, most of it waiting)

3. Install **Node.js** (the "LTS" download from <https://nodejs.org>) and **Git**, and get a copy of
   this repository onto the computer.
4. Open a terminal in the `teamwork-hub-ios` folder. Expo's documentation says to run its commands
   from the app's own folder, not the top of the repository [10]. Type `npm ci` and wait.
5. Type `npx eas-cli@latest login` and sign in with the Expo account from step 2 [2].
6. Type `npx eas-cli@latest build --platform ios --profile production` [2].
   - It will ask to create a project on your Expo account for this app: say yes. It then writes a
     project id into `app.json`. That change must be saved to the repository afterwards
     (**unconfirmed** from the pages read; it is how the tool is known to behave).
   - It will ask whether to sign in to your Apple account: say yes, and type your Apple ID, password
     and the six-digit code **yourself, into the terminal**. Expo's documentation says these are used
     on your computer only and are not sent to Expo's servers [6].
   - It will offer to create the signing certificate and provisioning profile for you: say yes to
     each [2][3]. They are kept on Expo's servers, encrypted [6]. It also registers the bundle
     identifier with the HealthKit capability switched on [9]. Whether the separate "background
     delivery" permission is switched on by the same step is **unconfirmed**; if the build fails with
     a message about entitlements, that is the first place to look.
   - When it says the build is queued you can close the terminal. The build shows at
     <https://expo.dev/builds> [2].
7. When the build has finished, type `npx eas-cli@latest submit --platform ios --latest`. This sends
   the build to App Store Connect, which is where TestFlight lives [7]. It works from Windows, Mac and
   Linux [7]. It will ask how to sign in to Apple for uploading; see "Two ways to link Apple" below.
   The documentation implies it can also create the app's entry in App Store Connect when there is
   none, but does not say so outright (**unconfirmed**). If it asks for an existing app, create one in
   the browser first: <https://appstoreconnect.apple.com>, Apps, the plus button, New App, platform
   iOS, name "Teamwork Sync", bundle ID `com.teamworkbloomington.hubsync`, any SKU such as
   `teamwork-sync`.

   Steps 6 and 7 can be one command: add `--auto-submit` to the build command [3].

### Two ways to link Apple

Both are for the same purpose: letting Expo's build service sign the app and upload it as you.

| | Interactive sign-in | App Store Connect API key |
| --- | --- | --- |
| What you do | Type your Apple ID, password and six-digit code into the terminal when the tool asks. | In a browser, create a key file once; then give the tool the path to that file. |
| Needs a terminal | Yes, each time new signing material is needed (first build, and when a certificate expires, about once a year). | Yes, once, to hand the key to Expo. After that no Apple sign-in is needed, so later builds and uploads can run from the web button or on their own. |
| Where the secret goes | Your Apple password stays on your computer [6]. | The key is stored on Expo's servers, encrypted; you can delete it there at any time [6]. |
| Good for | The first build. | Every build after that. |

To make an API key (browser only): App Store Connect, Users and Access, Integrations, Team Keys,
Generate API Key. Only the Account Holder or an Admin can do this, and the Account Holder must press
"Request Access" the first time. The key file (its name ends in `.p8`) can be downloaded **once**
[14]. Keep it somewhere safe on your own computer. Do not email it, do not put it in the repository
(the repository is set to ignore `.p8` files, but do not rely on that), and never paste its contents
anywhere. To hand it to Expo, run `npx eas-cli@latest credentials` in the terminal and follow the
prompts; the tool can also create such a key for you after an interactive sign-in [7][8]. Whether the
key can be uploaded on the expo.dev website instead of through the terminal is **unconfirmed**.

For submitting with an Apple ID instead of an API key, Apple requires an "app-specific password"
(made at <https://account.apple.com>), which the tool asks for [7]. The API key avoids this.

### C. Later builds (web browser only)

8. Once one build has succeeded from a computer, Expo's website can build straight from GitHub: on
   <https://expo.dev>, open the project, connect the GitHub repository (this needs the Expo GitHub App
   installed by someone who is an Owner or Admin of the repository's account), set the **base
   directory** to `teamwork-hub-ios`, then use the **Build from GitHub** button, choosing the branch,
   platform iOS and profile `production` [4]. Expo's page asks that the build profile names a build
   image when building from GitHub; `eas.json` here leaves it out so that EAS picks the image that
   matches the SDK [11]. If the button refuses for that reason, add `"image": "latest"` under
   `build.production.ios` in `eas.json`.

   Who starts a build: you, with that button. Nobody else needs your Apple or Expo sign-in to do it.

### D. TestFlight (browser, then the iPhone)

9. In <https://appstoreconnect.apple.com>, open Apps, Teamwork Sync, TestFlight. A new upload shows
   as "Processing" first; Expo's page says this usually takes 10 to 15 minutes [7].
10. Under **Internal Testing**, make a group and add yourself. Internal testers must be people who
    have a login on your App Store Connect team (up to 100) [13].
11. On the iPhone, install Apple's **TestFlight** app from the App Store, open the invitation email
    on the phone, and install Teamwork Sync from inside TestFlight [13]. A TestFlight build can be
    used for up to 90 days [13].
12. Families are not members of your App Store Connect team, so they cannot be internal testers. To
    give the app to families through TestFlight you would use **External Testing** (up to 10,000
    people); the first build sent to external testers goes through Apple's review first [13]. Apple
    is likely to ask for a privacy policy address and for sign-in details so a reviewer can try the
    app (**unconfirmed** here; decide this when you get there).

### E. Connect the phone to the Hub

13. On a computer, sign in to the Hub as a parent or athlete, open On Your Own, then Watch. Agree to
    the notice and press the button for a pairing code. The page shows a code and a QR code. The code
    works once, for 10 minutes.
14. On the iPhone, point the Camera at the QR code and tap the yellow link. Teamwork Sync opens with
    the code and the Hub address filled in. Tap Connect, check the address in the question "Connect
    to …?", and confirm. Or type the code and the Hub's address by hand.
15. Read the explanation, tap Continue, and on Apple's sheet turn on all six items (Workouts, Heart
    Rate, Active Energy, Walking + Running Distance, Cycling Distance, Swimming Distance), then Allow.
16. The app shows "Connected for …". Tap **Sync now**. The workouts appear on the Hub.

The Hub must be reachable at an `https` address for step 14. A TestFlight build refuses anything else.

## Background sync: what iOS does and does not promise

- The app registers for HealthKit **background delivery** for workouts with the "immediate"
  frequency. Apple's documentation says the system wakes the app "at most once per time period
  defined by the specified frequency", that some data types are limited to hourly, and that the
  feature cannot be tested in the Simulator [16]. For workouts this usually means soon after the
  workout is saved to the phone; it is not a promise of a time.
- A workout recorded on the Watch reaches the phone when the two sync, which iOS also decides.
- iOS does not wake an app the person has swiped away in the app switcher until it is opened again,
  and it wakes apps less in Low Power Mode. (General iOS behaviour; **unconfirmed** for this app
  until tried on a phone.)
- When woken, the app has a short time (the library holds about 25 seconds) to read and send. If the
  Hub cannot be reached in that time, the workouts stay waiting.
- The waiting times after errors (1, 5, 15, 60 minutes) cannot run as timers while the app is
  suspended. They are checked at the next wake or the next time the app is opened.
- The app does not use scheduled background refresh, silent push notifications or any other trick to
  run more often.

**The one thing that always works: opening the app sends whatever is waiting.** The connected screen
says so in plain words.

## Privacy

- **What is read:** workouts only, from Apple Health: type, start and end, length, average and
  highest heart rate, active calories, distance, and whether the source was an Apple Watch or another
  app. Nothing else in Apple Health is requested. The app cannot write to Apple Health.
- **Where it goes:** to the one Hub address the person confirmed when connecting, over `https`, and
  nowhere else. There is no other server, no analytics, no crash reporting, no advertising.
- **What stays on the phone:** the device key and the Hub address in the iPhone Keychain (readable
  after the first unlock, never copied to another device or to a backup that can be restored
  elsewhere); a small file with the sync bookmark. No workout is stored by the app.
- **What is never written to a log:** the key, the pairing code, and any request body. The code has no
  logging calls at all, and a test and a lint rule keep it that way.
- **Names:** the phone's personal name (for example a child's name in "…'s iPhone") is not sent. The
  Hub shows the label the person typed when connecting, "iPhone" by default.
- **Location:** not requested. Workout routes are not read.
- **Leaving:** "Disconnect" tells the Hub to forget this phone and deletes the key from the phone
  whether or not the Hub could be reached. What the Hub does with workouts already received is the
  Hub's decision (see the contract and the Hub's own privacy notes). Permission to read Apple Health
  can be withdrawn at any time in the Health app: tap your picture or initials at the top, then Apps,
  then Teamwork Sync.
- **No health claims:** the app shows no advice, score or judgement about anyone's health.

The privacy manifest built into the app (see "What the generated iPhone project contains") declares
the same thing to Apple. The App Store "privacy details" questionnaire in App Store Connect still has
to be filled in by the account holder; the honest answers are: Health and Fitness data, linked to the
person, used for app functionality, not used for tracking.

## Not verified until the first build

None of this can be checked without an iPhone. Each item is written against the installed library's
source and Apple's documentation, and each could still be wrong.

1. **The build itself.** That EAS can compile and sign this project, including the HealthKit library
   with its Nitro modules on the SDK 58 build image, and that the HealthKit and background-delivery
   capabilities are accepted for the bundle identifier.
2. **The Health permission sheet.** That it appears, lists workouts and the five measurements (and
   nothing to write), that the path to it in the Health app is as the app describes, and
   that asking again later does nothing harmful.
3. **Reading from a real Health store.** The anchored workout query, the saved bookmark surviving an
   app restart, deletions being reported, and what happens when the saved bookmark is refused (the
   app is written to start again from the last 30 days).
4. **Workout measurements.** Whether heart rate, calories and distance statistics come back for a
   workout when only some permissions are granted. The app sends nothing for a measurement it cannot
   read.
5. **Background delivery actually waking the JavaScript.** Whether iOS starts the app after a
   workout, whether the JavaScript side is running in time to receive the event, and whether a sync
   completes in the time allowed. This is the least certain item on the list.
6. **Keychain.** That the key survives restarts and is readable when the app is woken with the phone
   locked (it is stored as "after first unlock, this device only").
7. **The link and the QR code.** That the iPhone Camera offers to open a `teamworkhub://` link and
   that the app receives it, both when closed and when already open.
8. **TestFlight.** Upload, processing, the export-compliance question (declared as "no non-exempt
   encryption"), whether Apple's automatic checks accept the privacy manifest, and whether Apple
   requires the "update" Health usage sentence for an app that only reads. That sentence is included
   and says honestly that the app changes nothing.
9. **The screens on a real phone.** Large text sizes, VoiceOver reading order, dark mode, the
   keyboard not covering the Connect button, and the wording of times ("today at 4:05 PM") in the
   phone's own language settings. Colour contrast is the one part tested here (29 checks).
10. **The icon.** `assets/icon.png` is a placeholder and should be replaced before families see it.
11. **Release behaviour of plain `http`.** The app's own rule refuses it and is tested; that iOS also
    blocks it is from the generated Info.plist, not from a device.

## Where the contract and HealthKit do not fit neatly

Nothing in the Hub was changed. These are recorded so the Hub's owner can decide.

1. **A changed workout.** HealthKit workouts cannot be edited: an edit arrives as a deletion plus a
   new workout with a new id. The contract's "same id, changed content, answer `updated`" will almost
   never happen from an iPhone. The app handles both shapes.
2. **"Rejected items are never retried"** is wrong for `in_future`: a workout refused only because
   the phone's clock is ahead becomes acceptable minutes later. The app holds such a workout back for
   up to 24 hours instead of sending it and losing it.
3. **Oldest first.** HealthKit's anchored query does not return workouts in time order. The app reads
   everything new, sorts, then sends.
4. **Waiting times** (1, 5, 15, 60 minutes) cannot be kept as timers in the background on iOS; see
   "Background sync".
5. **`deviceLabel`.** The contract's example is "Ava's iPhone". iOS no longer gives apps the phone's
   personal name, so the label is typed by the person and defaults to "iPhone".
6. **`sourceName`.** For Apple devices HealthKit's source name is usually a person's name ("…'s Apple
   Watch"). The app sends "Apple Watch" or "iPhone" for Apple's own sources and the app's name for
   others, never the personal name.
7. **`Retry-After`** has no upper limit in the contract. The app caps it at 24 hours.
8. **`newestWorkoutEndedAt`** from `/me` is per athlete across all phones, so it cannot serve as this
   phone's bookmark. The app does not use it.
9. **First sync of 30 days.** iOS lets a person share only a recent window of Health data, so the
   first sync may hold less than 30 days. The app cannot tell and does not claim otherwise.
10. **Duration rule.** The Hub refuses a workout whose active time is more than 60 seconds longer
    than its elapsed time. HealthKit should never produce one; if another app writes one, it is sent
    once, refused, and not sent again.
11. **Distances** are read for walking/running, cycling and swimming, with the workout's own total as
    a fallback. Rowing, paddling and skating distances are not requested, to keep the permission
    sheet short.
12. **A local Hub's pairing link is `http`.** A release build refuses it by design, so a TestFlight
    build can only be tried against a Hub served over `https`.

## Sources

Read on 2026-12-16. Expo's pages now call the services "Expo Build" and "Expo Submit" in places; the
commands are still `eas build` and `eas submit`.

1. Expo application services overview: <https://docs.expo.dev/build/introduction/>
2. Create your first build: <https://docs.expo.dev/build/setup/>
3. Create a production build: <https://docs.expo.dev/deploy/build-project/> and
   <https://docs.expo.dev/tutorial/eas/ios-production-build/>
4. Build from GitHub: <https://docs.expo.dev/build/building-from-github/>
5. Builds on CI: <https://docs.expo.dev/build/building-on-ci/>
6. Automatically managed credentials and their security:
   <https://docs.expo.dev/app-signing/managed-credentials/>, <https://docs.expo.dev/app-signing/security/>
7. Submit to the Apple App Store: <https://docs.expo.dev/submit/ios/>
8. Frequently asked questions (building for iPhone without a Mac): <https://docs.expo.dev/faq/>
9. iOS capabilities: <https://docs.expo.dev/build-reference/ios-capabilities/>
10. Monorepos and app folders: <https://docs.expo.dev/build-reference/build-with-monorepos/>
11. Build server images: <https://docs.expo.dev/build-reference/infrastructure/>; `eas.json` reference:
    <https://docs.expo.dev/eas/json/>; app versions: <https://docs.expo.dev/build-reference/app-versions/>
12. Pricing: <https://expo.dev/pricing>
13. TestFlight overview:
    <https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview>
14. App Store Connect API keys:
    <https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api>
15. Apple Developer Program enrolment: <https://developer.apple.com/programs/enroll/>
16. HealthKit background delivery:
    <https://developer.apple.com/documentation/healthkit/hkhealthstore/enablebackgrounddelivery(for:frequency:withcompletion:)>;
    reading permission cannot be detected:
    <https://developer.apple.com/documentation/healthkit/authorizing-access-to-health-data>
17. Privacy manifests: <https://docs.expo.dev/guides/apple-privacy/>,
    <https://developer.apple.com/documentation/bundleresources/describing-data-use-in-privacy-manifests>
