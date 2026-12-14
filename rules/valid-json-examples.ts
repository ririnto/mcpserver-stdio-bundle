import type { MicromarkToken, Rule, RuleOnError } from "markdownlint";

const visit = (token: MicromarkToken, onError: RuleOnError): void => {
  if (token.type === "codeFenced") {
    const opening = token.children.find(
      ({ type }) => type === "codeFencedFence"
    );
    const info = opening?.children.find(
      ({ type }) => type === "codeFencedFenceInfo"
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
    for (const child of token.children) {
      visit(child, onError);
    }
  }
};

export default {
  description: "Fenced JSON examples must parse as JSON",
  function: ({ parsers }, onError) => {
    for (const token of parsers.micromark?.tokens ?? []) {
      visit(token, onError);
    }
  },
  names: ["docs/valid-json-examples"],
  parser: "micromark",
  tags: ["docs"]
} satisfies Rule;
