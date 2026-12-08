import { Platform, type ViewStyle } from 'react-native';

// 悬浮控件使用同一投影方向和柔和度。Android 9 以下用系统 elevation。
const useElevation = Platform.OS === 'android' && Number(Platform.Version) < 28;
const floatingShadowGeometry = { offsetX: 0, offsetY: 2, blurRadius: 8 };

export const floatingSurfaceShadow: ViewStyle = useElevation
    ? { elevation: 3 }
    : { boxShadow: [{ ...floatingShadowGeometry, color: 'rgba(15, 23, 42, 0.18)' }] };

export const floatingAvatarShadow: ViewStyle = useElevation
    ? { elevation: 2 }
    : { boxShadow: [{ ...floatingShadowGeometry, color: 'rgba(15, 23, 42, 0.12)' }] };
