import type { MicromarkToken, Rule } from "markdownlint";

export default {
  description: "Fenced JSON examples must parse as JSON",
  function: ({ parsers }, onError) => {
    const visit = (token: MicromarkToken): void => {
      if (token.type === "codeFenced") {
        const opening = token.children.find(({ type }) =>
          type === "codeFencedFence"
        );
        const info = opening?.children.find(({ type }) =>
          type === "codeFencedFenceInfo"
        );
        if (info?.text.toLowerCase() === "json") {
          try {
            JSON.parse(
              token.children
                .filter(({ type }) => type === "codeFlowValue")
                .map(({ text }) => text)
                .join("\n")
            );
          } catch {
            onError({ lineNumber: info.startLine });
          }
        }
      } else {
        token.children.forEach(visit);
      }
    };
    parsers.micromark?.tokens.forEach(visit);
  },
  names: ["docs/valid-json-examples"],
  parser: "micromark",
  tags: ["docs"]
} satisfies Rule;
