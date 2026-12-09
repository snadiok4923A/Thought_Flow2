# ThoughtFlow2 (SmartNote)

Mind-map note app — React + Vite frontend, gh-pages hosted at
[snadiok4923a.github.io/Thought_Flow2](https://snadiok4923a.github.io/Thought_Flow2/).

**AI Chat Capture** turns Q+A pairs from AI chat sites (ChatGPT, Gemini, Arena and
more) into mind-map nodes automatically — see **[AI_CAPTURE.md](AI_CAPTURE.md)**.

## Develop

```bash
npm install
npm run dev        # frontend → http://localhost:5173/Thought_Flow2/
cd server && npm install && npm start   # capture API → http://localhost:5001
```

## Deploy

`npm run deploy` builds and publishes to the `gh-pages` branch. The capture
backend is hosted separately (see AI_CAPTURE.md → "Hosting the capture API");
the frontend reads `VITE_CAPTURE_API_BASE` / `VITE_CAPTURE_TOKEN` at build time,
or you can change the API base at runtime in the panel's ⚙ Settings.

---

# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is enabled on this template. See [this documentation](https://react.dev/learn/react-compiler) for more information.

Note: This will impact Vite dev & build performances.

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Install AI Chat Capture from ThoughtFlow

Click the existing AI Chat Capture ON button after selecting a mind-map node. If the extension is missing, a setup dialog provides the ZIP and browser-specific unpacked installation steps. Extract the ZIP, enable Developer mode in the browser's extensions page, then select the `thoughtflow-capture` folder via Load unpacked. Keep the ThoughtFlow tab open; the extension connects automatically. If your browser does not inject the bridge into an already-open tab, save your work before refreshing and turn capture ON again.

`npm run dev` and `npm run build` generate `public/thoughtflow-capture.zip` automatically (the ZIP is not committed). It contains the direct-capture extension only, excludes tests, and uses blank legacy hosted API credentials. The existing hosted packaging command is unchanged. No store account or extra npm dependencies are needed.

Focused checks: `node --test tests/extension-setup.test.mjs`, `node chrome-extension/test/reload-repairs-ai-tabs.mjs`.

### Updating AI Chat Capture

Turning Chat Capture ON checks the installed extension against the manifest version in the deployed website. Older or legacy unversioned extensions see an optional update notice. Update Now downloads the latest ZIP. Extract and replace the contents of the existing unpacked extension folder, then click Reload in the browser's extensions page. Maybe Later continues if the extension is connected; older versions may not support newer capture features. No automatic filesystem replacement is possible from the website.

For every extension release, increment chrome-extension/manifest.json and deploy the website normally. The website and downloadable package use the same manifest version.

## Merge notes and saved mind maps

Select a destination node, click **Merge** beside the theme switch, confirm the destination, and choose Existing Note or Saved Mind Map. Choose an existing branch directly on the canvas (or select an exported ThoughtFlow JSON file in the compact toolbar panel), choose Right or Below, then click Merge Now. The panel stays near the top Merge button without blocking the canvas. Existing branches are moved, not copied, with their entire subtree intact. Saved files are attached as independent copies with fresh node IDs. Unrelated nodes keep their positions; the incoming branch is translated as a unit. Undo/Redo supports the merge. Root moves and circular connections are rejected. Current exports contain the tree, not the separate Imported Files workspace list or collapsed-node state.

Regression: `node --test tests/merge-mind-map.test.mjs`.

### Captured answer formatting

Current extension builds preserve semantic answer HTML (tables, headings, lists, emphasis, code and links) in captured Notes where the DOM provides it. Older extension payloads and unsupported rich content retain the complete plain-text fallback. Provider scripts, styles, interactive controls and unsafe links are not copied. Existing saved plain-text notes are not retroactively reconstructed.

For the browser DOM regression fixture, serve the repository root with `python -m http.server 8000`, then open `http://localhost:8000/chrome-extension/test/e2e/rich-format-fixture.html` and check all assertions. The direct capture ledger also has regression checks at `node chrome-extension/test/direct-turn-decision.mjs`.

### Photos and manual visual capture (1.4.1)

Automatic AI capture saves questions and rich-text answers (including tables, headings, lists and code) to Notes only. It no longer scans, fetches, rasterizes, upscales or automatically attaches answer images or diagrams. This also prevents late visual changes from resending a note. Legacy automatic photo payloads are ignored.

To add a diagram, open the original at readable size in ChatGPT or Gemini. After its answer has been automatically captured, click the extension icon and **Capture visible diagram**, then drag around the diagram. Only the selected region is saved as a lossless PNG in the latest matching captured node's Photos tab. This requires the same active AI conversation and board, and cannot create a new note or overwrite its text. The existing activeTab permission is used only for the user-initiated screenshot. The uncropped screenshot is not persisted or sent to the board.

Existing images (including old enhanced copies), the photo viewer, and manual Add Photo/Paste features are unchanged. Old photos are not removed. The source must be visibly readable; a screenshot cannot recover missing detail.

Regression checks: `node chrome-extension/test/manual-only-photos.mjs`, `node chrome-extension/test/diagram-region-crop.mjs`. For a rich-text/browser fixture, serve the repository root and open `/chrome-extension/test/e2e/captured-photos-fixture.html`.

### One-click diagram capture (1.4.2)

ChatGPT and Gemini have a small floating Capture button while capture is on. Visible substantial images, SVGs, canvases, iframes and explicit image-role blocks are detected without reading image bytes or saving photos. Hover over a diagram to outline it and show a Capture diagram badge; click the badge once after the matching answer has been captured. The original image click remains available for opening a full-size image. If exactly one eligible visible diagram is available, the floating button also captures it; if there are several, hover to choose. It pulses for available visuals and stops for successfully captured elements. Entire visual must be visible and unobstructed. The existing popup drag capture remains available for unsupported, clipped or complex diagrams. Only a user click requests a screenshot; nothing is automatically attached. Open the extension icon once per new tab/origin if the browser requires activeTab authorization. No new permissions. Screenshot quality is limited to visible rendered pixels. Only current-session delivered notes can receive the one-click capture. 
