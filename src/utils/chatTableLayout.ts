// Leave room for several glyphs and cell padding, even with the large chat font.
export function chatTableMinColumnWidth(fontSize: number, fontScale = 1): number {
    return Math.ceil(Math.max(88, 6 * fontSize * fontScale + 16));
}
