import { getFontSizeMetrics } from '../../src/utils/fontSize';
import { usePreferences } from './preferences';
export const useSettingsFont = () => getFontSizeMetrics(usePreferences().size);
