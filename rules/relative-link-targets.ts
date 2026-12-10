import { existsSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { decodeNamedCharacterReference } from "decode-named-character-reference";
import type { MicromarkToken, Rule } from "markdownlint";
import { decodeNumericCharacterReference } from "micromark-util-decode-numeric-character-reference";

export default {
  description: "Relative Markdown links must resolve within the checkout",
  function: ({ name, parsers }, onError) => {
    const root = process.cwd();
    const sourceDirectory = dirname(name);
    const visit = (token: MicromarkToken): void => {
      if (
        token.type !== "resourceDestinationString" &&
        token.type !== "definitionDestinationString"
      ) {
        token.children.forEach(visit);
        return;
      }
      const destination = token.children.map((part) => {
        if (part.type === "characterEscape") {
          return part.children.find(({ type }) =>
            type === "characterEscapeValue"
          )?.text ?? part.text;
        }
        if (part.type === "characterReference") {
          const value = part.children.find(({ type }) =>
            type === "characterReferenceValue"
          )?.text;
          if (value !== undefined) {
            if (part.children.some(({ type }) =>
              type === "characterReferenceMarkerNumeric"
            )) {
              return decodeNumericCharacterReference(
                value,
                part.children.some(({ type }) =>
                  type === "characterReferenceMarkerHexadecimal"
                ) ? 16 : 10
              );
            }
            return decodeNamedCharacterReference(value) || part.text;
          }
        }
        return part.text;
      }).join("");
      const [pathname] = destination.split(/[?#]/u, 1);
      if (!pathname || /^(?:[a-z][a-z\d+.-]*:|\/)/iu.test(pathname)) {
        return;
      }
      try {
        const target = resolve(sourceDirectory, decodeURIComponent(pathname));
        const fromRoot = relative(root, target);
        if (
          !isAbsolute(fromRoot) && fromRoot !== ".." &&
          !fromRoot.startsWith(`..${sep}`) && existsSync(target)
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
    parsers.micromark?.tokens.forEach(visit);
  },
  names: ["docs/relative-link-targets"],
  parser: "micromark",
  tags: ["docs", "links"]
} satisfies Rule;
