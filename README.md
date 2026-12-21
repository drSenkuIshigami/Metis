# Metis

Metis is an independent open-source development of [Super Productivity](https://github.com/super-productivity/super-productivity), with local Wi-Fi synchronization between Windows and Android.

The source is based on Super Productivity v20.3.2, upstream commit [6b023e1](https://github.com/super-productivity/super-productivity/commit/6b023e11b87c2e5087950ac203eea941e4d79ade). The original project's MIT license and attribution are retained. Metis is maintained independently from Super Productivity and its hosted services.

## Website and preview

[Visit the Metis website](https://drsenkuishigami.github.io/Metis/) for a feature overview and installation information.

![Metis desktop preview using sample tasks](https://drsenkuishigami.github.io/Metis/desktop.png)

Related project: [Personal Ledger](https://github.com/drSenkuIshigami/personal-ledger), an independent offline customer ledger plugin.

## Download Metis

[Download the latest release](https://github.com/drsenkuishigami/Metis/releases/latest) for Windows and Android.

Metis helps you organize tasks, projects, schedules and time tracking. Pair your Android phone with the Windows app using a QR code and synchronize over your local Wi-Fi network, without requiring a cloud account.

- **Windows:** Download and run the portable executable.
- **Android:** Download and install the APK for testing.
- **Local sync:** Connect both devices to the same Wi-Fi network and follow the in-app pairing instructions.

## Development

- Application source is in [app](app/).
- The integrated Wi-Fi host is in [lan-sync](lan-sync/).
- [Build-Metis.bat](Build-Metis.bat) builds the Windows portable executable and the Android test APK using a locally provisioned toolchain.
- [Wi-Fi pairing and testing](lan-sync/README.md) describes the current local sync workflow.

## Licensing

Project-authored source is available under the [MIT license](LICENSE). Third-party components and assets retain their respective licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [source publication audit](LICENSE-AUDIT.md) for the license obligations relevant to redistribution.

The repository includes the source, build instructions and applicable license notices. The former GPL/AGPL CalDAV dependencies have been replaced with an MIT-licensed implementation. See the [privacy policy](PRIVACY.md) and [Google Play release guide](PLAY-RELEASE.md).

---

<div align="center">

<br/>

**10,000,000,000%**

### Ten billion percent: every impossible system is just an unsolved problem.

<sub>Senku Ishigami · <a href="https://github.com/drsenkuishigami">drSenkuIshigami</a></sub>

</div>
