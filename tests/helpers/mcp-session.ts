import { ChildProcess, execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { until } from "./deploy-fixture";

const SRC = path.resolve(__dirname, "../../src/talk_to_figma_mcp");
const bundles = new Map<string, string>();

/** A source file of the MCP server as one runnable file, so the tests don't depend on dist/. */
export function bundle(file: string): string {
  if (!bundles.has(file)) {
    bundles.set(file, execFileSync("bun", ["build", path.join(SRC, file), "--target=node", "--format=esm"], { encoding: "utf8", maxBuffer: 64e6 }));
  }
  return bundles.get(file)!;
}

/** The session keeper with some of its times (constants of session-keeper.ts, in ms) made shorter. */
export function keeperWith(times: Record<string, number>): string {
  return Object.entries(times).reduce((code, [name, ms]) => {
    const line = new RegExp(`\\b${name} = [^;,]+`);
    if (!line.test(code)) throw new Error(`session-keeper.ts has no ${name}`);
    return code.replace(line, `${name} = ${ms}`);
  }, bundle("session-keeper.ts"));
}

/**
 * An MCP server whose tools answer "<name>: <tool> <args>". `slow` answers 1.5 s later and `die`
 * kills it. `stuck` never answers. A tool is a name or [name, params]. With `diesAfter` it dies by
 * itself, that many ms after starting.
 */
export function fakeServer(name: string, tools: (string | [string, string[]])[], diesAfter = 0): string {
  const list = tools.map((t) => {
    const [tool, params] = typeof t === "string" ? [t, []] : t;
    return { name: tool, inputSchema: { type: "object", properties: Object.fromEntries(params.map((p) => [p, { type: "string" }])) } };
  });
  return `let text = "";
${diesAfter ? `setTimeout(() => process.exit(7), ${diesAfter});` : ""}
const tools = ${JSON.stringify(list)};
const say = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (d) => {
  const lines = (text += d).split("\\n");
  text = lines.pop();
  for (const m of lines.map((l) => JSON.parse(l))) {
    if (m.method === "initialize") {
      say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "1" } } });
      process.send?.({ ready: true });
    }
    if (m.method === "tools/list") say({ id: m.id, result: { tools } });
    if (m.method === "tools/call") {
      if (m.params.name === "die") process.exit(3);
      if (m.params.name === "stuck") continue;
      const answer = () => say({ id: m.id, result: { content: [{ type: "text", text: "${name}: " + m.params.name + " " + JSON.stringify(m.params.arguments) }] } });
      setTimeout(answer, m.params.name === "slow" ? 1500 : 0);
    }
  }
});
`;
}

/** What Claude does with the server: starts it, shakes hands, lists tools when told they changed, calls them. */
export class McpSession {
  notifications: string[] = [];
  exitCode: number | null | undefined;
  stderr = "";
  private child!: ChildProcess;
  private waiting = new Map<number, (m: any) => void>();
  private nextId = 1;

  constructor(private server: string, private options: { env?: NodeJS.ProcessEnv; args?: string[] } = {}) {}

  get pid() {
    return this.child.pid!;
  }

  async start() {
    this.child = spawn(process.execPath, [this.server, ...(this.options.args ?? [])], {
      env: { ...(this.options.env ?? process.env), FIGMA_SOCKET_AUTOSTART: "0", FIGMA_PLUGIN_AUTOLAUNCH: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.on("exit", (code) => { this.exitCode = code; });
    this.child.stderr!.on("data", (d) => { this.stderr += d; });
    let text = "";
    this.child.stdout!.setEncoding("utf8").on("data", (d) => {
      const lines = (text += d).split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        const m = JSON.parse(line);
        if (m.method) this.notifications.push(m.method);
        else this.waiting.get(m.id)?.(m);
      }
    });
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    this.send({ method: "notifications/initialized" });
  }

  send(message: object) {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  request(method: string, params: object = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  async tools(): Promise<any[]> {
    return (await this.request("tools/list")).result.tools;
  }

  async toolNames(): Promise<string[]> {
    return (await this.tools()).map((t) => t.name);
  }

  /** The text a call answers, or the message of its error. */
  async call(name: string, args: object = {}): Promise<string> {
    const m = await this.request("tools/call", { name, arguments: args });
    return m.error ? m.error.message : m.result.content[0].text;
  }

  swapped(times = 1) {
    return until("the new version", () => this.notifications.filter((n) => n === "notifications/tools/list_changed").length >= times);
  }

  async close() {
    this.child.stdin!.end();
    await until("the session to end", () => this.exitCode !== undefined);
  }

  kill() {
    this.child.kill("SIGKILL");
  }
}
