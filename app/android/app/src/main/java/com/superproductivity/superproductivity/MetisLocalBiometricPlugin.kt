package com.superproductivity.superproductivity

import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@CapacitorPlugin(name = "MetisLocalBiometric")
class MetisLocalBiometricPlugin : Plugin() {
    private val alias = MetisProfileStorage.name("metis.local.security.biometric.v1")
    private val preferencesName = MetisProfileStorage.name("metis_local_biometric")
    private val keyStore: KeyStore
        get() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun isAvailable(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
        context.getSystemService(BiometricManager::class.java)
            ?.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS

    @PluginMethod
    fun available(call: PluginCall) {
        call.resolve(JSObject().put("available", isAvailable()))
    }

    @PluginMethod
    fun enroll(call: PluginCall) {
        val encoded = call.getString("key")
        if (!isAvailable() || encoded == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            call.reject("Strong biometric authentication is unavailable.")
            return
        }
        val material = try { Base64.decode(encoded, Base64.NO_WRAP) } catch (_: IllegalArgumentException) {
            call.reject("Invalid local security key.")
            return
        }
        if (material.size != 32) {
            material.fill(0)
            call.reject("Invalid local security key.")
            return
        }
        activity.runOnUiThread {
            try {
                val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
                generator.init(KeyGenParameterSpec.Builder(alias,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setKeySize(256)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setUserAuthenticationRequired(true)
                    .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                    .setInvalidatedByBiometricEnrollment(true)
                    .build())
                val key = generator.generateKey()
                val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key) }
                authenticate(call, cipher, {
                    material.fill(0)
                }) { authenticated ->
                    try {
                        val encrypted = authenticated.doFinal(material)
                        val stored = context.getSharedPreferences(preferencesName, 0).edit()
                            .putString("iv", Base64.encodeToString(authenticated.iv, Base64.NO_WRAP))
                            .putString("data", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                            .commit()
                        if (!stored) throw IllegalStateException("Could not save biometric key")
                        call.resolve()
                    } finally { material.fill(0) }
                }
            } catch (_: Exception) {
                material.fill(0)
                call.reject("Could not enable biometric unlock. Use your Metis password.")
            }
        }
    }

    @PluginMethod
    fun unlock(call: PluginCall) {
        if (!isAvailable()) {
            call.reject("Biometrics are unavailable. Use your Metis password.")
            return
        }
        activity.runOnUiThread {
            try {
                val prefs = context.getSharedPreferences(preferencesName, 0)
                val iv = Base64.decode(prefs.getString("iv", null) ?: throw IllegalStateException(), Base64.NO_WRAP)
                val encrypted = Base64.decode(prefs.getString("data", null) ?: throw IllegalStateException(), Base64.NO_WRAP)
                val key = keyStore.getKey(alias, null) as SecretKey
                val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                    init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
                }
                authenticate(call, cipher, {}) { authenticated ->
                    val material = authenticated.doFinal(encrypted)
                    try { call.resolve(JSObject().put("key", Base64.encodeToString(material, Base64.NO_WRAP))) }
                    finally { material.fill(0) }
                }
            } catch (_: Exception) {
                call.reject("Biometric key is unavailable. Use your Metis password and re-enable biometrics.")
            }
        }
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        try {
            keyStore.deleteEntry(alias)
            if (!context.getSharedPreferences(preferencesName, 0).edit().clear().commit()) {
                call.reject("Could not remove biometric unlock.")
                return
            }
            call.resolve()
        } catch (_: Exception) { call.reject("Could not remove biometric unlock.") }
    }

    private fun authenticate(call: PluginCall, cipher: Cipher, onFailure: () -> Unit,
                             onSuccess: (Cipher) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            onFailure()
            call.reject("Biometrics require Android 11 or later.")
            return
        }
        val prompt = BiometricPrompt.Builder(activity)
            .setTitle("Unlock Metis")
            .setSubtitle("Authenticate to access your local tasks and notes")
            .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
            .setNegativeButton("Use password", activity.mainExecutor) { _, _ ->
                onFailure()
                call.reject("Biometric unlock cancelled. Use your Metis password.")
            }.build()
        prompt.authenticate(BiometricPrompt.CryptoObject(cipher), CancellationSignal(), activity.mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    try { onSuccess(result.cryptoObject?.cipher ?: throw IllegalStateException()) }
                    catch (_: Exception) {
                        onFailure()
                        call.reject("Biometric unlock failed. Use your Metis password.")
                    }
                }
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    onFailure()
                    call.reject("Biometric unlock cancelled or unavailable. Use your Metis password.")
                }
            })
    }
}
