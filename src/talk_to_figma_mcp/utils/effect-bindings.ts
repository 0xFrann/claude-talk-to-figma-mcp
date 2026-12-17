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
    "Variables (ID or name) to bind instead of loose values: color takes a COLOR variable; radius, spread, offsetX and offsetY take FLOAT ones. Blurs only take radius. A bound field ignores its loose value. null or an empty string leaves the field unbound, also over boundVariables."
  );

export const boundVariablesSchema = z
  .record(z.object({ id: z.string() }).passthrough().nullable())
  .optional()
  .describe(
    "Bindings exactly as the reads return them; send them back to keep them. A different loose value on a field the target already binds replaces the variable. `variables` wins over this."
  );

const pointSchema = z.object({ x: z.coerce.number(), y: z.coerce.number() });

export const blurShape = {
  blurType: z.enum(["NORMAL", "PROGRESSIVE"]).optional().describe("Blurs: required to rewrite a progressive blur"),
  startRadius: z.coerce.number().optional().describe("Progressive blur: start radius"),
  startOffset: pointSchema.optional().describe("Progressive blur: start point, 0-1"),
  endOffset: pointSchema.optional().describe("Progressive blur: end point, 0-1"),
};

export const collectionNameSchema = z
  .string()
  .optional()
  .describe("Collection to look variable names up in, when a name is in several");

type Ref = { index: number; field: string; variableId?: string; variableName: string | null };

export function describeEffectWrite(result: unknown): string {
  const { bindings, unbound, detachedStyleId } = (result ?? {}) as { bindings?: Ref[]; unbound?: Ref[]; detachedStyleId?: string };
  const list = (refs: Ref[], arrow: string) =>
    refs.map((r) => `effects.${r.index}.${r.field} ${arrow} ${r.variableName ?? r.variableId}`).join(", ");
  let text = "";
  if (bindings && bindings.length > 0) text += `\nBound: ${list(bindings, "→")}`;
  if (unbound && unbound.length > 0) text += `\nUnbound (no longer follows the variable): ${list(unbound, "was")}`;
  if (detachedStyleId) text += `\nDetached from effect style ${detachedStyleId}; set_effect_style_id applies it again`;
  return text;
}
