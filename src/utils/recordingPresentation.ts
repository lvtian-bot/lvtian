export const recordingAccent = '#FF3030';

export const recordingToolbarTitle = {
    fontSize: 20,
    fontWeight: '500',
} as const;

export function recordingWaveformHeight(windowHeight: number) {
    return Math.min(246, Math.max(140, windowHeight * 0.28));
}

// Use less decorative space on short screens before letting the controls scroll.
export function recordingVerticalSpacing(windowHeight: number, regular: number, compact: number) {
    return Math.min(regular, Math.max(compact, regular - (720 - windowHeight) * 0.3));
}

export const playbackRates = [1, 1.25, 1.5, 2];
