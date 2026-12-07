import { Platform, type ViewStyle } from 'react-native';

// 同一层级的悬浮控件共用原生投影。Android 9 以下用系统 elevation。
export const floatingSurfaceShadow: ViewStyle = Platform.OS === 'android' && Number(Platform.Version) < 28
    ? { elevation: 3 }
    : { boxShadow: [{ offsetX: 0, offsetY: 2, blurRadius: 8, color: 'rgba(15, 23, 42, 0.18)' }] };
