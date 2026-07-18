import { Platform } from 'react-native';

export const COLORS = {
  bg: {
    primary: '#050505',
    secondary: '#121212',
    tertiary: '#1E1E1E',
    overlay: 'rgba(0, 0, 0, 0.85)',
  },
  text: {
    primary: '#F2F2F2',
    secondary: '#A1A1AA',
    tertiary: '#52525B',
    inverse: '#000000',
  },
  accent: {
    primary: '#F59E0B',
    dim: 'rgba(245, 158, 11, 0.15)',
    secondary: '#D97706',
    highlight: '#FFD700',
  },
  status: {
    success: '#10B981',
    error: '#EF4444',
    warning: '#F59E0B',
    info: '#3B82F6',
  },
  border: '#27272A',
  borderLight: '#3F3F46',
};

export const FONTS = {
  data: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
};

export const SIZES = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
  xxl: 48,
};

export const RADIUS = {
  sm: 4,
  md: 8,
  lg: 12,
  full: 9999,
};

export const FONT_SIZES = {
  xs: 12,
  sm: 14,
  base: 16,
  lg: 18,
  xl: 20,
  xxl: 24,
  xxxl: 30,
  huge: 36,
};
