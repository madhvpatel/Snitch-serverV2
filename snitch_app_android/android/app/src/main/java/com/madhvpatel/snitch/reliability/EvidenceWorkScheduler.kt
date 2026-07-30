package com.madhvpatel.snitch.reliability

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

object EvidenceWorkScheduler {
    private const val INPUT_ID = "evidence_id"
    private const val UNIQUE_PREFIX = "snitch-evidence-upload-"

    fun enqueue(context: Context, evidenceId: String) {
        val request = buildRequest(evidenceId)
        WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
            UNIQUE_PREFIX + evidenceId,
            ExistingWorkPolicy.KEEP,
            request,
        )
    }

    internal fun buildRequest(evidenceId: String): OneTimeWorkRequest =
        OneTimeWorkRequestBuilder<EvidenceUploadWorker>()
            .setInputData(Data.Builder().putString(INPUT_ID, evidenceId).build())
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .setRequiresStorageNotLow(true)
                    .build(),
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .addTag(UNIQUE_PREFIX + evidenceId)
            .build()

    fun cancel(context: Context, evidenceId: String) {
        WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_PREFIX + evidenceId)
    }

    fun enqueueRunnable(context: Context, ownerUserId: String? = null) {
        EvidenceStore(context.applicationContext).use { store ->
            store.listRunnableIds(ownerUserId).forEach { enqueue(context, it) }
        }
    }

    fun evidenceId(input: Data): String? = input.getString(INPUT_ID)
}
