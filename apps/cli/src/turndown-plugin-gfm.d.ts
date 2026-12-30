declare module "turndown-plugin-gfm" {
  export const gfm: (service: unknown) => void;
}

// Use the pinned Node build and its string-only API without introducing browser
// DOM overloads into this Node-only workspace.
declare module "turndown/lib/turndown.cjs.js" {
  interface TableNode {
    readonly rows: ArrayLike<{
      readonly cells: ArrayLike<{
        readonly innerHTML: string;
        getAttribute(name: string): string | null;
      }>;
    }>;
  }
  export default class TurndownService {
    constructor(options: { headingStyle: "atx"; codeBlockStyle: "fenced"; bulletListMarker: "-" });
    use(plugin: (service: unknown) => void): void;
    addRule(
      name: string,
      rule: {
        filter: "table";
        replacement(content: string, node: TableNode): string;
      },
    ): void;
    turndown(html: string): string;
  }
}
