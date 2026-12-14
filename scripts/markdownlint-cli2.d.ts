declare module "markdownlint-cli2" {
  export const main: (options: {
    allowStdin: boolean;
    argv: string[];
    logError: (message: string) => void;
    logMessage: (message: string) => void;
  }) => Promise<0 | 1 | 2>;
}
