package com.madhvpatel.snitch.reliability

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class EvidenceTransferPolicyTest {
    @Test
    fun retryableHttpStatusesExcludePermanentClientFailures() {
        assertTrue(EvidenceTransferPolicy.isRetryableHttp(408))
        assertTrue(EvidenceTransferPolicy.isRetryableHttp(429))
        assertTrue(EvidenceTransferPolicy.isRetryableHttp(503))
        assertFalse(EvidenceTransferPolicy.isRetryableHttp(409))
        assertFalse(EvidenceTransferPolicy.isRetryableHttp(410))
        assertFalse(EvidenceTransferPolicy.isRetryableHttp(426))
    }

    @Test
    fun appUpgradeAndContractRecaptureRemainDistinct() {
        assertEquals("APP_UPGRADE_REQUIRED", EvidenceTransferPolicy.upgradeFailureCode("app_upgrade_required"))
        assertEquals("CONTRACT_UPGRADE_RECAPTURE", EvidenceTransferPolicy.upgradeFailureCode("evidence_contract_upgrade_required"))
        assertEquals("APP_UPGRADE_REQUIRED", EvidenceTransferPolicy.terminalState(426, "APP_UPGRADE_REQUIRED"))
        assertEquals("CONTRACT_UPGRADE_RECAPTURE", EvidenceTransferPolicy.terminalState(426, "CONTRACT_UPGRADE_RECAPTURE"))
        assertEquals("SESSION_EXPIRED_RECAPTURE", EvidenceTransferPolicy.terminalState(410, "SESSION_EXPIRED"))
        assertEquals("AMBIGUOUS_COMPLETION", EvidenceTransferPolicy.terminalState(409, "AMBIGUOUS_FINALIZATION"))
    }
}
