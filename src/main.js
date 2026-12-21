import {
  Plugin, PluginSettingTab, Setting, EditorSuggest, Keymap, Notice, Modal,
  setIcon, getIcon, getIconIds, addIcon, removeIcon, prepareFuzzySearch, arrayBufferToBase64, TFile, TFolder, Vault,
} from "obsidian";
import { ViewPlugin, Decoration, WidgetType, EditorView } from "@codemirror/view";
import { RangeSetBuilder, StateEffect } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";

const DEFAULT_SETTINGS = { iconFolder: "icons", autoLink: true, emoji: true, renameSweep: true };
// Raster icons are embedded as a data URI inside a small SVG, so they go through addIcon like SVGs.
const RASTER = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", ico: "image/x-icon" };
const normalizeFolder = (v) => (v || "").trim().replace(/^\/+|\/+$/g, "") || "icons";
const isIconPath = (p) => typeof p === "string" && p.startsWith(settings.iconFolder + "/") && /\.(svg|png|jpe?g|ico)$/i.test(p);
const WORD = /[\p{L}\p{N}_]/u;
const customId = (basename) => basename.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

// module-level shared state (functions below close over these)
// Obsidian installs only main.js/manifest.json/styles.css, so esbuild inlines this into main.js
import emoji from "./emoji.json";           // shortcode -> unicode char (from github/gemoji)
import { shortcodes, TOKEN } from "./shortcode.js";
const editorViews = new Set();
let settings = { ...DEFAULT_SETTINGS };     // kept in sync by the plugin instance
let iconsVersion = 0;                       // bumped on every icon reload so rendered icons refresh

// ---------- dark-theme adaptation ----------
function luminance(hex) {
  let h = hex.replace("#", "");
  if (h.length === 3) h = h.split("").map((c) => c + c).join("");
  if (h.length !== 6) return null;
  const f = (c) => ((c /= 255), c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
const norm = (c) => { c = (c || "").trim().toLowerCase(); return c === "black" ? "#000000" : c === "white" ? "#ffffff" : c; };
const DRAWABLE = "path,circle,rect,polygon,ellipse,line,polyline";

// Make near-black / implicit-black custom logos follow the theme's text color so they stay legible
// on dark themes. Conservative: only a single very-dark fill or an all-implicit-black icon is touched.
// ponytail: luminance on hex/named only; rgb()/hsl()/url(gradient) fall through as "keep".
function themeAdapt(svg) {
  const els = [svg, ...svg.querySelectorAll("*")];
  const colors = new Set();
  for (const el of els) {
    for (const a of ["fill", "stroke"]) { const v = norm(el.getAttribute(a)); if (v) colors.add(v); }
    for (const m of (el.getAttribute("style") || "").matchAll(/(fill|stroke)\s*:\s*([^;]+)/gi)) colors.add(norm(m[2]));
  }
  colors.delete(""); colors.delete("none"); colors.delete("transparent"); colors.delete("currentcolor");
  for (const c of [...colors]) if (c.startsWith("url(")) colors.delete(c);

  const fillless = [svg, ...svg.querySelectorAll(DRAWABLE)].some(
    (el) => !el.getAttribute("fill") && !/fill\s*:/i.test(el.getAttribute("style") || "")
  );
  if (colors.size === 0) {
    if (fillless && !svg.getAttribute("fill")) svg.setAttribute("fill", "currentColor");
    return;
  }
  if (colors.size !== 1) return;
  const only = [...colors][0];
  const L = luminance(only);
  if (L === null || L >= 0.1) return;
  for (const el of els) {
    for (const a of ["fill", "stroke"]) if (norm(el.getAttribute(a)) === only) el.setAttribute(a, "currentColor");
    const style = el.getAttribute("style");
    if (style) el.setAttribute("style", style.replace(/(fill|stroke)\s*:\s*([^;]+)/gi, (m, a, v) => (norm(v) === only ? `${a}:currentColor` : m)));
  }
  if (!svg.getAttribute("fill")) svg.setAttribute("fill", "currentColor");
}

// Inline simple `<style>` class rules (.cls-1{fill:#61d790}) onto elements as attributes, then drop
// the <style> — otherwise those fills are lost (sanitizer) or leak as global CSS across icons.
// ponytail: only single-class selectors; multi-selector rules (.a,.b{}) aren't split
function inlineStyles(svg) {
  const rules = new Map();
  for (const style of svg.querySelectorAll("style")) {
    for (const m of style.textContent.matchAll(/\.([\w-]+)\s*\{([^}]*)\}/g)) {
      const decls = rules.get(m[1]) || {};
      for (const d of m[2].split(";")) { const i = d.indexOf(":"); if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim(); }
      rules.set(m[1], decls);
    }
    style.remove();
  }
  if (!rules.size) return;
  for (const el of svg.querySelectorAll("[class]")) {
    for (const cls of el.getAttribute("class").split(/\s+/)) {
      for (const [k, v] of Object.entries(rules.get(cls) || {})) if (!el.hasAttribute(k)) el.setAttribute(k, v);
    }
    el.removeAttribute("class");
  }
}

// DOM-based fallback sanitizer used only when window.DOMPurify is unavailable.
function basicSanitize(svg) {
  for (const el of [...svg.querySelectorAll("script, foreignObject, animate, set, animateTransform, animateMotion")]) el.remove();
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "xlink:href") {
        let cleaned = "";
        for (let i = 0; i < attr.value.length; i++) {
          const code = attr.value.charCodeAt(i);
          if (code > 0x20 && code !== 0x7f) cleaned += attr.value[i].toLowerCase();
        }
        if (cleaned.startsWith("javascript:") || cleaned.startsWith("vbscript:") || cleaned.startsWith("data:")) {
          el.removeAttribute(attr.name);
        }
      }
    }
  }
  return svg.outerHTML;
}

// Normalize any SVG so it scales (keep viewBox, drop fixed size), adapt dark logos to the theme,
// then sanitize before it reaches the live DOM. Full-color fills survive.
function prepareSvg(text) {
  if (!text) return "";
  const svg = new DOMParser().parseFromString(text, "image/svg+xml").querySelector("svg");
  if (!svg) return "";
  inlineStyles(svg);
  for (const t of svg.querySelectorAll("title, desc")) t.remove(); // else they add a native SVG tooltip
  if (!svg.getAttribute("viewBox")) {
    const w = parseFloat(svg.getAttribute("width")), h = parseFloat(svg.getAttribute("height"));
    if (w && h) svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  }
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  themeAdapt(svg);
  return window.DOMPurify
    ? window.DOMPurify.sanitize(svg.outerHTML, { USE_PROFILES: { svg: true, svgFilters: true } })
    : basicSanitize(svg);
}

// A token maps to an icon (custom or Lucide), an emoji character, or nothing.
function resolve(token) {
  if (getIcon(token)) return { icon: token };
  const luc = "lucide-" + token;
  if (getIcon(luc)) return { icon: luc };
  if (settings.emoji && emoji[token]) return { char: emoji[token] };
  return null;
}

const refreshEffect = StateEffect.define();

// addIcon registers one markup, so every rendered copy shares its internal ids, and url(#id) resolves
// to the first copy in the document — often a hidden one (Live Preview behind Reading view), which
// leaves gradients/masks/filters unpainted. Give each copy its own ids.
let idSeq = 0;
function setIconUnique(el, icon) {
  setIcon(el, icon);
  const nodes = el.querySelectorAll("[id]");
  if (!nodes.length) return;
  const sfx = "-sci" + ++idSeq, ids = new Set();
  for (const n of nodes) { ids.add(n.id); n.id += sfx; }
  const fix = (s) => s.replace(/url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g, (m, q, id) => (ids.has(id) ? `url(#${id}${sfx})` : m));
  for (const n of el.querySelectorAll("*")) {
    for (const a of n.attributes) {
      if ((a.name === "href" || a.name === "xlink:href") && ids.has(a.value.slice(1))) a.value += sfx;
      else if (a.value.includes("url(")) a.value = fix(a.value);
    }
    if (n.localName === "style") n.textContent = fix(n.textContent);
  }
}

// Build the inline element for a resolved token: an icon/emoji span whose aria-label is the
// `:shortcode:` (Obsidian shows it as the hover tooltip; doubles as the screen-reader label), wrapped
// in a clickable internal-link when auto-link is on and a note (by name OR alias) exists.
// insideLink=true means we're already inside a wikilink's <a> — don't nest anchors.
function buildTokenEl(app, r, token, insideLink) {
  const tip = `:${token}:`;
  const glyph = r.char
    ? createSpan({ cls: "sci-emoji", text: r.char, attr: { "aria-label": tip } })
    : createSpan({ cls: "sci-icon", attr: { "aria-label": tip, role: "img" } });
  if (r.icon) setIconUnique(glyph, r.icon);
  if (insideLink || !settings.autoLink) return glyph;
  const dest = app.metadataCache.getFirstLinkpathDest(token, ""); // resolves via aliases too
  if (!dest) return glyph;
  const a = createEl("a", { cls: "internal-link sci-icon-link", attr: { href: dest.path, "data-href": dest.path } });
  a.append(glyph);
  a.addEventListener("click", (evt) => {
    evt.preventDefault();
    evt.stopPropagation();
    app.workspace.openLinkText(dest.path, "", Keymap.isModEvent(evt));
  });
  return a;
}

class TokenWidget extends WidgetType {
  constructor(r, app, token) { super(); this.r = r; this.app = app; this.token = token; this.v = iconsVersion; }
  // version check: an edited icon file keeps its id, so without it CM6 would reuse the stale DOM
  eq(other) { return other.r.icon === this.r.icon && other.r.char === this.r.char && other.token === this.token && other.v === this.v; }
  toDOM() { return buildTokenEl(this.app, this.r, this.token, false); }
}

// True if pos sits inside code, frontmatter or a URL (by Obsidian LP node names).
function inCodeContext(state, pos) {
  for (let node = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (/code|frontmatter|url/i.test(node.type.name)) return true;
  }
  return false;
}

// True if doc offset pos sits inside a [[...]] wikilink on the same line.
function inWikilink(doc, pos) {
  const line = doc.lineAt(pos);
  const rel = pos - line.from;
  const open = line.text.lastIndexOf("[[", rel);
  if (open < 0) return false;
  const closeBefore = line.text.indexOf("]]", open + 2);
  return closeBefore < 0 || closeBefore >= rel;
}

function urlRanges(text) {
  return [...text.matchAll(/https?:\/\/[^\s<>)\]]+/gi)].map((m) => [m.index, m.index + m[0].length]);
}

function inRanges(pos, ranges) {
  return ranges.some(([a, b]) => pos >= a && pos < b);
}

// Live Preview: replace tokens with icons/emoji, except in code, in wikilink display text, or where
// the selection touches them. refreshEffect rebuilds after the icon folder or settings change.
function livePreviewExt(app) {
  return ViewPlugin.fromClass(
    class {
      constructor(view) { this.view = view; editorViews.add(view); this.deco = this.build(view); }
      update(u) {
        if (u.docChanged || u.viewportChanged || u.selectionSet ||
            u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))) {
          this.deco = this.build(u.view);
        }
      }
      destroy() { editorViews.delete(this.view); }
      build(view) {
        const b = new RangeSetBuilder();
        const doc = view.state.doc;
        for (const { from, to } of view.visibleRanges) {
          for (const m of shortcodes(doc.sliceString(from, to))) {
            const start = from + m.index;
            const end = start + m[0].length;
            // Re-check word boundaries against the full document when sliced at visibleRanges edges.
            if (start > 0 && WORD.test(doc.sliceString(start - 1, start))) continue;
            if (end < doc.length && WORD.test(doc.sliceString(end, end + 1))) continue;
            const r = resolve(m[1]);
            if (!r) continue;
            // Skip wikilink targets/display text ([[Note|See :icon:]]) — Obsidian renders those.
            if (inWikilink(doc, start)) continue;
            if (inCodeContext(view.state, start + 1)) continue;
            if (view.state.selection.ranges.some((s) => s.from <= end && s.to >= start)) continue;
            b.add(start, end, Decoration.replace({ widget: new TokenWidget(r, app, m[1]) }));
          }
        }
        return b.finish();
      }
    },
    {
      decorations: (v) => v.deco,
      provide: (p) => EditorView.atomicRanges.of((v) => v.plugin(p)?.deco ?? Decoration.none),
    }
  );
}

const SOURCE_RANK = { custom: 0, icon: 1, emoji: 2 };

// Every typeable shortcode, resolved exactly as it will render (Lucide ids lose their "lucide-"
// prefix; an emoji shadowed by an icon of the same name resolves to the icon).
function buildCandidates(customIds) {
  const names = new Set(customIds.keys());
  for (const id of getIconIds()) names.add(id.startsWith("lucide-") ? id.slice(7) : id);
  if (settings.emoji) for (const k of Object.keys(emoji)) names.add(k);
  const out = [];
  for (const name of names) {
    const r = TOKEN.test(name) && resolve(name);
    if (r) out.push({ name, r, source: r.char ? "emoji" : customIds.has(r.icon) ? "custom" : "icon" });
  }
  return out;
}

class IconSuggest extends EditorSuggest {
  constructor(app, plugin) { super(app); this.plugin = plugin; }
  onTrigger(cursor, editor) {
    const line = editor.getLine(cursor.line).slice(0, cursor.ch);
    const m = line.match(/(?:^|[^a-z0-9_-]):([a-z0-9_-]{2,})$/);
    if (!m) return null;
    return { start: { line: cursor.line, ch: cursor.ch - m[1].length - 1 }, end: cursor, query: m[1] };
  }
  // Rank: exact name, then prefix, then your own icons before Lucide before emoji, then fuzzy score.
  getSuggestions(ctx) {
    const q = ctx.query, fuzzy = prepareFuzzySearch(q), hits = [];
    for (const c of this.plugin.candidates()) {
      const m = fuzzy(c.name);
      if (m) hits.push({ c, exact: c.name === q ? 0 : 1, prefix: c.name.startsWith(q) ? 0 : 1, score: m.score });
    }
    hits.sort((a, b) => a.exact - b.exact || a.prefix - b.prefix
      || SOURCE_RANK[a.c.source] - SOURCE_RANK[b.c.source] || b.score - a.score);
    return hits.slice(0, 50).map((h) => h.c);
  }
  renderSuggestion(c, el) {
    el.addClass("sci-suggestion");
    if (c.r.char) el.createSpan({ cls: "sci-emoji", text: c.r.char });
    else setIconUnique(el.createSpan({ cls: "sci-icon" }), c.r.icon);
    el.createSpan({ text: c.name });
    el.createSpan({ cls: "sci-suggestion-source", text: c.source });
  }
  selectSuggestion(c) {
    const { editor, start, end } = this.context;
    editor.replaceRange(`:${c.name}:`, start, end);
  }
}

export default class ShortcodeIconsPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.registeredIcons = new Map(); // shortcode id -> file path
    await this.loadCustomIcons();

    // ponytail: reload the whole (small) folder on any change; folder path is read live from settings
    const reload = (f) => {
      if (isIconPath(f?.path)) {
        this.loadCustomIcons().then(() => this.refresh());
      }
    };
    this.registerEvent(this.app.vault.on("create", reload));
    this.registerEvent(this.app.vault.on("modify", reload));
    this.registerEvent(this.app.vault.on("delete", reload));
    // kept so the gallery's rename can wait for the icon reload + note sweep it triggers
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => { this.lastRename = this.onRename(file, oldPath); }));

    this.registerEditorExtension(livePreviewExt(this.app));
    this.registerEditorSuggest(new IconSuggest(this.app, this));
    this.registerMarkdownPostProcessor((el) => this.processReading(el));
    this.addSettingTab(new InlineIconsSettingTab(this.app, this));
  }

  onunload() {
    for (const id of this.registeredIcons?.keys() ?? []) removeIcon(id);
  }

  async loadSettings() {
    settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    settings.iconFolder = normalizeFolder(settings.iconFolder);
    this.settings = settings;
  }
  async saveSettings() {
    await this.saveData(settings);
    await this.loadCustomIcons(); // folder may have changed (also drops the suggestion cache)
    this.refresh();
  }

  // shortcut: rebuilt only when our icons or settings change, so icons other plugins register
  // later won't be suggested until then
  candidates() {
    return (this._candidates ??= buildCandidates(this.registeredIcons));
  }

  async loadCustomIcons() {
    const folder = this.app.vault.getAbstractFileByPath(settings.iconFolder);
    // subfolders are just packs for organizing: icons/brands/nike.svg is still :nike:
    const files = [];
    if (folder instanceof TFolder) Vault.recurseChildren(folder, (f) => { if (f instanceof TFile && isIconPath(f.path)) files.push(f); });
    // SVGs first (vespa.svg beats vespa.png), then by path, so a duplicate name always resolves the same way
    files.sort((a, b) => Number(a.extension.toLowerCase() !== "svg") - Number(b.extension.toLowerCase() !== "svg") || a.path.localeCompare(b.path));
    const loaded = await Promise.all(files.map(async (f) => [f, customId(f.basename), await this.iconMarkup(f)]));
    const next = new Map();
    for (const [f, id, markup] of loaded) {
      if (!id || !markup) continue;
      if (next.has(id)) {
        console.warn(`[${this.manifest.id}] ${f.path} not loaded: :${id}: already comes from ${next.get(id)}`);
        continue;
      }
      addIcon(id, markup);
      next.set(id, f.path);
    }
    // unregister icons whose files were renamed/deleted so stale ids don't linger in the registry
    for (const id of this.registeredIcons.keys()) if (!next.has(id)) removeIcon(id);
    this.registeredIcons = next;
    this._candidates = null;
    iconsVersion++;
  }

  async iconMarkup(f) {
    const ext = f.extension.toLowerCase();
    if (ext === "svg") return prepareSvg(await this.app.vault.cachedRead(f));
    const b64 = arrayBufferToBase64(await this.app.vault.readBinary(f));
    return `<svg viewBox="0 0 100 100"><image href="data:${RASTER[ext]};base64,${b64}" width="100" height="100" preserveAspectRatio="xMidYMid meet"/></svg>`;
  }

  // When an icon file is renamed inside Obsidian, follow it: re-register, and (if enabled) rewrite
  // its :shortcode: across every note — the same idea as Obsidian's "update internal links".
  async onRename(file, oldPath) {
    if (file instanceof TFolder && [oldPath, file.path].some((p) => `${p}/`.startsWith(settings.iconFolder + "/"))) {
      await this.loadCustomIcons(); // a pack folder was renamed or moved: icon paths changed, shortcodes didn't
      this.refresh();
      return;
    }
    const wasIcon = isIconPath(oldPath);
    const isIcon = file instanceof TFile && isIconPath(file.path);
    if (wasIcon || isIcon) { await this.loadCustomIcons(); this.refresh(); }
    if (!settings.renameSweep || !wasIcon || !isIcon) return; // only a true rename within the folder
    const oldId = customId(oldPath.slice(oldPath.lastIndexOf("/") + 1).replace(/\.[^.]+$/, ""));
    const newId = customId(file.basename);
    if (!oldId || !newId || oldId === newId) return;
    const needle = `:${oldId}:`, repl = `:${newId}:`;
    const replaceInNote = (content) => {
      let inFrontmatter = false;
      let fence = null;
      let count = 0;
      const lines = content.split("\n");
      const out = lines.map((line, i) => {
        if (i === 0 && line.trim() === "---") { inFrontmatter = true; return line; }
        if (inFrontmatter) {
          if (line.trim() === "---") inFrontmatter = false;
          return line;
        }
        const fm = line.match(/^(\s*)(`{3,}|~{3,})/);
        if (fm) {
          if (!fence) fence = fm[2][0];
          else if (fm[2][0] === fence) fence = null;
          return line;
        }
        if (fence || !line.includes(needle)) return line;
        const urls = urlRanges(line);
        // Track inline code spans (`...`) on the line.
        const codes = [...line.matchAll(/(`+)(?:(?!\1).)+\1/g)].map((cm) => [cm.index, cm.index + cm[0].length]);
        let res = "", last = 0;
        for (const m of shortcodes(line)) {
          if (m[1] !== oldId) continue;
          if (inRanges(m.index, urls) || inRanges(m.index, codes)) continue;
          res += line.slice(last, m.index) + repl;
          last = m.index + m[0].length;
          count++;
        }
        return count ? res + line.slice(last) : line;
      });
      return { text: out.join("\n"), count };
    };
    let files = 0, uses = 0;
    for (const md of this.app.vault.getMarkdownFiles()) {
      const data = await this.app.vault.cachedRead(md);
      if (!data.includes(needle)) continue;
      const preview = replaceInNote(data);
      if (!preview.count) continue;
      uses += preview.count;
      files++;
      await this.app.vault.process(md, (d) => replaceInNote(d).text);
    }
    if (uses) new Notice(`Shortcode Icons: ${needle} → ${repl} in ${files} note${files === 1 ? "" : "s"} (${uses} use${uses === 1 ? "" : "s"})`);
  }

  // id -> names of notes containing :id: (shortcut: also counts tokens inside code blocks)
  async usage() {
    const uses = new Map();
    for (const md of this.app.vault.getMarkdownFiles()) {
      const found = new Set();
      for (const m of shortcodes(await this.app.vault.cachedRead(md))) if (this.registeredIcons.has(m[1])) found.add(m[1]);
      for (const id of found) uses.set(id, [...(uses.get(id) ?? []), md.basename]);
    }
    return uses;
  }

  refresh() {
    for (const v of editorViews) v.dispatch({ effects: refreshEffect.of(null) });
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view.getMode() === "preview") leaf.view.previewMode.rerender(true);
    }
  }

  processReading(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      if (node.parentElement?.closest("code, pre, a.external-link")) continue;
      const text = node.textContent;
      const matches = [...shortcodes(text)];
      if (!matches.length) continue;
      const urls = urlRanges(text);
      const frag = createFragment();
      const insideLink = !!node.parentElement?.closest("a"); // e.g. [[Note|:icon:]] display text
      let last = 0, replaced = 0;
      for (const m of matches) {
        if (inRanges(m.index, urls)) continue;
        const r = resolve(m[1]);
        if (!r) continue;
        frag.append(text.slice(last, m.index));
        frag.append(buildTokenEl(this.app, r, m[1], insideLink));
        last = m.index + m[0].length;
        replaced++;
      }
      if (!replaced) continue;
      frag.append(text.slice(last));
      node.replaceWith(frag);
    }
  }
}

class InlineIconsSettingTab extends PluginSettingTab {
  // Custom icons grouped by pack (subfolder), each with its usage count and a rename button.
  gallery(containerEl) {
    const icons = [...this.plugin.registeredIcons].sort((a, b) => a[0].localeCompare(b[0]));
    new Setting(containerEl).setName(`Custom icons (${icons.length})`).setHeading();
    const hint = containerEl.createEl("p", { cls: "sci-gallery-hint", text: "Click an icon to copy its shortcode. Counting uses…" });
    if (!icons.length) return hint.setText(`No icon files found in "${settings.iconFolder}/".`);
    const root = settings.iconFolder + "/", packs = new Map();
    for (const [id, path] of icons) {
      const rel = path.slice(root.length), pack = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      packs.set(pack, [...(packs.get(pack) ?? []), [id, path]]);
    }
    const cells = new Map();
    for (const pack of [...packs.keys()].sort()) {
      if (packs.size > 1) new Setting(containerEl).setName(pack || "Top level").setHeading();
      const grid = containerEl.createDiv({ cls: "sci-gallery-grid" });
      for (const [id, path] of packs.get(pack)) {
        const cell = grid.createDiv({ cls: "sci-gallery-cell", attr: { "aria-label": `:${id}:` } });
        setIconUnique(cell.createSpan({ cls: "sci-icon" }), id);
        const meta = cell.createDiv({ cls: "sci-gallery-meta" });
        meta.createEl("code", { text: `:${id}:` });
        cells.set(id, { cell, uses: meta.createSpan({ cls: "sci-gallery-uses", text: "…" }) });
        const rename = cell.createSpan({ cls: "sci-gallery-rename clickable-icon", attr: { "aria-label": "Rename" } });
        setIcon(rename, "pencil");
        rename.addEventListener("click", (evt) => {
          evt.stopPropagation();
          new RenameIconModal(this.app, this.plugin, id, path, () => this.display()).open();
        });
        cell.addEventListener("click", () => { void navigator.clipboard.writeText(`:${id}:`); new Notice(`Copied :${id}:`); });
      }
    }
    void this.plugin.usage().then((uses) => {
      let unused = 0;
      for (const [id, { cell, uses: el }] of cells) {
        const notes = uses.get(id) ?? [];
        el.setText(notes.length ? `${notes.length} note${notes.length === 1 ? "" : "s"}` : "Unused");
        if (notes.length) el.setAttr("aria-label", notes.slice(0, 15).join(", ") + (notes.length > 15 ? ", …" : ""));
        cell.toggleClass("sci-unused", !notes.length);
        if (!notes.length) unused++;
      }
      hint.setText(`Click an icon to copy its shortcode. ${unused} of ${cells.size} unused. Hover a count to see the notes.`);
    });
  }

  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();

    let folderTimer = null;
    new Setting(containerEl)
      .setName("Custom icon folder")
      .setDesc("Vault folder holding your icon files (.svg, .png, .jpg, .ico), in subfolders if you like. The filename is the shortcode: icons/brands/vespa.svg → :vespa:")
      .addText((t) => t.setPlaceholder("Default: icons").setValue(settings.iconFolder).onChange((v) => {
        settings.iconFolder = normalizeFolder(v);
        if (folderTimer) window.clearTimeout(folderTimer);
        folderTimer = window.setTimeout(async () => {
          await this.plugin.saveSettings();
          this.display();
        }, 300);
      }));

    new Setting(containerEl)
      .setName("Link icons to notes")
      .setDesc("When a note matches a shortcode (by title or alias), the icon opens it on click.")
      .addToggle((t) => t.setValue(settings.autoLink).onChange(async (v) => { settings.autoLink = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Emoji shortcodes")
      .setDesc("Resolve :tada:, :rocket:, … to emoji (only when no icon matches).")
      .addToggle((t) => t.setValue(settings.emoji).onChange(async (v) => { settings.emoji = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Update notes when an icon is renamed")
      .setDesc("Rename an icon file and its :shortcode: is rewritten across all notes, like Obsidian's link updater. Only catches renames done inside Obsidian.")
      .addToggle((t) => t.setValue(settings.renameSweep).onChange(async (v) => { settings.renameSweep = v; await this.plugin.saveSettings(); }));

    this.gallery(containerEl);
  }
}

// Renames the icon's file (same folder and extension). The vault rename event then reloads icons
// and, when enabled, rewrites :old: -> :new: across notes.
class RenameIconModal extends Modal {
  constructor(app, plugin, id, path, done) { super(app); Object.assign(this, { plugin, id, path, done }); }
  onOpen() {
    this.titleEl.setText(`Rename :${this.id}:`);
    let value = this.id;
    new Setting(this.contentEl)
      .setName("New shortcode")
      .setDesc(settings.renameSweep ? "Notes that use it are updated too." : "Notes are not updated: the rename setting is off.")
      .addText((t) => {
        t.setValue(value).onChange((v) => { value = v; });
        t.inputEl.addEventListener("keydown", (evt) => { if (evt.key === "Enter") void this.submit(value); });
        window.setTimeout(() => t.inputEl.select(), 0);
      });
    new Setting(this.contentEl).addButton((b) => b.setButtonText("Rename").setCta().onClick(() => void this.submit(value)));
  }
  async submit(value) {
    const name = customId(value);
    if (!name) return new Notice("Use letters, digits or hyphens.");
    if (name === this.id) return this.close();
    if (this.plugin.registeredIcons.has(name)) return new Notice(`:${name}: already exists.`);
    const file = this.app.vault.getAbstractFileByPath(this.path);
    if (!(file instanceof TFile)) return new Notice(`${this.path} no longer exists.`);
    await this.app.fileManager.renameFile(file, `${this.path.slice(0, this.path.lastIndexOf("/"))}/${name}.${file.extension}`);
    await this.plugin.lastRename;
    this.close();
    this.done();
  }
}
