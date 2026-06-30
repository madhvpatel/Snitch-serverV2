import js from '@eslint/js'
import globals from 'globals'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores([
    'node_modules',
    'server/node_modules',
    'python-backend/venv',
    'python-backend/separated',
    'python-backend/uploads',
    'Demucs-Gui/**',
    'Snitch-Audio/**',
    'output/**',
  ]),
  {
    files: ['scripts/**/*.mjs', 'server/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.node,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
      },
    },
    rules: {
      'no-unused-vars': ['error', { varsIgnorePattern: '^[A-Z_]' }],
    },
  },
])
