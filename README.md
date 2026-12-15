# MediGP

Medicine reminders for Aaji and Aajoba, who share one phone. One app that runs as a website
and as an Android app, with the same medicines synced between them.

- Separate tab for each person with their current medicines, dosage and timing
- "Taken" check-off and a "due" marker for missed doses
- Alarms that ring at medicine time, even when the phone is locked (Android app)
- Spoken reminders and pill-box read-out in Marathi or English
- Doctor-visit countdown and a nightly reminder to fill the pill box

This app only shows what the family enters. Always follow the doctor's prescription.

## Where things are

- Website: https://akkiwannahack.github.io/medigp/
- Android app: download `MediGP.apk` from the latest release:
  https://github.com/Akkiwannahack/medigp/releases/latest/download/MediGP.apk
- Data sync: Google Firebase (free Spark plan), one family login. Settings in `src/firebase-config.js`.

## How it is built

- `src/` holds the app code. `npm run build` bundles it into `app.js` (used by the website,
  committed so GitHub Pages can serve it) and `www/` (used by the Android app).
- Every push to `main` that changes the app builds a new APK with GitHub Actions
  (`.github/workflows/android.yml`) and publishes it as a release.
- `android-signing/debug.keystore` is a fixed signing key so each new APK installs as an
  update over the old one. It only signs this sideloaded family app.
