/**
 * Where can Figma keep a variable? Worked out from Figma's own typings and compared with what delete_variables reads.
 * When this fails after updating @figma/plugin-typings, a new field can hold a variable, or a layer has a new property:
 * put it in the table of code.js it belongs to.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import * as vm from "vm";
import { fakeUi } from "../helpers/plugin-ui";

const TYPINGS = path.join(__dirname, "../../node_modules/@figma/plugin-typings/plugin-api.d.ts");
const CODE = fs.readFileSync(path.join(__dirname, "../../src/claude_mcp_plugin/code.js"), "utf8");

const program = ts.createProgram([TYPINGS], { strict: true, lib: ["lib.es2020.d.ts"], types: [], noEmit: true });
const checker = program.getTypeChecker();
const source = program.getSourceFile(TYPINGS)!;
const declared: Record<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration> = {};
(function visit(node: ts.Node) {
  if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && !declared[node.name.text]) declared[node.name.text] = node;
  ts.forEachChild(node, visit);
})(source);

const typeOf = (name: string) => checker.getTypeAtLocation(declared[name].name);
const typeOfProperty = (property: ts.Symbol) => checker.getTypeOfSymbolAtLocation(property, source);
const membersOf = (name: string): ts.Type[] => {
  const flat = (type: ts.Type): ts.Type[] => (type.isUnion() ? type.types.flatMap(flat) : [type]);
  return flat(typeOf(name));
};
const nodes = membersOf("BaseNode");
const styles = membersOf("BaseStyle");
const literal = (type: ts.Type) => (typeOfProperty(type.getProperty("type")!) as ts.StringLiteralType).value;
const isMethod = (type: ts.Type) => !type.isUnion() && type.getCallSignatures().length > 0;
const propertiesOf = (type: ts.Type) => type.getProperties().filter((p) => !p.name.startsWith("__@"));

// Other layers, styles and variables are read on their own: a reference to one (parent, mainComponent) is not a place.
const readApart = new Set([...nodes, ...styles].map((t) => t.symbol.name).concat(["Variable", "VariableCollection", "ExtendedVariableCollection"]));

/** Can a value of this type name a variable or a collection, at any depth? */
function namesVariable(type: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.isUnionOrIntersection()) return type.types.some((t) => namesVariable(t, seen));
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
  if (!(type.flags & ts.TypeFlags.Object)) return false;
  if (type.symbol?.name === "VariableAlias") return true;
  if (type.symbol && readApart.has(type.symbol.name)) return false;
  if (checker.isArrayType(type) || checker.isTupleType(type)) return checker.getTypeArguments(type as ts.TypeReference).some((t) => namesVariable(t, seen));
  const indexed = [type.getStringIndexType(), type.getNumberIndexType()];
  if (indexed.some((t) => t && namesVariable(t, seen))) return true;
  return propertiesOf(type).some((p) => {
    if (p.name === "variableId" || p.name === "variableCollectionId") return true;
    const inner = typeOfProperty(p);
    return !isMethod(inner) && namesVariable(inner, seen);
  });
}
const placesOf = (type: ts.Type) =>
  propertiesOf(type).filter((p) => !isMethod(typeOfProperty(p)) && namesVariable(typeOfProperty(p))).map((p) => p.name).sort();

const sandbox: any = { figma: { showUI() {}, on() {}, ui: fakeUi(), clientStorage: { getAsync: async () => undefined } }, console, __html__: "", setTimeout, clearTimeout };
vm.createContext(sandbox);
vm.runInContext(CODE, sandbox);
const inPlugin = <T>(name: string): T => JSON.parse(vm.runInContext(`JSON.stringify(${name})`, sandbox));
const sorted = (table: Record<string, string[]>) => Object.fromEntries(Object.entries(table).map(([k, v]) => [k, [...v].sort()]));

// Figma's suggestions of variables that could be used; and the data a widget keeps for itself, which has any type and
// is not a binding.
const NOT_USES = ["inferredVariables", "widgetSyncedState"];

describe("delete_variables reads every place where Figma's typings allow a variable", () => {
  it("finds the places it is meant to find", () => {
    expect(nodes.length).toBeGreaterThan(30);
    expect(placesOf(typeOf("PageNode"))).toEqual(["backgrounds", "prototypeBackgrounds"]);
    expect(placesOf(typeOf("StickyNode"))).toContain("text");
  });

  it("in each type of layer", () => {
    const typed = Object.fromEntries(nodes.map((t) => [literal(t), placesOf(t).filter((f) => !NOT_USES.includes(f))]));
    expect(sorted(inPlugin("VARIABLE_PLACES"))).toEqual(typed);
  });

  it("and skips only copies, with what gives no event read every time", () => {
    const copies = inPlugin<Record<string, string[]>>("Object.fromEntries(Object.keys(VARIABLE_PLACES).map((t) => [t, VARIABLE_PLACES[t].filter((f) => isVariableCopy(f, VARIABLE_PLACES[t]))]))");
    for (const [type, fields] of Object.entries(copies)) {
      for (const field of fields) expect([type, field, ["animations", "backgrounds"].includes(field)]).toEqual([type, field, true]);
    }
    expect(copies.PAGE).toEqual([]);
    expect(copies.GROUP).toEqual(["animations"]);
    // Places of Figma's design layers that are kept between calls: each was seen live to give an event, local and remote.
    const kept = new Set(inPlugin<string[][]>("VARIABLE_EVENT_TYPES.map((t) => VARIABLE_PLACES[t].filter((f) => !VARIABLE_SILENT_FIELDS.includes(f) && !isVariableCopy(f, VARIABLE_PLACES[t])))").flat());
    expect([...kept].sort()).toEqual([
      "backgrounds", "boundVariables", "componentProperties", "componentPropertyDefinitions", "effects", "fills", "layoutGrids", "reactions", "strokes",
      "textDecorationColor", "vectorNetwork",
    ]);
  });

  it("in each type of style, and all the lists of styles", () => {
    expect(sorted(inPlugin("VARIABLE_STYLE_PLACES"))).toEqual(Object.fromEntries(styles.map((t) => [literal(t), placesOf(t)])));
    const lists = propertiesOf(typeOf("PluginAPI")).map((p) => p.name).filter((n) => /^getLocal.*Async$/.test(n));
    expect(lists.length).toBeGreaterThanOrEqual(5);
    for (const list of lists) expect(CODE).toContain(`"${list}"`);
  });

  it("in the parts of a layer that are not its children, and in ranges of text", () => {
    expect(sorted(inPlugin("VARIABLE_PART_PLACES"))).toEqual({
      TEXT_SUBLAYER: placesOf(typeOf("TextSublayerNode")),
      LABEL_SUBLAYER: placesOf(typeOf("LabelSublayerNode")),
      TABLE_CELL: placesOf(typeOf("TableCellNode")),
    });
    expect([...inPlugin<string[]>("VARIABLE_TEXT_RANGE_FIELDS")].sort()).toEqual(placesOf(typeOf("StyledTextSegment")));
    const parts: Record<string, string> = {};
    for (const owner of [...nodes, typeOf("TableCellNode")]) {
      for (const p of propertiesOf(owner)) {
        const name = typeOfProperty(p).symbol?.name;
        if (name && /(Sublayer|Cell)Node$/.test(name)) parts[p.name] = name;
      }
    }
    expect(parts).toEqual({ text: "TextSublayerNode", textBackground: "LabelSublayerNode" });
    expect(inPlugin("VARIABLE_PARTS")).toEqual({ text: "TEXT_SUBLAYER", textBackground: "LABEL_SUBLAYER" });
  });

  it("in variables and collections", () => {
    expect(placesOf(typeOf("Variable")).filter((f) => f !== "variableCollectionId")).toEqual(["valuesByMode"]);
    expect(placesOf(typeOf("VariableCollection"))).toEqual([]);
    expect(placesOf(typeOf("ExtendedVariableCollection"))).toEqual(["variableOverrides"]);
  });

  it("and no method gives a variable that is not read some other way", () => {
    const readBy: Record<string, string> = {
      cellAt: "read cell by cell",
      getRangeFills: "getStyledTextSegments", getRangeTextDecorationColor: "getStyledTextSegments", getRangeBoundVariable: "getStyledTextSegments",
      findAllWithCriteria: "layers of the file", addAnimationEntryAsync: "writes", exportAsync: "a copy of the layer",
      resolveForConsumer: "resolves valuesByMode", valuesByModeForCollectionAsync: "valuesByMode and variableOverrides",
    };
    const found = new Set<string>();
    for (const owner of [...nodes, ...styles, ...["Variable", "VariableCollection", "ExtendedVariableCollection", "TextSublayerNode", "LabelSublayerNode", "TableCellNode"].map(typeOf)]) {
      for (const p of propertiesOf(owner)) {
        for (const signature of typeOfProperty(p).getCallSignatures()) {
          let result = signature.getReturnType();
          if (result.symbol?.name === "Promise") result = checker.getTypeArguments(result as ts.TypeReference)[0];
          if (namesVariable(result)) found.add(p.name);
        }
      }
    }
    expect([...found].filter((name) => !(name in readBy))).toEqual([]);
  });

  it("and every other property of a layer is listed as one that cannot keep a variable", () => {
    const free = inPlugin<string[]>("VARIABLE_FREE_FIELDS");
    const typed = new Set<string>();
    const places = new Set<string>();
    for (const node of nodes) {
      const own = placesOf(node).filter((f) => !NOT_USES.includes(f));
      own.forEach((f) => places.add(f));
      propertiesOf(node).filter((p) => !isMethod(typeOfProperty(p)) && !own.includes(p.name)).forEach((p) => typed.add(p.name));
    }
    expect([...typed].filter((f) => !free.includes(f))).toEqual([]);
    expect(free.filter((f) => places.has(f))).toEqual([]);
    // Seen live in Figma 2026-12-23 and not in the typings: suggestions, media, grid tracks as CSS text, an old alias, a copy of boundVariables.
    expect(free.filter((f) => !typed.has(f)).sort()).toEqual([
      "availableInferredVariables", "canUpgradeToNativeBidiSupport", "gridColumnSizingCSS", "gridRowSizingCSS", "masterComponent", "playbackSettings", "variableConsumptionMap",
    ]);
  });
});
