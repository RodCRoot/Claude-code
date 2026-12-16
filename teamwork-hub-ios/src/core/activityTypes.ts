/**
 * Activity type names.
 *
 * HealthKit identifies an activity by a number (`HKWorkoutActivityType`). The Hub's contract
 * (docs/DEVICE-API.md, section 8) lists 31 names and says: send one of them when it fits,
 * otherwise send the platform's own name, which the Hub either recognises or keeps as "other"
 * with the text.
 *
 * So: `HEALTHKIT_ACTIVITY_NAMES` gives HealthKit's own name for each number, and
 * `CONTRACT_EQUIVALENTS` gives the contract name for the HealthKit types that have a direct
 * equivalent. Everything else is sent under HealthKit's own name (for example `yoga`,
 * `badminton`), and a number this table does not know is sent as `other`.
 */

/** The names in section 8 of the contract. */
export const CONTRACT_ACTIVITY_TYPES = [
  'running',
  'walking',
  'hiking',
  'cycling',
  'swimming',
  'rowing',
  'strength_training',
  'core_training',
  'hiit',
  'cross_training',
  'flexibility',
  'jump_rope',
  'stair_climbing',
  'elliptical',
  'basketball',
  'soccer',
  'football',
  'baseball',
  'softball',
  'volleyball',
  'tennis',
  'pickleball',
  'lacrosse',
  'hockey',
  'track_and_field',
  'wrestling',
  'martial_arts',
  'gymnastics',
  'golf',
  'dance',
  'other',
] as const;

export type ContractActivityType = (typeof CONTRACT_ACTIVITY_TYPES)[number];

/** `HKWorkoutActivityType` raw values and Apple's names for them. */
export const HEALTHKIT_ACTIVITY_NAMES: Readonly<Record<number, string>> = {
  1: 'americanFootball',
  2: 'archery',
  3: 'australianFootball',
  4: 'badminton',
  5: 'baseball',
  6: 'basketball',
  7: 'bowling',
  8: 'boxing',
  9: 'climbing',
  10: 'cricket',
  11: 'crossTraining',
  12: 'curling',
  13: 'cycling',
  14: 'dance',
  15: 'danceInspiredTraining',
  16: 'elliptical',
  17: 'equestrianSports',
  18: 'fencing',
  19: 'fishing',
  20: 'functionalStrengthTraining',
  21: 'golf',
  22: 'gymnastics',
  23: 'handball',
  24: 'hiking',
  25: 'hockey',
  26: 'hunting',
  27: 'lacrosse',
  28: 'martialArts',
  29: 'mindAndBody',
  30: 'mixedMetabolicCardioTraining',
  31: 'paddleSports',
  32: 'play',
  33: 'preparationAndRecovery',
  34: 'racquetball',
  35: 'rowing',
  36: 'rugby',
  37: 'running',
  38: 'sailing',
  39: 'skatingSports',
  40: 'snowSports',
  41: 'soccer',
  42: 'softball',
  43: 'squash',
  44: 'stairClimbing',
  45: 'surfingSports',
  46: 'swimming',
  47: 'tableTennis',
  48: 'tennis',
  49: 'trackAndField',
  50: 'traditionalStrengthTraining',
  51: 'volleyball',
  52: 'walking',
  53: 'waterFitness',
  54: 'waterPolo',
  55: 'waterSports',
  56: 'wrestling',
  57: 'yoga',
  58: 'barre',
  59: 'coreTraining',
  60: 'crossCountrySkiing',
  61: 'downhillSkiing',
  62: 'flexibility',
  63: 'highIntensityIntervalTraining',
  64: 'jumpRope',
  65: 'kickboxing',
  66: 'pilates',
  67: 'snowboarding',
  68: 'stairs',
  69: 'stepTraining',
  70: 'wheelchairWalkPace',
  71: 'wheelchairRunPace',
  72: 'taiChi',
  73: 'mixedCardio',
  74: 'handCycling',
  75: 'discSports',
  76: 'fitnessGaming',
  77: 'cardioDance',
  78: 'socialDance',
  79: 'pickleball',
  80: 'cooldown',
  82: 'swimBikeRun',
  83: 'transition',
  84: 'underwaterDiving',
  3000: 'other',
};

/** HealthKit types with a direct equivalent among the contract's names. */
export const CONTRACT_EQUIVALENTS: Readonly<Record<string, ContractActivityType>> = {
  running: 'running',
  walking: 'walking',
  hiking: 'hiking',
  cycling: 'cycling',
  swimming: 'swimming',
  rowing: 'rowing',
  traditionalStrengthTraining: 'strength_training',
  functionalStrengthTraining: 'strength_training',
  coreTraining: 'core_training',
  highIntensityIntervalTraining: 'hiit',
  crossTraining: 'cross_training',
  flexibility: 'flexibility',
  jumpRope: 'jump_rope',
  stairClimbing: 'stair_climbing',
  elliptical: 'elliptical',
  basketball: 'basketball',
  soccer: 'soccer',
  americanFootball: 'football',
  baseball: 'baseball',
  softball: 'softball',
  volleyball: 'volleyball',
  tennis: 'tennis',
  pickleball: 'pickleball',
  lacrosse: 'lacrosse',
  hockey: 'hockey',
  trackAndField: 'track_and_field',
  wrestling: 'wrestling',
  martialArts: 'martial_arts',
  gymnastics: 'gymnastics',
  golf: 'golf',
  dance: 'dance',
  other: 'other',
};

/** The `activityType` to send for a HealthKit activity number. Always 1 to 60 characters. */
export function activityTypeToSend(activityTypeCode: number): string {
  const healthKitName = HEALTHKIT_ACTIVITY_NAMES[activityTypeCode];
  if (!healthKitName) return 'other';
  return CONTRACT_EQUIVALENTS[healthKitName] ?? healthKitName;
}

/** HealthKit quantity types this app reads statistics for. Nothing else is requested. */
export const QUANTITY_HEART_RATE = 'HKQuantityTypeIdentifierHeartRate';
export const QUANTITY_ACTIVE_ENERGY = 'HKQuantityTypeIdentifierActiveEnergyBurned';
export const QUANTITY_DISTANCE_WALKING_RUNNING = 'HKQuantityTypeIdentifierDistanceWalkingRunning';
export const QUANTITY_DISTANCE_CYCLING = 'HKQuantityTypeIdentifierDistanceCycling';
export const QUANTITY_DISTANCE_SWIMMING = 'HKQuantityTypeIdentifierDistanceSwimming';

export type DistanceQuantityType =
  | typeof QUANTITY_DISTANCE_WALKING_RUNNING
  | typeof QUANTITY_DISTANCE_CYCLING
  | typeof QUANTITY_DISTANCE_SWIMMING;

/** The workout type plus the five quantities above: everything the permission sheet asks for. */
export const WORKOUT_TYPE = 'HKWorkoutTypeIdentifier';
export const READ_TYPES = [
  WORKOUT_TYPE,
  QUANTITY_HEART_RATE,
  QUANTITY_ACTIVE_ENERGY,
  QUANTITY_DISTANCE_WALKING_RUNNING,
  QUANTITY_DISTANCE_CYCLING,
  QUANTITY_DISTANCE_SWIMMING,
] as const;

const CYCLING = new Set(['cycling', 'handCycling']);
const SWIMMING = new Set(['swimming', 'waterFitness', 'waterPolo']);

/**
 * Which distance statistic belongs to an activity. HealthKit files distance under a different
 * quantity type for cycling and for swimming; everything else on foot is walking and running
 * distance. When the statistic is missing the workout's own total distance is used instead
 * (see `mapWorkout`).
 */
export function distanceQuantityFor(activityTypeCode: number): DistanceQuantityType {
  const name = HEALTHKIT_ACTIVITY_NAMES[activityTypeCode] ?? '';
  if (CYCLING.has(name)) return QUANTITY_DISTANCE_CYCLING;
  if (SWIMMING.has(name)) return QUANTITY_DISTANCE_SWIMMING;
  return QUANTITY_DISTANCE_WALKING_RUNNING;
}
