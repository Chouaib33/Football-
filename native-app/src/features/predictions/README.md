# Predictions (future, paid) — not shipped yet

This folder is the seam for the future paid predictions feature, so adding
it never means rebuilding the app:

1. **Model runs on a server, never in the app.** The maths/ML model, any
   odds-provider key and the entitlement check live behind one HTTPS API.
   No key is ever bundled into the APK (an APK can be unpacked).
2. **The app only implements `PredictionProvider`** (see `types.ts`) in
   `src/data/predictions-client.ts`, beside the free-data `api.ts`. Screens
   already talk to data through that one door.
3. **Payment** goes through Google Play Billing (or the store of the day);
   the server verifies the purchase token and returns a short-lived
   entitlement. The app never decides on its own that someone paid.
4. **UI** is one new route in `src/navigation/types.ts` plus screens in this
   folder, reusing `MatchRow`, `Card` and the theme.
5. **Honesty rules agreed with the owner:** probabilities, never promises;
   publish the model's measured accuracy on past matches before charging;
   exact-score percentages stay small because they really are; no betting
   links or affiliate promotion until the legal side is checked for the
   audience's country and age.

`PREDICTIONS_ENABLED` stays `false` and nothing here is imported by the
shipped screens, so the current APK contains no paid feature, no odds and
no placeholder numbers.
