package expo.modules.lvtianrecordings

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

class RecordingStoragePackage : BaseReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
        if (name == RecordingStorage.NAME) RecordingStorage(reactContext) else null

    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        val name = RecordingStorage.NAME
        mapOf(name to ReactModuleInfo(name, RecordingStorage::class.java.name, false, false, false, false))
    }
}
