const { withAppBuildGradle, withAndroidManifest, withAndroidStyles, withInfoPlist, withPlugins, AndroidConfig } = require('@expo/config-plugins');
const pkg = require('./package.json');
const selectionColors = require('./assets/selection-colors.json');
const androidArchitecture = process.env.LVTIAN_ANDROID_EMULATOR_TEST === '1' ? 'x86_64' : 'arm64-v8a';

// =====================================================================
// Custom Config Plugins
// =====================================================================

// Expo handles adjustResize. Keep the keyboard hidden when the activity opens.
const withMainActivityConfig = config => withAndroidManifest(config, mod => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    activity.$['android:windowSoftInputMode'] = 'adjustResize|stateAlwaysHidden';

    // expo-sharing uses this unprefixed marker to replace its own filters on each prebuild.
    for (const filter of activity['intent-filter'] ?? []) {
        const attrs = filter.$;
        if (attrs?.['expo-sharing-intent-filters'] !== 'true') continue;
        AndroidConfig.Manifest.ensureToolsAvailable(mod.modResults);
        const ignored = new Set(attrs['tools:ignore']?.split(',') ?? []);
        ignored.add('MissingPrefix');
        attrs['tools:ignore'] = [...ignored].join(',');
    }
    return mod;
});

// Android TextView, rich inputs and WebViews use themed system handle drawables.
const withSelectionColors = config => withAndroidStyles(config, mod => {
    const parent = AndroidConfig.Styles.getAppThemeGroup();
    const values = {
        colorAccent: selectionColors.primaryDark,
        'android:colorAccent': selectionColors.primaryDark,
        colorControlActivated: selectionColors.primaryDark,
        'android:colorControlActivated': selectionColors.primaryDark,
        'android:textColorHighlight': '#66' + selectionColors.primary.slice(1),
    };
    for (const [name, value] of Object.entries(values)) {
        mod.modResults = AndroidConfig.Styles.assignStylesValue(mod.modResults, { add: true, parent, name, value });
    }
    return mod;
});

// Configure release signing.
const withCustomBuildGradle = (config) => {
    return withAppBuildGradle(config, async (modConfig) => {
        let content = modConfig.modResults.contents;

        // --- A. Inject Keystore Loading Logic ---
        if (!content.includes('keystorePropertiesFile = rootProject.file("../keystore/keystore.properties")')) {
            const keystoreLoader = `
// [Config Plugin] Load keystore properties
def keystorePropertiesFile = rootProject.file("../keystore/keystore.properties")
def keystoreProperties = new Properties()
if (keystorePropertiesFile.exists()) {
    keystoreProperties.load(new FileInputStream(keystorePropertiesFile))
}
`;
            // Insert after apply plugin
            const lastApplyIndex = content.lastIndexOf('apply plugin');
            if (lastApplyIndex !== -1) {
                const endOfLine = content.indexOf('\n', lastApplyIndex) + 1;
                content = content.slice(0, endOfLine) + keystoreLoader + content.slice(endOfLine);
            } else {
                content = keystoreLoader + content;
            }
        }

        // --- B. Inject Release Signing Config ---
        if (!content.includes('keyAlias keystoreProperties["keyAlias"]')) {
            // Inject release block inside signingConfigs {
            // Note: Expo default template usually contains signingConfigs { debug { ... } }
            const releaseBlock = `
        release {
            if (keystorePropertiesFile.exists()) {
                storeFile file(keystoreProperties['storeFile'])
                storePassword keystoreProperties['storePassword']
                keyAlias keystoreProperties['keyAlias']
                keyPassword keystoreProperties['keyPassword']
            } else {
                storeFile file('debug.keystore')
                storePassword 'android'
                keyAlias 'androiddebugkey'
                keyPassword 'android'
            }
        }
`;
            // Simple replacement injection
            content = content.replace(/signingConfigs\s*\{/, 'signingConfigs {' + releaseBlock);

            // Force all build types to use release signing (if present)
            // Replace "signingConfig signingConfigs.debug" with release
            content = content.replace(/signingConfig\s+signingConfigs\.debug/g, 'signingConfig signingConfigs.release');
        }

        modConfig.modResults.contents = content;
        return modConfig;
    });
};

const withGradleMemory = AndroidConfig.BuildProperties.createBuildGradlePropsConfigPlugin([
    { propName: 'org.gradle.jvmargs', propValueGetter: () => '-Xmx6g -XX:MaxMetaspaceSize=512m' },
], 'withGradleMemory');

// The first recording release exposes the recorder on Android only.
const withAndroidMeetingRecording = (config) => {
    config = withInfoPlist(config, (modConfig) => {
        const modes = modConfig.modResults.UIBackgroundModes?.filter(mode => mode !== 'audio');
        if (modes?.length) {
            modConfig.modResults.UIBackgroundModes = modes;
        } else {
            delete modConfig.modResults.UIBackgroundModes;
        }
        return modConfig;
    });
    return withPlugins(config, [['expo-audio', {
        enableBackgroundRecording: true,
        enableBackgroundPlayback: false,
        microphonePermission: false,
    }]]);
};

// Main Configuration Object
// =====================================================================

module.exports = {
    expo: {
        name: "绿天",
        slug: "lvtian",
        version: pkg.version,
        locales: {
            en: "./config-locales/en.json",
            zh: "./config-locales/zh.json"
        },
        orientation: "portrait",
        icon: "./assets/icon.png",
        userInterfaceStyle: "automatic",
        ios: {
            supportsTablet: true,
            bundleIdentifier: "com.lvtian",
            buildNumber: "36"
        },
        android: {
            package: "com.lvtian",
            predictiveBackGestureEnabled: false,
            ...(process.env.LVTIAN_GOOGLE_SERVICES_FILE && {
                googleServicesFile: process.env.LVTIAN_GOOGLE_SERVICES_FILE,
            }),
            versionCode: 36,
            enableProGuardInReleaseBuilds: true,
            adaptiveIcon: {
                foregroundImage: "./assets/adaptive-icon.png",
                backgroundColor: "#FFFFFF"
            }
        },
        updates: {
            url: "https://u.expo.dev/9b2d91e1-6f12-4695-8d6c-c2ee5b45d459"
        },
        runtimeVersion: {
            policy: "appVersion"
        },
        extra: {
            eas: {
                projectId: "9b2d91e1-6f12-4695-8d6c-c2ee5b45d459"
            }
        },
        plugins: [
            [
                "expo-build-properties",
                {
                    "android": {
                        buildArchs: [androidArchitecture],
                        "usesCleartextTraffic": true,
                        extraProguardRules: [
                            // Preserve fs2's Kotlin and JNI integration in minified Android builds.
                            "-keep class com.rnfs2.** { *; }",
                            "-keep class com.margelo.nitro.fs2.** { *; }",
                            // Expo 通过反射创建这个直接继承 ViewGroup 的视图。
                            "-keep class com.lvtian.chattable.ChatTableGestureView { public <init>(android.content.Context); }",
                        ].join("\n")
                    }
                }
            ],
            ...(process.env.LVTIAN_GOOGLE_SERVICES_FILE ? ["expo-notifications"] : []),
            "expo-font",
            "expo-asset",
            withAndroidMeetingRecording,
            "expo-image",
            "expo-secure-store",
            // Manifest mods run in reverse order. Inspect the filters after expo-sharing creates them.
            withMainActivityConfig,
            ["expo-sharing", {
                android: { enabled: true, singleShareMimeTypes: ["text/plain"] }
            }],
            "expo-localization",
            ["expo-splash-screen", {
                image: "./assets/icon.png",
                resizeMode: "contain",
                backgroundColor: "#FFFFFF"
            }],
            ["expo-status-bar", { style: "dark" }],
            // Referencing plugins defined above
            withSelectionColors,
            withCustomBuildGradle,
            withGradleMemory,
        ],

    }
};

