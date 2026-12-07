import { useIsFocused } from '@react-navigation/native';
import { requireNativeView } from 'expo';
import { StyleSheet, type ViewProps } from 'react-native';

interface ScrollEdgeBlurProps extends ViewProps {
    edgeHeight: number;
}

const NativeScrollEdge = requireNativeView<ScrollEdgeBlurProps>('LvtianScrollEdge');

export function ScrollEdgeBlur({ edgeHeight, children }: ScrollEdgeBlurProps) {
    const focused = useIsFocused();
    return <NativeScrollEdge style={styles.viewport} edgeHeight={focused ? edgeHeight : 0}>{children}</NativeScrollEdge>;
}

const styles = StyleSheet.create({
    viewport: { flex: 1 },
});
