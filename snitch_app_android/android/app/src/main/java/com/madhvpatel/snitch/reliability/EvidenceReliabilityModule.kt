package com.madhvpatel.snitch.reliability

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.madhvpatel.snitch.BuildConfig
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

@ReactModule(name = EvidenceReliabilityModule.NAME)
class EvidenceReliabilityModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    companion object { const val NAME = "EvidenceReliability" }

    private val store = EvidenceStore(context.applicationContext)
    private val secrets = SecureMaterialStore(context.applicationContext)
    private val executor = Executors.newSingleThreadExecutor()

    override fun getName(): String = NAME

    @ReactMethod
    fun getRuntimeInfo(promise: Promise) = onWorker(promise) {
        JSONObject()
            .put("packageName", reactApplicationContext.packageName)
            .put("versionName", BuildConfig.VERSION_NAME)
            .put("versionCode", BuildConfig.VERSION_CODE)
            .put("release", "${BuildConfig.VERSION_NAME}+${BuildConfig.VERSION_CODE}")
            .put("debug", BuildConfig.DEBUG)
            .put("hardwareAttestationState", "not_collected_or_verified")
    }

    @ReactMethod
    fun commitCaptureDraft(manifestJson: String, sourceUri: String, promise: Promise) = onWorker(promise) {
        store.commitDraft(JSONObject(manifestJson), sourceUri)
    }

    @ReactMethod
    fun updateCaptureDraftRouteParams(captureId: String, routeParamsJson: String, promise: Promise) = onWorker(promise) {
        store.updateDraftRouteParams(captureId, JSONObject(routeParamsJson))
    }

    @ReactMethod
    fun activateCaptureDraft(captureId: String, queueJson: String, venuePhotoUri: String?, promise: Promise) = onWorker(promise) {
        store.activateDraft(captureId, JSONObject(queueJson), venuePhotoUri).also {
            EvidenceWorkScheduler.enqueue(reactApplicationContext, captureId)
        }
    }

    @ReactMethod
    fun discardCaptureDraft(captureId: String, promise: Promise) = onWorker(promise) {
        store.discardDraft(captureId)
    }

    @ReactMethod
    fun reconcileEvidenceStore(promise: Promise) = onWorker(promise) { store.reconcile() }

    @ReactMethod
    fun getEvidenceItem(captureId: String, promise: Promise) = onWorker(promise) {
        store.getItem(captureId) ?: JSONObject.NULL
    }

    @ReactMethod
    fun listEvidenceItems(ownerUserId: String?, promise: Promise) = onWorker(promise) {
        store.listItems(ownerUserId)
    }

    @ReactMethod
    fun setProtectedAuthSession(token: String, ownerUserId: String, origin: String, promise: Promise) = onWorker(promise) {
        secrets.putAuthSession(token, ownerUserId, origin)
        EvidenceWorkScheduler.enqueueRunnable(reactApplicationContext, ownerUserId)
        true
    }

    @ReactMethod
    fun getProtectedAuthSession(promise: Promise) = onWorker(promise) {
        // This bridge is consumed only by ApiClient to restore the in-memory
        // Authorization header. Persistent storage remains Keystore-encrypted.
        secrets.getAuthSession() ?: JSONObject.NULL
    }

    @ReactMethod
    fun clearProtectedAuthSession(promise: Promise) = onWorker(promise) {
        secrets.clearAuthSession()
        true
    }

    @ReactMethod
    fun storeProtectedSigningKey(deviceKeyId: String, privateScalarHex: String, promise: Promise) = onWorker(promise) {
        secrets.putSigningKey(deviceKeyId, privateScalarHex)
        EvidenceWorkScheduler.enqueueRunnable(
            reactApplicationContext,
            secrets.getAuthSession()?.optString("ownerUserId")?.ifBlank { null },
        )
        true
    }

    @ReactMethod
    fun scheduleEvidenceUploads(ownerUserId: String?, promise: Promise) = onWorker(promise) {
        EvidenceWorkScheduler.enqueueRunnable(reactApplicationContext, ownerUserId)
        true
    }

    @ReactMethod
    fun cancelEvidenceUpload(captureId: String, promise: Promise) = onWorker(promise) {
        store.requestCancellation(captureId).also { EvidenceWorkScheduler.cancel(reactApplicationContext, captureId) }
    }

    // Required by NativeEventEmitter; state-change events are added with the
    // WorkManager slice, but keeping these methods now avoids a bridge warning.
    @ReactMethod fun addListener(eventName: String) = Unit
    @ReactMethod fun removeListeners(count: Int) = Unit

    private fun onWorker(promise: Promise, block: () -> Any?) {
        executor.execute {
            try {
                promise.resolve(toReactValue(block()))
            } catch (error: Throwable) {
                promise.reject("EVIDENCE_STORE_ERROR", error.message ?: "Evidence store operation failed", error)
            }
        }
    }

    private fun toReactValue(value: Any?): Any? = when (value) {
        null, JSONObject.NULL -> null
        is JSONObject -> jsonObjectToMap(value)
        is JSONArray -> Arguments.createArray().also { array ->
            for (index in 0 until value.length()) {
                when (val item = value.opt(index)) {
                    null, JSONObject.NULL -> array.pushNull()
                    is JSONObject -> array.pushMap(jsonObjectToMap(item))
                    is JSONArray -> array.pushArray(toReactValue(item) as com.facebook.react.bridge.WritableArray)
                    is Boolean -> array.pushBoolean(item)
                    is Int -> array.pushInt(item)
                    is Number -> array.pushDouble(item.toDouble())
                    else -> array.pushString(item.toString())
                }
            }
        }
        else -> value
    }

    private fun jsonObjectToMap(json: JSONObject): WritableMap = Arguments.createMap().also { map ->
        val keys = json.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            when (val value = json.opt(key)) {
                null, JSONObject.NULL -> map.putNull(key)
                is JSONObject -> map.putMap(key, jsonObjectToMap(value))
                is JSONArray -> map.putArray(key, toReactValue(value) as com.facebook.react.bridge.WritableArray)
                is Boolean -> map.putBoolean(key, value)
                is Int -> map.putInt(key, value)
                is Number -> map.putDouble(key, value.toDouble())
                else -> map.putString(key, value.toString())
            }
        }
    }
}
