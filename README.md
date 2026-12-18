# Metis

Metis is an independent open-source development of [Super Productivity](https://github.com/super-productivity/super-productivity), with local Wi-Fi synchronization between Windows and Android.

The source is based on Super Productivity v20.3.2, upstream commit [6b023e1](https://github.com/super-productivity/super-productivity/commit/6b023e11b87c2e5087950ac203eea941e4d79ade). The original project's MIT license and attribution are retained. Metis is maintained independently from Super Productivity and its hosted services.

## Development

- Application source is in [app](app/).
- The integrated Wi-Fi host is in [lan-sync](lan-sync/).
- [Build-Metis.bat](Build-Metis.bat) builds the Windows portable executable and the Android test APK using a locally provisioned toolchain.
- [Wi-Fi pairing and testing](lan-sync/README.md) describes the current local sync workflow.

## Licensing

Project-authored source is available under the [MIT license](LICENSE). Third-party components and assets retain their respective licenses. See the [third-party notices](THIRD_PARTY_NOTICES.md) and [source publication audit](LICENSE-AUDIT.md) for the license obligations relevant to redistribution.

The repository includes source and build instructions. Public binary releases require the applicable notices, corresponding source for copyleft components, and the appropriate platform and signing configuration.
