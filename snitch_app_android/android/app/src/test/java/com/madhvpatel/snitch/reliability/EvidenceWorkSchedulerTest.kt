package com.madhvpatel.snitch.reliability

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.work.Configuration
import androidx.work.NetworkType
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class EvidenceWorkSchedulerTest {
    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
        )
    }

    @Test
    fun repeatedSchedulingCreatesOneLogicalWorkChain() {
        val id = "capture_scheduler_fixture"
        EvidenceWorkScheduler.enqueue(context, id)
        EvidenceWorkScheduler.enqueue(context, id)
        val work = WorkManager.getInstance(context)
            .getWorkInfosByTag("snitch-evidence-upload-$id").get()
        assertEquals(1, work.size)
    }

    @Test
    fun requestRequiresNetworkAndUsesMinimumExponentialBackoff() {
        val request = EvidenceWorkScheduler.buildRequest("capture_policy_fixture")
        assertEquals(15_000L, request.workSpec.backoffDelayDuration)
        assertEquals(NetworkType.CONNECTED, request.workSpec.constraints.requiredNetworkType)
        assertTrue(request.workSpec.constraints.requiresStorageNotLow())
    }
}
