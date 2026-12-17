# ResumeFetch Download Manager

An open-source browser extension for **resumable, multi-connection file downloads** on Chrome, Edge, Brave, and Firefox. It runs without a bundler or runtime npm dependencies. Built for files and media you own or have permission to download.

**Free and open source. No ads or account required.**

## Download v1.2.2 (test builds)

- **[Chrome, Edge, Brave ZIP](https://github.com/ghdtjrtka/resumefetch-download-manager/raw/refs/heads/main/downloads/resumefetch-chromium-v1.2.2.zip)**: Unzip, enable developer mode on the extensions page, and choose **Load unpacked**.
- **[Firefox ZIP](https://github.com/ghdtjrtka/resumefetch-download-manager/raw/refs/heads/main/downloads/resumefetch-firefox-v1.2.2.zip)**: Unzip and load `manifest.json` as a temporary add-on via `about:debugging` (Firefox 142+).

These packages require manual installation. See [SHA-256 checksums](downloads/SHA256SUMS.txt). The engine tests passed; full browser testing is still pending.

## What it does

- Splits compatible HTTP downloads into parallel ranges, validates response offsets and size, and backs off when the server throttles.
- Lets you supply a fresh URL if a signed download link expires. Completed chunks can be reused when the replacement points to the same file. Validator availability depends on the server; this is not a full cryptographic file verification.
- Collects page images, links and multipart archives, and supports non-DRM HLS and DASH media. It does not support DRM removal.
- Offers Korean and English controls. Automatic takeover of large downloads is **off by default for new installations**.

## Try it locally

**Chrome / Edge / Brave:** Open the browser's extensions page, enable developer mode, choose **Load unpacked**, and select the repository root. You can also point at the generated `dist/ext` folder.

**Firefox 142+:** Run the build below, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `dist/firefox/manifest.json`. Grant site access where needed. Temporary installs are removed on browser restart. Neither path is a browser-store listing.

```sh
node scripts/build-firefox.mjs
node --test tests/*.test.mjs
```

Use `node scripts/build-firefox.mjs --out <new-directory>` for clean packaging without reusing generated files. The tests exercise standard and ranged HTTP responses with test doubles; they do not cover every site or a complete Firefox interaction.

## Permissions and data

The extension requests broad site access for downloads across sites and scans, including cross-origin resources. It uses `downloads`, `storage` and `unlimitedStorage` for files, settings and temporary chunks; `activeTab`, `scripting` and `contextMenus` for on-page tools; and `webRequest` / `declarativeNetRequest` for media discovery and limited request metadata. Chromium uses an `offscreen` document for download processing.

The source has no analytics setup or required developer-operated backend. Queue data and temporary chunks are stored in the browser. Download URLs may contain short-lived secrets: do not attach those URLs, raw network logs or browser data to issues.

## License

[MIT](LICENSE)
