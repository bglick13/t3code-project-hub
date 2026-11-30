# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
- **Coordinator questions (iOS)**: When a Project Hub Coordinator alert leads with a question that has two to four options, the alert lists them as A–D with a button for each. Press and hold the alert, then tap a letter: T3 Code opens, checks the question with the environment that sent the alert, and only then sends that answer. If the question changed, was answered or dismissed somewhere else, doesn't match the alert, or the environment isn't linked to this phone through T3 Connect or needs an update, nothing is sent. A Coordinator rings once while you have unread alerts from it, so a question that comes up behind the first one is answered in the app. While a Live Activity is showing, the alert rings on the card instead, without buttons. Questions with more options open the app instead. Android shows no answer buttons: tapping a Coordinator alert there opens its Project Hub, where you answer in the Outbox.
