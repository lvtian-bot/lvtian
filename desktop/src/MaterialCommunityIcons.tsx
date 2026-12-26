import React from 'react';
import glyphs from '../../node_modules/@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json';

export default function Icon({ name, size, color }: { name: keyof typeof glyphs; size: number; color?: string }) {
    return <span aria-hidden="true" style={{ fontFamily: 'MaterialCommunityIcons', fontSize: size, color }}>
        {String.fromCodePoint(glyphs[name])}
    </span>;
}
