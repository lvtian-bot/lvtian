import { useIsFocused } from '@react-navigation/native';
import { requireNativeView } from 'expo';
import { Platform, processColor, StyleSheet, type ViewProps } from 'react-native';

interface ScrollEdgeBlurProps extends ViewProps {
    edgeHeight: number;
    androidStatusBarShade?: { color: string; height: number };
}

interface NativeScrollEdgeProps extends ViewProps {
    edgeHeight: number;
    statusBarColor?: number;
    statusBarHeight?: number;
}

const NativeScrollEdge = requireNativeView<NativeScrollEdgeProps>('LvtianScrollEdge');

export function ScrollEdgeBlur({ edgeHeight, androidStatusBarShade, children }: ScrollEdgeBlurProps) {
    const focused = useIsFocused();
    const shade = Platform.OS === 'android' ? androidStatusBarShade : undefined;
    const color = shade ? processColor(shade.color) : undefined;
    return (
        <NativeScrollEdge
            style={styles.viewport}
            edgeHeight={focused ? edgeHeight : 0}
            statusBarColor={typeof color === 'number' ? color : undefined}
            statusBarHeight={shade?.height}
        >
            {children}
        </NativeScrollEdge>
    );
}

const styles = StyleSheet.create({
    viewport: { flex: 1 },
});
