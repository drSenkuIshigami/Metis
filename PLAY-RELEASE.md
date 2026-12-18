# Google Play release

Run Build-Metis-Play.bat to create the production App Bundle. Without signing variables this produces Phase-0/Metis-unsigned.aab for local verification. For upload, create and securely store a dedicated upload keystore outside the repo, enable Play App Signing and supply METIS_UPLOAD_KEYSTORE, RELEASE_KEYSTORE_ALIAS, RELEASE_KEYSTORE_PASSWORD and RELEASE_KEY_PASSWORD locally. The signed output is Phase-0/Metis-play.aab. Never commit keys or passwords.

The application ID is com.metis.productivity and target SDK is 36. Set METIS_VERSION_CODE to an integer greater than your previous Play release and no more than 2100000000.

Before submission, verify the published privacy policy URL and Play Data safety disclosures including optional integrations. Verify developer identity, listing and branding, content rating, permissions declarations and app access. Register independent credentials for optional OAuth integrations if enabled. Test the signed release on Android, including first launch, offline tasks, Wi-Fi pairing and sync, notifications and backups. Complete the applicable Play testing track requirements.

References: https://support.google.com/googleplay/android-developer/answer/9842756 and https://support.google.com/googleplay/android-developer/answer/11926878.

## Sign an existing unsigned bundle

Run the following from the repository folder in PowerShell. Both tools prompt for the keystore password. Choose a strong, unique password and retain a secure backup of the upload key outside the repository. Create the key once and reuse it for future releases.

```powershell
$java = ".\Phase-0\toolchain\java\jdk-21.0.13.1+2\bin"
& "$java\keytool.exe" -genkeypair -keystore "D:\Private\metis-upload.p12" -storetype PKCS12 -alias metis-upload -keyalg RSA -keysize 2048 -validity 10000
& "$java\jarsigner.exe" -keystore "D:\Private\metis-upload.p12" -signedjar ".\Phase-0\Metis-play.aab" ".\Phase-0\Metis-unsigned.aab" metis-upload
& "$java\jarsigner.exe" -verify ".\Phase-0\Metis-play.aab"
```

Replace the example keystore location with a secure existing directory on your computer. Upload Metis-play.aab in the appropriate Play Console testing or release track.
