require('react-native-gesture-handler/jestSetup');

// 单独挂载的列表行没有 App 的手势根节点。保留真实手势钩子，模拟不占布局的原生容器。
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }) => children,
}));

jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (callback, ...args) => callback(...args),
}));

jest.mock('react-native-reanimated', () => {
  const { useRef } = require('react');
  const { View, FlatList, Text } = require('react-native');
  const createAnimatedComponent = (component) => component;
  return {
    __esModule: true,
    default: { createAnimatedComponent, View, FlatList, Text },
    useComposedEventHandler: () => undefined,
    useAnimatedScrollHandler: (handler) => (event) => handler(event.nativeEvent),
    createAnimatedComponent,
    makeMutable: (value) => ({ value }),
    isSharedValue: value => value?._isReanimatedSharedValue === true,
    useSharedValue: (value) => useRef({ value }).current,
    useAnimatedStyle: (fn) => fn(),
    useDerivedValue: (fn) => ({ get value() { return fn(); } }),
    useReducedMotion: () => false,
    ReduceMotion: { Never: 'never' },
    interpolate: (_value, _input, output) => output[0] ?? 0,
    interpolateColor: (value, _input, output) => (value >= 0.5 ? output[1] : output[0]),
    Easing: { bezier: () => (value) => value, out: (fn) => fn, cubic: (value) => value },
    withTiming: jest.fn((value) => value),
  };
});

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

jest.mock('react-native-webview', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    WebView: React.forwardRef((props, ref) => React.createElement(View, { ...props, ref })),
    default: React.forwardRef((props, ref) => React.createElement(View, { ...props, ref })),
  };
});

jest.mock('react-native-enriched-markdown', () =>
  require('react-native-enriched-markdown/jest')
);

// react-native-keyboard-controller 为原生模块，Jest 环境以普通 View 代替
jest.mock('react-native-keyboard-controller', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    KeyboardAvoidingView: (props) => React.createElement(View, props),
    KeyboardChatScrollView: React.forwardRef((props, ref) => React.createElement(View, { ...props, ref })),
    KeyboardStickyView: (props) => React.createElement(View, props),
    KeyboardAwareScrollView: (props) => React.createElement(View, props),
    KeyboardProvider: (props) => React.createElement(View, props),
    useReanimatedKeyboardAnimation: () => ({
      height: { value: 0 },
      progress: { value: 0 },
    }),
  };
});

// @expo/vector-icons 原生字体加载在 Jest 环境下 mock 为 Text
jest.mock('@expo/vector-icons/MaterialIcons', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return (props) => React.createElement(Text, props, props.name);
});
jest.mock('@expo/vector-icons/MaterialCommunityIcons', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return (props) => React.createElement(Text, props, props.name);
});
jest.mock('@expo/vector-icons', () => {
  const React = require('react');
  const { Text } = require('react-native');
  return {
    MaterialIcons: (props) => React.createElement(Text, props, props.name),
    MaterialCommunityIcons: (props) => React.createElement(Text, props, props.name),
  };
});

// Expo 的原生测试桩不计算摘要，也不会填充随机字节。
jest.mock('expo-crypto', () => {
  const { createHash, randomFillSync, randomUUID } = require('node:crypto');
  return {
    randomUUID,
    CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
    digestStringAsync: async (algorithm, text) => createHash(algorithm).update(text).digest('hex'),
    getRandomValues: (bytes) => randomFillSync(bytes),
  };
});

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn().mockResolvedValue({ canceled: true, assets: [] }),
}));

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn().mockResolvedValue({ canceled: true, assets: [] }),
}));

jest.mock('expo-updates', () => ({
  runtimeVersion: null,
  updateId: null,
}));
