# Individual training inside one group session

**The idea.** Everyone does the same session. Each main slot has three versions, and each athlete gets the right one. The last 8 minutes are personal, but the group shares only two or three stations. The dashboard suggests. A coach decides.

Press **Team view**, then **Plan today's group**. Untick who is away, pick the lift and reps, and read it off the screen or download it. Coach the same way you do now.

## The session

| Slot | Level 1 | Level 2 | Level 3 |
|---|---|---|---|
| Power | Dumbbell snatch or box jump | Kettlebell jump, then trap bar jump | Hang high pull, then hang clean or snatch |
| Squat day | Goblet squat | Front squat | Front squat, heavier |
| Hinge day | Kettlebell deadlift | Trap bar deadlift | Trap bar deadlift, heavier |
| Assistance | Same for everyone, from your template | | |
| Last 8 minutes | Armor, extra strength, build muscle or conditioning | | |

Levels are set one slot at a time. Someone can be level 3 on squats and level 1 on power. Age never moves anyone up.

## Moving up

- **To level 2:** 6 sessions with us. For squats, a goblet squat of 50 lb (or about a third of bodyweight, if that is less) for 8 clean reps. For power, squats at level 2.
- **To level 3:** 24 sessions. For squats, a front squat max close to bodyweight. For power, the athlete should also want to learn the Olympic lifts.
- **Always:** a coach signs off on form, on two different days, under Coach only.
- **Hold:** pain, an open injury, more than 3 weeks away, or a fast growth stretch.

Olympic lifts are one good road to power, not the finish line. Studies found gains much like jump training ([review](https://doi.org/10.1007/s40279-021-01627-2)), and pulls without the catch may work as well ([review](https://doi.org/10.1007/s40279-015-0314-y)).

## The first weight

**With a recent result:** latest max ÷ (1 + (reps + 3) ÷ 30), rounded down to 5 lb. That leaves about 3 reps to spare. It never goes more than 10% over the last weight lifted, and drops 10% after 3 weeks away.

**With no result, use step-up sets.** Start light. Do 8 clean reps. If 4 or more were left, go up one step: 5 lb for a dumbbell or bell, 10 lb for a bar. Stop when about 3 are left, when form changes, or after 4 sets.

Why not a formula from bodyweight? We found none that has been tested for a beginner's first squat, hinge or press. New lifters also misjudge how many reps they have left, usually guessing too few ([study](https://doi.org/10.7717/peerj.4105)). So a coach watches.

**Going up:** when every set hits the top reps cleanly with about 2 left, add the smallest jump. Miss twice, drop 10%.

## The last 8 minutes

First match wins.

| What we see | What they get |
|---|---|
| Pain today or an open injury | "Talk to first." A coach changes the day. |
| Wants to jump higher or get faster, squat under our standard | Extra strength |
| Wants to jump higher or get faster, squat meets our standard | Armor. The extra jumps or sprints go in the power slot, while fresh |
| Wants muscle | Build muscle |
| Gets tired in games | Conditioning |
| Wants to feel better, or no goal yet | Armor, or extra strength if the squat is under our standard |

Study links below were read through PubMed.

**Armor** is our word for "correctives." Nothing is wrong with the athlete. It is chosen by sport, not by a movement screen, because screen scores do a poor job of predicting injuries ([review](https://doi.org/10.1136/bjsports-2016-096938)). The moves with the best support:

- Nordic curls: about half as many hamstring injuries ([review](https://doi.org/10.1136/bjsports-2018-100045)).
- Copenhagen planks: 41% lower risk of groin problems in men's soccer ([study](https://doi.org/10.1136/bjsports-2017-098937)).
- Shoulder work: 28% lower risk of shoulder problems in elite handball ([study](https://doi.org/10.1136/bjsports-2016-096226)).
- Calf raises: our judgement. We found no prevention study.

**The conditioning block** is 10 seconds at a moderate pace, 60 seconds easy, 6 rounds, based on Joel Jamieson's free tempo interval articles. To see if it works, retest with a heart rate strap. For HICT on the spin bike, sled or step ups, and for other intervals, see [CONDITIONING.md](CONDITIONING.md).

**Conditioning goes last.** In adults, adding it did not hurt strength or size but took a little off explosive gains, mostly in the same session ([review](https://doi.org/10.1007/s40279-021-01587-7)).

**Muscle.** Aim for about 5 to 10 hard sets per muscle a week. Food first, not supplements. Ten pounds of muscle takes months, not weeks.

## Finding out what matters most

The athlete answers four short questions, in private, every 8 weeks: the one thing to improve, the second, why, and how important it is.

If they pick conditioning, we ask one more: do you get tired in games, or do you want to change how your body looks or feels? Only coaches see that answer.

- **Adults** may pick "Lose body fat." They get lifting plus daily activity and food habits. A finisher alone does little.
- **Under 18, weight loss is never a goal here.** Some teens who try to lose weight develop an eating disorder, so pediatricians say to focus on healthy habits, not weight ([report](https://doi.org/10.1542/peds.2016-1649)). They get strength, activity, meals and sleep, with a parent involved. If you are worried about eating, point the family to a doctor or dietitian.

## Keeping it coachable

- Never more than 3 versions of a move.
- 3 last-block stations per coach, 2 once the group is over 12. Anyone who gets a second choice is marked "next time." The plan does not remember that for you yet.
- The screen warns above 10 athletes per coach with middle schoolers in the room, or 15 without. Those numbers come from a [2018 NSCA worksheet](https://www.nsca.com/globalassets/education/high-school-coaches-resources/site-evaluation-worksheet-digital8.5x11v4-july-2018.pdf) for schools.
- No more than 4 athletes per coach on Olympic lifts at once.

## What is judgement, not proof

The levels, session counts, 50 lb line, 3 reps to spare, station counts and 8 minutes are starting points. No study tested this exact system. Try it with one group for 8 weeks, note when you overrule it and why, and change the numbers under `PLAN` in `index.html`.

## Roster columns

In `athletes.csv`: `level_power`, `level_squat`, `level_hinge` (1 to 3), `focus` and `focus_2` (jump, speed, strength, muscle, engine, healthy, or lean for adults). Levels and goals typed on screen stay on that device, and win over the file.
