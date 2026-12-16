import type { HealthWorkout } from './ports';
import { cleanText, truncate } from './text';
/**
 * The `sourceName` to send: the product or app that recorded the workout.
 *
 * HealthKit's own source name for an Apple device is the name its owner gave it ("Ava's Apple
 * Watch"), which is a person's name and must not be sent (contract, section 6). Apple's own
 * recorder is recognised by its bundle identifier (`com.apple.…`), and for it the product is
 * taken from the hardware type instead ("Watch7,5" becomes "Apple Watch"). For any other app the
 * source name is the app's name ("Strava"), which is a product name and is sent as it is.
 */

export const SOURCE_NAME_MAX = 80;

const PRODUCTS: readonly (readonly [prefix: string, product: string])[] = [
  ['Watch', 'Apple Watch'],
  ['iPhone', 'iPhone'],
  ['iPad', 'iPad'],
  ['iPod', 'iPod touch'],
  ['RealityDevice', 'Apple Vision Pro'],
];


export function sourceNameToSend(workout: Pick<HealthWorkout, 'sourceName' | 'sourceBundleId' | 'productType'>): string | null {
  const bundleId = (workout.sourceBundleId ?? '').toLowerCase();
  const recordedByApple = bundleId === 'com.apple' || bundleId.startsWith('com.apple.');
  if (recordedByApple || bundleId === '') {
    const productType = workout.productType ?? '';
    const match = PRODUCTS.find(([prefix]) => productType.startsWith(prefix));
    if (match) return match[1];
    // Apple's recorder on hardware this table does not know, or typed into the Health app.
    return recordedByApple ? 'Apple Health' : null;
  }
  const appName = truncate(cleanText(workout.sourceName ?? ''), SOURCE_NAME_MAX);
  return appName === '' ? null : appName;
}
