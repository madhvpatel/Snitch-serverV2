package com.madhvpatel.snitch.reliability

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.madhvpatel.snitch.BuildConfig
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Small Android-Keystore envelope store for background-worker credentials.
 * Values live in a no-backup SharedPreferences file and are AES-GCM bound to
 * this application install. Signing keys are retained by device-key id so an
 * already-issued capture can still be finalized after a later key rotation.
 */
class SecureMaterialStore(context: Context) {
    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "snitch_evidence_material_v1"
        private const val PREFS = "snitch_evidence_secure_material_v1"
        private const val AUTH = "auth_session"
        private const val KEY_PREFIX = "signing_key_"
        private val PRIVATE_SCALAR = Regex("^[0-9a-f]{64}$")
    }

    private val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun putAuthSession(token: String, ownerUserId: String, origin: String) {
        require(token.isNotBlank()) { "Access token is required" }
        require(ownerUserId.isNotBlank()) { "Token owner is required" }
        val pinnedOrigin = normalizeOrigin(origin)
        putEncrypted(AUTH, JSONObject()
            .put("token", token)
            .put("ownerUserId", ownerUserId)
            .put("origin", pinnedOrigin)
            .toString())
    }

    @Synchronized
    fun getAuthSession(): JSONObject? = getEncrypted(AUTH)?.let { JSONObject(it) }

    @Synchronized
    fun clearAuthSession() {
        prefs.edit().remove(AUTH).commit()
    }

    @Synchronized
    fun putSigningKey(deviceKeyId: String, privateScalarHex: String) {
        require(deviceKeyId.matches(Regex("^[A-Za-z0-9_-]{8,160}$"))) { "Invalid device key id" }
        val normalized = privateScalarHex.lowercase()
        require(PRIVATE_SCALAR.matches(normalized)) { "P-256 private scalar must be 32-byte hex" }
        putEncrypted(KEY_PREFIX + deviceKeyId, normalized)
    }

    @Synchronized
    fun getSigningKey(deviceKeyId: String): String? = getEncrypted(KEY_PREFIX + deviceKeyId)

    private fun putEncrypted(name: String, plaintext: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encoded = JSONObject()
            .put("v", 1)
            .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .put("ciphertext", Base64.encodeToString(
                cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8)),
                Base64.NO_WRAP,
            ))
            .toString()
        if (!prefs.edit().putString(name, encoded).commit()) {
            throw IllegalStateException("Could not persist protected material")
        }
    }

    private fun getEncrypted(name: String): String? {
        val encoded = prefs.getString(name, null) ?: return null
        return try {
            val envelope = JSONObject(encoded)
            require(envelope.optInt("v") == 1)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(
                Cipher.DECRYPT_MODE,
                getOrCreateKey(),
                GCMParameterSpec(128, Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)),
            )
            String(
                cipher.doFinal(Base64.decode(envelope.getString("ciphertext"), Base64.NO_WRAP)),
                StandardCharsets.UTF_8,
            )
        } catch (error: Exception) {
            throw IllegalStateException("Protected material is unavailable for this app install", error)
        }
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    private fun normalizeOrigin(value: String): String {
        val uri = URI(value)
        require(uri.userInfo == null && uri.query == null && uri.fragment == null && uri.path.orEmpty() in setOf("", "/")) {
            "Token origin must not contain credentials, path, query or fragment"
        }
        require(uri.scheme == "https" || (BuildConfig.DEBUG && uri.scheme == "http")) { "Token origin must use HTTPS" }
        require(!uri.host.isNullOrBlank()) { "Token origin host is missing" }
        return URI(uri.scheme, null, uri.host.lowercase(), uri.port, null, null, null).toString().removeSuffix("/")
    }
}
