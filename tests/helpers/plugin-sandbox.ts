/**
 * Loads the Figma plugin (src/claude_mcp_plugin/code.js) in a Node vm with an
 * in-memory fake of the `figma` global, so plugin handlers can be tested
 * without Figma. Only the APIs the variable / text-style handlers use are faked.
 */
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { fakeUi } from "./plugin-ui";

const CODE_PATH = path.join(__dirname, "../../src/claude_mcp_plugin/code.js");

export type Alias = { type: "VARIABLE_ALIAS"; id: string };

export class FakeVariable {
  description = "";
  hiddenFromPublishing = false;
  scopes: string[] = ["ALL_SCOPES"];
  codeSyntax: Record<string, string> = {};
  valuesByMode: Record<string, any> = {};
  constructor(
    public id: string,
    public name: string,
    public variableCollectionId: string,
    public resolvedType: string
  ) {}
  setValueForMode(modeId: string, value: any) {
    this.valuesByMode[modeId] = value;
  }
  setVariableCodeSyntax(platform: string, value: string) {
    this.codeSyntax[platform] = value;
  }
  removeVariableCodeSyntax(platform: string) {
    delete this.codeSyntax[platform];
  }
}

export class FakeCollection {
  modes: { modeId: string; name: string }[];
  variableIds: string[] = [];
  hiddenFromPublishing = false;
  private nextMode = 1;
  constructor(public id: string, public name: string, public maxModes = 10) {
    this.modes = [{ modeId: `${id}-m0`, name: "Mode 1" }];
  }
  get defaultModeId() {
    return this.modes[0].modeId;
  }
  addMode(name: string) {
    if (this.modes.length >= this.maxModes) {
      throw new Error(`in addMode: Limited to ${this.maxModes} modes only`);
    }
    const modeId = `${this.id}-m${this.nextMode++}`;
    this.modes.push({ modeId, name });
    return modeId;
  }
  renameMode(modeId: string, name: string) {
    const mode = this.modes.find((m) => m.modeId === modeId);
    if (!mode) throw new Error("mode not found");
    mode.name = name;
  }
  removeMode(modeId: string) {
    this.modes = this.modes.filter((m) => m.modeId !== modeId);
  }
}

export class FakeTextStyle {
  type = "TEXT";
  name = "";
  description = "";
  key: string;
  fontName = { family: "Inter", style: "Regular" };
  fontSize = 12;
  lineHeight: any = { unit: "AUTO" };
  letterSpacing: any = { value: 0, unit: "PIXELS" };
  paragraphSpacing = 0;
  paragraphIndent = 0;
  textCase = "ORIGINAL";
  textDecoration = "NONE";
  boundVariables: Record<string, Alias> = {};
  constructor(public id: string) {
    this.key = `key-${id}`;
  }
  setBoundVariable(field: string, variable: FakeVariable | null) {
    if (variable === null) delete this.boundVariables[field];
    else this.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
  }
}

export class FakeEffectStyle {
  type = "EFFECT";
  name = "";
  key: string;
  remote = false;
  private effectList: any[] = [];
  constructor(public id: string, private registry: FakeEffectStyle[]) {
    this.key = `key-${id}`;
  }
  get effects() {
    return structuredClone(this.effectList);
  }
  set effects(value: any[]) {
    this.effectList = structuredClone(value);
  }
  remove() {
    this.registry.splice(this.registry.indexOf(this), 1);
  }
}

export class FakeNode {
  name: string;
  boundVariables: Record<string, any> = {};
  explicitVariableModes: Record<string, string> = {};
  fills: any[] = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
  strokes: any[] = [];
  effectStyleId = "";
  private effectList: any[] = [];
  findStyle: (id: string) => FakeEffectStyle | undefined = () => undefined;
  get effects() {
    const style = this.findStyle(this.effectStyleId);
    return style ? style.effects : structuredClone(this.effectList);
  }
  set effects(value: any[]) {
    this.effectList = structuredClone(value);
    this.effectStyleId = "";
  }
  async setEffectStyleIdAsync(id: string) {
    this.effectStyleId = id;
  }
  opacity = 1;
  width = 100;
  height = 40;
  minWidth = null;
  itemSpacing = 0;
  counterAxisSpacing = 0;
  paddingLeft = 0;
  paddingRight = 0;
  paddingTop = 0;
  paddingBottom = 0;
  cornerRadius = 0;
  topLeftRadius = 0;
  topRightRadius = 0;
  bottomLeftRadius = 0;
  bottomRightRadius = 0;
  strokeWeight = 1;
  x = 0;
  y = 0;
  constructor(public id: string, public type = "FRAME") {
    this.name = `Node ${id}`;
  }
  setBoundVariable(field: string, variable: FakeVariable) {
    this.boundVariables[field] = { type: "VARIABLE_ALIAS", id: variable.id };
  }
  setExplicitVariableModeForCollection(collection: FakeCollection, modeId: string) {
    this.explicitVariableModes[collection.id] = modeId;
  }
  async exportAsync() {
    // Mimic JSON_REST_V1: fills carry boundVariables, node-level boundVariables are present.
    return {
      document: {
        id: this.id,
        name: this.name,
        type: this.type,
        fills: this.fills,
        boundVariables: this.boundVariables,
        opacity: this.opacity,
      },
    };
  }
}

export function createPluginSandbox(opts: { maxModes?: number; availableFonts?: string[] } = {}) {
  let counter = 1;
  const collections: FakeCollection[] = [];
  const variables: FakeVariable[] = [];
  const textStyles: FakeTextStyle[] = [];
  const effectStyles: FakeEffectStyle[] = [];
  const nodes: Record<string, FakeNode> = {};
  const loadedFonts: string[] = [];
  const available = opts.availableFonts;
  const mixed = Symbol("mixed");

  const figmaVariables = {
    async getLocalVariableCollectionsAsync() {
      return collections;
    },
    async getVariableCollectionByIdAsync(id: string) {
      return collections.find((c) => c.id === id) || null;
    },
    async getVariableByIdAsync(id: string) {
      return variables.find((v) => v.id === id) || null;
    },
    async getLocalVariablesAsync() {
      return variables;
    },
    createVariableCollection(name: string) {
      const c = new FakeCollection(`VariableCollectionId:${counter++}`, name, opts.maxModes ?? 10);
      collections.push(c);
      return c;
    },
    createVariable(name: string, collection: FakeCollection, resolvedType: string) {
      const v = new FakeVariable(`VariableID:${counter++}`, name, collection.id, resolvedType);
      collection.variableIds.push(v.id);
      variables.push(v);
      return v;
    },
    setBoundVariableForEffect(effect: any, field: string, variable: FakeVariable) {
      const value = Object.values(variable.valuesByMode)[0];
      const next = { ...effect, boundVariables: { ...effect.boundVariables, [field]: { type: "VARIABLE_ALIAS", id: variable.id } } };
      if ("offset" in effect && field !== "spread" && !(effect.boundVariables && effect.boundVariables.spread)) next.spread = 0;
      if (value === undefined) return next;
      if (field === "offsetX") next.offset = { ...next.offset, x: value };
      else if (field === "offsetY") next.offset = { ...next.offset, y: value };
      else next[field] = value;
      return next;
    },
    createVariableAlias(variable: FakeVariable): Alias {
      return { type: "VARIABLE_ALIAS", id: variable.id };
    },
  };

  const figma: any = {
    mixed,
    variables: figmaVariables,
    ui: fakeUi(),
    showUI: () => {},
    on: () => {},
    notify: () => {},
    clientStorage: { setAsync: async () => {}, getAsync: async () => undefined },
    async getNodeByIdAsync(id: string) {
      return nodes[id] || null;
    },
    async getStyleByIdAsync(id: string) {
      return textStyles.find((s) => s.id === id) || effectStyles.find((s) => s.id === id) || null;
    },
    async getLocalTextStylesAsync() {
      return textStyles;
    },
    async getLocalPaintStylesAsync() {
      return [];
    },
    async getLocalEffectStylesAsync() {
      return effectStyles;
    },
    createEffectStyle() {
      const s = new FakeEffectStyle(`S:${counter++}`, effectStyles);
      effectStyles.push(s);
      return s;
    },
    async getLocalGridStylesAsync() {
      return [];
    },
    createTextStyle() {
      const s = new FakeTextStyle(`S:${counter++}`);
      textStyles.push(s);
      return s;
    },
    async loadFontAsync(font: { family: string; style: string }) {
      const key = `${font.family} ${font.style}`;
      if (available && available.indexOf(key) === -1) {
        throw new Error(`font not found: ${key}`);
      }
      loadedFonts.push(key);
    },
  };

  const source = fs.readFileSync(CODE_PATH, "utf8");
  const context: any = vm.createContext({ figma, __html__: "", setTimeout, console: { log() {}, warn() {}, error() {} } });
  vm.runInContext(source, context, { filename: "code.js" });

  async function run(command: string, params: any = {}) {
    // JSON round-trip like the WebSocket relay does.
    const result = await context.handleCommand(command, JSON.parse(JSON.stringify(params)));
    return result === undefined ? result : JSON.parse(JSON.stringify(result));
  }

  function addNode(id: string, type = "FRAME") {
    nodes[id] = new FakeNode(id, type);
    nodes[id].findStyle = (styleId) => effectStyles.find((s) => s.id === styleId);
    return nodes[id];
  }

  return { figma, run, collections, variables, textStyles, effectStyles, nodes, loadedFonts, addNode, context };
}
