const { withAppBuildGradle, withAndroidManifest, withAndroidStyles, withGradleProperties, withInfoPlist, withPlugins, AndroidConfig } = require('@expo/config-plugins');
const pkg = require('./package.json');
const selectionColors = require('./assets/selection-colors.json');
const androidArchitecture = process.env.LVTIAN_ANDROID_EMULATOR_TEST === '1' ? 'x86_64' : 'arm64-v8a';

// =====================================================================
// Custom Config Plugins
// =====================================================================

/**
 * Plugin 1: Disable Android Predictive Back Gesture & prevent auto-popup of software keyboard
 */
const withDisablePredictiveBack = (config) => {
    return withAndroidManifest(config, async (modConfig) => {
        const app = modConfig.modResults.manifest.application?.[0];
        if (app) {
            // Add or update attribute
            app.$['android:enableOnBackInvokedCallback'] = 'false';
        }
        try {
            const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(modConfig.modResults);
            if (mainActivity && mainActivity.$) {
                mainActivity.$['android:windowSoftInputMode'] = 'adjustResize|stateAlwaysHidden';
            }
        } catch (_e) {
            // ignore if MainActivity is not present yet
        }
        return modConfig;
    });
};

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

/**
 * Plugin 2: Deeply Custom Build.gradle
 * Includes: Keystore configuration, NDK architecture filtering
 */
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

        // --- D. Inject the target ABI (arm64-v8a for device builds) ---
        const recordingAbis = /abiFilters '(arm64-v8a|x86_64)'/;
        if (recordingAbis.test(content)) {
            content = content.replace(recordingAbis, `abiFilters '${androidArchitecture}'`);
        } else {
            const ndkBlock = `
        ndk {
            abiFilters '${androidArchitecture}'
        }
`;
            // Insert at start of defaultConfig {
            content = content.replace(/defaultConfig\s*\{/, 'defaultConfig {' + ndkBlock);
        }

        // --- E. Inject Lint Options to suppress ExtraTranslation errors ---
        if (!content.includes("lintOptions")) {
            const lintBlock = `
        lintOptions {
            checkReleaseBuilds false
            abortOnError false
        }
`;
            // Insert before defaultConfig {
            content = content.replace(/defaultConfig\s*\{/, lintBlock + 'defaultConfig {');
        }

        modConfig.modResults.contents = content;
        return modConfig;
    });
};

/**
 * Plugin 3: Custom Gradle Properties
 * Sets reactNativeArchitectures to prevent third-party libs from building 32-bit archs
 */
const withCustomGradleProperties = (config) => {
    return withGradleProperties(config, (modConfig) => {
        const properties = [
            { key: 'reactNativeArchitectures', value: androidArchitecture },

            { key: 'org.gradle.jvmargs', value: '-Xmx6g -XX:MaxMetaspaceSize=512m' }
        ];

        properties.forEach(({ key, value }) => {
            const existing = modConfig.modResults.find(item => item.key === key);
            if (existing) {
                existing.value = value;
            } else {
                modConfig.modResults.push({
                    type: 'property',
                    key,
                    value,
                });
            }
        });

        return modConfig;
    });
};

// =====================================================================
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
        userInterfaceStyle: "light",
        splash: {
            image: "./assets/icon.png",
            resizeMode: "contain",
            backgroundColor: "#FFFFFF"
        },
        ios: {
            supportsTablet: true,
            bundleIdentifier: "com.lvtian",
            buildNumber: "32"
        },
        android: {
            package: "com.lvtian",
            ...(process.env.LVTIAN_GOOGLE_SERVICES_FILE && {
                googleServicesFile: process.env.LVTIAN_GOOGLE_SERVICES_FILE,
            }),
            versionCode: 32,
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
                        "usesCleartextTraffic": true,
                        // Preserve fs2's Kotlin and JNI integration in minified Android builds.
                        extraProguardRules: "-keep class com.rnfs2.** { *; }\n-keep class com.margelo.nitro.fs2.** { *; }"
                    }
                }
            ],
            ...(process.env.LVTIAN_GOOGLE_SERVICES_FILE ? ["expo-notifications"] : []),
            "expo-font",
            "expo-asset",
            withAndroidMeetingRecording,
            "expo-image",
            "expo-secure-store",
            ["expo-sharing", {
                android: { enabled: true, singleShareMimeTypes: ["text/plain"] }
            }],
            "expo-localization",
            "expo-status-bar",
            // Referencing plugins defined above
            withDisablePredictiveBack,
            withSelectionColors,
            withCustomBuildGradle,
            withCustomGradleProperties,
        ],

    }
};

