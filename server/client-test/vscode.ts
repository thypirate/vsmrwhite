export const ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
} as const;

export const authentication = {
  getSession: async (): Promise<unknown> => undefined,
};

export const window = {
  showErrorMessage: async (): Promise<unknown> => undefined,
};

export const Uri = {
  joinPath: (...parts: unknown[]) => ({
    path: parts.map(String).join("/"),
    toString: () => parts.map(String).join("/"),
  }),
};
