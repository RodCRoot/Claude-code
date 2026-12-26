import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const filesUnder = (dir: string): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(root, path)).isDirectory() ? filesUnder(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('rules the code keeps', () => {
  const core = filesUnder('src/core');
  const app = [...filesUnder('src'), 'App.tsx', 'index.ts'];

  it('has core modules to check', () => {
    expect(core.length).toBeGreaterThan(10);
  });

  it('keeps React Native, Expo and the HealthKit library out of src/core', () => {
    for (const file of core) {
      const imports = [...read(file).matchAll(/from\s+'([^']+)'|require\('([^']+)'\)/g)].map((m) => m[1] ?? m[2]!);
      for (const source of imports) {
        expect(source.startsWith('./') || source === '../../app.json', `${file} imports ${source}`).toBe(true);
      }
    }
  });

  it('never writes to the console anywhere in the app: no token, code or request body can reach a log', () => {
    for (const file of app) expect(read(file), file).not.toMatch(/\bconsole\s*\./);
  });

  it('asks HealthKit for read access only', () => {
    for (const file of app) {
      const text = read(file);
      expect(text, file).not.toMatch(/toShare|saveWorkoutSample|saveQuantitySample|saveCategorySample|deleteObjects|deleteSamples/);
    }
  });

  it('does not ask for location, and adds no analytics or crash reporting', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      '@kingstinct/react-native-healthkit',
      'expo',
      'expo-file-system',
      'expo-secure-store',
      'expo-status-bar',
      'react',
      'react-native',
      'react-native-nitro-modules',
    ]);
    for (const file of app) expect(read(file), file).not.toMatch(/WorkoutRoute|CLLocation|expo-location|getWorkoutRoutes/);
  });
});
