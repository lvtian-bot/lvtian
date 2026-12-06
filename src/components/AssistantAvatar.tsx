import React, { useState } from 'react';
import { Image, type ImageStyle, type StyleProp } from 'react-native';
import { fsService } from '../services/FileSystemService';

interface AssistantAvatarProps {
    filename?: string;
    style: StyleProp<ImageStyle>;
}

interface AvatarImageProps {
    uri?: string;
    style: StyleProp<ImageStyle>;
}

function AvatarImage({ uri, style }: AvatarImageProps) {
    const [failed, setFailed] = useState(false);
    const showCustom = uri !== undefined && !failed;
    return (
        <Image
            source={showCustom ? { uri } : require('../../assets/icon.png')}
            onError={showCustom ? () => setFailed(true) : undefined}
            style={style}
        />
    );
}

export function AssistantAvatar({ filename, style }: AssistantAvatarProps) {
    const uri = fsService.resolveAvatarUri(filename);
    return <AvatarImage key={uri} uri={uri} style={style} />;
}
