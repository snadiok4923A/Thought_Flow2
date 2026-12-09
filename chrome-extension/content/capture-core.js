// Shared capture engine for the ThoughtFlow AI Capture extension.
// Platform-specific selectors live in selectors-chatgpt.js / selectors-gemini.js;
// this file only handles pairing, streaming/stability detection, baseline
// (no retro-capture), duplicate prevention and sending.
//
// Contract: globalThis.TF_SELECTORS = {
//   platform, label, isSupportedPage(), getConversationId(),
//   collectMessages(): [{role:'user'|'assistant', text, id}],
//   isStreaming(), probeStrategy?()
// }
//
// Diagnostics: every stage logs a short content-free event via TFDebug
// (console + chrome.storage ring buffer → popup "Diagnostics").

(function () {
  const SCAN_DEBOUNCE_MS = 200;
  const DEFAULT_STABILITY_MS = 2000;
  const SEEN_CAP = 600;
  const LIVE_INTENT_TTL_MS = 180000; // user input only, never chat history
  const LIVE_TURN_TTL_MS = 600000; // allow updates to one live answer
  const SUBMISSION_INTENT_TTL_MS = 120000; // for a new ChatGPT conversation URL
  // Web sessionStorage is scoped to this ChatGPT browser tab/origin and lives
  // across full document navigation; unlike JS variables, it survives the
  // transition from / to /c/<id>. Only a question fingerprint is stored.
  const CHATGPT_SEND_SESSION_KEY = "thoughtflow:chatgpt:recent-send:v1";
  // A platform that reports "generating" and then stops is a genuine
  // completion signal. Once the indicator goes idle, a short static window is
  // enough, instead of the conservative no-signal stability window.
  const COMPLETION_SETTLE_MS = 650;
  const COMPLETION_SIGNAL_TTL_MS = 15000;

  function dbg(event, detail) {
    try {
      globalThis.TFDebug.log(event, detail);
    } catch {
      console.info("[ThoughtFlow Capture]", event, detail || "");
    }
  }

  // Non-crypto fingerprint used only for client-side dedupe;
  // the backend re-hashes with SHA-256.
  function hash(str) {
    let h1 = 5381;
    let h2 = 52711;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = ((h1 << 5) + h1) ^ c;
      h2 = ((h2 << 5) + h2) ^ c;
    }
    return (h1 >>> 0).toString(36) + "-" + (h2 >>> 0).toString(36);
  }

  const normalize = (s) => String(s || "").replace(/\s+/g, " ").trim();

  // Stable turn identity: the same question at the same position in the same
  // conversation is ONE turn for its whole lifetime. DOM message ids are
  // remounted by the chat UIs and the answer grows while streaming, so neither
  // may be part of the identity — that used to create duplicate nodes and
  // stranded partial answers.
  function pairFingerprint(platform, convId, p) {
    return hash(
      [platform, convId || "", String(p.qOccurrence || 0), normalize(p.question)].join("\u0000")
    );
  }

  // A speaker heading ("ChatGPT said:") is interface chrome, never an answer.
  // Saving it produced notes with only the question and that label while the
  // real answer was still rendering — and a label never grows, so no update
  // could ever repair the note.
  const SPEAKER_LABEL_ONLY =
    /^(?:you|chatgpt|gemini|claude|assistant|user|model|ai)\s+said$/i;

  function isSpeakerLabelOnly(text) {
    return SPEAKER_LABEL_ONLY.test(normalize(text).replace(/[\s:]+$/, ""));
  }


  // Serialize semantic answer content, never the provider's raw page HTML.
  // DOM references remain local to the content script; only safe strings are
  // sent for an eligible LIVE reply. Plain text still owns turn identity.
  function richAnswer(roots, fallbackText, platform = "") {
    if (!roots?.length) return "";
    const allowed = new Set("p div span br hr h1 h2 h3 h4 h5 h6 strong b em i u s del strike sub sup mark blockquote ul ol li dl dt dd pre code table caption thead tbody tfoot tr th td a".split(" "));
    const drop = new Set("script style iframe object embed link meta base template form input textarea select button svg canvas video audio noscript".split(" "));
    const escape = (s) => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
    const normalizeCoverage = (s) => String(s || "").replace(/(?:chatgpt|gemini|assistant|model|you)\s+said\s*:/gi,"").replace(/\s+/g,"");
    const gemini = platform === "gemini";
    const coverage = normalizeCoverage(fallbackText);
    const tableRoles = { table: "table", rowgroup: "tbody", row: "tr", columnheader: "th", rowheader: "th", cell: "td", gridcell: "td" };
    const sourceSelector = 'source-inline-chip, source-chip, citation-chip, [class*="citation" i], [class*="source-chip" i], [data-test-id*="citation" i], [data-testid*="citation" i], [aria-label*="source" i]';
    function sourceLabel(node) {
      if (!gemini || !node.getClientRects?.().length) return "";
      const label = String(node.innerText || "").trim();
      if (!label || label.length > 300 || !coverage.includes(normalizeCoverage(label))) return "";
      if (/^(?:copy|copy code|copy table|show sources|sources|share|more|expand|collapse|like|dislike|regenerate|read aloud|listen)$/i.test(label)) return "";
      // Gemini source chips may be buttons, sometimes aria-hidden but visibly
      // rendered. Keep their visible label, never their interactive behavior.
      const marked = node.closest?.(sourceSelector);
      const domainLabel = /(?:^|[\s(])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[\/\s)]|$)/i.test(label);
      return marked || domainLabel ? label : "";
    }
    let chars = 0;
    let structured = false;
    function walk(node, depth = 0) {
      if (depth > 150 || ++chars > 100000) throw Error("rich content too large");
      if (node.nodeType === 3) return escape(node.nodeValue);
      if (node.nodeType !== 1) return "";
      const originalTag = String(node.localName || "").toLowerCase();
      if (node.hidden || node.matches?.(".sr-only, .visually-hidden, [role='toolbar'], [data-testid='copy-turn-action-button'], [data-testid='copy-code-button']")) return "";
      if (gemini && (originalTag === "button" || node.getAttribute("aria-hidden") === "true")) {
        const label = sourceLabel(node);
        if (label) return "<span>" + escape(label) + "</span>";
      }
      if (drop.has(originalTag) || node.getAttribute("aria-hidden") === "true") return "";
      // Gemini can use custom wrappers or accessible role-based tables.
      // Convert explicit semantics, not guessed columns from flattened text.
      const role = node.getAttribute("role") || "";
      const tag = gemini && !allowed.has(originalTag) && Object.hasOwn(tableRoles, role)
        ? tableRoles[role]
        : gemini && (originalTag === "div" || originalTag === "span") && Object.hasOwn(tableRoles, role)
          ? tableRoles[role] : originalTag;
      // Some providers show accessible MathML and visual math simultaneously.
      // Keep the readable TeX annotation once instead of duplicating glyphs.
      if (node.matches?.(".katex")) {
        const tex = node.querySelector("annotation[encoding='application/x-tex']")?.textContent;
        if (tex) { structured = true; return "<code>" + escape(tex) + "</code>"; }
      }
      let children = Array.from(node.childNodes || [], (child) => walk(child, depth + 1)).join("");
      if (!allowed.has(tag)) return children;
      if (/^(p|br|table|pre|code|h[1-6]|strong|b|em|i|ul|ol|blockquote|a|dl|hr)$/.test(tag)) structured = true;
      if (tag === "br" || tag === "hr") return "<" + tag + ">";
      let attrs = "";
      if (tag === "a") {
        const href = node.getAttribute("href") || "";
        try {
          const url = new URL(href, location.href);
          if (["http:","https:","mailto:"].includes(url.protocol)) attrs = ' href="' + escape(url.href) + '"';
        } catch { /* text remains */ }
      }
      if (tag === "td" || tag === "th" || tag === "ol" || tag === "li") {
        for (const key of tag === "ol" ? ["start"] : tag === "li" ? ["value"] : ["colspan","rowspan"]) {
          const value = node.getAttribute(key);
          if (value && /^\d{1,4}$/.test(value)) attrs += " " + key + '="' + value + '"';
        }
      }
      return "<" + tag + attrs + ">" + children + "</" + tag + ">";
    }
    try {
      const unique = Array.from(new Set(roots)).filter((root) => root?.nodeType === 1 &&
        !roots.some((other) => other !== root && other?.contains?.(root)));
      if (!unique.length) return "";
      const html = unique.map((root) => walk(root)).join("");
      if (!structured || !html || html.length > 500000) return "";
      // A partial/mismatched DOM snapshot is worse than the complete text.
      // Check coverage without whitespace (table cells render with different
      // tabs/newlines). Ignore common UI text and list numbering only.
      const template = document.createElement("template");
      template.innerHTML = html;
      const visible = normalizeCoverage(template.content.textContent);
      if (!visible) return "";
      // Require each meaningful source line in order. Browser innerText may
      // include list markers or standalone Copy controls; tolerate only those
      // presentation differences. Never accept a rich snapshot just because
      // its character count looks close to the complete answer.
      let cursor = 0;
      for (const line of String(fallbackText || "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^(?:copy|copy code|copy table|(?:chatgpt|gemini|assistant|model|you) said:?)$/i.test(trimmed)) continue;
        const exact = normalizeCoverage(trimmed);
        let offset = visible.indexOf(exact, cursor);
        let length = exact.length;
        if (offset < 0) {
          const withoutMarker = normalizeCoverage(trimmed.replace(/^(?:[•●▪◦*-]|\d+[.)])\s+/, ""));
          if (withoutMarker && withoutMarker !== exact) {
            offset = visible.indexOf(withoutMarker, cursor);
            length = withoutMarker.length;
          }
        }
        if (offset < 0) return "";
        cursor = offset + length;
      }
      return html;
    } catch { return ""; }
  }


  // Capture only visual content inside the current assistant response. Never
  // capture the whole tab, fetch arbitrary image URLs, or touch the clipboard.
  const PHOTO_LIMIT = 4;
  const PHOTO_DATA_LIMIT = 3000000;
  function photoOutputSize(tag,w,h){
    if(!Number.isFinite(w)||!Number.isFinite(h)||w<=0||h<=0)return null;
    const longest=Math.max(w,h);
    // Re-render vector artwork at high pixel density; never pretend upscaling
    // existing bitmap pixels adds detail.
    const target=tag==="svg"?Math.min(3200,Math.max(1600,longest*3)):Math.min(3200,longest);
    const scale=target/longest;
    return {width:Math.max(1,Math.round(w*scale)),height:Math.max(1,Math.round(h*scale))};
  }
  function answerVisuals(roots) {
    const found = [];
    const seen = new Set();
    const selector = "img, svg, canvas, iframe";
    function inspect(el, depth = 0) {
      if (!el || depth > 2 || seen.has(el) || found.length >= PHOTO_LIMIT) return;
      seen.add(el);
      if (el.closest?.('[role="toolbar"], .katex, .MathJax, [aria-hidden="true"], .sr-only, [hidden]')) return;
      const rect = el.getBoundingClientRect?.();
      if (!rect || rect.width < 120 || rect.height < 80) return;
      const tag = el.localName;
      if (tag === "iframe") {
        // Same-origin documents only. Cross-origin or sandboxed frames are
        // deliberately inaccessible; do not bypass browser isolation.
        try {
          const doc = el.contentDocument;
          if (doc && /^(?:about:blank|about:srcdoc|https?:)/.test(doc.URL)) {
            for (const child of doc.querySelectorAll(selector)) inspect(child, depth + 1);
          }
        } catch { /* inaccessible frame */ }
        return;
      }
      if (tag === "img" && (!el.complete || !el.naturalWidth || !el.naturalHeight)) return;
      if (tag === "img" && (el.naturalWidth < 120 || el.naturalHeight < 80)) return;
      if (tag === "svg" && el.closest?.("button, [role='button']")) return;
      if (tag === "canvas" && (!el.width || !el.height)) return;
      // A large SVG may contain smaller decorative SVGs; retain only the outer one.
      if (tag === "svg" && el.parentElement?.closest("svg")) return;
      let key;
      if (tag === "img") key = "img:" + (el.currentSrc || el.src) + ":" + el.naturalWidth + ":" + el.naturalHeight;
      else if (tag === "svg") key = "svg:" + hash(el.outerHTML || "") + ":" + rect.width + ":" + rect.height;
      else {
        try {
          const sample = el.ownerDocument.createElement("canvas");
          sample.width = 24; sample.height = 24;
          sample.getContext("2d").drawImage(el, 0, 0, 24, 24);
          key = "canvas:" + hash(sample.toDataURL()) + ":" + el.width + ":" + el.height;
        } catch { return; }
      }
      if (found.some(item => item.key === key)) return;
      found.push({ el, key, tag, width: rect.width, height: rect.height });
    }
    for (const root of roots || []) {
      if (root?.nodeType !== 1) continue;
      if (root.matches?.(selector)) inspect(root);
      for (const el of root.querySelectorAll?.(selector) || []) inspect(el);
    }
    return found;
  }

  // Make an inert SVG copy, preserving diagram colors/geometry but rejecting
  // external resources, scripting, foreignObject and interactive content.
  function safeDiagramSvg(el, width, height, outputWidth = width, outputHeight = height) {
    const clone = el.cloneNode(true);
    const originals = [el, ...el.querySelectorAll("*")];
    const copies = [clone, ...clone.querySelectorAll("*")];
    const allowed = new Set("svg g path rect circle ellipse line polyline polygon text tspan textpath defs marker lineargradient radialgradient stop clippath mask pattern symbol use title desc".split(" "));
    const styles = ["fill","fill-opacity","stroke","stroke-width","stroke-opacity","stroke-dasharray","stroke-linecap","stroke-linejoin","opacity","font-family","font-size","font-weight","font-style","text-anchor","dominant-baseline","color","visibility","display","background-color"];
    for (let i = 0; i < copies.length; i++) {
      const c = copies[i], original = originals[i];
      if (!allowed.has(c.localName.toLowerCase())) { c.remove(); continue; }
      for (const a of Array.from(c.attributes)) {
        const name = a.name.toLowerCase(), value = a.value.trim();
        if (name.startsWith("on") || name === "style" || name === "class" || name === "src" ||
            (name.endsWith("href") && !value.startsWith("#")) ||
            (/url\s*\(/i.test(value) && !/^url\(["']?#[\w:.-]+["']?\)$/i.test(value))) c.removeAttribute(a.name);
      }
      try {
        const style = original.ownerDocument.defaultView.getComputedStyle(original);
        for (const k of styles) {
          const v = style.getPropertyValue(k);
          if (v && !/url\s*\(|javascript:|expression\s*\(/i.test(v)) c.style.setProperty(k,v);
        }
      } catch { /* retain safe presentation attributes */ }
    }
    clone.setAttribute("xmlns","http://www.w3.org/2000/svg");
    clone.setAttribute("width",String(Math.round(outputWidth)));
    clone.setAttribute("height",String(Math.round(outputHeight)));
    if (!clone.hasAttribute("viewBox")) clone.setAttribute("viewBox","0 0 "+width+" "+height);
    return new XMLSerializer().serializeToString(clone);
  }

  function decodedImage(url, doc) {
    return new Promise(resolve => {
      const img = doc.createElement("img");
      const done = value => { clearTimeout(timer); img.onload = img.onerror = null; resolve(value); };
      const timer = setTimeout(() => done(null), 1000);
      img.onload = () => done(img);
      img.onerror = () => done(null);
      img.src = url;
    });
  }

  function parsePhotoSrcset(value, displayWidth=1) {
    const result=[];
    const input=String(value || "");
    let i=0;
    while(i<input.length && result.length<64){
      while(i<input.length && /[\s,]/.test(input[i]))i++;
      const start=i;
      while(i<input.length && !/\s/.test(input[i]))i++;
      let url=input.slice(start,i);
      if(!url)break;
      let descriptor="";
      if(/,$/.test(url))url=url.replace(/,+$/,"");
      else{
        const begin=i;
        while(i<input.length && input[i]!==",")i++;
        descriptor=input.slice(begin,i).trim();
      }
      const match=/^(\d+(?:\.\d+)?)(w|x)$/.exec(descriptor);
      if(!descriptor || (match && Number(match[1])>0)){
        const score=match?(match[2]==="w"?Number(match[1]):Number(match[1])*displayWidth):displayWidth;
        if(url)result.push({url,score});
      }
    }
    return result;
  }

  function photoSourceCandidates(el) {
    const doc=el.ownerDocument;
    const width=Math.max(1,el.getBoundingClientRect?.().width || el.naturalWidth || 1);
    const candidates=[];
    const seen=new Set();
    function add(raw,score){
      if(!raw||typeof raw!=="string"||raw.length>12000000)return;
      try{
        const url=new URL(raw,doc.baseURI);
        if(!["https:","http:","blob:","data:"].includes(url.protocol))return;
        if(url.protocol==="http:" && url.origin!==doc.location.origin)return;
        if(url.protocol==="data:" && !/^data:image\/(?:png|jpeg|webp);base64,/i.test(raw))return;
        if(url.username||url.password)return;
        if(seen.has(url.href))return;
        seen.add(url.href);
        candidates.push({url:url.href,score});
      }catch{}
    }
    // Only explicit image sources from the live answer, never guessed URLs,
    // generic link targets, page scripts, or hidden API endpoints.
    for(const key of ["data-original","data-full-src","data-original-src","data-fullsize-src","data-hires","data-src"]){
      add(el.getAttribute(key),100000);
    }
    const imageLink=el.closest?.("a[href]")?.getAttribute("href");
    if(imageLink){
      try{
        const direct=new URL(imageLink,doc.baseURI);
        if(/\.(?:png|jpe?g|webp)$/i.test(direct.pathname) || /^data:image\/(?:png|jpeg|webp);base64,/i.test(imageLink))add(imageLink,90000);
      }catch{}
    }
    const picture=el.parentElement?.localName==="picture"?el.parentElement:null;
    if(picture){
      for(const source of picture.querySelectorAll("source[srcset]")){
        const media=source.getAttribute("media"),type=source.getAttribute("type");
        if(media && !doc.defaultView.matchMedia(media).matches)continue;
        if(type && !/^image\/(?:png|jpeg|webp)$/i.test(type))continue;
        for(const x of parsePhotoSrcset(source.getAttribute("srcset"),width))add(x.url,x.score);
        break;
      }
    }
    for(const x of parsePhotoSrcset(el.getAttribute("srcset"),width))add(x.url,x.score);
    // Keep the actually displayed source as a fallback even when srcset
    // contains many alternatives.
    const current=el.currentSrc || el.src;
    add(el.getAttribute("src"),width);
    add(current,width);
    candidates.sort((a,b)=>b.score-a.score);
    const currentUrl=(()=>{try{return new URL(current,doc.baseURI).href;}catch{return "";}})();
    const currentCandidate=candidates.find(x=>x.url===currentUrl);
    return [...candidates.filter(x=>x.url!==currentUrl).slice(0,3),...(currentCandidate?[currentCandidate]:[])];
  }

  function rasterMime(bytes) {
    if(bytes.length>=8 && [137,80,78,71,13,10,26,10].every((b,i)=>bytes[i]===b))return "image/png";
    if(bytes.length>=3 && bytes[0]===255 && bytes[1]===216 && bytes[2]===255)return "image/jpeg";
    if(bytes.length>=12 && String.fromCharCode(...bytes.slice(0,4))==="RIFF" && String.fromCharCode(...bytes.slice(8,12))==="WEBP")return "image/webp";
    return "";
  }

  async function fetchPhotoBlob(candidate,doc,signal){
    // Existing browser access only: same-origin authentication, CORS for
    // public cross-origin images, no new host permission or privileged proxy.
    const parsed=new URL(candidate.url,doc.baseURI);
    const response=await fetch(parsed.href,{signal,credentials:parsed.origin===doc.location.origin?"same-origin":"omit",referrerPolicy:"no-referrer",redirect:"error"});
    if(!response.ok)return null;
    const maxBytes=9*1024*1024;
    const declared=Number(response.headers.get("content-length"));
    if(declared>maxBytes || !response.body){try{await response.body?.cancel();}catch{}return null;}
    const reader=response.body.getReader();
    const chunks=[];
    let length=0;
    try{
      while(true){
        const {done,value}=await reader.read();
        if(done)break;
        length+=value.byteLength;
        if(length>maxBytes){await reader.cancel();return null;}
        chunks.push(value);
      }
    }finally{reader.releaseLock();}
    const blob=new Blob(chunks);
    const mime=rasterMime(new Uint8Array(await blob.slice(0,12).arrayBuffer()));
    if(!mime || signal.aborted)return null;
    return new Blob([blob],{type:mime});
  }

  function originalPhotoDataUrl(blob){
    return new Promise(resolve=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(typeof reader.result==="string"?reader.result:"");
      reader.onerror=reader.onabort=()=>resolve("");
      reader.readAsDataURL(blob);
    });
  }

  async function bestOriginalPhoto(el){
    if(typeof createImageBitmap!=="function")return null;
    const controller=new AbortController();
    const completed=[];
    let closed=false;
    let timer;
    // All candidate reads share one short budget. A slow high-res source
    // cannot stall the normal capture pipeline or create a background queue.
    const work=photoSourceCandidates(el).map(async candidate=>{
      let bitmap;
      try{
        const blob=await fetchPhotoBlob(candidate,el.ownerDocument,controller.signal);
        if(!blob||closed)return;
        bitmap=await createImageBitmap(blob);
        if(closed || !bitmap.width || !bitmap.height || bitmap.width>8192 || bitmap.height>8192 || bitmap.width*bitmap.height>24000000)return;
        // Ignore a mismatched art-directed image or an unrelated lazy source.
        const sourceRatio=el.naturalWidth/el.naturalHeight;
        const ratio=bitmap.width/bitmap.height;
        if(Number.isFinite(sourceRatio) && Math.abs(Math.log(ratio/sourceRatio))>0.35)return;
        if(bitmap.width*bitmap.height<el.naturalWidth*el.naturalHeight)return;
        const url=blob.size<=Math.floor((PHOTO_DATA_LIMIT-64)*3/4)?await originalPhotoDataUrl(blob):"";
        if(closed)return;
        completed.push({bitmap,url:url.length<=PHOTO_DATA_LIMIT?url:"",mime:blob.type,width:bitmap.width,height:bitmap.height});
        bitmap=null;
      }catch{}finally{bitmap?.close();}
    });
    try{
      await Promise.race([Promise.allSettled(work),new Promise(resolve=>{timer=setTimeout(resolve,2000);})]);
    }finally{closed=true;clearTimeout(timer);controller.abort();}
    completed.sort((a,b)=>b.width*b.height-a.width*a.height || Number(!!b.url)-Number(!!a.url));
    const best=completed.shift()||null;
    for(const item of completed)item.bitmap.close();
    return best;
  }

  function enhancementSize(width,height){
    if(![width,height].every(n=>Number.isFinite(n)&&n>0))return null;
    const longest=Math.max(width,height);
    if(longest>=800)return null;
    const scale=Math.min(4,1600/longest);
    return {width:Math.max(1,Math.round(width*scale)),height:Math.max(1,Math.round(height*scale))};
  }

  function sharpenDiagramPixels(data,width,height){
    // Bounded unsharp mask on luminance only; preserve colors and alpha.
    // Radius 2 operates at the enlarged resolution, not on source glyphs.
    const source=new Uint8ClampedArray(data);
    const luminance=(i)=>(77*source[i]+150*source[i+1]+29*source[i+2])/256;
    for(let y=2;y<height-2;y++){
      for(let x=2;x<width-2;x++){
        const i=(y*width+x)*4;
        if(source[i+3]<250)continue;
        const neighbors=[i-8,i+8,i-width*8,i+width*8];
        if(neighbors.some(j=>source[j+3]<250))continue;
        const center=luminance(i);
        const mean=(luminance(neighbors[0])+luminance(neighbors[1])+luminance(neighbors[2])+luminance(neighbors[3]))/4;
        const edge=center-mean;
        if(Math.abs(edge)<3)continue;
        const correction=Math.max(-28,Math.min(28,edge*0.75));
        for(let c=0;c<3;c++)data[i+c]=source[i+c]+correction;
      }
    }
    return data;
  }

  function enhancedPhoto(photo,source,width,height,doc){
    const size=enhancementSize(width,height);
    if(!size || !photo?.url)return photo;
    try{
      const canvas=doc.createElement("canvas");
      canvas.width=size.width;canvas.height=size.height;
      const ctx=canvas.getContext("2d",{willReadFrequently:true});
      if(!ctx)return photo;
      ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality="high";
      ctx.drawImage(source,0,0,size.width,size.height);
      const pixels=ctx.getImageData(0,0,size.width,size.height);
      sharpenDiagramPixels(pixels.data,size.width,size.height);
      ctx.putImageData(pixels,0,0);
      const url=canvas.toDataURL("image/png");
      // Combined cap preserves existing per-photo message/storage budget.
      if(!url.startsWith("data:image/png;base64,")||photo.url.length+url.length>PHOTO_DATA_LIMIT)return photo;
      return {...photo,enhancedUrl:url};
    }catch{return photo;}
  }

  async function rasterPhoto(item) {
    const {el,tag} = item;
    const doc = el.ownerDocument;
    let image = el, temporary = null, original = null;
    try {
      // Keep original compressed bytes exactly when they fit. If the largest
      // available image is oversized, rasterize THAT bitmap rather than the
      // low-resolution preview. SVG/canvas retain their existing path.
      if(tag==="img"){
        original=await bestOriginalPhoto(el);
        if(original?.url){
          const extension=original.mime==="image/jpeg"?"jpg":original.mime==="image/webp"?"webp":"png";
          return enhancedPhoto({url:original.url,name:"Captured image."+extension},original.bitmap,original.width,original.height,doc);
        }
        if(original)image=original.bitmap;
      }
      const sourceW = tag === "img" ? original?.width || el.naturalWidth : tag === "canvas" ? el.width : item.width;
      const sourceH = tag === "img" ? original?.height || el.naturalHeight : tag === "canvas" ? el.height : item.height;
      const dimensions = photoOutputSize(tag,sourceW,sourceH);
      if (!dimensions) return null;
      const w = dimensions.width, h = dimensions.height;
      if (tag === "svg") {
        // Do not silently lose HTML labels embedded in complex SVG widgets.
        if (el.querySelector("foreignObject")) return null;
        const markup = safeDiagramSvg(el,item.width,item.height,w,h);
        if (markup.length > 500000) return null;
        temporary = URL.createObjectURL(new Blob([markup],{type:"image/svg+xml;charset=utf-8"}));
        image = await decodedImage(temporary,doc);
        if (!image) return null;
      }
      const canvas = doc.createElement("canvas");
      canvas.width=w; canvas.height=h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      // Provide a contrasting background for transparent dark/light diagrams.
      let bg = "transparent";
      if (tag === "svg" || tag === "canvas") {
        for (let p=el;p;p=p.parentElement) {
          const color=doc.defaultView.getComputedStyle(p).backgroundColor;
          if (color && color!=="transparent" && color!=="rgba(0, 0, 0, 0)") { bg=color; break; }
        }
      }
      if (bg !== "transparent") { ctx.fillStyle=bg; ctx.fillRect(0,0,w,h); }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(image,0,0,w,h);
      // Text-bearing diagrams use lossless PNG. For unusually large bitmap
      // photos, use high-quality WebP before sacrificing pixel dimensions.
      let url=canvas.toDataURL("image/png");
      if (url.length>PHOTO_DATA_LIMIT && tag==="img") url=canvas.toDataURL("image/webp",0.95);
      if (url.length>PHOTO_DATA_LIMIT) {
        for (const ratio of [0.85,0.7,0.55]) {
          const smaller=doc.createElement("canvas");
          smaller.width=Math.max(1,Math.round(w*ratio)); smaller.height=Math.max(1,Math.round(h*ratio));
          const smallCtx=smaller.getContext("2d");
          if(!smallCtx) break;
          smallCtx.imageSmoothingEnabled=true;
          smallCtx.imageSmoothingQuality="high";
          smallCtx.drawImage(canvas,0,0,smaller.width,smaller.height);
          url=smaller.toDataURL("image/png");
          if(url.length>PHOTO_DATA_LIMIT && tag==="img") url=smaller.toDataURL("image/webp",0.95);
          if(url.length<=PHOTO_DATA_LIMIT) break;
        }
      }
      if (!/^data:image\/(?:png|webp|jpeg);base64,[A-Za-z0-9+/=]+$/.test(url) || url.length>PHOTO_DATA_LIMIT) return null;
      const photo = { url, name: "Captured " + (tag==="img"?"image":"diagram") + "." + (url.startsWith("data:image/png")?"png":url.startsWith("data:image/jpeg")?"jpg":"webp") };
      return tag==="svg"?photo:enhancedPhoto(photo,canvas,w,h,doc);
    } catch { return null; } // CORS-tainted or unsupported visuals never block text capture.
    finally { if (temporary) URL.revokeObjectURL(temporary); original?.bitmap.close(); }
  }

  async function captureAnswerPhotos(visuals) {
    const photos = [];
    const tasks = (visuals || []).slice(0,PHOTO_LIMIT).map((item,index) => rasterPhoto(item).then(photo => {
      if (photo) photos[index] = photo;
    }).catch(()=>{}));
    let timer;
    try { await Promise.race([Promise.all(tasks),new Promise(resolve=>{timer=setTimeout(resolve,2800);})]); }
    finally { clearTimeout(timer); }
    return photos.filter(Boolean).slice(0,PHOTO_LIMIT);
  }

  function start(selectors) {
    if (!selectors || typeof selectors.collectMessages !== "function") return;
    if (!selectors.isSupportedPage()) return;

    // A legacy setting may still exist in chrome.storage.sync, but live-only
    // mode intentionally never replays a failed auto-capture later.
    const SEND_RETRY_COOLDOWN_MS = 30000;

    const state = {
      settings: { captureEnabled: true, stabilityMs: DEFAULT_STABILITY_MS },
      seen: new Set(),
      stats: new Map(), // fp -> { lastSig, stableSince }
      convId: null,
      baselineDone: false,
      submittedQuestions: [], // explicit ChatGPT send intent, for navigation only
      liveInputs: [], // current tab's typed prompts: hashes + baseline identities only
      liveTurns: new Map(), // only Q+A turns initiated while this capture was active
      oldTurnsLogged: new Set(),
      scanTimer: null,
      lastScanSig: "",
      waitingLogged: new Set(),
      inflight: new Set(), // sends awaiting a server response
      retryAfter: new Map(), // fp -> next short-lived retry in THIS active chat only
      deliveryAttempts: new Map(), // bounded, in-memory transient failures only
      sentAnswers: new Map(), // fp -> answer signature already delivered
      wakeTimer: null, // precise wake-up when the next settle/retry deadline is known
      sessionActive: true, // website panel armed via direct messaging (no polling)
      streaming: false, // previously observed streaming state (transition detection)
      completedAt: 0, // timestamp of the last streaming → idle transition
    };

    dbg("content-loaded", selectors.label + " @ " + location.host);

    // ---- seen list (client-side duplicate guard) ----
    chrome.storage.local.get(["tfSeen"], (r) => {
      (r.tfSeen || []).forEach((f) => state.seen.add(f));
      dbg("seen-list-loaded", state.seen.size + " fingerprints");
    });

    function remember(fp) {
      state.seen.add(fp);
      chrome.storage.local.set({ tfSeen: Array.from(state.seen).slice(-SEEN_CAP) });
    }

    // ---- settings ----
    chrome.storage.sync.get(
      { captureEnabled: true, stabilityMs: DEFAULT_STABILITY_MS, retryCooldownMs: SEND_RETRY_COOLDOWN_MS },
      (items) => {
        const wasEnabled = state.settings.captureEnabled;
        state.settings = items;
        dbg("settings", `enabled=${items.captureEnabled} stabilityMs=${items.stabilityMs}`);
        if (!wasEnabled && items.captureEnabled) {
          state.baselineDone = false;
          state.liveInputs = [];
          state.liveTurns.clear();
        } // Never import earlier conversations when capture is re-enabled
      }
    );
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      const before = state.settings.captureEnabled;
      if (changes.captureEnabled) state.settings.captureEnabled = changes.captureEnabled.newValue;
      if (changes.stabilityMs) state.settings.stabilityMs = changes.stabilityMs.newValue || DEFAULT_STABILITY_MS;
      if (changes.retryCooldownMs)
        state.settings.retryCooldownMs = changes.retryCooldownMs.newValue || SEND_RETRY_COOLDOWN_MS;
      if (before === false && state.settings.captureEnabled) {
        state.baselineDone = false;
        state.liveInputs = [];
        state.liveTurns.clear();
        state.deliveryAttempts.clear();
        state.retryAfter.clear();
        state.submittedQuestions = [];
        dbg("settings", "capture re-enabled → live questions only");
      }
    });

    // When ChatGPT sends the FIRST message in a new conversation, it often
    // changes from / to /c/<id> after the user hits Send. The URL switch
    // resets baselineDone; if the first scan sees a completed answer, it is
    // incorrectly treated as old history and silently skipped. Remember
    // only deliberate Send/Enter actions, and permit just the LAST matching
    // Q+A to bypass that initial baseline.
    function submissionKey(value) {
      return normalize(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    }

    // In a new ChatGPT conversation, navigation sometimes replaces the
    // entire document. Without this marker, the new content script sees the
    // first completed Q+A as "old history" and skips it during baselining.
    // A short-lived hash persists across that navigation in this SAME tab.
    function restoreSubmittedQuestion() {
      if (selectors.platform !== "chatgpt") return;
      try {
        const json = sessionStorage.getItem(CHATGPT_SEND_SESSION_KEY);
        if (!json) return;
        const entry = JSON.parse(json);
        const now = Date.now();
        if (!entry || typeof entry.key !== "string" || !entry.key ||
            !Number.isFinite(entry.at) || now < entry.at ||
            now - entry.at >= SUBMISSION_INTENT_TTL_MS ||
            // Reloading the SAME already-open chat is not a live Send.
            // Only / -> /c/<new-id> navigation may recover an outbound Send.
            (typeof entry.fromPath === "string" &&
              entry.fromPath === (location.pathname || "/"))) {
          sessionStorage.removeItem(CHATGPT_SEND_SESSION_KEY);
          return;
        }
        state.submittedQuestions.push({ key: entry.key, at: entry.at });
        dbg("submission-restored", "recent ChatGPT Send across navigation");
      } catch (error) {
        // Browsers with blocked web storage still use the current page's
        // in-memory Send marker, without affecting Gemini or other providers.
        dbg("submission-storage-unavailable", error?.name || "storage");
      }
    }

    function consumeSubmittedQuestion(question) {
      if (selectors.platform !== "chatgpt") return;
      const key = submissionKey(question);
      state.submittedQuestions = state.submittedQuestions.filter((x) => x.key !== key);
      try {
        const raw = sessionStorage.getItem(CHATGPT_SEND_SESSION_KEY);
        const data = raw ? JSON.parse(raw) : null;
        if (data?.key === key) sessionStorage.removeItem(CHATGPT_SEND_SESSION_KEY);
      } catch { /* web storage unavailable */ }
    }

    // Only fresh user-composed questions qualify for automatic capture.
    // Merely opening a historical thread or restoring it after reload cannot
    // authorize captures, even when messages arrive in several DOM batches.
    function registerLiveInput(question) {
      const raw = normalize(question);
      const key = submissionKey(raw);
      if (!state.settings.captureEnabled || !key) return;
      const now = Date.now();
      const { pairs } = collectPairs();
      const known = new Set(pairs.map((p) => pairFingerprint(selectors.platform, state.convId, p)));
      state.liveInputs = state.liveInputs.filter((i) => now - i.at < LIVE_INTENT_TTL_MS);
      state.liveInputs.push({ key, at: now, known });
      if (state.liveInputs.length > 12) state.liveInputs.shift();
    }

    // Same input signal is used on Gemini, ChatGPT, Claude, DeepSeek, etc.
    // Only an ephemeral key is retained in memory, not prompt/answer text.
    if (document.addEventListener) {
      document.addEventListener("input", (event) => {
        const el = event.target?.closest?.(
          'textarea, input:not([type="hidden"]), [contenteditable="true"], [role="textbox"]'
        );
        if (!el) return;
        registerLiveInput(el.value || el.innerText || el.textContent || "");
      }, true);
    }

    function liveTurnEligible(p, fp, idx, lastIdx, now) {
      const acceptedAt = state.liveTurns.get(fp);
      if (acceptedAt && now - acceptedAt <= LIVE_TURN_TTL_MS) return true;
      if (idx !== lastIdx) return false;
      const key = submissionKey(p.question);
      const intent = state.liveInputs.find((i) =>
        i.key === key && now >= i.at && now - i.at < LIVE_INTENT_TTL_MS &&
        !i.known.has(fp)
      );
      if (!intent) return false;
      // One typed question can unlock only ONE new turn. Its answer may
      // continue growing, but history in a different route cannot reuse it.
      state.liveInputs = state.liveInputs.filter((i) => i !== intent);
      for (const [turn, at] of state.liveTurns) {
        if (now - at > LIVE_TURN_TTL_MS || state.liveTurns.size > 64) {
          state.liveTurns.delete(turn);
        }
      }
      state.liveTurns.set(fp, now);
      dbg("live-turn", `q=${p.question.length}c platform=${selectors.platform}`);
      return true;
    }

    function markSubmittedQuestion(question) {
      const raw = normalize(question);
      const key = submissionKey(raw);
      if (!key || selectors.platform !== "chatgpt" || !state.settings.captureEnabled) return;
      registerLiveInput(raw);
      const now = Date.now();
      state.submittedQuestions = state.submittedQuestions
        .filter((item) => now - item.at < SUBMISSION_INTENT_TTL_MS);
      state.submittedQuestions.push({ key, at: now });
      if (state.submittedQuestions.length > 8) state.submittedQuestions.shift();
      dbg("submission-observed", `q=${raw.length}c`);
      try {
        sessionStorage.setItem(CHATGPT_SEND_SESSION_KEY,
          JSON.stringify({ key, at: now, fromPath: location.pathname || "/" }));
        dbg("submission-saved", "fingerprint persisted in this ChatGPT tab");
      } catch (error) {
        dbg("submission-storage-unavailable", error?.name || "storage");
      }
    }

    function isRecentlySubmitted(question, idx, lastIdx, now) {
      if (selectors.platform !== "chatgpt" || idx !== lastIdx) return false;
      const key = submissionKey(question);
      return !!key && state.submittedQuestions.some((item) =>
        item.key === key && now - item.at >= 0 &&
        now - item.at < SUBMISSION_INTENT_TTL_MS
      );
    }

    // User sends a message manually from ChatGPT using the Send button or
    // Enter. Capture BEFORE ChatGPT clears the composer. This also handles
    // Notes-originated requests, which explicitly mark intent before click.
    function readChatGPTComposer() {
      const el = document.querySelector?.(
        'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"], ' +
        '#prompt-textarea, [data-testid="composer-input"], .ProseMirror[contenteditable="true"]'
      );
      return el ? (el.value || el.innerText || el.textContent || "") : "";
    }

    if (selectors.platform === "chatgpt" && document.addEventListener) {
      document.addEventListener("click", (event) => {
        const send = event.target?.closest?.(
          'button[data-testid="send-button"], button[data-testid="composer-send-button"], ' +
          'button[aria-label="Send prompt"], button[aria-label="Send message"], button[aria-label="Send"], ' +
          'form[data-chatgpt-composer] button[type="submit"]'
        );
        if (send) markSubmittedQuestion(readChatGPTComposer());
      }, true);
      // The 2026 Chat/Work composer may use a form submit without any
      // legacy send-button identifier.
      document.addEventListener("submit", (event) => {
        if (event.target?.matches?.('form[data-chatgpt-composer]'))
          markSubmittedQuestion(readChatGPTComposer());
      }, true);
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing ||
            event.altKey || event.ctrlKey || event.metaKey) return;
        const inComposer = event.target?.closest?.(
          '#prompt-textarea, [data-testid="composer-input"], .ProseMirror[contenteditable="true"], ' +
          'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]'
        );
        if (inComposer) markSubmittedQuestion(readChatGPTComposer());
      }, true);
    }

    // Other platforms (Gemini, Claude, DeepSeek, …) have no dedicated submit
    // hook, so a question typed before this script finished starting used to
    // have no live intent and was silently treated as history. Register the
    // composer text at submit time as well as on input.
    function genericComposerText() {
      const el = document.querySelector?.(
        'textarea, [contenteditable="true"][role="textbox"], ' +
        '[contenteditable="true"], [role="textbox"]'
      );
      return el ? (el.value || el.innerText || el.textContent || "") : "";
    }

    if (selectors.platform !== "chatgpt" && document.addEventListener) {
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing ||
            event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.target?.closest?.('textarea, [contenteditable="true"], [role="textbox"]')) {
          const text = genericComposerText();
          if (text) registerLiveInput(text);
        }
      }, true);
      document.addEventListener("click", (event) => {
        const send = event.target?.closest?.(
          'button[type="submit"], [data-testid*="send" i], [aria-label*="send" i]'
        );
        if (!send) return;
        const text = genericComposerText();
        if (text) registerLiveInput(text);
      }, true);
    }

    // ---- pairing: user → assistant, in document order ----
    // One assistant reply can be rendered as several rows (a markdown body plus
    // a separate code block, or a turn re-mounted in parts). Keeping only the
    // last row truncated the saved answer — merge the rows instead.
    function mergeAssistantText(previous, next) {
      const aRaw = String(previous || "");
      const bRaw = String(next || "");
      if (!aRaw.trim()) return bRaw;
      if (!bRaw.trim()) return aRaw;
      const a = aRaw.trim();
      const b = bRaw.trim();
      if (a === b) return aRaw;
      if (a.includes(b)) return aRaw; // shorter re-render of the same body
      if (b.includes(a)) return bRaw; // the same body grew in place
      return a + "\n\n" + b; // reply split across containers
    }

    function collectPairs() {
      const msgs = selectors.collectMessages().filter((m) => m && m.text);
      const pairs = [];
      // Occurrence of an identical question within the conversation keeps
      // repeated questions separate while staying stable under virtualization.
      const occurrences = new Map();
      let cur = null;
      const finish = () => {
        if (cur && cur.question && cur.answer) pairs.push(cur);
        cur = null;
      };
      for (const m of msgs) {
        if (m.role === "user") {
          finish();
          const qKey = normalize(m.text).toLowerCase();
          const occurrence = occurrences.get(qKey) || 0;
          occurrences.set(qKey, occurrence + 1);
          cur = { question: m.text, qid: m.id || "", answer: "", aid: "", qOccurrence: occurrence, richRoots: [], mediaRoots: [] };
        } else if (m.role === "assistant" && cur) {
          const previous = cur.answer;
          const merged = mergeAssistantText(previous, m.text);
          const roots = Array.isArray(m.richRoots) ? m.richRoots : [];
          if (!previous || merged === m.text && merged !== previous) cur.richRoots = roots.slice();
          else if (merged !== previous) cur.richRoots = [...cur.richRoots, ...roots];
          else if (merged === m.text && !cur.richRoots.length) cur.richRoots = roots.slice();
          cur.mediaRoots.push(...(Array.isArray(m.mediaRoots) ? m.mediaRoots : roots));
          cur.answer = merged;
          cur.aid = m.id || "";
        }
      }
      finish();
      return { pairs, msgCount: msgs.length };
    }

    function shortLiveRetry(fp, reason) {
      // A brief website render/reload can reject a valid LIVE Q+A as "busy"
      // or time out. Dropping it forever is incorrect, but storing history
      // for later replay violates live-only mode. Retry only in this active
      // tab (at most twice, within 20 seconds), never to disk.
      const retryable = new Set(["busy", "bridge-timeout", "app-timeout",
        "bridge-unavailable", "error"]);
      if (!retryable.has(reason)) return false;
      const now = Date.now();
      const attempt = state.deliveryAttempts.get(fp) || { count: 0, firstAt: now };
      if (attempt.count >= 2 || now - attempt.firstAt > 20000) return false;
      attempt.count++;
      state.deliveryAttempts.set(fp, attempt);
      state.retryAfter.set(fp, now + 1200);
      dbg("live-retry", `${reason} attempt=${attempt.count}/2`);
      return true;
    }

    function send(pair, fp, convId) {
      // Never mark a pair as "seen" before the server durably accepts (or
      // queues, or definitively rejects) it — otherwise a transient drop
      // (website panel OFF, network blip) would lose the answer forever.
      state.inflight.add(fp);
      const signature = pair.answerSig;
      const settle = (resp) => {
        state.inflight.delete(fp);
        const err = chrome.runtime.lastError;
        if (err) {
          // Lost runtime channels after extension reload should not replay
          // older chats. No persistent retry is attempted.
          remember(fp);
          state.deliveryAttempts.delete(fp);
          dbg("live-drop", (err.message || "runtime error") + " — no backlog retry");
          return;
        }
        if (!resp) {
          remember(fp);
          dbg("live-drop", "background did not respond — no backlog retry");
          return;
        }
        if (resp.drop) {
          if (shortLiveRetry(fp, resp.reason)) return;
          state.deliveryAttempts.delete(fp);
          if (resp.reason === "auth" || resp.reason === "invalid") {
            // Permanent (bad token / bad payload) — never retry, but don't loop either.
            remember(fp);
            dbg("send-dropped", `${resp.reason} (permanent — not retrying)`);
          } else {
            // Live-only: nothing is queued for later replay. Forget the turn
            // instead of marking it seen, so re-asking the same question after
            // the panel comes back is not silently skipped.
            state.liveTurns.delete(fp);
            state.retryAfter.delete(fp);
            dbg("live-drop", (resp.reason || "unavailable") + " — no backlog retry");
          }
          return;
        }
        remember(fp);
        state.deliveryAttempts.delete(fp);
        state.retryAfter.delete(fp);
        state.sentAnswers.set(fp, signature || hash(normalize(pair.answer) + (pair.answerHtml ? "\u0001" + pair.answerHtml : "")));
        consumeSubmittedQuestion(pair.question);
        if (resp.queued) dbg("send-ok", "queued (API offline)");
        else if (resp.duplicate) dbg("send-ok", "duplicate");
        else dbg("send-ok", "accepted");
      };
      const payload = {
        source: selectors.platform,
        conversationId: convId || "",
        question: pair.question,
        answer: pair.answer,
        ...(pair.answerHtml ? { answerHtml: pair.answerHtml } : {}),
        messageIds: [pair.qid, pair.aid].filter(Boolean),
        fingerprint: fp,
        // direction + parentNodeId are intentionally omitted: the server fills
        // them from the website session (panel/popup), which owns that state.
      };
      dbg("send", `q=${pair.question.length}c a=${pair.answer.length}c fp=${fp}`);
      const dispatch = () => {
        if (!state.sessionActive || !state.settings.captureEnabled || state.convId !== convId || !state.liveTurns.has(fp)) {
          state.inflight.delete(fp);
          return;
        }
        try {
          chrome.runtime.sendMessage({ type: "TF_TRY_SEND", payload }, settle);
      } catch {
        state.inflight.delete(fp);
        remember(fp);
        dbg("live-drop", "extension reloading — no backlog retry");
        }
      };
      if (pair.visuals?.length) {
        // Bounded asynchronous media extraction; the existing text-only path
        // stays synchronous and inaccessible visuals never prevent capture.
        captureAnswerPhotos(pair.visuals).then(photos => {
          if (photos.length) payload.photos = photos;
          dispatch();
        }, dispatch);
      } else dispatch();
    }

    function tick() {
      try {
        if (!selectors.isSupportedPage()) return;

        // Capture stopped by the website: do no work at all until re-armed.
        if (!state.sessionActive) return;

        // Conversation switch (or first load) → baseline the existing thread so
        // old conversations are never retro-captured.
        const convId = selectors.getConversationId() || "";
        if (state.convId === null) {
          state.convId = convId;
          state.baselineDone = false;
        } else if (convId !== state.convId) {
          dbg("conversation-switch", (state.convId || "(new)") + " → " + (convId || "(new)"));
          state.convId = convId;
          state.baselineDone = false;
          state.stats.clear();
          state.sentAnswers.clear();
          state.liveTurns.clear();
          state.deliveryAttempts.clear();
          state.retryAfter.clear();
          state.oldTurnsLogged.clear();
        }

        const { pairs, msgCount } = collectPairs();
        const streaming = selectors.isStreaming();
        // Completion detection: a true → false transition is the platform
        // saying "this answer is finished". Recorded so the settle window can
        // be short and still safe.
        if (state.streaming && !streaming) {
          state.completedAt = Date.now();
          dbg("stream-complete", "answer finished streaming — settling");
        }
        state.streaming = streaming;
        const enabled = state.settings.captureEnabled;
        // Conservative window used when NO completion signal was observed
        // (e.g. an answer that rendered in one piece, or an indicator ChatGPT
        // removed between sections). Do not capture a tiny early fragment
        // while the full answer may still be pending. When the platform does
        // signal completion, the shorter completion deadline below applies.
        // Gemini and other platforms keep their existing settings.
        const baseStabilityMs = state.settings.stabilityMs || DEFAULT_STABILITY_MS;
        const stabilityMs = selectors.platform === "chatgpt"
          ? Math.max(8000, baseStabilityMs)
          : baseStabilityMs;
        const now = Date.now();

        // Throttled scan heartbeat — only when the observable state changes.
        const strategy = selectors.probeStrategy ? selectors.probeStrategy() : "-";
        const scanSig = `${msgCount}|${pairs.length}|${streaming}|${enabled}|${strategy}`;
        if (scanSig !== state.lastScanSig) {
          state.lastScanSig = scanSig;
          dbg("scan", `msgs=${msgCount} pairs=${pairs.length} streaming=${streaming} capture=${enabled} strategy=${strategy}`);
        }

        // An empty conversation has no existing Q+A pairs to baseline.
        // Without this, the first newly completed exchange is lost.
        if (!pairs.length) {
          state.baselineDone = true;
          return;
        }

        const lastIdx = pairs.length - 1;

        pairs.forEach((p, idx) => {
          // A common ChatGPT false-positive is a one-word assistant fragment
          // that merely echoes the question ("Another" → "another") while
          // a multi-part response is still rendering. Don't mark it seen,
          // and don't create a node until meaningful assistant text appears.
          if (selectors.platform === "chatgpt" &&
              normalize(p.question).toLowerCase() === normalize(p.answer).toLowerCase() &&
              p.answer.length <= 160) {
            dbg("answer-echo-wait", `q=${p.question.length}c a=${p.answer.length}c`);
            return;
          }
          // The assistant container can exist before its body renders, with
          // only ChatGPT's speaker heading inside. That is not an answer:
          // wait for real text instead of saving a question-only note.
          if (!normalize(p.answer) || isSpeakerLabelOnly(p.answer)) {
            dbg("answer-label-wait", `q=${p.question.length}c a=${p.answer.length}c`);
            return;
          }
          const fp = pairFingerprint(selectors.platform, state.convId, p);
          const submittedNow = isRecentlySubmitted(p.question, idx, lastIdx, now);
          const fpWasLive = state.liveTurns.has(fp);
          const live = submittedNow || liveTurnEligible(p, fp, idx, lastIdx, now);
          if (!enabled) return;
          if (!live) {
            if (idx === lastIdx && !state.oldTurnsLogged.has(fp)) {
              state.oldTurnsLogged.add(fp);
              dbg("history-ignored", `q=${p.question.length}c — no live input`);
            }
            return; // do not store or retry historical Q+A
          }
          if (!fpWasLive) state.liveTurns.set(fp, now);
          p.answerHtml = richAnswer(p.richRoots, p.answer, selectors.platform);
          p.visuals = answerVisuals(p.mediaRoots);
          const visualSig = p.visuals.map(v => v.key).join("\u0001");
          const answerSig = hash(normalize(p.answer) + (p.answerHtml ? "\u0001" + p.answerHtml : "") + (visualSig ? "\u0002" + visualSig : ""));
          p.answerSig = answerSig;
          const sentSig = state.sentAnswers.get(fp);
          if (state.seen.has(fp)) {
            // An answer that grew after an earlier capture is the SAME turn,
            // not a new one: resend it (once settled) so the app updates its
            // existing node rather than creating a duplicate.
            if (!sentSig || sentSig === answerSig) {
              state.stats.delete(fp);
              return;
            }
          }
          // A send is already in flight for this pair — wait for its response.
          if (state.inflight.has(fp)) return;
          // Last attempt dropped (transient) — wait for the cooldown to expire.
          const retryAt = state.retryAfter.get(fp);
          if (retryAt && now < retryAt) return;
          if (retryAt && now >= retryAt) state.retryAfter.delete(fp);

          const sig = hash(normalize(p.question) + "\u0001" + answerSig);
          let st = state.stats.get(fp);
          if (!st || st.lastSig !== sig) {
            const first = !st;
            st = { lastSig: sig, stableSince: now };
            state.stats.set(fp, st);
            if (first && p.answer) {
              dbg("answer-seen", `q=${p.question.length}c a=${p.answer.length}c (waiting for completion)`);
            }
          }

          // Settled = text unchanged for stabilityMs AND (not streaming OR
          // text static for 3× stabilityMs — a stuck streaming indicator
          // can never block capture forever).
          const stableFor = now - st.stableSince;
          const stuckStreaming = streaming && stableFor >= stabilityMs * 3;
          // Completion-triggered settle: the platform already declared the
          // answer finished, so a short static window is enough. Any extra
          // token moves stableSince forward and the answer is delivered again
          // as an UPDATE to the same node. Without a completion signal the
          // conservative window stays (never truncate a silent answer).
          const freshCompletion = !streaming && state.completedAt > 0 &&
            now - state.completedAt < COMPLETION_SIGNAL_TTL_MS;
          const completionDeadline = freshCompletion
            ? Math.max(st.stableSince, state.completedAt) + Math.min(stabilityMs, COMPLETION_SETTLE_MS)
            : Infinity;
          st.deadline = streaming
            ? st.stableSince + stabilityMs * 3
            : Math.min(st.stableSince + stabilityMs, completionDeadline);
          const settled = now >= st.deadline;

          // A freshly typed question is the ONLY automatic exception to the
          // conversation baseline. Streaming old history does not count as live.
          if (!state.baselineDone && !live) return;

          if (settled) {
            state.stats.delete(fp);
            if (streaming && stuckStreaming) dbg("streaming-override", "indicator stuck — text static, capturing");
            send(p, fp, state.convId);
          }
          // else: still streaming or text still changing → wait.
        });

        state.baselineDone = true;

        // Wake the scanner exactly when the least-settled pair (or the next
        // cooldown-retry) could be due — instead of waiting for the next
        // random DOM mutation or the 3 s safety interval on a quiet page.
        let wakeIn = Infinity;
        for (const st of state.stats.values()) {
          const target = typeof st.deadline === "number"
            ? st.deadline
            : st.stableSince + stabilityMs;
          const remaining = target - now;
          if (remaining < wakeIn) wakeIn = remaining;
        }
        for (const t of state.retryAfter.values()) {
          const remaining = t - now;
          if (remaining >= 0 && remaining < wakeIn) wakeIn = remaining;
        }
        if (Number.isFinite(wakeIn)) {
          const delay = Math.max(60, Math.min(wakeIn + 40, 4000));
          if (state.wakeTimer) clearTimeout(state.wakeTimer);
          state.wakeTimer = setTimeout(() => {
            state.wakeTimer = null;
            tick();
          }, delay);
        }
      } catch (e) {
        dbg("scan-error", (e && e.message) || "DOM error");
      }
    }

    function schedule() {
      if (state.scanTimer) clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        tick();
      }, SCAN_DEBOUNCE_MS);
    }

    // ---- Direct session control (website panel ⇄ background) -----------------
    // Event-driven, no polling: the background pushes the panel state the
    // moment it changes. ON re-opens the conversation baseline so the very
    // next submitted question is a live turn (even one typed before enabling),
    // while old history still never qualifies. OFF stops all work instantly.
    function applySession(active) {
      const next = active !== false;
      if (next === state.sessionActive) return { ok: true, active: next };
      state.sessionActive = next;
      state.baselineDone = false;
      state.stats.clear();
      state.retryAfter.clear();
      state.deliveryAttempts.clear();
      state.completedAt = 0;
      if (!next) {
        cancelDiagramPicker?.();
        // OFF: forget typed intents so nothing is delivered after the user
        // stopped capture.
        state.liveInputs = [];
        state.liveTurns.clear();
        dbg("session-paused", "live capture off");
      } else {
        dbg("session-active", "live capture armed");
        tick();
      }
      return { ok: true, active: next };
    }


    let cancelDiagramPicker=null;
    function pickDiagramRegion(token){
      if(!state.sessionActive||!state.settings.captureEnabled||selectors.isStreaming())return {ok:false,reason:"Turn capture ON and wait for the reply."};
      const conv=selectors.getConversationId()||"";
      if(conv!==state.convId)return {ok:false,reason:"Open the captured conversation."};
      const {pairs}=collectPairs(),pair=pairs[pairs.length-1];
      if(!pair)return {ok:false,reason:"No captured answer found."};
      const fp=pairFingerprint(selectors.platform,conv,pair);
      if(!state.sentAnswers.has(fp)||state.inflight.has(fp))return {ok:false,reason:"Capture a new answer first."};
      cancelDiagramPicker?.();
      const host=document.createElement("div");
      Object.assign(host.style,{position:"fixed",inset:"0",zIndex:"2147483647",cursor:"crosshair",touchAction:"none"});
      const shadow=host.attachShadow({mode:"closed"}),guide=document.createElement("div"),box=document.createElement("div");
      Object.assign(guide.style,{position:"absolute",top:"10px",left:"50%",transform:"translateX(-50%)",background:"#18181b",color:"#fff",font:"14px system-ui",padding:"10px 14px",border:"1px solid #a855f7",borderRadius:"8px",maxWidth:"90vw",pointerEvents:"none"});
      guide.textContent="Drag around the actual diagram · attaches to latest captured answer · Esc cancels";
      Object.assign(box.style,{position:"absolute",border:"2px solid #a855f7",background:"rgba(168,85,247,.12)",boxSizing:"border-box",pointerEvents:"none",display:"none"});
      shadow.append(guide,box);document.documentElement.append(host);
      let start=null,closed=false,timer;
      function clean(){
        if(closed)return;closed=true;clearTimeout(timer);host.remove();
        window.removeEventListener("keydown",key,true);window.removeEventListener("resize",clean);
        document.removeEventListener("visibilitychange",visibility);cancelDiagramPicker=null;
      }
      function visibility(){if(document.hidden)clean();}
      function key(e){if(e.key==="Escape"){e.preventDefault();e.stopPropagation();clean();}}
      function bounds(e){return {x:Math.min(start.x,e.clientX),y:Math.min(start.y,e.clientY),width:Math.abs(start.x-e.clientX),height:Math.abs(start.y-e.clientY)};}
      function toast(message){
        const el=document.createElement("div");el.textContent=message;
        Object.assign(el.style,{position:"fixed",top:"12px",left:"50%",transform:"translateX(-50%)",zIndex:"2147483647",background:"#18181b",color:"#fff",padding:"12px",border:"1px solid #a855f7",borderRadius:"8px",font:"14px system-ui",maxWidth:"90vw"});
        document.documentElement.append(el);setTimeout(()=>el.remove(),4500);
      }
      host.addEventListener("pointerdown",e=>{if(e.button!==0)return;e.preventDefault();e.stopPropagation();start={x:e.clientX,y:e.clientY};host.setPointerCapture(e.pointerId);});
      host.addEventListener("pointermove",e=>{if(!start)return;const r=bounds(e);Object.assign(box.style,{display:"block",left:r.x+"px",top:r.y+"px",width:r.width+"px",height:r.height+"px"});});
      host.addEventListener("pointercancel",clean);
      host.addEventListener("pointerup",async e=>{
        if(!start)return;e.preventDefault();e.stopPropagation();
        const rect=bounds(e),viewport={width:innerWidth,height:innerHeight};
        clean();if(rect.width<32||rect.height<32){toast("Select a larger diagram area.");return;}
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        if(document.hidden||!state.sessionActive||!state.settings.captureEnabled||(selectors.getConversationId()||"")!==conv){toast("Capture cancelled: page changed.");return;}
        try{
          const result=await chrome.runtime.sendMessage({type:"TF_CROP_DIAGRAM_REGION",token,rect,viewport,turn:{
            source:selectors.platform,conversationId:conv,question:pair.question,answer:pair.answer,
            messageIds:[pair.qid,pair.aid].filter(Boolean),fingerprint:fp
          }});
          toast(result?.ok?(result.duplicate?"Diagram already attached.":"Original diagram attached to Photos."):"Could not attach: "+(result?.reason||"no response"));
        }catch{toast("Diagram capture failed. Reload the extension.");}
      });
      window.addEventListener("keydown",key,true);window.addEventListener("resize",clean);document.addEventListener("visibilitychange",visibility);
      cancelDiagramPicker=clean;timer=setTimeout(clean,55000);
      return {ok:true};
    }

    function reportReady() {
      return {
        ready: true,
        platform: selectors.platform,
        active: state.sessionActive,
        streaming: (() => { try { return !!selectors.isStreaming(); } catch { return false; } })(),
      };
    }

    try {
      globalThis.TFCapture.applySession = applySession;
      globalThis.TFCapture.reportReady = reportReady;
    } catch {
      /* harness without TFCapture */
    }

    if (typeof chrome !== "undefined" && chrome?.runtime?.onMessage?.addListener &&
        !globalThis.__tfCaptureSessionListener) {
      globalThis.__tfCaptureSessionListener = true;
      chrome.runtime.onMessage.addListener((message, sender, respond) => {
        if (!message || typeof message.type !== "string") return false;
        if(message.type==="TF_PICK_DIAGRAM_REGION"){
          respond?.(pickDiagramRegion(message.token));return false;
        }
        if (message.type === "TF_CAPTURE_SESSION") {
          respond?.(applySession(message.active));
          return false;
        }
        if (message.type === "TF_AI_CAPTURE_READY") {
          respond?.(reportReady());
          return false;
        }
        return false;
      });
    }

    // Explicit chat-page submissions are tracked as live intent; a normal
    // reload must never import entire existing conversations.
    globalThis.TFCapture.markSubmittedQuestion = markSubmittedQuestion;

    // Restore before the very first scan, so an already-complete first
    // exchange on the new ChatGPT document is not treated as history.
    restoreSubmittedQuestion();

    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    // Background tabs throttle timers; visibility changes are not throttled,
    // so scan immediately when the chat is shown again.
    if (document.addEventListener) {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) tick();
      });
    }

    // Periodic safety scan (catches streamed text updates outside mutations).
    setInterval(tick, 3000);

    tick(); // initial baseline
  }

  globalThis.TFCapture = { start, richAnswer, answerVisuals, captureAnswerPhotos, photoOutputSize, parsePhotoSrcset, photoSourceCandidates, rasterMime, enhancementSize, sharpenDiagramPixels };
})();
