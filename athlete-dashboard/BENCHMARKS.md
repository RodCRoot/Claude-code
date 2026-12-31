# Benchmark plan

Each number gets up to three comparisons, always labelled with who the group is:

1. **The athlete's own baseline and goal.** Always the headline.
2. **Published norms.** Only when age, sex and test method fit. "Elite" means the 90th percentile, or the top of the table when it stops sooner. Never extrapolated.
3. **Teamwork percentile.** Same sex and level. Starts once 10 similar athletes have a result.

## Strength

Target: estimated front squat max of **1.4 x bodyweight**, for males and females (0.9 x at 12 and under, an assumption to confirm). Goblet squat counts until a front squat is logged. Estimated max = weight x (1 + reps / 30); one rep is the max itself. Above 10 reps it is labelled rough.

The 1.4 target has support. According to PubMed, trained elite youth soccer players reached these parallel front squats after about two years of lifting ([Keiner 2013](https://doi.org/10.1519/JSC.0b013e3182576fbf), 141 players):

| Group | Front squat x bodyweight |
|---|---|
| Under 13 | 0.9 ± 0.3 |
| Under 15 | 1.4 ± 0.2 |
| Under 17 | 1.6 ± 0.2 |
| Under 19 | 1.7 ± 0.2 |

These are long-trained soccer players. A strong high school athlete can clear 1.4 and still rank low here. The abstract does not state sex, so the dashboard uses it for boys only.

For girls, high school softball players averaged a 3-rep max of 1.06 ± 0.19 x bodyweight ([study of 34, PubMed](https://doi.org/10.70252/HFVL3714)). As a 1-rep max: 1.06 x (1 + 3/30) = 1.17. So 1.4 is about (1.40 − 1.17) / 0.21 = 1.1 standard deviations above that group: a strong target for girls.

## Power: which jump numbers matter

| Number | What it tells us | What to tell a parent | How far to trust it |
|---|---|---|---|
| Jump height | Total leg power | "How much power the legs make" | High |
| RSI modified | Height for the time taken | "How quickly they use that power. Games do not wait." | High |
| Time to takeoff | Whether height comes from a slower jump | "Are they jumping higher, or just taking longer?" | Good, read with height |
| Eccentric braking impulse | How they stop the drop | "The brakes before the gas" | Watch the trend only |
| Left/right difference | Whether one side does more | "A reason to look closer, not an injury prediction" | Moderate, repeat first |

- Jump height, RSI modified and phase times are reliable on Hawkin plates; asymmetry less so ([Čabarkapa 2025](https://consensus.app/papers/details/w:e7c62037-148e-4912-9bf2-19f7beab8890/?utm_source=claude_code)). Only 24 of 45 jump metrics held up in [Aničić 2023](https://consensus.app/papers/details/w:5d92bbe7-87b5-4e88-8110-7c9939c7b5c4/?utm_source=claude_code).
- Eccentric impulse was not reliable within a session in [Merrigan 2020](https://consensus.app/papers/details/w:7442bb1d-82c9-4158-b093-fae5aff4ea3e/?utm_source=claude_code).
- Differences of 5 to 15% usually do not raise injury risk ([Afonso 2025](https://consensus.app/papers/details/w:bcf5bbe5-f6c8-4a74-9e99-b43731d11b1b/?utm_source=claude_code)), and findings conflict ([Guan 2022](https://consensus.app/papers/details/w:5dc5d1c2-f637-48a3-9e4f-ab610645031e/?utm_source=claude_code)). The 10% flag means retest and look.
- Teamwork runs two jumps and keeps them apart. **Countermovement jump:** Hawkin plates, hands on hips, standardized. **Standing vertical:** OVR, arm swing. Arm swing adds height, so each has its own history, goal and norms.

**Spotting tiredness when height looks normal:** see [JUMP_FATIGUE.md](JUMP_FATIGUE.md).

**Growth:** more than 7.2 cm a year counted as fast, with more growth-related injuries, in [Monasterio 2023](https://consensus.app/papers/details/w:a8d22d33-d2dc-42b7-a373-745c9575f874/?utm_source=claude_code). The dashboard uses that line for its coach-only note.

## Jump momentum: power for bigger athletes

Body mass (kg) x takeoff speed (m/s). A lineman will not jump as high as a receiver, but moving more mass at speed takes a lot of power, and this gives credit for it. It is calculated from each force plate jump. It has no published norm here, only Teamwork's own percentile.

Read it next to jump height. A simulation study found it mostly reflects body size, and bodyweight alone predicted sprint momentum just as well ([McErlain-Naylor 2021](https://consensus.app/papers/details/w:5761c1fc-6fb6-408d-9ca3-ed02ceb5a9ce/?utm_source=claude_code)). A growing athlete's number rises without better jumping. So it is not a goal for everyone, and it is never ranked or shown on the gym TV.

## Strength for your size

Squat max divided by bodyweight is the main body-related number. In 492 elite youth soccer players, relative squat strength explained 45 to 53% of the differences in jumping and 30 m sprinting ([Keiner 2022](https://consensus.app/papers/details/w:48c01716-e506-4702-9d40-5e21dea9a446/?utm_source=claude_code)). That is a link, not proof that one causes the other. The message to athletes is always to get stronger, never to lose weight.

**Weight and lean mass are opt-in.** They show only when `body_opt_in` is `yes`, meaning the athlete and a parent agreed. They sit behind a tap on the athlete's own page. A 2026 review found the risk comes mostly from how results are communicated and the setting around them, and it recommends privacy and voluntary participation ([Lundberg 2026](https://consensus.app/papers/details/w:b8e048df-c571-45ae-8e3e-dac5758a99fc/?utm_source=claude_code)).

## Published norms in the dashboard

| Test | Group | Source |
|---|---|---|
| 10, 40, broad jump, standing vertical: football | 7,214 high school combine players | [PubMed](https://doi.org/10.70252/TNYF3746) |
| Softball | 34 high school players, small sample | [PubMed](https://doi.org/10.70252/HFVL3714) |
| Countermovement jump, hands on hips, to age 15 | Elite youth athletes | [PMC7425964](https://pmc.ncbi.nlm.nih.gov/articles/PMC7425964/) |
| Broad jump | General school-age youth in China | [PMC7925655](https://pmc.ncbi.nlm.nih.gov/articles/PMC7925655/) |
| RSI modified | 151 NCAA Division I athletes, one university | [PMC6315647](https://pmc.ncbi.nlm.nih.gov/articles/PMC6315647/) |

Tables with only an average and spread give approximate percentiles, marked "~".

## Tests we can now store

Change of direction (5-0-5 and pro agility), med ball throw, single-leg calf raise, 10-5 hops, 30-15 run, 2000 m row and clubhead speed. They show only when someone has a result. They have no published norms here yet, so they compare an athlete with themselves. Clubhead speed is never ranked under 18, and adults 30 and up are never ranked with teens or held to the 1.4 squat standard.

## Gaps

- No free, usable elite tables found for high school volleyball, baseball or basketball, or for high school RSI modified or braking impulse. The dashboard says so instead of guessing.
- Teamwork's own TeamBuildr, Hawkin and ZenPlanner results are **not in these benchmarks yet**. The weekly sync adds them.
- Believable top-speed ranges by age are assumptions in `CONFIG.sprint`.
