import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import 'intl-pluralrules';
import { getLocales } from 'expo-localization';
import { useSettingsStore, type AppLanguagePreference } from './store/useSettingsStore';

// Import translation files
import en from './locales/en.json';
import zh from './locales/zh.json';

const resources = {
  en: {
    translation: en,
  },
  zh: {
    translation: zh,
  },
};

function resolveAppLanguage(preference: AppLanguagePreference): 'zh' | 'en' {
  if (preference !== 'system') return preference;
  const code = getLocales()[0]?.languageCode?.toLowerCase();
  return code?.startsWith('zh') ? 'zh' : 'en';
}

i18n
  .use(initReactI18next) // passes i18n down to react-i18next
  .init({
    resources,
    lng: resolveAppLanguage(useSettingsStore.getState().appLanguage),
    fallbackLng: 'en', // fallback language
    interpolation: {
      escapeValue: false, // react already safes from xss
    },
  });

export function refreshAppLanguage(): void {
  const language = resolveAppLanguage(useSettingsStore.getState().appLanguage);
  if (i18n.language !== language) i18n.changeLanguage(language);
}

useSettingsStore.subscribe((state, previous) => {
  if (state.appLanguage !== previous.appLanguage) refreshAppLanguage();
});

export default i18n;
