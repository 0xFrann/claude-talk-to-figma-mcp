import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { fakeUi } from "./plugin-ui";

/**
 * Loads src/claude_mcp_plugin/code.js into a vm context with a mocked `figma`
 * global, so plugin handlers can be exercised through handleCommand().
 */
export class MockNode {
  id: string;
  type: string;
  name: string;
  parent: MockNode | null = null;
  kids: MockNode[] = [];
  loaded = true;
  [k: string]: any;
  constructor(public registry: Map<string, MockNode>, id: string, type: string, props: Record<string, any> = {}) {
    this.id = id;
    this.type = type;
    this.name = props.name ?? `${type} ${id}`;
    if (type === "PAGE") {
      this.loaded = false;
      this.loadAsync = async () => { this.loaded = true; };
    }
    Object.assign(this, props);
    registry.set(id, this);
  }
  get children(): MockNode[] {
    if (!this.loaded) throw new Error("Cannot access children on a page that has not been explicitly loaded");
    return this.kids;
  }
  set children(value: MockNode[]) {
    this.kids = value;
  }
  findAll(match: (node: MockNode) => boolean = () => true): MockNode[] {
    return this.children.flatMap((c) => [...(match(c) ? [c] : []), ...c.findAll(match)]);
  }
  private detach() {
    if (this.parent) this.parent.kids = this.parent.kids.filter((c) => c !== this);
    this.parent = null;
  }
  appendChild(child: MockNode) {
    child.detach();
    child.parent = this;
    this.kids.push(child);
  }
  insertChild(index: number, child: MockNode) {
    child.detach();
    child.parent = this;
    this.kids.splice(index, 0, child);
  }
  remove() {
    this.detach();
    this.registry.delete(this.id);
  }
}

export function createHarness(options: { setTimeout?: typeof setTimeout; Date?: unknown } = {}) {
  const registry = new Map<string, MockNode>();
  const mk = (id: string, type: string, props: Record<string, any> = {}) => new MockNode(registry, id, type, props);
  const pageA = mk("0:1", "PAGE", { name: "Current" });
  const pageB = mk("0:2", "PAGE", { name: "Other" });
  pageA.loaded = true;
  let counter = 100;
  const figma: any = {
    currentPage: pageA,
    root: { children: [pageA, pageB] },
    showUI: () => {},
    on: () => {},
    off: () => {},
    loadAllPagesAsync: async () => { figma.root.children.forEach((page: MockNode) => { page.loaded = true; }); },
    ui: fakeUi(),
    clientStorage: { getAsync: async () => undefined, setAsync: async () => {} },
    getNodeByIdAsync: async (id: string) => registry.get(id) ?? null,
    // Real Figma drops new components on the *current* page
    createComponent: () => {
      const c = mk(`c:${counter++}`, "COMPONENT", { width: 0, height: 0, resize() {} , key: "k"});
      pageA.appendChild(c);
      return c;
    },
    combineAsVariants: jest.fn((components: MockNode[], parent: MockNode) => {
      const set = mk(`s:${counter++}`, "COMPONENT_SET", { key: "sk", width: 1, height: 1 });
      parent.appendChild(set);
      components.forEach((c) => set.appendChild(c));
      return set;
    }),
  };
  const sandbox: any = { figma, console, __html__: "", Promise, setTimeout: options.setTimeout ?? setTimeout, clearTimeout };
  if (options.Date) sandbox.Date = options.Date;
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/code.js"), "utf8");
  vm.runInContext(code, sandbox);
  const run = (command: string, params: any) => sandbox.handleCommand(command, params);
  // handleCommand is a function declaration; expose via eval for lexical lookups
  const handle = sandbox.handleCommand ?? ((c: string, p: any) => vm.runInContext("handleCommand", sandbox)(c, p));
  return { sandbox, figma, mk, pageA, pageB, registry, run: (c: string, p: any) => handle(c, p) };
}
