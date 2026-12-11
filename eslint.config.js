const globals = require('globals');
const reactNative = require('@react-native/eslint-config/flat');

module.exports = [
  {
    ignores: [
      '**/android/**', '**/ios/**', '**/.bundle/**', '**/dist/**', '**/build/**',
      '**/coverage/**', '**/*.min.js', '**/*.bundle.js', '**/.*/**',
    ],
  },
  ...reactNative,
  { files: ['server/**/*.mjs', 'scripts/**/*.{js,mjs}'], languageOptions: { globals: globals.node } },
  { files: ['jest.setup.js'], languageOptions: { globals: globals.jest } },
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrors: 'all', // Treat caught errors as variables
          caughtErrorsIgnorePattern: '^_', // Ignore caught errors starting with _
        },
      ],
    },
  },
];
