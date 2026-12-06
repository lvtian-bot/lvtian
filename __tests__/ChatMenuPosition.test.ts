import { chatMenuPosition } from '../src/utils/chatSelection';

describe('长气泡菜单在可见消息区域定位', () => {
    it('touches at the top and bottom open on the side with room', () => {
        expect(chatMenuPosition(0, 10, 360, 600, 148, 104)).toEqual({ left: 8, top: 22 });
        expect(chatMenuPosition(360, 590, 360, 600, 148, 104)).toEqual({ left: 204, top: 474 });
    });
    it('keeps a tall four-action menu inside a keyboard-reduced viewport', () => {
        const p = chatMenuPosition(170, 140, 340, 224, 148, 208);
        expect(p.top).toBe(8);
        expect(p.left).toBe(96);
    });
});
