import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { sendCommandToFigma as send } from "./websocket";

interface Readback {
  applied?: unknown;
  notApplied?: unknown;
}

const readbacks = new AsyncLocalStorage<Readback>();

export const sendCommandToFigma: typeof send = async (...args) => {
  const result = await send(...args);
  const store = readbacks.getStore();
  const { applied, notApplied } = (result ?? {}) as Readback;
  if (store) {
    if (applied) store.applied = applied;
    if (notApplied) store.notApplied = notApplied;
  }
  return result;
};

function withReadback(handler: (...args: any[]) => any) {
  return (...args: any[]) => {
    const store: Readback = {};
    return readbacks.run(store, async () => {
      const response = await handler(...args);
      const content = response?.content;
      if (!Array.isArray(content)) return response;
      const extra: { type: "text"; text: string }[] = [];
      if (store.applied) extra.push({ type: "text", text: `Applied (read back from Figma): ${JSON.stringify(store.applied)}` });
      if (store.notApplied) extra.push({ type: "text", text: `NOT applied: ${JSON.stringify(store.notApplied)}` });
      const failed = content.some((item: { text?: string }) => item.text?.includes("NOT_APPLIED"));
      if (extra.length === 0 && !failed) return response;
      return { ...response, content: [...content, ...extra], ...(failed ? { isError: true } : {}) };
    });
  };
}

export function reportingReadbacks(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, property) {
      if (property !== "tool") {
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (...args: any[]) => {
        const handler = args.pop();
        return (target.tool as (...a: any[]) => unknown)(...args, withReadback(handler)) as any;
      };
    },
  });
}
