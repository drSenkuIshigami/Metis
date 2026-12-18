# Source publication audit

## Provenance and license scope

The application imported in commit `6c5efae` has Git tree SHA `6d7a149e1e1a2ec0bcf13b0e2188956b1c15094b`. This matches the tree reported by GitHub for the public Super Productivity v20.3.2 source commit `6b023e11b87c2e5087950ac203eea941e4d79ade`. The original copyright, MIT license, and third-party notices remain intact. The main project license and independent-fork attribution are now explicit at the repository root.

The review covers public source publication. The repository contains build definitions and references to dependencies. Public distribution of generated installers or Android packages requires additional artifact-specific compliance described in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Dependency inventory

| Ecosystem | Reviewed evidence | Findings |
| --- | --- | --- |
| npm application | 2,025 lockfile dependency entries, including six linked workspaces | Mostly MIT, Apache-2.0, ISC and BSD. Nextcloud libraries use GPL-3.0-or-later and AGPL-3.0-or-later. Other licenses include MPL-2.0, OFL-1.1, Blue Oak, MIT-0, Apache/BSD combinations, CC BY, CC0, PSF, Unlicense, and WTFPL. |
| npm plugin development | 810 lockfile entries, including 32 linked workspaces | Permissive licenses dominate. MPL-2.0 is present in ical.js and Lightning CSS, and CC BY-4.0 in caniuse-lite. |
| npm plugin API | One locked external dependency | TypeScript 5.8.3 uses Apache-2.0. |
| Android Play debug runtime | Gradle resolved 110 distinct Maven coordinates | 100 Apache-2.0, one MIT (Ionic Android filesystem), seven under the Android SDK terms and two under Play Core SDK terms. The added JourneyApps scanner and ZXing Core are Apache-2.0. |
| Python Wi-Fi host | Pinned direct requirements and installed dependency metadata | Runtime licenses are permissive. PyInstaller is GPL with a distribution exception. Build-time tooling and the generated runtime have separate notices. |
| Rust Linux helper | 23 locked registry crates queried from crates.io | MIT and/or Apache-2.0, with LLVM-exception, Unicode-3.0 and Unlicense alternatives where declared. |
| iOS | Podfile.lock and local Capacitor npm package metadata | Capacitor and its listed plugins use MIT. IONFilesystemLib is MIT. An iOS binary build was outside the audit environment. |

The three npm dependencies without a license field in the main lockfile were checked against their installed files. map-stream and union include MIT license texts. svg-tags declares MIT using legacy package metadata. TypeScript in the plugin API lockfile is Apache-2.0. Linked project workspaces inherit the repository's MIT source license.

### Python environment

The following installed versions were reviewed. Some are used only for packaging or development and may be absent from a final frozen executable.

| Package | Version | Declared license |
| --- | --- | --- |
| altgraph | 0.17.5 | MIT |
| cffi | 2.1.1 | MIT-0 |
| cheroot | 11.1.2 | BSD |
| colorama | 0.4.6 | BSD |
| cryptography | 51.0.1 | Apache-2.0 or BSD-3-Clause |
| defusedxml | 0.7.1 | PSFL |
| jaraco.functools | 4.6.0 | MIT |
| Jinja2 | 3.1.6 | BSD |
| json5 | 0.17.3 | Apache-2.0 |
| MarkupSafe | 3.0.4 | BSD-3-Clause |
| more-itertools | 11.2.1 | MIT |
| packaging | 26.4 | Apache-2.0 or BSD-2-Clause |
| pefile | 2024.8.26 | MIT |
| pip | 26.2.1 | MIT |
| pycparser | 3.12 | BSD-3-Clause |
| PyInstaller | 6.22.3 | GPL-2.0-or-later with distribution exception |
| pyinstaller-hooks-contrib | 2026.11 | Apache-2.0 and GPL-2.0 components |
| pywin32-ctypes | 0.2.3 | BSD-3-Clause |
| PyYAML | 6.0.4 | MIT |
| qrcode | 8.3.1 | BSD-3-Clause |
| setuptools | 84.2.1 | MIT |
| WsgiDAV | 4.4.0 | MIT |

PyInstaller bundles a Python interpreter and runtime libraries that must also be considered in a binary release.

### Assets and branding

Tracked binary-format assets in the imported application consist of upstream PNG, JPG, ICO, ICNS, font and MP3 files and a test plugin ZIP containing a manifest and JavaScript. Their Git tree is identical to the public MIT-licensed upstream snapshot. The existing upstream notice files identify specific CC BY, CC BY-SA and Apache-licensed material. The Material Symbols and Open Sans font license files are included in [licenses](licenses/). Independent authorship and third-party permissions for every inherited image and sound could not be established from metadata alone. Preserve upstream attribution and use distinct Metis branding for public product distribution.

## Privacy and Git history

- The reviewed history consisted of six commits before the compact QR fix and audit were committed. All submitter email addresses use GitHub's public noreply identity. No private email address or real-name author identity was introduced in those commits.
- Gitleaks 8.30.1 scanned all reachable local refs with values fully redacted. All 36 matches originated in the exact upstream import. The matching paths were public test fixtures, example documentation, localization strings, developer test scripts and upstream installed-application OAuth identifiers. No Metis-specific history match was found.
- The added project history was separately checked for the workstation's identifying paths, observed network addresses, private-key blocks and email addresses. None was found.
- No tracked local build artifacts, signing keystores, LAN server private keys, local sync data, or private environment files were present in the history. The local `Phase-0/` directory is excluded, with additional signing and environment patterns added at the root.
- Repository visibility was private during the audit. GitHub reported no issues, pull requests, published releases, Actions runs, Actions artifacts or repository Actions secrets.

The public GitHub account handle and noreply identity are expected attribution in Git history. The upstream source contains publicly supplied contributor attribution, documentation examples, public OAuth application identifiers and sample data. The audit does not establish whether any upstream example has been reused outside its documented purpose.

## Source publication decision

No licensing impediment to publishing the audited source tree or Metis-specific personal data was identified. Publication of a generated binary, particularly to Google Play, remains a separate distribution decision because the frontend includes GPL/AGPL code and the Play flavor uses Google SDK libraries. The repository retains the source and license information necessary to prepare that review.

Primary references include the [upstream license](https://github.com/super-productivity/super-productivity/blob/master/LICENSE), the [Nextcloud CalDAV library license](https://github.com/nextcloud/cdav-library/blob/main/LICENSES/AGPL-3.0-or-later.txt), [PyInstaller distribution exception](https://pyinstaller.org/en/stable/license.html), [Material Symbols licensing](https://developers.google.com/fonts/docs/material_symbols), [Android SDK terms](https://developer.android.com/studio/terms), [Google OAuth installed-app documentation](https://developers.google.com/identity/protocols/oauth2/) and [GitHub visibility documentation](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility).

## Follow-up: CalDAV dependency replacement

The Nextcloud CalDAV library and its transitive Nextcloud dependencies have been removed from the npm dependency graph. The CalDAV integration uses an internal MIT-licensed HTTP/XML transport. MPL-2.0 notices and the PyInstaller exception remain applicable. The historical audit findings above describe the prior revision.
