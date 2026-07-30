package com.madhvpatel.snitch.reliability

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.net.Uri
import android.system.Os
import android.system.OsConstants
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.UUID

/**
 * Native custody store for captured evidence.
 *
 * SQLiteOpenHelper is intentional here: the pilot queue is one table and does
 * not justify Room's generated layer. The file and row are reconciled using a
 * sidecar manifest, so a process kill at any boundary is observable rather
 * than silently deleting or forgetting evidence.
 */
class EvidenceStore(private val appContext: Context) : SQLiteOpenHelper(
    appContext,
    DB_NAME,
    null,
    DB_VERSION,
) {
    companion object {
        private const val DB_NAME = "snitch_evidence_queue.db"
        private const val DB_VERSION = 3
        private const val TABLE = "evidence_items"
        private val SHA256 = Regex("^[0-9a-f]{64}$")
        private val SAFE_ID = Regex("^[A-Za-z0-9_-]{8,96}$")
    }

    private val evidenceRoot: File
        get() = File(appContext.noBackupFilesDir, "evidence").apply { mkdirs() }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE $TABLE (
              id TEXT PRIMARY KEY,
              session_id TEXT NOT NULL,
              record_type TEXT NOT NULL,
              state TEXT NOT NULL,
              owner_user_id TEXT NOT NULL,
              install_id TEXT NOT NULL,
              device_key_id TEXT NOT NULL,
              origin TEXT NOT NULL,
              evidence_contract_version TEXT NOT NULL,
              signed_payload_contract_version INTEGER NOT NULL,
              canonicalization_version TEXT NOT NULL,
              app_release TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              media_path TEXT NOT NULL,
              media_sha256 TEXT NOT NULL,
              file_size INTEGER NOT NULL,
              mime_type TEXT NOT NULL,
              file_name TEXT NOT NULL,
              manifest_json TEXT NOT NULL,
              queue_json TEXT,
              venue_photo_path TEXT,
              venue_photo_local_sha256 TEXT,
              venue_photo_sha256 TEXT,
              submission_id TEXT,
              reference_id TEXT,
              total_chunks INTEGER NOT NULL DEFAULT 0,
              uploaded_chunks INTEGER NOT NULL DEFAULT 0,
              bytes_sent INTEGER NOT NULL DEFAULT 0,
              attempt_count INTEGER NOT NULL DEFAULT 0,
              resume_count INTEGER NOT NULL DEFAULT 0,
              next_retry_at INTEGER NOT NULL DEFAULT 0,
              last_http_status INTEGER,
              last_error_code TEXT,
              last_error_message TEXT,
              recovered INTEGER NOT NULL DEFAULT 0,
              cancel_requested INTEGER NOT NULL DEFAULT 0,
              durable_save_ms INTEGER NOT NULL DEFAULT 0,
              finalization_ms INTEGER,
              completed_at INTEGER,
              network_type TEXT
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE UNIQUE INDEX evidence_items_session_unique ON $TABLE(session_id)")
        db.execSQL("CREATE INDEX evidence_items_state_retry ON $TABLE(state, next_retry_at)")
        db.execSQL("CREATE INDEX evidence_items_owner ON $TABLE(owner_user_id, created_at DESC)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2 && newVersion >= 2) db.execSQL("ALTER TABLE $TABLE ADD COLUMN network_type TEXT")
        if (oldVersion < 3 && newVersion >= 3) {
            db.execSQL("ALTER TABLE $TABLE ADD COLUMN venue_photo_local_sha256 TEXT")
            // Version 2 temporarily used venue_photo_sha256 for the local copy.
            // Preserve that custody commitment separately and require a fresh
            // server confirmation before it can enter a signed payload.
            db.execSQL(
                "UPDATE $TABLE SET venue_photo_local_sha256 = venue_photo_sha256, " +
                    "venue_photo_sha256 = NULL WHERE venue_photo_path IS NOT NULL",
            )
        }
        if (newVersion > 3) throw IllegalStateException("Unsupported evidence queue migration $oldVersion -> $newVersion")
    }

    @Synchronized
    fun commitDraft(rawManifest: JSONObject, sourceUri: String): JSONObject {
        val startedAt = System.currentTimeMillis()
        val manifest = JSONObject(rawManifest.toString())
        val declaredMediaSha256 = manifest.nullableString("mediaSha256")?.trim()?.lowercase()
        if (declaredMediaSha256 != null && !SHA256.matches(declaredMediaSha256)) {
            throw IllegalArgumentException("mediaSha256 must be lowercase SHA-256 hex")
        }
        val sessionId = requiredString(manifest, "sessionId")
        requiredString(manifest, "ownerUserId")
        requiredString(manifest, "installId")
        requiredString(manifest, "deviceKeyId")
        requiredString(manifest, "origin")
        requiredString(manifest, "evidenceContractVersion")
        requiredString(manifest, "canonicalizationVersion")
        requiredString(manifest, "appRelease")

        val requestedId = manifest.optString("captureId")
        val captureId = if (SAFE_ID.matches(requestedId)) requestedId else "capture_${UUID.randomUUID()}"
        val existing = getItem(captureId)
        if (existing != null) {
            if (declaredMediaSha256 != null && existing.getString("mediaSha256") != declaredMediaSha256) {
                throw IllegalStateException("Capture id already exists with a different media commitment")
            }
            val existingFile = File(existing.getString("mediaPath"))
            if (!existingFile.isFile) throw IllegalStateException("Existing capture record has no durable media file")
            return existing
        }
        val existingSession = findBySession(sessionId)
        if (existingSession != null) {
            if (declaredMediaSha256 != null && existingSession.getString("mediaSha256") != declaredMediaSha256) {
                throw IllegalStateException("Capture session already owns a different media commitment")
            }
            return existingSession
        }

        val source = fileFromUri(sourceUri)
        if (!source.isFile) throw IllegalArgumentException("Recorded media file is unavailable")
        val captureDir = File(evidenceRoot, captureId)
        if (!captureDir.exists() && !captureDir.mkdirs()) {
            throw IllegalStateException("Could not create the private evidence directory")
        }

        val extension = safeExtension(manifest.optString("fileName"), source.name)
        val pendingMedia = File(captureDir, "media.$extension.pending")
        val durableMedia = File(captureDir, "media.$extension")
        val pendingManifest = File(captureDir, "manifest.json.pending")
        val durableManifest = File(captureDir, "manifest.json")

        manifest.put("captureId", captureId)
        manifest.put("durableMediaName", durableMedia.name)
        manifest.put("recordType", "capture-draft")
        manifest.put("state", "DRAFT_REVIEW")
        manifest.put("fileSize", source.length())
        manifest.put("sourceUriForRecovery", sourceUri)
        manifest.optJSONObject("routeParams")?.apply {
            put("videoUri", Uri.fromFile(durableMedia).toString())
            put("captureDraftId", captureId)
            put("custodyRecovered", "0")
        }
        writeTextAndSync(pendingManifest, manifest.toString())

        // Camera cache and no-backup storage normally share the app data
        // filesystem, making this rename atomic and immediately durable. The
        // copy fallback is for unusual URI/filesystem layouts.
        val movedAtomically = source.renameTo(pendingMedia)
        val copied = if (movedAtomically) {
            CopiedFile(pendingMedia.length(), sha256(pendingMedia))
        } else {
            copyAndHash(source, pendingMedia)
        }
        if (declaredMediaSha256 != null && copied.sha256 != declaredMediaSha256) {
            if (movedAtomically) pendingMedia.renameTo(source) else pendingMedia.delete()
            throw IllegalStateException("Durable copy does not match the capture SHA-256 commitment")
        }
        val declaredSize = manifest.optLong("fileSize", 0L)
        if (declaredSize > 0 && declaredSize != copied.bytes) {
            if (movedAtomically) pendingMedia.renameTo(source) else pendingMedia.delete()
            throw IllegalStateException("Durable copy size does not match the captured file size")
        }
        manifest.put("mediaSha256", copied.sha256)
        manifest.put("fileSize", copied.bytes)
        manifest.put("durableSaveMs", System.currentTimeMillis() - startedAt)
        manifest.remove("sourceUriForRecovery")
        manifest.optJSONObject("routeParams")?.apply {
            put("mediaHash", copied.sha256)
            put("fileSize", copied.bytes.toString())
        }
        writeTextAndSync(pendingManifest, manifest.toString())
        if (!pendingMedia.renameTo(durableMedia)) {
            throw IllegalStateException("Could not promote the durable evidence file")
        }
        syncDirectoryBestEffort(captureDir)
        if (!pendingManifest.renameTo(durableManifest)) {
            throw IllegalStateException("Could not promote the evidence recovery manifest")
        }
        syncDirectoryBestEffort(captureDir)

        val now = System.currentTimeMillis()
        val values = draftValues(manifest, durableMedia, copied.bytes, now, recovered = false)
        writableDatabase.beginTransaction()
        try {
            val inserted = writableDatabase.insertOrThrow(TABLE, null, values)
            if (inserted < 0) throw IllegalStateException("Could not persist the evidence record")
            writableDatabase.setTransactionSuccessful()
        } finally {
            writableDatabase.endTransaction()
        }

        // Source cleanup occurs last. A kill before here leaves a harmless
        // duplicate cache file, never a missing durable capture.
        if (source.canonicalPath != durableMedia.canonicalPath) source.delete()
        return getItem(captureId) ?: throw IllegalStateException("Persisted evidence record cannot be read back")
    }

    @Synchronized
    fun updateDraftRouteParams(captureId: String, rawRouteParams: JSONObject): JSONObject {
        val item = getItem(captureId) ?: throw IllegalArgumentException("Capture draft was not found")
        require(item.getString("state") in setOf("DRAFT_REVIEW", "RECOVERED_REVIEW")) {
            "Only an unsubmitted capture draft can update review metadata"
        }
        val media = File(item.getString("mediaPath"))
        require(media.isFile && sha256(media) == item.getString("mediaSha256")) {
            "Durable evidence bytes do not match their commitment"
        }
        val routeParams = JSONObject(rawRouteParams.toString())
            .put("videoUri", Uri.fromFile(media).toString())
            .put("captureDraftId", captureId)
            .put("custodyRecovered", if (item.optInt("recovered", 0) == 1) "1" else "0")
            .put("mediaHash", item.getString("mediaSha256"))
            .put("fileSize", item.getLong("fileSize").toString())
        val manifest = JSONObject(item.getString("manifestJson"))
            .put("routeParams", routeParams)
        val values = ContentValues().apply {
            put("manifest_json", manifest.toString())
            put("updated_at", System.currentTimeMillis())
        }
        writableDatabase.beginTransaction()
        try {
            if (writableDatabase.update(TABLE, values, "id = ?", arrayOf(captureId)) != 1) {
                throw IllegalStateException("Capture draft metadata record was not found")
            }
            writableDatabase.setTransactionSuccessful()
        } finally {
            writableDatabase.endTransaction()
        }
        val captureDir = media.parentFile ?: throw IllegalStateException("Capture evidence directory is unavailable")
        val manifestFile = File(captureDir, "manifest.json")
        val next = File(captureDir, "manifest.json.next")
        writeTextAndSync(next, manifest.toString())
        replaceFileAtomically(next, manifestFile)
        syncDirectoryBestEffort(captureDir)
        return getItem(captureId) ?: throw IllegalStateException("Updated capture draft cannot be read back")
    }

    @Synchronized
    fun activateDraft(captureId: String, rawQueue: JSONObject, venuePhotoUri: String?): JSONObject {
        val item = getItem(captureId) ?: throw IllegalArgumentException("Capture draft was not found")
        val currentState = item.getString("state")
        if (currentState !in setOf("DRAFT_REVIEW", "RECOVERED_REVIEW", "QUEUED")) {
            throw IllegalStateException("Capture cannot be queued from state $currentState")
        }
        val media = File(item.getString("mediaPath"))
        if (!media.isFile) throw IllegalStateException("Durable capture media is missing")
        if (sha256(media) != item.getString("mediaSha256")) {
            throw IllegalStateException("Durable capture bytes no longer match their commitment")
        }
        val captureDir = media.parentFile ?: throw IllegalStateException("Capture evidence directory is unavailable")

        val queue = JSONObject(rawQueue.toString())
        require(queue.optString("ownerUserId") == item.getString("ownerUserId")) { "Queue owner does not match capture owner" }
        require(queue.optString("installId") == item.getString("installId")) { "Queue install does not match capture install" }
        require(queue.optString("deviceKeyId") == item.getString("deviceKeyId")) { "Queue signing key does not match capture signing key" }
        require(queue.optString("origin") == item.getString("origin")) { "Queue origin does not match capture origin" }
        require(queue.optString("evidenceContractVersion") == item.getString("evidenceContractVersion")) {
            "Queue evidence contract does not match capture contract"
        }
        require(queue.optString("mediaSha256") == item.getString("mediaSha256")) { "Queue media hash does not match capture commitment" }
        require(queue.optString("sessionId") == item.getString("sessionId")) { "Queue session does not match capture session" }
        if (currentState == "QUEUED") return item

        var photoPath: String? = item.nullableString("venuePhotoPath")
        var photoHash: String? = item.nullableString("venuePhotoLocalSha256")
        var photoSourceToDelete: File? = null
        // Only native custody paths and commitments may enter the durable
        // queue. Ignore any similarly named values supplied by JS.
        queue.remove("venuePhotoPath")
        queue.remove("venuePhotoLocalSha256")
        queue.remove("venuePhotoSha256")
        if (!venuePhotoUri.isNullOrBlank() && photoPath == null) {
            val source = fileFromUri(venuePhotoUri)
            val pending = File(captureDir, "venue-photo.jpg.pending")
            val durable = File(captureDir, "venue-photo.jpg")
            val copied = when {
                durable.isFile -> CopiedFile(durable.length(), sha256(durable))
                source.isFile -> {
                    val result = copyAndHash(source, pending)
                    if (!pending.renameTo(durable)) throw IllegalStateException("Could not secure the venue photo")
                    syncDirectoryBestEffort(captureDir)
                    photoSourceToDelete = source
                    result
                }
                else -> throw IllegalArgumentException("Venue photo is unavailable")
            }
            photoPath = durable.absolutePath
            photoHash = copied.sha256
        }
        if (photoPath != null && photoHash != null) {
            val protectedPhoto = File(photoPath)
            require(protectedPhoto.isFile && SHA256.matches(photoHash) && sha256(protectedPhoto) == photoHash) {
                "The protected venue photo does not match its local custody commitment"
            }
            queue.put("venuePhotoPath", photoPath)
            queue.put("venuePhotoLocalSha256", photoHash)
        }

        val totalChunks = queue.optInt("totalChunks", 0)
        require(totalChunks > 0) { "Queue chunk count is invalid" }
        val manifest = JSONObject(item.getString("manifestJson"))
            .put("recordType", "outbox")
            .put("state", "QUEUED")
            .put("queueJson", queue.toString())
            .put("venuePhotoPath", photoPath ?: JSONObject.NULL)
            .put("venuePhotoLocalSha256", photoHash ?: JSONObject.NULL)
        val manifestFile = File(captureDir, "manifest.json")
        val nextManifest = File(captureDir, "manifest.json.next")
        writeTextAndSync(nextManifest, manifest.toString())
        replaceFileAtomically(nextManifest, manifestFile)
        syncDirectoryBestEffort(captureDir)
        val values = ContentValues().apply {
            put("record_type", "outbox")
            put("state", "QUEUED")
            put("queue_json", queue.toString())
            put("manifest_json", manifest.toString())
            put("venue_photo_path", photoPath)
            put("venue_photo_local_sha256", photoHash)
            putNull("venue_photo_sha256")
            put("total_chunks", totalChunks)
            put("updated_at", System.currentTimeMillis())
            putNull("last_error_code")
            putNull("last_error_message")
        }
        writableDatabase.beginTransaction()
        try {
            val changed = writableDatabase.update(TABLE, values, "id = ?", arrayOf(captureId))
            if (changed != 1) throw IllegalStateException("Could not activate the evidence queue record")
            writableDatabase.setTransactionSuccessful()
        } finally {
            writableDatabase.endTransaction()
        }
        photoSourceToDelete?.delete()
        return getItem(captureId) ?: throw IllegalStateException("Queued evidence record cannot be read back")
    }

    @Synchronized
    fun discardDraft(captureId: String): JSONObject {
        val item = getItem(captureId) ?: throw IllegalArgumentException("Capture draft was not found")
        if (item.nullableString("submissionId") != null) {
            throw IllegalStateException("Evidence already registered with the server cannot be discarded locally")
        }
        if (item.getString("state") !in setOf("DRAFT_REVIEW", "RECOVERED_REVIEW")) {
            throw IllegalStateException("Only an unsubmitted review draft can be discarded")
        }
        File(item.getString("mediaPath")).delete()
        item.nullableString("venuePhotoPath")?.let { File(it).delete() }
        File(item.getString("mediaPath")).parentFile?.listFiles()?.forEach { it.delete() }
        File(item.getString("mediaPath")).parentFile?.delete()
        val values = ContentValues().apply {
            put("state", "DISCARDED_BY_USER")
            put("media_path", "")
            putNull("venue_photo_path")
            putNull("venue_photo_local_sha256")
            put("updated_at", System.currentTimeMillis())
            put("last_error_code", "discarded_by_user")
            put("last_error_message", "Capture was explicitly discarded before submission")
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(captureId))
        return getItem(captureId)!!
    }

    @Synchronized
    fun reconcile(): JSONObject {
        var recoveredCount = 0
        var missingCount = 0
        evidenceRoot.listFiles()?.filter { it.isDirectory }?.forEach { dir ->
            val finalManifest = File(dir, "manifest.json")
            val pendingManifest = File(dir, "manifest.json.pending")
            val nextManifest = File(dir, "manifest.json.next")
            val backupManifest = File(dir, "manifest.json.backup")
            val manifestFile = when {
                finalManifest.isFile -> finalManifest
                nextManifest.isFile -> nextManifest
                pendingManifest.isFile -> pendingManifest
                backupManifest.isFile -> backupManifest
                else -> null
            } ?: return@forEach
            val manifest = runCatching { JSONObject(manifestFile.readText()) }.getOrNull() ?: return@forEach
            val recoverySourceUri = manifest.nullableString("sourceUriForRecovery")
            val captureId = manifest.optString("captureId")
            if (!SAFE_ID.matches(captureId)) return@forEach
            val existing = getItem(captureId)
            var expectedHash = manifest.optString("mediaSha256")
            val named = File(dir, manifest.optString("durableMediaName", "media.mp4"))
            val pending = File(dir, named.name + ".pending")
            if (!SHA256.matches(expectedHash)) {
                val declaredSize = manifest.optLong("fileSize", 0L)
                val source = manifest.nullableString("sourceUriForRecovery")
                    ?.let { runCatching { fileFromUri(it) }.getOrNull() }
                val candidate = when {
                    source?.isFile == true -> {
                        pending.delete()
                        copyAndHash(source, pending)
                        pending
                    }
                    pending.isFile && declaredSize > 0L && pending.length() == declaredSize -> pending
                    named.isFile && declaredSize > 0L && named.length() == declaredSize -> named
                    else -> null
                } ?: return@forEach
                if (declaredSize <= 0L || candidate.length() != declaredSize) return@forEach
                expectedHash = sha256(candidate)
                manifest.put("mediaSha256", expectedHash)
                    .put("fileSize", candidate.length())
                    .remove("sourceUriForRecovery")
                manifest.optJSONObject("routeParams")?.apply {
                    put("mediaHash", expectedHash)
                    put("fileSize", candidate.length().toString())
                    put("videoUri", Uri.fromFile(named).toString())
                    put("captureDraftId", captureId)
                    put("custodyRecovered", "1")
                }
                writeTextAndSync(pendingManifest, manifest.toString())
                replaceFileAtomically(pendingManifest, finalManifest)
                syncDirectoryBestEffort(dir)
            }
            val media = when {
                named.isFile -> named
                pending.isFile && sha256(pending) == expectedHash && pending.renameTo(named) -> named
                else -> null
            } ?: return@forEach
            if (sha256(media) != expectedHash) return@forEach
            if (manifestFile != finalManifest) replaceFileAtomically(manifestFile, finalManifest)

            val isOutboxSidecar = manifest.optString("recordType") == "outbox"
            val draftPhotoRecovery = if (isOutboxSidecar) null else recoverDraftOrphanPhoto(dir, manifest)
            if (existing != null && !isOutboxSidecar && draftPhotoRecovery == null) return@forEach
            if (existing != null && existing.getString("state") !in setOf("DRAFT_REVIEW", "RECOVERED_REVIEW")) {
                return@forEach
            }

            val now = System.currentTimeMillis()
            val recovery = if (isOutboxSidecar) validateOutboxRecovery(manifest, expectedHash) else null
            var recoveryState = recovery?.state ?: draftPhotoRecovery?.state ?: "RECOVERED_REVIEW"
            var recoveryErrorCode = recovery?.errorCode ?: draftPhotoRecovery?.errorCode
            var recoveryErrorMessage = recovery?.errorMessage ?: draftPhotoRecovery?.errorMessage
            if (existing != null && !existingMatchesSidecar(existing, manifest, expectedHash)) {
                recoveryState = "IMMUTABLE_RECOVERY_MISMATCH"
                recoveryErrorCode = "immutable_recovery_mismatch"
                recoveryErrorMessage = "The durable sidecar does not match the existing capture identity or commitment"
            }
            manifest.put("state", recoveryState)
            writeTextAndSync(nextManifest, manifest.toString())
            replaceFileAtomically(nextManifest, finalManifest)
            syncDirectoryBestEffort(dir)

            val values = draftValues(manifest, media, media.length(), now, recovered = true).apply {
                put("state", recoveryState)
                put("manifest_json", manifest.toString())
                if (isOutboxSidecar) {
                    put("record_type", "outbox")
                    if (recovery?.queueJson == null) putNull("queue_json") else put("queue_json", recovery.queueJson)
                    put("total_chunks", recovery?.totalChunks ?: 0)
                    if (recovery?.venuePhotoPath == null) putNull("venue_photo_path") else {
                        put("venue_photo_path", recovery.venuePhotoPath)
                    }
                    if (recovery?.venuePhotoLocalSha256 == null) putNull("venue_photo_local_sha256") else {
                        put("venue_photo_local_sha256", recovery.venuePhotoLocalSha256)
                    }
                    putNull("venue_photo_sha256")
                } else if (draftPhotoRecovery != null) {
                    put("venue_photo_path", draftPhotoRecovery.path)
                    if (draftPhotoRecovery.localSha256 == null) putNull("venue_photo_local_sha256") else {
                        put("venue_photo_local_sha256", draftPhotoRecovery.localSha256)
                    }
                    putNull("venue_photo_sha256")
                }
                if (recoveryErrorCode == null) putNull("last_error_code") else put("last_error_code", recoveryErrorCode)
                if (recoveryErrorMessage == null) putNull("last_error_message") else {
                    put("last_error_message", recoveryErrorMessage)
                }
            }
            val recovered = runCatching {
                writableDatabase.beginTransaction()
                try {
                    if (existing == null) {
                        writableDatabase.insertOrThrow(TABLE, null, values)
                    } else {
                        if (writableDatabase.update(TABLE, values, "id = ?", arrayOf(captureId)) != 1) {
                            throw IllegalStateException("Could not recover the durable outbox record")
                        }
                    }
                    writableDatabase.setTransactionSuccessful()
                } finally {
                    writableDatabase.endTransaction()
                }
            }.isSuccess
            if (recovered) {
                recoverySourceUri?.let { uri ->
                    runCatching { fileFromUri(uri) }.getOrNull()
                        ?.takeIf { it.canonicalPath != media.canonicalPath }
                        ?.delete()
                }
                recoveredCount += 1
            }
        }

        val cursor = readableDatabase.query(TABLE, arrayOf("id", "state", "media_path"), null, null, null, null, null)
        cursor.use {
            while (it.moveToNext()) {
                val id = it.getString(0)
                val state = it.getString(1)
                val path = it.getString(2)
                if (state == "DONE" && path.isNotBlank()) {
                    getItem(id)?.let(::cleanupSealedLocalEvidence)
                    continue
                }
                if (state !in setOf("DONE", "DISCARDED_BY_USER", "MISSING_LOCAL_FILE") && (path.isBlank() || !File(path).isFile)) {
                    val values = ContentValues().apply {
                        put("state", "MISSING_LOCAL_FILE")
                        put("last_error_code", "missing_local_file")
                        put("last_error_message", "The evidence record exists but its local media file is missing")
                        put("updated_at", System.currentTimeMillis())
                    }
                    writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))
                    missingCount += 1
                }
            }
        }
        return JSONObject().put("recovered", recoveredCount).put("missing", missingCount).put("items", listItems())
    }

    @Synchronized
    fun getItem(id: String): JSONObject? {
        val cursor = readableDatabase.query(TABLE, null, "id = ?", arrayOf(id), null, null, null, "1")
        cursor.use { return if (it.moveToFirst()) cursorToJson(it) else null }
    }

    @Synchronized
    fun listItems(ownerUserId: String? = null): JSONArray {
        val selection = if (ownerUserId.isNullOrBlank()) null else "owner_user_id = ?"
        val args = if (ownerUserId.isNullOrBlank()) null else arrayOf(ownerUserId)
        val array = JSONArray()
        val cursor = readableDatabase.query(TABLE, null, selection, args, null, null, "created_at DESC")
        cursor.use { while (it.moveToNext()) array.put(cursorToJson(it)) }
        return array
    }

    @Synchronized
    fun listRunnableIds(ownerUserId: String? = null): List<String> {
        val runnableStates = listOf(
            "QUEUED", "CREATING", "UPLOADING_PHOTO", "UPLOADING",
            "COMPLETING", "FINALIZING", "WAITING_NETWORK", "RETRY_SCHEDULED",
            "APP_UPGRADE_REQUIRED", "AUTH_REQUIRED", "ACCOUNT_MISMATCH",
            "ORIGIN_MISMATCH", "SIGNING_KEY_UNAVAILABLE", "ACCOUNT_OR_INSTALL_REJECTED",
        )
        val placeholders = runnableStates.joinToString(",") { "?" }
        val selection = buildString {
            append("state IN ($placeholders) AND cancel_requested = 0")
            if (!ownerUserId.isNullOrBlank()) append(" AND owner_user_id = ?")
        }
        val args = runnableStates.toMutableList().apply {
            if (!ownerUserId.isNullOrBlank()) add(ownerUserId)
        }.toTypedArray()
        val ids = mutableListOf<String>()
        readableDatabase.query(TABLE, arrayOf("id"), selection, args, null, null, "created_at ASC").use {
            while (it.moveToNext()) ids.add(it.getString(0))
        }
        return ids
    }

    @Synchronized
    fun markAttempt(id: String, resumed: Boolean, networkType: String) {
        writableDatabase.execSQL(
            "UPDATE $TABLE SET attempt_count = attempt_count + 1, resume_count = resume_count + ?, network_type = ?, updated_at = ? WHERE id = ?",
            arrayOf<Any>(if (resumed) 1 else 0, networkType, System.currentTimeMillis(), id),
        )
    }

    @Synchronized
    fun updateState(
        id: String,
        state: String,
        httpStatus: Int? = null,
        errorCode: String? = null,
        errorMessage: String? = null,
        nextRetryAt: Long = 0L,
    ) {
        val values = ContentValues().apply {
            put("state", state)
            put("updated_at", System.currentTimeMillis())
            put("next_retry_at", nextRetryAt)
            if (httpStatus == null) putNull("last_http_status") else put("last_http_status", httpStatus)
            if (errorCode == null) putNull("last_error_code") else put("last_error_code", errorCode)
            if (errorMessage == null) putNull("last_error_message") else put("last_error_message", errorMessage.take(500))
        }
        if (writableDatabase.update(TABLE, values, "id = ?", arrayOf(id)) != 1) {
            throw IllegalStateException("Evidence queue item was not found")
        }
    }

    @Synchronized
    fun bindSubmission(id: String, submissionId: String, referenceId: String?) {
        require(SAFE_ID.matches(submissionId)) { "Invalid submission id" }
        val current = getItem(id) ?: throw IllegalArgumentException("Evidence queue item was not found")
        val existing = current.nullableString("submissionId")
        require(existing == null || existing == submissionId) {
            "Evidence queue item is already bound to another submission"
        }
        val values = ContentValues().apply {
            put("submission_id", submissionId)
            if (referenceId.isNullOrBlank()) putNull("reference_id") else put("reference_id", referenceId)
            put("state", "UPLOADING_PHOTO")
            put("updated_at", System.currentTimeMillis())
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))
    }

    @Synchronized
    fun updateServerVenuePhotoHash(id: String, sha256: String?) {
        val values = ContentValues().apply {
            if (sha256.isNullOrBlank()) putNull("venue_photo_sha256") else put("venue_photo_sha256", normalizeSha256(sha256))
            put("updated_at", System.currentTimeMillis())
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))
    }

    @Synchronized
    fun updateProgress(id: String, uploadedChunks: Int, bytesSent: Long, state: String = "UPLOADING") {
        val values = ContentValues().apply {
            put("uploaded_chunks", uploadedChunks.coerceAtLeast(0))
            put("bytes_sent", bytesSent.coerceAtLeast(0L))
            put("state", state)
            put("updated_at", System.currentTimeMillis())
            putNull("last_error_code")
            putNull("last_error_message")
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))
    }

    @Synchronized
    fun isCancellationRequested(id: String): Boolean = getItem(id)?.optInt("cancelRequested", 0) == 1

    @Synchronized
    fun requestCancellation(id: String): JSONObject {
        val item = getItem(id) ?: throw IllegalArgumentException("Evidence queue item was not found")
        require(item.nullableString("submissionId") == null) {
            "A server-bound submission cannot be cancelled; it may only be paused and reconciled"
        }
        val values = ContentValues().apply {
            put("cancel_requested", 1)
            put("state", "CANCELLED_BEFORE_SERVER_CREATE")
            put("updated_at", System.currentTimeMillis())
            put("last_error_code", "cancelled_by_user")
            put("last_error_message", "Upload was cancelled before server submission creation")
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))
        return getItem(id)!!
    }

    @Synchronized
    fun markDone(id: String, finalizationMs: Long) {
        val item = getItem(id) ?: throw IllegalArgumentException("Evidence queue item was not found")
        val now = System.currentTimeMillis()
        val values = ContentValues().apply {
            put("state", "DONE")
            put("finalization_ms", finalizationMs.coerceAtLeast(0L))
            put("completed_at", now)
            put("updated_at", now)
            put("last_http_status", 200)
            putNull("last_error_code")
            putNull("last_error_message")
        }
        writableDatabase.update(TABLE, values, "id = ?", arrayOf(id))

        // The sealed server status is durable before local cleanup begins.
        cleanupSealedLocalEvidence(item)
    }

    private fun cleanupSealedLocalEvidence(item: JSONObject) {
        val media = item.optString("mediaPath").takeIf { it.isNotBlank() }?.let(::File)
        val captureDir = media?.parentFile
        var cleanupComplete = true
        captureDir?.listFiles()?.forEach { file ->
            if (file.exists() && !file.delete()) cleanupComplete = false
        }
        if (captureDir?.exists() == true && !captureDir.delete()) cleanupComplete = false
        // Keep the paths and manifests if cleanup was incomplete so startup
        // reconciliation can retry and evidence is never orphaned silently.
        if (!cleanupComplete) return
        val cleanup = ContentValues().apply {
            put("media_path", "")
            putNull("venue_photo_path")
            putNull("venue_photo_local_sha256")
            put("manifest_json", "{}")
            putNull("queue_json")
            put("updated_at", System.currentTimeMillis())
        }
        writableDatabase.update(TABLE, cleanup, "id = ?", arrayOf(item.getString("id")))
    }

    private fun findBySession(sessionId: String): JSONObject? {
        val cursor = readableDatabase.query(TABLE, null, "session_id = ?", arrayOf(sessionId), null, null, null, "1")
        cursor.use { return if (it.moveToFirst()) cursorToJson(it) else null }
    }

    private fun draftValues(manifest: JSONObject, media: File, size: Long, now: Long, recovered: Boolean): ContentValues =
        ContentValues().apply {
            put("id", manifest.getString("captureId"))
            put("session_id", requiredString(manifest, "sessionId"))
            put("record_type", "capture-draft")
            put("state", if (recovered) "RECOVERED_REVIEW" else "DRAFT_REVIEW")
            put("owner_user_id", requiredString(manifest, "ownerUserId"))
            put("install_id", requiredString(manifest, "installId"))
            put("device_key_id", requiredString(manifest, "deviceKeyId"))
            put("origin", requiredString(manifest, "origin"))
            put("evidence_contract_version", requiredString(manifest, "evidenceContractVersion"))
            put("signed_payload_contract_version", manifest.getInt("signedPayloadContractVersion"))
            put("canonicalization_version", requiredString(manifest, "canonicalizationVersion"))
            put("app_release", requiredString(manifest, "appRelease"))
            put("created_at", manifest.optLong("createdAtEpochMs", now))
            put("updated_at", now)
            put("media_path", media.absolutePath)
            put("media_sha256", requiredSha256(manifest, "mediaSha256"))
            put("file_size", size)
            put("mime_type", manifest.optString("mimeType", "video/mp4"))
            put("file_name", manifest.optString("fileName", media.name))
            put("manifest_json", manifest.toString())
            put("recovered", if (recovered) 1 else 0)
            put("durable_save_ms", manifest.optLong("durableSaveMs", 0L))
        }

    private data class OutboxRecovery(
        val state: String,
        val errorCode: String?,
        val errorMessage: String?,
        val queueJson: String?,
        val totalChunks: Int,
        val venuePhotoPath: String?,
        val venuePhotoLocalSha256: String?,
    )

    private data class DraftPhotoRecovery(
        val state: String,
        val path: String,
        val localSha256: String?,
        val errorCode: String?,
        val errorMessage: String?,
    )

    private fun recoverDraftOrphanPhoto(directory: File, manifest: JSONObject): DraftPhotoRecovery? {
        if (manifest.nullableString("venuePhotoPath") != null) return null
        val durable = File(directory, "venue-photo.jpg")
        if (durable.isFile) {
            val hash = sha256(durable)
            manifest.put("venuePhotoPath", durable.absolutePath)
                .put("venuePhotoLocalSha256", hash)
            return DraftPhotoRecovery("RECOVERED_REVIEW", durable.absolutePath, hash, null, null)
        }
        val pending = File(directory, "venue-photo.jpg.pending")
        if (pending.exists()) {
            manifest.put("venuePhotoPath", pending.absolutePath)
                .put("venuePhotoLocalSha256", JSONObject.NULL)
            return DraftPhotoRecovery(
                "VENUE_PHOTO_RECOVERY_MISMATCH",
                pending.absolutePath,
                null,
                "venue_photo_recovery_mismatch",
                "An interrupted optional venue-photo copy was retained but cannot be trusted automatically",
            )
        }
        return null
    }

    private fun validateOutboxRecovery(manifest: JSONObject, expectedHash: String): OutboxRecovery {
        val rawQueue = manifest.nullableString("queueJson")
        val queue = rawQueue?.let { runCatching { JSONObject(it) }.getOrNull() }
        val photoPath = manifest.nullableString("venuePhotoPath")
        val photoHash = manifest.nullableString("venuePhotoLocalSha256")
        fun mismatch(message: String) = OutboxRecovery(
            state = "IMMUTABLE_RECOVERY_MISMATCH",
            errorCode = "immutable_recovery_mismatch",
            errorMessage = message,
            queueJson = rawQueue,
            totalChunks = queue?.optInt("totalChunks", 0) ?: 0,
            venuePhotoPath = photoPath,
            venuePhotoLocalSha256 = photoHash,
        )

        if (queue == null) return mismatch("The durable outbox sidecar has no readable queue record")
        val immutableFields = listOf(
            "ownerUserId",
            "installId",
            "deviceKeyId",
            "origin",
            "evidenceContractVersion",
            "sessionId",
        )
        for (field in immutableFields) {
            if (queue.nullableString(field) != manifest.nullableString(field)) {
                return mismatch("The durable outbox $field does not match the capture commitment")
            }
        }
        if (queue.nullableString("mediaSha256") != expectedHash) {
            return mismatch("The durable outbox media hash does not match the captured bytes")
        }
        val totalChunks = queue.optInt("totalChunks", 0)
        if (totalChunks <= 0) return mismatch("The durable outbox chunk count is invalid")

        if ((photoPath == null) != (photoHash == null)) {
            return OutboxRecovery(
                "VENUE_PHOTO_RECOVERY_MISMATCH",
                "venue_photo_recovery_mismatch",
                "The optional venue photo path and local hash are incomplete",
                rawQueue,
                totalChunks,
                photoPath,
                photoHash,
            )
        }
        if (photoPath != null && photoHash != null) {
            val photo = File(photoPath)
            if (!SHA256.matches(photoHash) || !photo.isFile || sha256(photo) != photoHash) {
                return OutboxRecovery(
                    "VENUE_PHOTO_RECOVERY_MISMATCH",
                    "venue_photo_recovery_mismatch",
                    "The optional venue photo does not match its local custody commitment",
                    rawQueue,
                    totalChunks,
                    photoPath,
                    photoHash,
                )
            }
            if (
                queue.nullableString("venuePhotoPath") != photoPath ||
                queue.nullableString("venuePhotoLocalSha256") != photoHash
            ) {
                return OutboxRecovery(
                    "VENUE_PHOTO_RECOVERY_MISMATCH",
                    "venue_photo_recovery_mismatch",
                    "The optional venue photo queue metadata does not match native custody",
                    rawQueue,
                    totalChunks,
                    photoPath,
                    photoHash,
                )
            }
        } else if (
            queue.nullableString("venuePhotoPath") != null ||
            queue.nullableString("venuePhotoLocalSha256") != null ||
            queue.nullableString("venuePhotoSha256") != null
        ) {
            return OutboxRecovery(
                "VENUE_PHOTO_RECOVERY_MISMATCH",
                "venue_photo_recovery_mismatch",
                "The optional venue photo queue metadata has no native custody record",
                rawQueue,
                totalChunks,
                photoPath,
                photoHash,
            )
        }
        return OutboxRecovery("QUEUED", null, null, rawQueue, totalChunks, photoPath, photoHash)
    }

    private fun existingMatchesSidecar(existing: JSONObject, manifest: JSONObject, expectedHash: String): Boolean {
        val immutableFields = listOf(
            "ownerUserId",
            "installId",
            "deviceKeyId",
            "origin",
            "evidenceContractVersion",
            "sessionId",
            "canonicalizationVersion",
            "appRelease",
        )
        return immutableFields.all { field ->
            existing.nullableScalarString(field) == manifest.nullableScalarString(field)
        } &&
            existing.optInt("signedPayloadContractVersion", -1) ==
            manifest.optInt("signedPayloadContractVersion", -2) &&
            existing.nullableString("mediaSha256") == expectedHash
    }

    private fun cursorToJson(cursor: Cursor): JSONObject {
        val result = JSONObject()
        for (index in 0 until cursor.columnCount) {
            val column = cursor.getColumnName(index)
            val key = when (column) {
                "session_id" -> "sessionId"
                "record_type" -> "recordType"
                "owner_user_id" -> "ownerUserId"
                "install_id" -> "installId"
                "device_key_id" -> "deviceKeyId"
                "evidence_contract_version" -> "evidenceContractVersion"
                "signed_payload_contract_version" -> "signedPayloadContractVersion"
                "canonicalization_version" -> "canonicalizationVersion"
                "app_release" -> "appRelease"
                "created_at" -> "createdAtEpochMs"
                "updated_at" -> "updatedAtEpochMs"
                "media_path" -> "mediaPath"
                "media_sha256" -> "mediaSha256"
                "file_size" -> "fileSize"
                "mime_type" -> "mimeType"
                "file_name" -> "fileName"
                "manifest_json" -> "manifestJson"
                "queue_json" -> "queueJson"
                "venue_photo_path" -> "venuePhotoPath"
                "venue_photo_local_sha256" -> "venuePhotoLocalSha256"
                "venue_photo_sha256" -> "venuePhotoSha256"
                "submission_id" -> "submissionId"
                "reference_id" -> "referenceId"
                "total_chunks" -> "totalChunks"
                "uploaded_chunks" -> "uploadedChunks"
                "bytes_sent" -> "bytesSent"
                "attempt_count" -> "attemptCount"
                "resume_count" -> "resumeCount"
                "next_retry_at" -> "nextRetryAt"
                "last_http_status" -> "lastHttpStatus"
                "last_error_code" -> "lastErrorCode"
                "last_error_message" -> "lastErrorMessage"
                "cancel_requested" -> "cancelRequested"
                "durable_save_ms" -> "durableSaveMs"
                "finalization_ms" -> "finalizationMs"
                "completed_at" -> "completedAtEpochMs"
                "network_type" -> "networkType"
                else -> column
            }
            when (cursor.getType(index)) {
                Cursor.FIELD_TYPE_NULL -> result.put(key, JSONObject.NULL)
                Cursor.FIELD_TYPE_INTEGER -> result.put(key, cursor.getLong(index))
                Cursor.FIELD_TYPE_FLOAT -> result.put(key, cursor.getDouble(index))
                Cursor.FIELD_TYPE_BLOB -> result.put(key, JSONObject.NULL)
                else -> result.put(key, cursor.getString(index))
            }
        }
        result.put("mediaUri", result.optString("mediaPath").takeIf { it.isNotBlank() }?.let { Uri.fromFile(File(it)).toString() })
        return result
    }

    private data class CopiedFile(val bytes: Long, val sha256: String)

    private fun copyAndHash(source: File, destination: File): CopiedFile {
        destination.parentFile?.mkdirs()
        val digest = MessageDigest.getInstance("SHA-256")
        var total = 0L
        FileInputStream(source).use { input ->
            FileOutputStream(destination, false).use { output ->
                val buffer = ByteArray(128 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (read == 0) continue
                    output.write(buffer, 0, read)
                    digest.update(buffer, 0, read)
                    total += read
                }
                output.fd.sync()
            }
        }
        return CopiedFile(total, digest.digest().joinToString("") { "%02x".format(it) })
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buffer = ByteArray(128 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (read > 0) digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun writeTextAndSync(file: File, value: String) {
        file.parentFile?.mkdirs()
        FileOutputStream(file, false).use { output ->
            output.write(value.toByteArray(Charsets.UTF_8))
            output.fd.sync()
        }
    }

    private fun replaceFileAtomically(source: File, target: File) {
        runCatching { Os.rename(source.absolutePath, target.absolutePath) }
        if (!source.exists() && target.isFile) return

        // Android's rename is atomic on the app-data filesystem. This
        // recoverable fallback also supports test/runtime implementations
        // that do not replace an existing target despite reporting success.
        val backup = File(target.parentFile, "${target.name}.backup")
        if (backup.exists() && !backup.delete()) {
            throw IllegalStateException("Could not clear the stale evidence manifest backup")
        }
        if (target.exists() && !target.renameTo(backup)) {
            throw IllegalStateException("Could not preserve the previous evidence manifest")
        }
        if (!source.renameTo(target)) {
            if (backup.exists()) backup.renameTo(target)
            throw IllegalStateException("Could not promote the durable evidence manifest")
        }
        backup.delete()
    }

    private fun syncDirectoryBestEffort(directory: File) {
        runCatching {
            val descriptor = Os.open(directory.absolutePath, OsConstants.O_RDONLY, 0)
            try {
                Os.fsync(descriptor)
            } finally {
                Os.close(descriptor)
            }
        }
    }

    private fun fileFromUri(value: String): File {
        val uri = Uri.parse(value)
        if (uri.scheme != null && uri.scheme != "file") throw IllegalArgumentException("Only app-private file URIs are accepted")
        return File(uri.path ?: value)
    }

    private fun safeExtension(vararg names: String): String {
        for (name in names) {
            val candidate = name.substringAfterLast('.', "").lowercase()
            if (candidate.matches(Regex("^[a-z0-9]{1,8}$"))) return candidate
        }
        return "mp4"
    }

    private fun requiredString(json: JSONObject, key: String): String {
        val value = json.optString(key).trim()
        if (value.isBlank()) throw IllegalArgumentException("$key is required")
        return value
    }

    private fun requiredSha256(json: JSONObject, key: String): String {
        val value = requiredString(json, key).lowercase()
        if (!SHA256.matches(value)) throw IllegalArgumentException("$key must be lowercase SHA-256 hex")
        return value
    }

    private fun normalizeSha256(value: String): String {
        val normalized = value.lowercase()
        if (!SHA256.matches(normalized)) throw IllegalArgumentException("Invalid SHA-256 value")
        return normalized
    }
}
