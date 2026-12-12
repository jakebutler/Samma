import { Node } from "@tiptap/core";
import type MarkdownIt from "markdown-it";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

const packageImage =
  /^tutorial-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-assets\/shot-\d{4,}\.png$/;
const configured = new WeakSet<MarkdownIt>();

// Use an inert element while parsing. Only a scoped inventory lookup may
// supply the display URL, including when Markdown is pasted into the editor.
function parseTutorialImages(md: MarkdownIt): void {
  if (configured.has(md)) return;
  configured.add(md);
  const renderImage = md.renderer.rules.image!;
  md.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const src = token.attrGet("src") ?? "";
    if (!packageImage.test(src)) return renderImage(tokens, index, options, env, renderer);
    const alt = renderer.renderInlineAsText(token.children ?? [], options, env);
    return `<span data-tutorial-image="${src}" data-alt="${md.utils.escapeHtml(alt)}"></span>`;
  };
}

export interface TutorialImageOptions {
  noteId: number;
  loading: string;
  unavailable: string;
  missing: string;
}

export const TutorialImage = Node.create<TutorialImageOptions>({
  name: "tutorialImage",
  group: "inline",
  inline: true,
  atom: true,
  addAttributes() {
    return {
      src: { default: "", parseHTML: (el) => el.getAttribute("data-tutorial-image") },
      alt: { default: "", parseHTML: (el) => el.getAttribute("data-alt") ?? "" },
    };
  },
  parseHTML() {
    return [
      {
        tag: "span[data-tutorial-image]",
        getAttrs: (el) =>
          packageImage.test(el.getAttribute("data-tutorial-image") ?? "") ? {} : false,
      },
    ];
  },
  renderHTML({ node }) {
    return [
      "span",
      { "data-tutorial-image": node.attrs.src, "data-alt": node.attrs.alt },
      node.attrs.alt,
    ];
  },
  addStorage() {
    return {
      markdown: {
        parse: { setup: parseTutorialImages },
        serialize(
          state: { write(value: string): void; esc(value: string): string },
          node: ProseMirrorNode
        ) {
          state.write(`![${state.esc(node.attrs.alt)}](${node.attrs.src})`);
        },
      },
    };
  },
  addNodeView() {
    return ({ node }) => {
      const { noteId, loading, unavailable, missing } = this.options;
      const { src, alt } = node.attrs;
      const dom = document.createElement("span");
      dom.contentEditable = "false";
      let version = 0;
      let url: string | null = null;
      function clear(message = unavailable): void {
        version++;
        dom.textContent = alt ? `${message} (${alt})` : message;
        if (url) URL.revokeObjectURL(url);
        url = null;
      }
      async function load(): Promise<void> {
        clear(loading);
        const current = version;
        try {
          const result = await window.electronAPI.tutorialReadImage({ noteId, fileName: src });
          if (version !== current) return;
          if (!result.success) return clear(result.imageMissing ? missing : unavailable);
          const img = document.createElement("img");
          img.alt = alt;
          img.className = "max-w-full h-auto";
          img.onerror = () => {
            if (version === current) clear();
          };
          url = URL.createObjectURL(
            new Blob([new Uint8Array(result.bytes)], { type: "image/png" })
          );
          img.src = url;
          dom.replaceChildren(img);
        } catch {
          if (version === current) clear();
        }
      }
      const unsubscribe = window.electronAPI.onDatabaseAccountScopeChanged?.(() => void load());
      void load();
      return {
        dom,
        destroy() {
          unsubscribe?.();
          clear();
        },
      };
    };
  },
});
