import { useColorScheme } from 'react-native';

import { DARK, LIGHT, type Palette } from './palette';

/** Follows the phone's light or dark appearance. */
export function useTheme(): Palette {
  return useColorScheme() === 'dark' ? DARK : LIGHT;
}
