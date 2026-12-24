/** The plugin's UI as code.js sees it: like ui.html, it sends a "turn" back. `onTurn` runs before each answer. */
export function fakeUi(onTurn: () => void = () => {}) {
  const ui: any = {
    onmessage: null,
    postMessage: (message: any) => {
      if (message.type === "turn") setImmediate(() => { onTurn(); ui.onmessage({ type: "turn" }); });
    },
  };
  return ui;
}
