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

### Captured diagrams and photos

Live text answers retain their existing Notes formatting. Up to four substantial visible image, SVG or canvas visuals within the assistant answer are captured as local raster attachments in the same node's Photos tab (SVGs rasterized at 3× with a 1600 px target minimum longest side and a 3200 px cap; raster fallback dimensions preserved up to 3200 px, subject to a 3,000,000 data-URL character limit per attachment; original raster files within the byte and decoded pixel limits may retain higher native dimensions). No new permissions or full-page screenshots are used. For image elements, the capture tries explicit original/lazy source attributes and responsive srcset candidates using normal browser fetch/CORS rules, retains the largest successfully decoded matching raster, and preserves its original bytes within the existing payload limit. Failed or oversized sources use the bounded raster fallback. The preview reports the saved pixel dimensions. Cross-origin/tainted media, inaccessible iframes and complex HTML-only diagrams may be skipped; attach those manually. Image-only responses are not yet supported. Late media uses the same turn fingerprint and does not overwrite edited notes or duplicate previously delivered photos. Regression fixture: serve the repository root using `python -m http.server 8000` and open `/chrome-extension/test/e2e/captured-photos-fixture.html`.

The photo preview defaults to Fit, including for small images; zoom is relative to this fit. SVG and canvas diagrams prefer lossless PNG. Large attachments may still be resized to stay within the size limit. Existing low-resolution attachments cannot recover detail; capture the original answer again in a new live turn.

Low-resolution bitmap captures (longest edge below 800px) may include a local enhanced PNG copy, up to 4× and capped at 1600px, using bicubic/high-quality canvas interpolation and bounded luminance sharpening. Original bytes are retained in the same attachment. The preview defaults to Enhanced when available and toggles to Original; the dimensions are explicitly labeled upscaled. This is conventional image processing, not AI super-resolution, and cannot recover missing source detail. Both copies share the existing combined per-photo data budget. Direct image-file links are also considered if present and accessible; normal page links are never opened. Existing captures are unchanged. Visual reads may take up to 2.8 seconds; text-only capture is unchanged.

### Rebuild a blurry diagram

Open a photo and choose Rebuild. Choose an editable example (firewall, CIA, NIST, service-model comparison, or custom flowchart), verify labels and connections against the original, and save a new 1800px-wide lossless PNG. Original is retained. Optional browser TextDetector reads text and suggests a known template only where supported; no third-party OCR dependency or external upload. This is a manual reconstruction, not automatic recognition of arbitrary diagram geometry. Use `node --test tests/diagram-rebuild.test.mjs` for parser and rendering-command checks. Website-only change; no extension update needed.

### Faithful visible diagram capture (1.4.0)
The template-based Rebuild control has been removed because it could produce unrelated diagrams. Existing photos are not deleted. If automatic capture gets a low-resolution preview, open the actual diagram at readable size on ChatGPT or Gemini, then click the extension icon and Capture visible diagram. Drag a rectangle around the diagram. The browser captures the visible pixels as a PNG and attaches only that crop to the latest successfully captured answer in that conversation; it never creates a new note or rewrites notes. Keep the AI tab visible and capture board unchanged. The activeTab permission is granted by opening the extension; there is no all-sites screenshot permission. The full screenshot stays in the extension worker, only the crop is sent to the board. If the source itself is blurred, a screenshot cannot restore missing detail. Automatic image capture remains unchanged.
