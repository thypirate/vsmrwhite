declare const acquireVsCodeApi: () => {
  postMessage: (message: unknown) => void;
  setState: (state: unknown) => void;
  getState: () => unknown;
};

export const vscode = acquireVsCodeApi();
