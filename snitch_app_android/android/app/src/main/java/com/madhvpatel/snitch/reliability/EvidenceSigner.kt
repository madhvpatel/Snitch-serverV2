package com.madhvpatel.snitch.reliability

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.math.BigInteger
import java.nio.charset.StandardCharsets
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec
import java.util.Locale

object EvidenceSigner {
    private const val V2 = "evidence-contract-v2"

    fun buildSignedPayload(item: JSONObject, queue: JSONObject): JSONObject {
        val inputs = queue.getJSONObject("signingInputs")
        val gpsHash = gpsTrackSha256(queue.optString("gpsTrack"))
        val payload = JSONObject()
            .putNullable("installId", inputs.nullableString("installId"))
            .putNullable("deviceKeyId", inputs.nullableString("deviceKeyId"))
            .putNullable("sessionId", inputs.nullableString("sessionId"))
            .putNullable("sessionNonce", inputs.nullableString("sessionNonce"))
            .putNullable("mediaSha256", item.nullableString("mediaSha256"))
            .putNullable("localStartTime", inputs.nullableString("startTime"))
            .putNullable("localEndTime", inputs.nullableString("endTime"))
            .putNullable("durationSeconds", inputs.nullableScalarString("duration"))
            .putNullable("startLat", inputs.nullableString("startLat"))
            .putNullable("startLng", inputs.nullableString("startLng"))
            .putNullable("endLat", inputs.nullableString("endLat"))
            .putNullable("endLng", inputs.nullableString("endLng"))
            .putNullable("gpsTrackSha256", gpsHash)
            .putNullable("selectedVenuePlaceProviderId", inputs.nullableString("preVenuePlaceProviderId"))
            .putNullable("captureMode", inputs.nullableString("captureMode"))
            // This column is overwritten only by a successful server photo response.
            .putNullable("venuePhotoSha256", item.nullableString("venuePhotoSha256"))

        if (item.optString("evidenceContractVersion") == V2) {
            payload
                .put("evidenceContractVersion", V2)
                .put("signedPayloadContractVersion", item.getInt("signedPayloadContractVersion"))
                .put("canonicalizationVersion", item.getString("canonicalizationVersion"))
                .put("submissionId", item.getString("submissionId"))
        }
        return payload
    }

    fun canonicalize(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is JSONObject -> value.keys().asSequence().toList().sorted()
            .joinToString(prefix = "{", postfix = "}", separator = ",") { key ->
                "${JSONObject.quote(key)}:${canonicalize(value.opt(key))}"
            }
        is JSONArray -> (0 until value.length()).joinToString(prefix = "[", postfix = "]", separator = ",") {
            canonicalize(value.opt(it))
        }
        is String -> JSONObject.quote(value)
        is Boolean -> value.toString()
        is Number -> JSONObject.numberToString(value)
        else -> JSONObject.quote(value.toString())
    }

    fun signP1363Base64(payload: JSONObject, privateScalarHex: String): String {
        val parameters = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
            .getParameterSpec(ECParameterSpec::class.java)
        val privateKey = KeyFactory.getInstance("EC").generatePrivate(
            ECPrivateKeySpec(BigInteger(1, hexToBytes(privateScalarHex)), parameters),
        )
        val der = Signature.getInstance("SHA256withECDSA").apply {
            initSign(privateKey)
            update(canonicalize(payload).toByteArray(StandardCharsets.UTF_8))
        }.sign()
        return Base64.encodeToString(derToP1363(der), Base64.NO_WRAP)
    }

    fun gpsTrackSha256(raw: String): String? {
        if (raw.isBlank()) return null
        val track = runCatching { JSONArray(raw) }.getOrNull() ?: return null
        if (track.length() < 2) return null
        val canonical = (0 until track.length()).joinToString("\n") { index ->
            val point = track.getJSONObject(index)
            val capturedAt = point.optString("capturedAt")
            "$capturedAt|${String.format(Locale.US, "%.8f", point.getDouble("lat"))}|${String.format(Locale.US, "%.8f", point.getDouble("lng"))}"
        }
        return MessageDigest.getInstance("SHA-256")
            .digest(canonical.toByteArray(StandardCharsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
    }

    private fun JSONObject.putNullable(key: String, value: Any?): JSONObject = put(key, value ?: JSONObject.NULL)

    private fun hexToBytes(value: String): ByteArray {
        require(value.length == 64 && value.matches(Regex("^[0-9a-fA-F]+$"))) { "Invalid P-256 private scalar" }
        return ByteArray(value.length / 2) { index -> value.substring(index * 2, index * 2 + 2).toInt(16).toByte() }
    }

    private fun derToP1363(der: ByteArray): ByteArray {
        var offset = 0
        require(der[offset++].toInt() and 0xff == 0x30) { "Invalid ECDSA DER sequence" }
        offset = skipLength(der, offset).second
        require(der[offset++].toInt() and 0xff == 0x02) { "Invalid ECDSA DER r" }
        val rLength = readLength(der, offset).also { offset = it.second }.first
        val r = der.copyOfRange(offset, offset + rLength)
        offset += rLength
        require(der[offset++].toInt() and 0xff == 0x02) { "Invalid ECDSA DER s" }
        val sLength = readLength(der, offset).also { offset = it.second }.first
        val s = der.copyOfRange(offset, offset + sLength)
        return toFixedUnsigned(r) + toFixedUnsigned(s)
    }

    private fun skipLength(bytes: ByteArray, offset: Int): Pair<Int, Int> = readLength(bytes, offset)

    private fun readLength(bytes: ByteArray, start: Int): Pair<Int, Int> {
        var offset = start
        val first = bytes[offset++].toInt() and 0xff
        if (first and 0x80 == 0) return first to offset
        val count = first and 0x7f
        require(count in 1..2) { "Unsupported DER length" }
        var length = 0
        repeat(count) { length = (length shl 8) or (bytes[offset++].toInt() and 0xff) }
        return length to offset
    }

    private fun toFixedUnsigned(value: ByteArray): ByteArray {
        val unsigned = value.dropWhile { it == 0.toByte() }.toByteArray()
        require(unsigned.size <= 32) { "ECDSA component is too large" }
        return ByteArray(32).also { unsigned.copyInto(it, 32 - unsigned.size) }
    }
}
