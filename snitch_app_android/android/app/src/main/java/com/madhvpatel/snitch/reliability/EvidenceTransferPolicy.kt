package com.madhvpatel.snitch.reliability

/** Pure transfer classification kept testable outside Android/network code. */
internal object EvidenceTransferPolicy {
    fun isRetryableHttp(status: Int): Boolean = status == 408 || status == 429 || status >= 500

    fun upgradeFailureCode(serverCode: String): String =
        if (serverCode == "app_upgrade_required") "APP_UPGRADE_REQUIRED" else "CONTRACT_UPGRADE_RECAPTURE"

    fun terminalState(status: Int?, code: String): String = when (status) {
        410 -> "SESSION_EXPIRED_RECAPTURE"
        426 -> if (code == "APP_UPGRADE_REQUIRED") "APP_UPGRADE_REQUIRED" else "CONTRACT_UPGRADE_RECAPTURE"
        else -> if (code == "AMBIGUOUS_FINALIZATION") "AMBIGUOUS_COMPLETION" else "PERMANENT_REJECTION"
    }
}
