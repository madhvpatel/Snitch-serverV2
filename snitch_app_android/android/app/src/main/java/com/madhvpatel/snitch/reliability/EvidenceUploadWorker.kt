package com.madhvpatel.snitch.reliability

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.Data
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.madhvpatel.snitch.BuildConfig
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/** Native resumable transfer; no React runtime and no Base64 media copies. */
class EvidenceUploadWorker(context: Context, parameters: WorkerParameters) : Worker(context, parameters) {
    companion object {
        private const val CHUNK_SIZE = 2 * 1024 * 1024
        private const val MAX_RESPONSE_BYTES = 128 * 1024
    }

    private val store = EvidenceStore(context.applicationContext)
    private val secrets = SecureMaterialStore(context.applicationContext)

    override fun doWork(): Result {
        val id = EvidenceWorkScheduler.evidenceId(inputData) ?: return Result.failure()
        var item = store.getItem(id) ?: return Result.success()
        if (item.optString("state") in setOf("DONE", "DISCARDED_BY_USER", "CANCELLED_BEFORE_SERVER_CREATE")) {
            return Result.success()
        }
        if (store.isCancellationRequested(id)) return Result.success()
        store.markAttempt(id, item.optInt("attemptCount") > 0, networkType())

        return try {
            val queue = JSONObject(item.getString("queueJson"))
            val origin = validatedOrigin(item.getString("origin"))
            val auth = secrets.getAuthSession() ?: throw PausedFailure(
                "AUTH_REQUIRED", "Sign in as the capture owner to resume this protected upload.",
            )
            if (auth.getString("ownerUserId") != item.getString("ownerUserId")) {
                throw PausedFailure("ACCOUNT_MISMATCH", "This evidence belongs to a different signed-in account.")
            }
            if (validatedOrigin(auth.getString("origin")) != origin) {
                throw PausedFailure("ORIGIN_MISMATCH", "This evidence is pinned to a different production origin.")
            }
            val token = auth.getString("token")
            val keyId = item.getString("deviceKeyId")
            val signingKey = secrets.getSigningKey(keyId) ?: throw PausedFailure(
                "SIGNING_KEY_UNAVAILABLE", "The signing key active for this capture is unavailable; recapture may be required.",
            )
            val media = File(item.getString("mediaPath"))
            if (!media.isFile || media.length() != item.getLong("fileSize")) {
                throw TerminalFailure("MISSING_LOCAL_FILE", "Durable evidence media is missing or has changed size.")
            }

            if (item.nullableString("submissionId") == null) {
                store.updateState(id, "CREATING")
                val created = requestJson(origin, token, "POST", "/api/mobile/v2/capture/submissions", queue.getJSONObject("subData"))
                val body = created.json
                if (created.status == 200) {
                    bindCreateResponse(id, item, body)
                } else if (created.status == 409 && body.optString("code") == "session_already_used") {
                    val remoteHash = body.optString("media_sha256")
                    val remoteContract = body.optString("evidence_contract_version")
                    if (body.optString("submission_id").isBlank()
                        || remoteHash != item.getString("mediaSha256")
                        || remoteContract != item.getString("evidenceContractVersion")) {
                        throw TerminalFailure(
                            "AMBIGUOUS_CREATE",
                            "The session was used but the existing submission could not be proven to match these evidence bytes.",
                            409,
                        )
                    }
                    bindCreateResponse(id, item, body)
                } else {
                    throwForResponse(created)
                }
                item = store.getItem(id)!!
            }

            val submissionId = item.getString("submissionId")
            val photoPath = item.nullableString("venuePhotoPath")
            if (photoPath != null && item.nullableString("venuePhotoSha256") == null) {
                assertSessionStillBound(item, token, origin)
                store.updateState(id, "UPLOADING_PHOTO")
                val photoFile = File(photoPath)
                val localPhotoHash = item.nullableString("venuePhotoLocalSha256")
                if (!photoFile.isFile || localPhotoHash == null || sha256(photoFile) != localPhotoHash) {
                    throw TerminalFailure(
                        "VENUE_PHOTO_HASH_MISMATCH",
                        "The durable venue photo no longer matches its local custody commitment.",
                    )
                }
                val photo = uploadPhoto(origin, token, submissionId, photoFile)
                if (photo.status == 200) {
                    val serverHash = photo.json.optString("photo_sha256")
                    if (!serverHash.matches(Regex("^[0-9a-f]{64}$")) || serverHash != localPhotoHash) {
                        throw TerminalFailure(
                            "VENUE_PHOTO_SERVER_HASH_MISMATCH",
                            "Server-confirmed venue photo bytes do not match the local custody commitment.",
                        )
                    }
                    store.updateServerVenuePhotoHash(id, serverHash)
                } else if (photo.status == 408 || photo.status == 429 || photo.status >= 500) {
                    throwForResponse(photo)
                } else if (photo.status in setOf(401, 403, 409, 410, 426)) {
                    throwForResponse(photo)
                } else {
                    // Optional photo rejection does not relabel or block the video.
                    store.updateServerVenuePhotoHash(id, null)
                }
                item = store.getItem(id)!!
            }

            uploadMedia(id, item, media, origin, token, submissionId)
            item = store.getItem(id)!!

            assertSessionStillBound(item, token, origin)
            store.updateState(id, "FINALIZING")
            val signedPayload = EvidenceSigner.buildSignedPayload(item, queue)
            val signature = EvidenceSigner.signP1363Base64(signedPayload, signingKey)
            val gpsTrack = queue.optString("gpsTrack").takeIf { it.isNotBlank() }
                ?.let { runCatching { JSONArray(it) }.getOrNull() }
                ?.takeIf { it.length() >= 2 }
            val finalizeBody = JSONObject()
                .put("media_hash", item.getString("mediaSha256"))
                .put("signature", signature)
                .put("signed_payload", signedPayload)
                .put("gps_track", gpsTrack ?: JSONObject.NULL)
                .put("client_timings", JSONObject()
                    .put("hash_ms", queue.opt("hashMs") ?: JSONObject.NULL)
                    .put("file_size", item.getLong("fileSize"))
                    .put("capture_duration_seconds", queue.optJSONObject("subData")?.opt("duration_seconds") ?: JSONObject.NULL)
                    .put("durable_save_ms", item.optLong("durableSaveMs", 0L))
                    .put("queue_age_ms", (System.currentTimeMillis() - item.getLong("createdAtEpochMs")).coerceAtLeast(0L))
                    .put("upload_attempts", item.optInt("attemptCount", 0) + 1)
                    .put("resume_attempts", item.optInt("resumeCount", 0))
                    .put("bytes_sent", item.optLong("bytesSent", 0L))
                    .put("network_type", networkType())
                    .put("os_termination_recovered", item.optInt("recovered", 0) == 1))
            val finalizedAt = System.currentTimeMillis()
            val finalized = requestJson(
                origin, token, "POST", "/api/mobile/v2/capture/submissions/$submissionId/finalize", finalizeBody,
            )
            when {
                finalized.status == 200 && finalized.json.optBoolean("has_valid_signature") -> {
                    store.markDone(id, System.currentTimeMillis() - finalizedAt)
                    Result.success()
                }
                finalized.status == 409 && finalized.json.optString("code") in setOf("session_replay", "session_state_invalid") -> {
                    reconcileFinalization(id, origin, token, submissionId, finalizedAt)
                }
                else -> throwForResponse(finalized)
            }
        } catch (failure: PausedFailure) {
            store.updateState(id, failure.state, failure.status, failure.code, failure.message)
            Result.success()
        } catch (failure: TerminalFailure) {
            store.updateState(id, EvidenceTransferPolicy.terminalState(failure.status, failure.code), failure.status, failure.code, failure.message)
            Result.failure(Data.Builder().putString("code", failure.code).build())
        } catch (failure: Throwable) {
            val code = (failure as? TransferFailure)?.code ?: "NETWORK_OR_IO"
            val status = (failure as? TransferFailure)?.status
            store.updateState(
                id,
                "RETRY_SCHEDULED",
                status,
                code,
                failure.message ?: "Background transfer failed",
                System.currentTimeMillis() + backoffMillis(runAttemptCount),
            )
            Result.retry()
        }
    }

    private fun uploadMedia(
        id: String,
        item: JSONObject,
        media: File,
        origin: String,
        token: String,
        submissionId: String,
    ) {
        store.updateState(id, "UPLOADING")
        val status = requestJson(origin, token, "GET", "/api/mobile/v2/capture/submissions/$submissionId/upload/chunks")
        if (status.status != 200) throwForResponse(status)
        if (status.json.optBoolean("uploaded")) {
            store.updateProgress(id, item.getInt("totalChunks"), media.length(), "FINALIZING")
            return
        }
        val receivedJson = status.json.optJSONArray("received") ?: JSONArray()
        val received = (0 until receivedJson.length()).map { receivedJson.optInt(it, -1) }.filter { it >= 0 }.toSet()
        var bytesSent = received.sumOf { index ->
            minOf(CHUNK_SIZE.toLong(), (media.length() - index.toLong() * CHUNK_SIZE).coerceAtLeast(0L))
        }
        store.updateProgress(id, received.size, bytesSent)
        RandomAccessFile(media, "r").use { source ->
            for (index in 0 until item.getInt("totalChunks")) {
                if (isStopped) throw TransientFailure("WORK_STOPPED", "Android paused the background transfer.")
                if (store.isCancellationRequested(id)) throw PausedFailure("CANCELLED", "Upload was cancelled before server creation.")
                if (index in received) continue
                assertSessionStillBound(item, token, origin)
                val offset = index.toLong() * CHUNK_SIZE
                val length = minOf(CHUNK_SIZE.toLong(), media.length() - offset).toInt()
                val response = putChunk(origin, token, submissionId, index, source, offset, length)
                if (response.status == 409 && response.json.optString("error") == "already_uploaded") break
                if (response.status != 200) throwForResponse(response)
                bytesSent += length
                store.updateProgress(id, index + 1, bytesSent)
                setProgressAsync(Data.Builder()
                    .putLong("bytesSent", bytesSent)
                    .putLong("totalBytes", media.length())
                    .putInt("chunksSent", index + 1)
                    .putInt("totalChunks", item.getInt("totalChunks"))
                    .build())
            }
        }
        assertSessionStillBound(item, token, origin)
        store.updateState(id, "COMPLETING")
        val completed = requestJson(
            origin,
            token,
            "POST",
            "/api/mobile/v2/capture/submissions/$submissionId/upload/complete",
            JSONObject()
                .put("total_chunks", item.getInt("totalChunks"))
                .put("file_name", item.getString("fileName"))
                .put("mime_type", item.getString("mimeType")),
        )
        if (completed.status != 200) throwForResponse(completed)
        val serverHash = completed.json.optString("sha256")
        if (serverHash.isNotBlank() && serverHash != item.getString("mediaSha256")) {
            throw TerminalFailure("HASH_MISMATCH", "Server assembled bytes do not match the capture commitment.", 400)
        }
        store.updateProgress(id, item.getInt("totalChunks"), media.length(), "FINALIZING")
    }

    private fun reconcileFinalization(
        id: String,
        origin: String,
        token: String,
        submissionId: String,
        finalizedAt: Long,
    ): Result {
        val status = requestJson(origin, token, "GET", "/api/mobile/v2/capture/submissions/$submissionId/status")
        if (status.status == 200 && status.json.optBoolean("has_valid_signature")) {
            store.markDone(id, System.currentTimeMillis() - finalizedAt)
            return Result.success()
        }
        if (status.status != 200) throwForResponse(status)
        throw TerminalFailure(
            "AMBIGUOUS_FINALIZATION",
            "The session reports a replay but the submission is not sealed with a verified signature.",
            409,
        )
    }

    private fun bindCreateResponse(id: String, item: JSONObject, body: JSONObject) {
        val submissionId = body.optString("submission_id")
        if (submissionId.isBlank()) throw TransientFailure("CREATE_RESPONSE_AMBIGUOUS", "Create response had no submission id.")
        val responseContract = body.optString("evidence_contract_version")
        if (responseContract.isNotBlank() && responseContract != item.getString("evidenceContractVersion")) {
            throw TerminalFailure("CONTRACT_MISMATCH", "Server created a submission under a different evidence contract.")
        }
        store.bindSubmission(id, submissionId, body.nullableString("reference_id"))
    }

    private fun requestJson(
        origin: String,
        token: String,
        method: String,
        path: String,
        body: JSONObject? = null,
    ): HttpResult {
        val connection = openConnection(origin, token, method, path)
        if (body != null) {
            val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.doOutput = true
            BufferedOutputStream(connection.outputStream).use { it.write(bytes) }
        }
        return readResponse(connection)
    }

    private fun putChunk(
        origin: String,
        token: String,
        submissionId: String,
        index: Int,
        source: RandomAccessFile,
        offset: Long,
        length: Int,
    ): HttpResult {
        val connection = openConnection(
            origin, token, "PUT", "/api/mobile/v2/capture/submissions/$submissionId/upload/chunks/$index",
        )
        connection.setRequestProperty("Content-Type", "application/octet-stream")
        connection.setFixedLengthStreamingMode(length)
        connection.doOutput = true
        source.seek(offset)
        BufferedOutputStream(connection.outputStream, 128 * 1024).use { output ->
            val buffer = ByteArray(128 * 1024)
            var remaining = length
            while (remaining > 0) {
                val read = source.read(buffer, 0, minOf(buffer.size, remaining))
                if (read < 0) throw IllegalStateException("Evidence file ended before its committed size")
                output.write(buffer, 0, read)
                remaining -= read
            }
        }
        return readResponse(connection)
    }

    private fun uploadPhoto(origin: String, token: String, submissionId: String, photo: File): HttpResult {
        if (!photo.isFile) throw TerminalFailure("MISSING_VENUE_PHOTO", "Durable venue photo is missing.")
        val boundary = "snitch-${System.currentTimeMillis()}"
        val header = ("--$boundary\r\n" +
            "Content-Disposition: form-data; name=\"photo\"; filename=\"venue-photo.jpg\"\r\n" +
            "Content-Type: image/jpeg\r\n\r\n").toByteArray(StandardCharsets.UTF_8)
        val trailer = "\r\n--$boundary--\r\n".toByteArray(StandardCharsets.UTF_8)
        val connection = openConnection(
            origin, token, "POST", "/api/mobile/v2/capture/submissions/$submissionId/venue-photo",
        )
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        connection.setFixedLengthStreamingMode(header.size.toLong() + photo.length() + trailer.size)
        connection.doOutput = true
        BufferedOutputStream(connection.outputStream, 128 * 1024).use { output ->
            output.write(header)
            photo.inputStream().use { input -> input.copyTo(output, 128 * 1024) }
            output.write(trailer)
        }
        return readResponse(connection)
    }

    private fun openConnection(origin: String, token: String, method: String, path: String): HttpURLConnection =
        (URL(origin + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15_000
            readTimeout = 90_000
            instanceFollowRedirects = false
            useCaches = false
            setRequestProperty("Accept", "application/json")
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("X-Snitch-App-Release", BuildConfig.VERSION_NAME + "+" + BuildConfig.VERSION_CODE)
        }

    private fun readResponse(connection: HttpURLConnection): HttpResult {
        try {
            val status = connection.responseCode
            val input = if (status in 200..299) connection.inputStream else connection.errorStream
            val bytes = input?.let { stream ->
                BufferedInputStream(stream).use { buffered ->
                    val output = java.io.ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    while (output.size() < MAX_RESPONSE_BYTES) {
                        val read = buffered.read(buffer, 0, minOf(buffer.size, MAX_RESPONSE_BYTES - output.size()))
                        if (read < 0) break
                        output.write(buffer, 0, read)
                    }
                    output.toByteArray()
                }
            } ?: ByteArray(0)
            val text = String(bytes, StandardCharsets.UTF_8)
            val json = runCatching { if (text.isBlank()) JSONObject() else JSONObject(text) }.getOrElse {
                JSONObject().put("error", "Non-JSON server response")
            }
            return HttpResult(status, json)
        } finally {
            connection.disconnect()
        }
    }

    private fun throwForResponse(response: HttpResult): Nothing {
        val code = response.json.optString("code").ifBlank {
            response.json.optString("error").ifBlank { "http_${response.status}" }
        }
        val message = response.json.optString("error").ifBlank {
            response.json.optString("detail").ifBlank { "Server returned HTTP ${response.status}" }
        }
        when {
            response.status == 401 -> throw PausedFailure("AUTH_REQUIRED", "Your session expired. Sign in as the capture owner to resume.", 401)
            response.status == 403 -> throw PausedFailure("ACCOUNT_OR_INSTALL_REJECTED", message, 403)
            response.status == 410 -> throw TerminalFailure("SESSION_EXPIRED_RECAPTURE", message, 410)
            response.status == 426 -> throw TerminalFailure(
                EvidenceTransferPolicy.upgradeFailureCode(code),
                message,
                426,
            )
            response.status == 409 -> throw TerminalFailure(code.uppercase(), message, 409)
            EvidenceTransferPolicy.isRetryableHttp(response.status) ->
                throw TransientFailure(code.uppercase(), message, response.status)
            response.status in 400..499 -> throw TerminalFailure(code.uppercase(), message, response.status)
            else -> throw TransientFailure(code.uppercase(), message, response.status)
        }
    }

    private fun validatedOrigin(value: String): String {
        val uri = URI(value)
        require(uri.userInfo == null && uri.query == null && uri.fragment == null && uri.path.orEmpty() in setOf("", "/")) {
            "Evidence origin must not contain credentials, path, query or fragment"
        }
        require(uri.scheme == "https" || (BuildConfig.DEBUG && uri.scheme == "http")) { "Evidence origin must use HTTPS" }
        require(!uri.host.isNullOrBlank()) { "Evidence origin host is missing" }
        return URI(uri.scheme, null, uri.host.lowercase(), uri.port, null, null, null).toString().removeSuffix("/")
    }

    private fun assertSessionStillBound(item: JSONObject, token: String, origin: String) {
        val current = secrets.getAuthSession() ?: throw PausedFailure(
            "AUTH_REQUIRED", "The protected session ended while this upload was running.",
        )
        if (current.optString("token") != token
            || current.optString("ownerUserId") != item.optString("ownerUserId")) {
            throw PausedFailure("ACCOUNT_MISMATCH", "The protected account changed while this upload was running.")
        }
        if (validatedOrigin(current.optString("origin")) != origin) {
            throw PausedFailure("ORIGIN_MISMATCH", "The protected origin changed while this upload was running.")
        }
    }

    private fun backoffMillis(attempt: Int): Long = minOf(5 * 60_000L, 15_000L * (1L shl attempt.coerceIn(0, 5)))

    private fun networkType(): String {
        val manager = applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val capabilities = manager.getNetworkCapabilities(manager.activeNetwork) ?: return "none"
        return when {
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().buffered().use { input ->
            val buffer = ByteArray(128 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private data class HttpResult(val status: Int, val json: JSONObject)
    private open class TransferFailure(val code: String, message: String, val status: Int? = null) : Exception(message)
    private class TransientFailure(code: String, message: String, status: Int? = null) : TransferFailure(code, message, status)
    private class TerminalFailure(code: String, message: String, status: Int? = null) : TransferFailure(code, message, status)
    private class PausedFailure(code: String, message: String, status: Int? = null) :
        TransferFailure(code, message, status) {
        val state: String = code
    }
}
