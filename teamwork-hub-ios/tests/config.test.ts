import { describe, expect, it } from 'vitest';
import appJson from '../app.json';
import easJson from '../eas.json';

const expo = appJson.expo;
const text = JSON.stringify(appJson);

describe('app.json, the one place the app is named and configured', () => {
  it('carries the agreed name, identifier and link scheme', () => {
    expect(expo.name).toBe('Teamwork Sync');
    expect(expo.ios.bundleIdentifier).toBe('com.teamworkbloomington.hubsync');
    expect(expo.scheme).toBe('teamworkhub');
    expect(expo.platforms).toEqual(['ios']);
  });

  it('uses only the Keychain and HealthKit plugins', () => {
    expect(expo.plugins.map((plugin) => plugin[0])).toEqual(['expo-secure-store', '@kingstinct/react-native-healthkit']);
  });

  it('asks for no permission other than Health: no location, camera, motion, Face ID, tracking or notifications', () => {
    expect(text).not.toMatch(/NSLocation|NSCamera|NSMotion|NSFaceID|NSUserTracking|NSBluetooth|NSContacts|NSMicrophone|NSPhotoLibrary/);
    expect(text).not.toMatch(/UIBackgroundModes|aps-environment/);
    expect(expo.plugins[0]![1]).toEqual({ faceIDPermission: false });
  });

  it('says in the Health permission text that the app only reads', () => {
    const health = expo.plugins[1]![1] as { NSHealthShareUsageDescription: string; NSHealthUpdateUsageDescription: string };
    expect(health.NSHealthShareUsageDescription).toMatch(/reads your workouts/);
    expect(health.NSHealthUpdateUsageDescription).toMatch(/does not add or change anything/);
  });

  it('declares to Apple what leaves the phone: workout data, tied to a person, for the app to work, no tracking', () => {
    const privacy = expo.ios.privacyManifests;
    expect(privacy.NSPrivacyTracking).toBe(false);
    expect(privacy.NSPrivacyTrackingDomains).toEqual([]);
    expect(privacy.NSPrivacyCollectedDataTypes.map((entry) => entry.NSPrivacyCollectedDataType).sort()).toEqual([
      'NSPrivacyCollectedDataTypeFitness',
      'NSPrivacyCollectedDataTypeHealth',
    ]);
    for (const entry of privacy.NSPrivacyCollectedDataTypes) {
      expect(entry.NSPrivacyCollectedDataTypeLinked).toBe(true);
      expect(entry.NSPrivacyCollectedDataTypeTracking).toBe(false);
      expect(entry.NSPrivacyCollectedDataTypePurposes).toEqual(['NSPrivacyCollectedDataTypePurposeAppFunctionality']);
    }
  });
});

describe('eas.json', () => {
  it('has a production profile that builds for TestFlight and numbers builds by itself', () => {
    expect(easJson.build.production).toEqual({ distribution: 'store', autoIncrement: true });
    expect(easJson.cli.appVersionSource).toBe('remote');
  });

  it('holds no account detail, key or password', () => {
    expect(JSON.stringify(easJson)).not.toMatch(/appleId|ascAppId|appleTeamId|ascApiKey|password|token/i);
  });
});
