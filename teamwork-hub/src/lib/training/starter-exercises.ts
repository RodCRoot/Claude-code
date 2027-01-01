import type { TrackingType } from "@/db/schema";

export type StarterExercise = {
  name: string;
  category: string;
  pattern?: string;
  equipment?: string[];
  tracking?: TrackingType;
  unit?: "lb" | "kg" | "s" | "m" | "yd" | "reps";
  uni?: boolean;
  bw?: number;
  notes?: string;
  maxFrom?: string;
  subs?: string[];
};

/** A standard strength and speed library. Cues are plain starting points for a coach to edit. */
export const STARTER_EXERCISES: StarterExercise[] = [
  { name: "Back Squat", category: "Lower body", pattern: "squat", equipment: ["barbell", "rack"], notes: "Brace before descent; knees track over toes; drive up through mid-foot.", subs: ["Front Squat", "Goblet Squat"] },
  { name: "Front Squat", category: "Lower body", pattern: "squat", equipment: ["barbell", "rack"], maxFrom: "Back Squat", notes: "Elbows high; % loads use the Back Squat max.", subs: ["Goblet Squat"] },
  { name: "Goblet Squat", category: "Lower body", pattern: "squat", equipment: ["dumbbell"], notes: "Hold the bell at the chest; sit between the hips." },
  { name: "Trap Bar Deadlift", category: "Lower body", pattern: "hinge", equipment: ["trap bar"], notes: "Push the floor away; hips and shoulders rise together.", subs: ["Romanian Deadlift"] },
  { name: "Romanian Deadlift", category: "Lower body", pattern: "hinge", equipment: ["barbell"], notes: "Soft knees, hips back, bar close to legs." },
  { name: "Rear-Foot Elevated Split Squat", category: "Lower body", pattern: "lunge", equipment: ["dumbbell", "bench"], uni: true, subs: ["Walking Lunge", "Step-Up"] },
  { name: "Walking Lunge", category: "Lower body", pattern: "lunge", equipment: ["dumbbell"], uni: true },
  { name: "Single-Leg RDL", category: "Lower body", pattern: "hinge", equipment: ["dumbbell"], uni: true },
  { name: "Step-Up", category: "Lower body", pattern: "lunge", equipment: ["dumbbell", "box"], uni: true },
  { name: "Hip Thrust", category: "Lower body", pattern: "hinge", equipment: ["barbell", "bench"] },
  { name: "Nordic Hamstring Curl", category: "Lower body", pattern: "hinge", equipment: ["partner"], tracking: "bodyweight_reps", unit: "reps", bw: 0.6 },
  { name: "Lateral Lunge", category: "Lower body", pattern: "lunge", equipment: ["dumbbell"], uni: true },
  { name: "Bench Press", category: "Upper body", pattern: "horizontal push", equipment: ["barbell", "bench"], notes: "Feet planted, shoulder blades pinned, bar to lower chest.", subs: ["Incline Dumbbell Press", "Push-Up"] },
  { name: "Incline Dumbbell Press", category: "Upper body", pattern: "horizontal push", equipment: ["dumbbell", "bench"] },
  { name: "Push-Up", category: "Upper body", pattern: "horizontal push", tracking: "bodyweight_reps", unit: "reps", bw: 0.64 },
  { name: "Pull-Up", category: "Upper body", pattern: "vertical pull", equipment: ["pull-up bar"], tracking: "bodyweight_reps", unit: "reps", bw: 1, subs: ["Chin-Up", "Inverted Row"] },
  { name: "Chin-Up", category: "Upper body", pattern: "vertical pull", equipment: ["pull-up bar"], tracking: "bodyweight_reps", unit: "reps", bw: 1 },
  { name: "Dumbbell Row", category: "Upper body", pattern: "horizontal pull", equipment: ["dumbbell", "bench"], uni: true },
  { name: "Inverted Row", category: "Upper body", pattern: "horizontal pull", equipment: ["rack", "barbell"], tracking: "bodyweight_reps", unit: "reps", bw: 0.6 },
  { name: "Overhead Press", category: "Upper body", pattern: "vertical push", equipment: ["barbell"] },
  { name: "Landmine Press", category: "Upper body", pattern: "vertical push", equipment: ["landmine"], uni: true },
  { name: "Face Pull", category: "Accessory", pattern: "horizontal pull", equipment: ["cable"] },
  { name: "Power Clean", category: "Olympic", pattern: "olympic", equipment: ["barbell", "platform"], notes: "Jump and shrug, fast elbows, catch in a quarter squat.", subs: ["Hang Clean", "Box Jump"] },
  { name: "Hang Clean", category: "Olympic", pattern: "olympic", equipment: ["barbell"], maxFrom: "Power Clean" },
  { name: "Push Press", category: "Olympic", pattern: "vertical push", equipment: ["barbell"] },
  { name: "Box Jump", category: "Plyometric", pattern: "jump", equipment: ["box"], tracking: "reps", unit: "reps", notes: "Land soft and tall; step down." },
  { name: "Broad Jump", category: "Plyometric", pattern: "jump", tracking: "reps", unit: "reps" },
  { name: "Single-Leg Hop", category: "Plyometric", pattern: "jump", tracking: "reps", unit: "reps", uni: true },
  { name: "Depth Jump", category: "Plyometric", pattern: "jump", equipment: ["box"], tracking: "reps", unit: "reps" },
  { name: "Med Ball Slam", category: "Plyometric", pattern: "rotation", equipment: ["medicine ball"], tracking: "reps", unit: "reps" },
  { name: "Med Ball Rotational Throw", category: "Plyometric", pattern: "rotation", equipment: ["medicine ball", "wall"], tracking: "reps", unit: "reps", uni: true },
  { name: "10-yd Sprint", category: "Speed", pattern: "sprint", tracking: "time", unit: "s", notes: "Full recovery between reps." },
  { name: "A-Skip", category: "Speed", pattern: "sprint", tracking: "distance", unit: "yd" },
  { name: "Pro Agility (5-10-5)", category: "Speed", pattern: "sprint", tracking: "time", unit: "s" },
  { name: "Plank", category: "Core", pattern: "anti-rotation", tracking: "time", unit: "s" },
  { name: "Side Plank", category: "Core", pattern: "anti-rotation", tracking: "time", unit: "s", uni: true },
  { name: "Dead Bug", category: "Core", pattern: "anti-rotation", tracking: "reps", unit: "reps" },
  { name: "Pallof Press", category: "Core", pattern: "anti-rotation", equipment: ["band"], tracking: "reps", unit: "reps", uni: true },
  { name: "Farmer Carry", category: "Conditioning", pattern: "carry", equipment: ["dumbbell"], tracking: "distance", unit: "yd" },
  { name: "Bear Crawl", category: "Conditioning", pattern: "carry", tracking: "distance", unit: "yd" },
  { name: "Sled Push", category: "Conditioning", pattern: "sprint", equipment: ["sled"], tracking: "distance", unit: "yd" },
  { name: "World's Greatest Stretch", category: "Mobility", tracking: "reps", unit: "reps", uni: true },
  { name: "Box Squat", category: "Lower body", pattern: "squat", equipment: ["barbell", "rack", "box"], maxFrom: "Back Squat" },
  { name: "Kettlebell Swing", category: "Lower body", pattern: "hinge", equipment: ["kettlebell"] },
  { name: "Reverse Lunge", category: "Lower body", pattern: "lunge", equipment: ["dumbbell"], uni: true },
  { name: "Glute Bridge", category: "Lower body", pattern: "hinge", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Single-Leg Calf Raise", category: "Lower body", equipment: ["box"], tracking: "reps", unit: "reps", uni: true },
  { name: "Tibialis Raise", category: "Accessory", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Copenhagen Plank", category: "Core", pattern: "anti-rotation", equipment: ["bench"], tracking: "time", unit: "s", uni: true },
  { name: "Dumbbell Bench Press", category: "Upper body", pattern: "horizontal push", equipment: ["dumbbell", "bench"] },
  { name: "Dumbbell Shoulder Press", category: "Upper body", pattern: "vertical push", equipment: ["dumbbell"] },
  { name: "Lat Pulldown", category: "Upper body", pattern: "vertical pull", equipment: ["cable"] },
  { name: "Seated Cable Row", category: "Upper body", pattern: "horizontal pull", equipment: ["cable"] },
  { name: "Band Pull-Apart", category: "Accessory", pattern: "horizontal pull", equipment: ["band"], tracking: "reps", unit: "reps" },
  { name: "Prone Y-T-W Raise", category: "Accessory", pattern: "horizontal pull", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Hang Snatch", category: "Olympic", pattern: "olympic", equipment: ["barbell"] },
  { name: "Trap Bar Jump", category: "Plyometric", pattern: "jump", equipment: ["trap bar"] },
  { name: "Vertical Jump", category: "Plyometric", pattern: "jump", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Lateral Bound", category: "Plyometric", pattern: "jump", equipment: [], tracking: "reps", unit: "reps", uni: true },
  { name: "Pogo Jump", category: "Plyometric", pattern: "jump", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Hurdle Hop", category: "Plyometric", pattern: "jump", equipment: ["mini hurdles"], tracking: "reps", unit: "reps" },
  { name: "Med Ball Chest Pass", category: "Plyometric", pattern: "horizontal push", equipment: ["medicine ball", "wall"], tracking: "reps", unit: "reps" },
  { name: "20-yd Sprint", category: "Speed", pattern: "sprint", equipment: [], tracking: "time", unit: "s" },
  { name: "Flying 10-yd Sprint", category: "Speed", pattern: "sprint", equipment: [], tracking: "time", unit: "s" },
  { name: "40-yd Sprint", category: "Speed", pattern: "sprint", equipment: [], tracking: "time", unit: "s" },
  { name: "Sled Sprint", category: "Speed", pattern: "sprint", equipment: ["sled"], tracking: "distance", unit: "yd" },
  { name: "B-Skip", category: "Speed", pattern: "sprint", equipment: [], tracking: "distance", unit: "yd" },
  { name: "Lateral Shuffle", category: "Speed", pattern: "sprint", equipment: [], tracking: "distance", unit: "yd" },
  { name: "L-Drill (3-Cone)", category: "Speed", pattern: "sprint", equipment: ["cones"], tracking: "time", unit: "s" },
  { name: "Hollow Hold", category: "Core", equipment: [], tracking: "time", unit: "s" },
  { name: "Bird Dog", category: "Core", pattern: "anti-rotation", equipment: [], tracking: "reps", unit: "reps", uni: true },
  { name: "Cable Chop", category: "Core", pattern: "rotation", equipment: ["cable"], tracking: "reps", unit: "reps", uni: true },
  { name: "Suitcase Carry", category: "Conditioning", pattern: "carry", equipment: ["dumbbell"], tracking: "distance", unit: "yd", uni: true },
  { name: "Bike Interval", category: "Conditioning", equipment: ["bike"], tracking: "time", unit: "s" },
  { name: "Rower Interval", category: "Conditioning", equipment: ["rower"], tracking: "time_distance", unit: "m" },
  { name: "90/90 Hip Switch", category: "Mobility", equipment: [], tracking: "reps", unit: "reps" },
  { name: "Ankle Rocker", category: "Mobility", equipment: [], tracking: "reps", unit: "reps", uni: true },
  { name: "Thoracic Rotation", category: "Mobility", pattern: "rotation", equipment: [], tracking: "reps", unit: "reps", uni: true },
];
