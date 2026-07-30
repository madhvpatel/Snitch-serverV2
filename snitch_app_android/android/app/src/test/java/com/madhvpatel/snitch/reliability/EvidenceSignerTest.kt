package com.madhvpatel.snitch.reliability

import android.app.Application
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPublicKeySpec
import java.util.Base64

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class EvidenceSignerTest {
    @Test
    fun canonicalizationMatchesSortedJsonV1() {
        val payload = JSONObject()
            .put("z", "last")
            .put("a", JSONObject().put("b", true).put("a", JSONObject.NULL))
            .put("n", 2)
        assertEquals("{\"a\":{\"a\":null,\"b\":true},\"n\":2,\"z\":\"last\"}", EvidenceSigner.canonicalize(payload))
    }

    @Test
    fun v2FieldsAreBoundAndLegacyRowsRemainLegacy() {
        val queue = queueFixture()
        val v2 = EvidenceSigner.buildSignedPayload(itemFixture("evidence-contract-v2"), queue)
        assertEquals("submission_123", v2.getString("submissionId"))
        assertEquals(2, v2.getInt("signedPayloadContractVersion"))
        assertEquals("sorted-json-v1", v2.getString("canonicalizationVersion"))
        assertTrue(v2.isNull("venuePhotoSha256"))

        val legacy = EvidenceSigner.buildSignedPayload(itemFixture("legacy-v1"), queue)
        assertFalse(legacy.has("submissionId"))
        assertFalse(legacy.has("evidenceContractVersion"))
        assertTrue(legacy.has("venuePhotoSha256"))
        assertTrue(legacy.isNull("venuePhotoSha256"))
    }

    @Test
    fun databaseJsonNullNeverBecomesTheStringNull() {
        val fixture = JSONObject().put("nullable", JSONObject.NULL).put("present", "value")
        assertNull(fixture.nullableString("nullable"))
        assertNull(fixture.nullableString("missing"))
        assertEquals("value", fixture.nullableString("present"))
    }

    @Test
    fun nativeP256SignatureIsRawP1363AndVerifies() {
        val scalarOne = "0".repeat(63) + "1"
        val payload = JSONObject().put("a", "fixture").put("b", JSONObject.NULL)
        val signature = Base64.getDecoder().decode(EvidenceSigner.signP1363Base64(payload, scalarOne))
        assertEquals(64, signature.size)

        val params = AlgorithmParameters.getInstance("EC").apply { init(ECGenParameterSpec("secp256r1")) }
            .getParameterSpec(ECParameterSpec::class.java)
        val publicKey = KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(params.generator, params))
        val verifier = Signature.getInstance("SHA256withECDSAinP1363Format")
        verifier.initVerify(publicKey)
        verifier.update(EvidenceSigner.canonicalize(payload).toByteArray(Charsets.UTF_8))
        assertTrue(verifier.verify(signature))
    }

    private fun itemFixture(contract: String) = JSONObject()
        .put("mediaSha256", "a".repeat(64))
        .put("venuePhotoSha256", JSONObject.NULL)
        .put("evidenceContractVersion", contract)
        .put("signedPayloadContractVersion", if (contract == "evidence-contract-v2") 2 else 1)
        .put("canonicalizationVersion", "sorted-json-v1")
        .put("submissionId", "submission_123")

    private fun queueFixture() = JSONObject()
        .put("gpsTrack", "")
        .put("signingInputs", JSONObject()
            .put("installId", "install_123")
            .put("deviceKeyId", "device_key_123")
            .put("sessionId", "session_123")
            .put("sessionNonce", "nonce_123")
            .put("startTime", "2026-07-30T10:00:00.000Z")
            .put("endTime", "2026-07-30T10:00:18.000Z")
            .put("duration", "18")
            .put("startLat", "19.076")
            .put("startLng", "72.8777")
            .put("endLat", "19.0761")
            .put("endLng", "72.8778")
            .put("preVenuePlaceProviderId", "")
            .put("captureMode", "standard"))
}
