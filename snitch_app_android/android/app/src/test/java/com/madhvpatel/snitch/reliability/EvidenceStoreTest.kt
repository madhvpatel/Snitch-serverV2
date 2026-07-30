package com.madhvpatel.snitch.reliability

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.security.MessageDigest
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class EvidenceStoreTest {
    private lateinit var context: Context
    private lateinit var store: EvidenceStore

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.deleteDatabase("snitch_evidence_queue.db")
        File(context.noBackupFilesDir, "evidence").deleteRecursively()
        store = EvidenceStore(context)
    }

    @After
    fun tearDown() {
        store.close()
        context.deleteDatabase("snitch_evidence_queue.db")
        File(context.noBackupFilesDir, "evidence").deleteRecursively()
    }

    @Test
    fun committedBytesAndRecordSurviveSourceLoss() {
        val source = sourceFile("durable-capture-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        assertTrue(!source.exists())
        assertTrue(File(item.getString("mediaPath")).isFile)
        assertEquals(expected, item.getString("mediaSha256"))
        assertEquals("DRAFT_REVIEW", item.getString("state"))
    }

    @Test
    fun nativeCustodyCanCreateTheInitialHashCommitment() {
        val source = sourceFile("native-hash-commitment-fixture")
        val expected = sha256(source)
        val rawManifest = manifest(expected, source.length()).apply { remove("mediaSha256") }

        val item = store.commitDraft(rawManifest, source.toURI().toString())

        assertEquals(expected, item.getString("mediaSha256"))
        val route = JSONObject(item.getString("manifestJson")).getJSONObject("routeParams")
        assertEquals(expected, route.getString("mediaHash"))
        assertEquals(item.getLong("fileSize").toString(), route.getString("fileSize"))
    }

    @Test
    fun interruptedNativeHashBoundaryRecoversSizeBoundPendingMedia() {
        val source = sourceFile("native-pending-recovery-fixture")
        val expected = sha256(source)
        val committed = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val media = File(committed.getString("mediaPath"))
        val pendingMedia = File(media.parentFile, media.name + ".pending")
        assertTrue(media.renameTo(pendingMedia))
        val manifestFile = File(media.parentFile, "manifest.json")
        val interrupted = JSONObject(manifestFile.readText())
        interrupted.remove("mediaSha256")
        interrupted.getJSONObject("routeParams").put("mediaHash", "")
        manifestFile.delete()
        File(media.parentFile, "manifest.json.pending").writeText(interrupted.toString())
        store.close()
        context.deleteDatabase("snitch_evidence_queue.db")
        store = EvidenceStore(context)

        val result = store.reconcile()

        assertEquals(1, result.getInt("recovered"))
        val recovered = store.getItem(committed.getString("id"))!!
        assertEquals(expected, recovered.getString("mediaSha256"))
        assertEquals("RECOVERED_REVIEW", recovered.getString("state"))
        val recoveredRoute = JSONObject(recovered.getString("manifestJson")).getJSONObject("routeParams")
        assertEquals(expected, recoveredRoute.getString("mediaHash"))
    }

    @Test
    fun fileSidecarRecoversWhenProcessDiesBeforeDatabaseRecord() {
        val source = sourceFile("orphan-recovery-fixture")
        val expected = sha256(source)
        val committed = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val id = committed.getString("id")
        store.close()
        context.deleteDatabase("snitch_evidence_queue.db")
        store = EvidenceStore(context)

        val result = store.reconcile()
        assertEquals(1, result.getInt("recovered"))
        assertEquals("RECOVERED_REVIEW", store.getItem(id)?.getString("state"))
        assertEquals(expected, store.getItem(id)?.getString("mediaSha256"))
    }

    @Test(expected = IllegalArgumentException::class)
    fun accountMismatchCannotActivateAnotherUsersCapture() {
        val source = sourceFile("identity-binding-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val queue = JSONObject()
            .put("ownerUserId", "user_other")
            .put("installId", "install_123")
            .put("deviceKeyId", "device_key_123")
            .put("origin", "https://pilot.example.test")
            .put("evidenceContractVersion", "evidence-contract-v2")
            .put("mediaSha256", expected)
            .put("sessionId", item.getString("sessionId"))
            .put("totalChunks", 1)
        store.activateDraft(item.getString("id"), queue, null)
    }

    @Test
    fun nullSubmissionIdDoesNotPreventExplicitDraftDiscard() {
        val source = sourceFile("draft-discard-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val durablePath = item.getString("mediaPath")

        val discarded = store.discardDraft(item.getString("id"))

        assertEquals("DISCARDED_BY_USER", discarded.getString("state"))
        assertEquals("", discarded.getString("mediaPath"))
        assertTrue(!File(durablePath).exists())
    }

    @Test
    fun venuePhotoLocalHashCannotMasqueradeAsServerConfirmedHash() {
        val source = sourceFile("video-with-photo-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val photo = File(context.cacheDir, "${UUID.randomUUID()}.jpg").apply {
            writeBytes("venue-photo-fixture".toByteArray())
        }
        val photoHash = sha256(photo)

        val activated = store.activateDraft(item.getString("id"), queue(item, expected), photo.toURI().toString())

        assertEquals(photoHash, activated.getString("venuePhotoLocalSha256"))
        assertTrue(activated.isNull("venuePhotoSha256"))
        assertTrue(File(activated.getString("venuePhotoPath")).isFile)
        assertTrue(!photo.exists())
    }

    @Test
    fun queuedSidecarRecoversOutboxAndOptionalPhotoAfterDatabaseLoss() {
        val source = sourceFile("queued-sidecar-video-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val photo = File(context.cacheDir, "${UUID.randomUUID()}.jpg").apply {
            writeBytes("queued-sidecar-photo-fixture".toByteArray())
        }
        val photoHash = sha256(photo)
        store.activateDraft(item.getString("id"), queue(item, expected), photo.toURI().toString())
        store.close()
        context.deleteDatabase("snitch_evidence_queue.db")
        store = EvidenceStore(context)

        val result = store.reconcile()

        assertEquals(1, result.getInt("recovered"))
        val recovered = store.getItem(item.getString("id"))!!
        assertEquals("outbox", recovered.getString("recordType"))
        assertEquals("QUEUED", recovered.getString("state"))
        assertEquals(expected, recovered.getString("mediaSha256"))
        assertEquals(photoHash, recovered.getString("venuePhotoLocalSha256"))
        assertTrue(recovered.isNull("venuePhotoSha256"))
        assertTrue(File(recovered.getString("venuePhotoPath")).isFile)
        assertTrue(recovered.getString("queueJson").isNotBlank())
    }

    @Test
    fun queuedSidecarCompletesInterruptedDatabaseActivation() {
        val source = sourceFile("interrupted-activation-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        store.activateDraft(item.getString("id"), queue(item, expected), null)
        store.writableDatabase.execSQL(
            """
            UPDATE evidence_items
            SET record_type = 'capture-draft',
                state = 'DRAFT_REVIEW',
                queue_json = NULL,
                total_chunks = 0
            WHERE id = ?
            """.trimIndent(),
            arrayOf(item.getString("id")),
        )

        val result = store.reconcile()

        assertEquals(1, result.getInt("recovered"))
        val recovered = store.getItem(item.getString("id"))!!
        assertEquals("outbox", recovered.getString("recordType"))
        assertEquals("QUEUED", recovered.getString("state"))
        assertEquals(1, recovered.getInt("totalChunks"))
    }

    @Test
    fun durableOrphanVenuePhotoIsRecoveredAndCanBeQueued() {
        val source = sourceFile("orphan-photo-video-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val orphanPhoto = File(File(item.getString("mediaPath")).parentFile, "venue-photo.jpg").apply {
            writeBytes("durable-orphan-photo-fixture".toByteArray())
        }
        val photoHash = sha256(orphanPhoto)

        val result = store.reconcile()

        assertEquals(1, result.getInt("recovered"))
        val recovered = store.getItem(item.getString("id"))!!
        assertEquals("RECOVERED_REVIEW", recovered.getString("state"))
        assertEquals(photoHash, recovered.getString("venuePhotoLocalSha256"))
        val activated = store.activateDraft(item.getString("id"), queue(item, expected), null)
        assertEquals("QUEUED", activated.getString("state"))
        val queued = JSONObject(activated.getString("queueJson"))
        assertEquals(photoHash, queued.getString("venuePhotoLocalSha256"))
        assertEquals(orphanPhoto.absolutePath, queued.getString("venuePhotoPath"))
    }

    @Test
    fun incompleteOrphanVenuePhotoIsRetainedForInvestigation() {
        val source = sourceFile("pending-orphan-photo-video-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val pendingPhoto = File(File(item.getString("mediaPath")).parentFile, "venue-photo.jpg.pending").apply {
            writeBytes("partial-photo-fixture".toByteArray())
        }

        val result = store.reconcile()

        assertEquals(1, result.getInt("recovered"))
        val recovered = store.getItem(item.getString("id"))!!
        assertEquals("VENUE_PHOTO_RECOVERY_MISMATCH", recovered.getString("state"))
        assertEquals(pendingPhoto.absolutePath, recovered.getString("venuePhotoPath"))
        assertTrue(recovered.isNull("venuePhotoLocalSha256"))
        assertTrue(pendingPhoto.isFile)
    }

    @Test
    fun enrichedReviewMetadataUpdatesWithoutChangingCustodyFields() {
        val source = sourceFile("metadata-enrichment-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())

        val updated = store.updateDraftRouteParams(
            item.getString("id"),
            JSONObject().put("endLat", "19.0761").put("mediaHash", "tampered"),
        )

        assertEquals(expected, updated.getString("mediaSha256"))
        val route = JSONObject(updated.getString("manifestJson")).getJSONObject("routeParams")
        assertEquals(expected, route.getString("mediaHash"))
        assertEquals("19.0761", route.getString("endLat"))
        assertEquals(item.getString("id"), route.getString("captureDraftId"))
    }

    @Test
    fun sealedEvidenceCleanupRemovesContentButRetainsHashAuditRecord() {
        val source = sourceFile("sealed-cleanup-fixture")
        val expected = sha256(source)
        val item = store.commitDraft(manifest(expected, source.length()), source.toURI().toString())
        val activated = store.activateDraft(item.getString("id"), queue(item, expected), null)
        val mediaPath = activated.getString("mediaPath")

        store.markDone(item.getString("id"), 250)

        val sealed = store.getItem(item.getString("id"))!!
        assertEquals("DONE", sealed.getString("state"))
        assertEquals(expected, sealed.getString("mediaSha256"))
        assertEquals("", sealed.getString("mediaPath"))
        assertEquals("{}", sealed.getString("manifestJson"))
        assertTrue(sealed.isNull("queueJson"))
        assertTrue(!File(mediaPath).exists())
    }

    private fun queue(item: JSONObject, mediaHash: String) = JSONObject()
        .put("ownerUserId", "user_123")
        .put("installId", "install_123")
        .put("deviceKeyId", "device_key_123")
        .put("origin", "https://pilot.example.test")
        .put("evidenceContractVersion", "evidence-contract-v2")
        .put("mediaSha256", mediaHash)
        .put("sessionId", item.getString("sessionId"))
        .put("totalChunks", 1)

    private fun sourceFile(contents: String): File = File(context.cacheDir, "${UUID.randomUUID()}.mp4").apply {
        writeBytes(contents.toByteArray())
    }

    private fun manifest(hash: String, size: Long) = JSONObject()
        .put("ownerUserId", "user_123")
        .put("installId", "install_123")
        .put("deviceKeyId", "device_key_123")
        .put("origin", "https://pilot.example.test")
        .put("evidenceContractVersion", "evidence-contract-v2")
        .put("signedPayloadContractVersion", 2)
        .put("canonicalizationVersion", "sorted-json-v1")
        .put("appRelease", "1.0.0+1")
        .put("createdAtEpochMs", 1_700_000_000_000)
        .put("sessionId", "session_${UUID.randomUUID()}")
        .put("mediaSha256", hash)
        .put("fileSize", size)
        .put("mimeType", "video/mp4")
        .put("fileName", "fixture.mp4")
        .put("routeParams", JSONObject())

    private fun sha256(file: File): String = MessageDigest.getInstance("SHA-256")
        .digest(file.readBytes()).joinToString("") { "%02x".format(it) }
}
