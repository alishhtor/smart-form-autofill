# Smart Form Autofill (v1.0.0)

> **Developed by:** Ali Hussein Ghani (علي حسين غني)  
> **Contact:** `alishhtor@gmail.com` • Telegram: [@AShhtor](https://t.me/AShhtor)

A customizable Manifest V3 browser extension (Microsoft Edge & Google Chrome) to automate repetitive web form filling using fixed values, saved random generators, per-page extraction caching, and **Google Gemini AI** document/image extraction — with full **English (LTR)** & **Arabic (RTL)** support.

---

## Key Features / المميزات الرئيسية

- **Visual Field Picker & Scanner:** Add unlimited web pages (including hash-routed SPAs) and pick standard inputs, `<select>`, **Select2**, **Chosen**, **Bootstrap-Select**, **PrimeReact** (`.p-dropdown`, `.p-calendar`, `.p-inputnumber`, `.p-selectbutton`), dates, and time inputs directly on the page.
- **Unified One-Click Fill (AI + Fixed):** Upload a passport, flight ticket, ID image, or PDF once per page (or paste via `Ctrl+V`) and fill both AI-extracted fields and static/saved fields together.
- **Automatic Gemini Lite Model Discovery:** Automatically discovers available Google Gemini models for your API key, recommending fast **Lite** models while keeping your API key hidden.
- **Smart Saved Values Library:** Reusable fixed values, random-pick option lists, and cryptographically strong non-repeating 10-digit random number generators (`77`/`78`).
- **Per-Page Temporary Cache:** Instantly re-fill the last AI extraction on any page or clear cache with one click; also works with auto-fill on page load.
- **Bilingual UI (EN / AR) + Quick Start Guide:** Instant language toggle and an automatic first-install Quick Start walkthrough (`welcome/welcome.html`).
- **Privacy First:** 100% local browser storage; no tracking or third-party servers. See [Privacy Policy](docs/privacy-policy.html).

---

## Installation (Developer / Unpacked)

1. Open `edge://extensions` or `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this repository folder.

## Packaging for Microsoft Edge Add-ons Store

Run the included PowerShell script to generate a clean store-ready ZIP archive:

```powershell
.\build-release.ps1
```

Output: `release/SmartFormAutofill-v1.0.0.zip` (excludes local developer tools, store graphics, and test pages).
