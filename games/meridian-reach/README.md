# Meridian Reach

A turn-based space strategy game for four asymmetric powers: the Terran Compact, the Vrass Brood, the Lumen Lattice and the Korr Syndicate. Chart the reach, settle it and take it, one turn at a time. Plays on phone and desktop.

![A game in progress](screenshot-game.png)

The whole game is one static page. It has no server, no build step and no tracking, and it loads nothing from other sites: the fonts and the 3D library are included.

## Publish it on GitHub Pages

1. Create a new public repository on GitHub, for example `meridian-reach`.
2. Choose **Add file → Upload files**, drag in everything from this folder (including the `fonts` and `vendor` folders), and commit.
3. Open **Settings → Pages**. Under **Build and deployment**, set **Source** to *Deploy from a branch*, choose the `main` branch and the `/ (root)` folder, and select **Save**.
4. After a minute or two the game is live at `https://<your-username>.github.io/meridian-reach/`.

Or from a terminal, inside this folder:

```sh
git init -b main
git add .
git commit -m "Meridian Reach"
git remote add origin https://github.com/<your-username>/meridian-reach.git
git push -u origin main
```

Then turn on Pages as in step 3.

The `.nojekyll` file is optional. It tells GitHub Pages to serve the files exactly as they are; the browser upload in step 2 may leave it out, and that's fine.

## What's in the folder

| File | What it is |
|---|---|
| `index.html` | The game |
| `vendor/three.min.js` | Three.js r128, which draws the 3D chart, with its licence |
| `fonts/` | Instrument Serif and Martian Mono, with their licences |
| `favicon.svg`, `apple-touch-icon.png` | Browser tab icon, and the icon for adding the game to a phone's home screen |
| `screenshot-*.png` | The pictures in this README (not needed by the game) |

## Good to know

- Saved games, settings and tutorial progress live in each browser's local storage. They stay on that device and that browser, and clearing the site's data removes them.
- An unfinished game shows up as **Continue** on the title screen.
- The chart is drawn in 3D by default. **Menu → 3D chart** switches to the classic flat chart, which is lighter on older devices; a device that can't draw 3D gets the flat chart automatically.
- To update the game later, replace `index.html` and commit. Pages republishes within a minute or two.

## Licences

Instrument Serif and Martian Mono are © their authors and used under the SIL Open Font License 1.1; the licence texts are in `fonts/`. Three.js is © the three.js authors and used under the MIT License; the licence text is in `vendor/`.
