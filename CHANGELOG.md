# Changelog

## 1.2.2

- Renamed the extension to ResumeFetch Download Manager.
- Reuse the existing response when an ordinary file download does not support byte ranges.
- Reject inconsistent range headers, validators and chunk sizes before writing out-of-range bytes.
- Disable automatic interception by default for new installs.
- Limit captured request headers and do not replay them automatically to redirect destinations.
- Add focused range-engine tests and an option to build into a fresh output directory.

Known limits: general-purpose browser integration and Firefox runtime behavior still need wider testing; cross-frame media may require additional origin metadata; partial frame failures are not fully surfaced in the UI.
