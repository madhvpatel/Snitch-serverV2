package com.madhvpatel.snitch.reliability

import org.json.JSONObject

internal fun JSONObject.nullableString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    return optString(key).takeIf { it.isNotBlank() }
}

internal fun JSONObject.nullableScalarString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    return opt(key)?.toString()?.takeIf { it.isNotBlank() }
}
