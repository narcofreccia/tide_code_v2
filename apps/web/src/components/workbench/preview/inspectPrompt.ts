/** The element payload of `tide:inspect-select`, as `apps/server/src/rpc/previewInspect.ts` sends it. */
export interface InspectedElement {
  selector: string;
  tag: string;
  outerHTML: string;
  computedStyles: Record<string, string>;
  boundingBox: { x: number; y: number; width: number; height: number };
  consoleErrors: string[];
}

const HTML_CLIP = 800;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Narrows an untrusted `postMessage` payload; undefined when a field is missing or mistyped. */
export function parseInspectedElement(value: unknown): InspectedElement | undefined {
  if (!isRecord(value)) return undefined;
  const { selector, tag, outerHTML, computedStyles, boundingBox, consoleErrors } = value;
  if (typeof selector !== "string" || typeof tag !== "string" || typeof outerHTML !== "string") return undefined;
  if (!isRecord(computedStyles) || !isRecord(boundingBox)) return undefined;
  const { x, y, width, height } = boundingBox;
  if (![x, y, width, height].every((n) => typeof n === "number")) return undefined;
  const styles: Record<string, string> = {};
  for (const [key, v] of Object.entries(computedStyles)) if (typeof v === "string") styles[key] = v;
  const errors = Array.isArray(consoleErrors) ? consoleErrors.filter((e): e is string => typeof e === "string") : [];
  return {
    selector,
    tag,
    outerHTML,
    computedStyles: styles,
    boundingBox: { x: x as number, y: y as number, width: width as number, height: height as number },
    consoleErrors: errors,
  };
}

/** A concise markdown block describing the picked element, ready for the agent composer. */
export function formatInspectedElement(el: InspectedElement, pageUrl?: string): string {
  const box = el.boundingBox;
  const size = `${Math.round(box.width)}×${Math.round(box.height)} at (${Math.round(box.x)}, ${Math.round(box.y)})`;
  const styles = Object.entries(el.computedStyles)
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");
  const html = el.outerHTML.length > HTML_CLIP ? `${el.outerHTML.slice(0, HTML_CLIP)}…` : el.outerHTML;
  const lines = [
    `Inspected element${pageUrl === undefined ? "" : ` on ${pageUrl}`}: \`<${el.tag}>\``,
    `- Selector: \`${el.selector}\``,
    `- Box: ${size}`,
  ];
  if (styles !== "") lines.push(`- Styles: ${styles}`);
  lines.push("", "```html", html, "```");
  if (el.consoleErrors.length > 0) {
    lines.push("", "Recent console errors:", ...el.consoleErrors.map((e) => `- ${e}`));
  }
  return lines.join("\n");
}
