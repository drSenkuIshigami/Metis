# Third-party notices

Metis incorporates the Super Productivity source under MIT. See [upstream copyright and license](app/LICENSE), [Android copyright and license](app/android/LICENSE), and [upstream third-party notices](app/NOTICE). All original notices, source attribution, and independent license files remain in the repository.

## Wi-Fi sync additions

| Dependency | License | Source |
| --- | --- | --- |
| WsgiDAV | MIT | [Project](https://github.com/mar10/wsgidav) |
| Cheroot | BSD | [Project](https://github.com/cherrypy/cheroot) |
| cryptography | Apache-2.0 OR BSD-3-Clause | [Project](https://github.com/pyca/cryptography) |
| python-qrcode | BSD-3-Clause | [Project](https://github.com/lincolnloop/python-qrcode) |
| ZXing Android Embedded and ZXing Core | Apache-2.0 | [JourneyApps](https://github.com/journeyapps/zxing-android-embedded), [ZXing](https://github.com/zxing/zxing) |
| PyInstaller | GPL-2.0-or-later with distribution exception, certain files Apache-2.0 | [License and exception](https://pyinstaller.org/en/stable/license.html) |

The dependency versions are declared in [lan-sync/requirements.txt](lan-sync/requirements.txt) and [Android Gradle configuration](app/android/app/build.gradle). The PyInstaller exception permits distribution of generated executables subject to the licenses of the bundled application and dependencies.

## Inherited dependencies and assets

The npm lockfiles enumerate the dependencies of the application, sync packages and plugins. The CalDAV integration includes Nextcloud libraries with GPL-3.0-or-later and AGPL-3.0-or-later licenses. The runtime frontend can include this code even when npm labels it as a development dependency. The project also uses MPL-2.0 components such as ical.js and development tools such as Lightning CSS.

- [GNU GPL version 3](licenses/GPL-3.0.txt)
- [GNU Affero GPL version 3](licenses/AGPL-3.0.txt)
- [Mozilla Public License version 2](licenses/MPL-2.0.txt)
- [Apache License version 2](licenses/Apache-2.0.txt)

The inherited Material Symbols font is distributed under Apache-2.0. Open Sans is distributed under SIL OFL-1.1. The original project icons, illustrations, sounds, documentation assets and test fixtures originate from the cited upstream revision. The upstream notice files specifically identify additional CC BY, CC BY-SA, and Apache-licensed documentation materials. Third-party product names and marks identify their respective projects.

## Distribution

Source publication retains the original MIT terms for Metis and upstream project-authored code. Any combined application distributed with GPL/AGPL code must satisfy the relevant copyleft conditions, including conveying the corresponding source and licensing the covered combined work under applicable GPL/AGPL terms. An MIT declaration alone is insufficient for that distribution. The [GNU GPL version 3 guide](https://www.gnu.org/licenses/quick-guide-gplv3.html) explains the source distribution conditions.

When preparing a binary release, include the actual versioned dependency copyright and license notices, preserve applicable asset attribution, provide the corresponding source including the Nextcloud patch and the build scripts, and review the Google SDK terms for the Play flavor. Google Play Services and the Play Core libraries are governed by their respective SDK terms. Platform SDKs, signing keys, and generated builds are outside this source repository. [Android SDK terms](https://developer.android.com/studio/terms) · [Google Play Core](https://developer.android.com/guide/playcore).
