import { z } from "zod";

const variableRef = z.string().nullable().optional();

export const effectVariablesSchema = z
  .object({
    color: variableRef,
    radius: variableRef,
    spread: variableRef,
    offsetX: variableRef,
    offsetY: variableRef,
  })
  .strict()
  .optional()
  .describe(
    "Variables (ID or name) to bind instead of loose values: color takes a COLOR variable; radius, spread, offsetX and offsetY take FLOAT ones. Blurs only take radius. A bound field ignores its loose value."
  );

export const collectionNameSchema = z
  .string()
  .optional()
  .describe("Collection to look variable names up in, when a name is in several");

export function describeBindings(result: unknown): string {
  const { bindings } = (result ?? {}) as { bindings?: { index: number; field: string; variableName: string }[] };
  if (!bindings || bindings.length === 0) return "";
  return `\nBound: ${bindings.map((b) => `effects.${b.index}.${b.field} → ${b.variableName}`).join(", ")}`;
}
