# Fruitcake 500

A 3D Christmas kart racer. Santa is on a wellness retreat, so a garden gnome, a rubber duck,
a haunted rocking chair, a marble bust, a horse and a rat race rocket sleighs for his job.

**Play:** double-click `index.html` in a desktop browser. It needs an internet connection the
first time, because three.js and the fonts load from a CDN.

| Do this | Keys |
| --- | --- |
| Drive | WASD or arrows (gamepad and touch also work) |
| Drift, then release for a boost | Hold Space in a turn |
| Use item | E or Shift |
| Reset / pause / mute | R / P / M |

`index.html` is the whole game. `models.js` and `textures.js` are embedded assets converted from
[Poly Haven](https://polyhaven.com) (CC0). Sound is synthesized; the tune is "Jingle Bells" (1857, public domain).
Add `?still` to the URL to load without starting the render loop (used for automated testing).
