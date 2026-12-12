import { createContext, useContext } from 'react';
import { colors, darkColors, type AppColors } from './theme';

export const AppColorsContext = createContext<AppColors>(colors);
export function useAppColors() {
    return useContext(AppColorsContext);
}

// 两套样式各创建一次。切换时复用样式对象，不重建导航或编辑器。
export function themedStyles<T>(create: (palette: AppColors) => T) {
    const light = create(colors);
    const dark = create(darkColors);
    return (palette: AppColors) => palette === darkColors ? dark : light;
}
