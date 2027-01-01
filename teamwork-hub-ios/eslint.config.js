// https://docs.expo.dev/guides/using-eslint/
const expoConfig = require('eslint-config-expo/flat');
const { defineConfig } = require('eslint/config');

module.exports = defineConfig([
  expoConfig,
  { ignores: ['node_modules/**', 'ios/**', 'android/**', '.expo/**', 'dist/**'] },
  {
    // Nothing in the app writes to the console: a log line is where a token, a pairing code or
    // a request body would leak. The contract script is a command-line tool and prints its report.
    files: ['App.tsx', 'index.ts', 'src/**/*.{ts,tsx}'],
    rules: { 'no-console': 'error' },
  },
  {
    // The sync logic is plain TypeScript: no React Native, no Expo, no HealthKit library.
    files: ['src/core/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['react', 'react-native', 'react-native-*', 'expo', 'expo-*', '@kingstinct/*', '@react-native-healthkit/*', '../native/*', '../ui/*'], message: 'src/core must stay free of native and UI imports.' },
          ],
        },
      ],
    },
  },
]);
