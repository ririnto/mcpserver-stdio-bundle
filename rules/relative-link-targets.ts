import { existsSync } from "node:fs";
import path from "node:path";

import { decodeNamedCharacterReference } from "decode-named-character-reference";
import type { MicromarkToken, Rule, RuleOnError } from "markdownlint";
import { decodeNumericCharacterReference } from "micromark-util-decode-numeric-character-reference";

const visit = (
  token: MicromarkToken,
  root: string,
  sourceDirectory: string,
  onError: RuleOnError
): void => {
  if (
    token.type !== "resourceDestinationString" &&
    token.type !== "definitionDestinationString"
  ) {
    for (const child of token.children) {
      visit(child, root, sourceDirectory, onError);
    }
    return;
  }
  const destination = token.children
    .map((part) => {
      if (part.type === "characterEscape") {
        return (
          part.children.find(({ type }) => type === "characterEscapeValue")
            ?.text ?? part.text
        );
      }
      if (part.type === "characterReference") {
        const value = part.children.find(
          ({ type }) => type === "characterReferenceValue"
        )?.text;
        if (value !== undefined) {
          if (
            part.children.some(
              ({ type }) => type === "characterReferenceMarkerNumeric"
            )
          ) {
            return decodeNumericCharacterReference(
              value,
              part.children.some(
                ({ type }) => type === "characterReferenceMarkerHexadecimal"
              )
                ? 16
                : 10
            );
          }
          const decoded = decodeNamedCharacterReference(value);
          return decoded === false ? part.text : decoded;
        }
      }
      return part.text;
    })
    .join("");
  const [pathname] = destination.split(/[?#]/u, 1);
  if (!pathname || /^(?:[a-z][a-z\d+.-]*:|\/)/iu.test(pathname)) {
    return;
  }
  try {
    const target = path.resolve(sourceDirectory, decodeURIComponent(pathname));
    const fromRoot = path.relative(root, target);
    if (
      !path.isAbsolute(fromRoot) &&
      fromRoot !== ".." &&
      !fromRoot.startsWith(`..${path.sep}`) &&
      existsSync(target)
    ) {
      return;
    }
  } catch (error) {
    if (!(error instanceof URIError)) {
      throw error;
    }
  }
  onError({
    lineNumber: token.startLine,
    range: [token.startColumn, token.endColumn - token.startColumn]
  });
};

export default {
  description: "Relative Markdown links must resolve within the checkout",
  function: ({ name, parsers }, onError) => {
    const root = process.cwd();
    const sourceDirectory = path.dirname(name);
    for (const token of parsers.micromark?.tokens ?? []) {
      visit(token, root, sourceDirectory, onError);
    }
  },
  names: ["docs/relative-link-targets"],
  parser: "micromark",
  tags: ["docs", "links"]
} satisfies Rule;
