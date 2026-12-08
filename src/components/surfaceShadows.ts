import { Platform, type ViewStyle } from 'react-native';

// 头像和悬浮卡片使用相同的投影几何。Android 9 以下用系统 elevation。
const useElevation = Platform.OS === 'android' && Number(Platform.Version) < 28;
const floatingShadowGeometry = { offsetX: 0, offsetY: 2, blurRadius: 8 };

export const floatingSurfaceShadow: ViewStyle = useElevation
    ? { elevation: 3 }
    : { boxShadow: [{ ...floatingShadowGeometry, color: 'rgba(15, 23, 42, 0.18)' }] };

export const floatingAvatarShadow: ViewStyle = useElevation
    ? { elevation: 2 }
    : { boxShadow: [{ ...floatingShadowGeometry, color: 'rgba(15, 23, 42, 0.12)' }] };

export const chatComposerShadow: ViewStyle = useElevation
    ? { elevation: 1 }
    : { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 5, color: 'rgba(15, 23, 42, 0.08)' }] };
