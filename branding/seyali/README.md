# Seyali logo

Two hooks from Canoe's rings, set apart, in one colour at a time: sky blue (`#3FA9F5`) or gold (`#F2B33D`), with
ink (`#0E1A2B`) and white for one-colour use.

- `seyali-mark-*.svg`: the mark alone, in each colour.
- `app-icon-ios*.png`: the iPhone icon (light, dark and tinted), filled into the app at build time.
- `app-icon-macos.png`: the Mac icon on its rounded tile.
- `app-icon-windows.png`: the Windows tile; the ICO and logo PNG in `apps/windows/SeyaliAgent/Assets` come from it.

`render.mjs` makes all of these, plus the console's `logo.svg`, from one geometry. Run `node branding/seyali/render.mjs`
from the repo root after changing the logo, and commit the results.
