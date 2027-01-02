import * as v from "valibot";

// Report the source and field without dumping article contents or CLI output.
function parse<S extends v.GenericSchema>(schema: S, input: unknown, source: string): v.InferOutput<S> {
  const result = v.safeParse(schema, input, { abortEarly: true });
  if (result.success) return result.output;
  const issue = result.issues[0];
  const field = v.getDotPath(issue);
  throw new Error(`Invalid ${source}${field ? ` at ${field}` : ""} (${issue.type})`);
}

const json = v.pipe(v.string(), v.parseJson());
const name = v.pipe(v.string(), v.nonEmpty(), v.regex(/^[^\r\n\t]+$/));
const sha256 = v.pipe(v.string(), v.hash(["sha256"]));

const delivery = v.pipe(json, v.strictObject({
  project: name,
  account: name,
  base: sha256,
  published: v.boolean(),
  sent: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
}));
export type Delivery = v.InferOutput<typeof delivery>;

export function parseDelivery(text: string) {
  return parse(delivery, text, "delivery.json");
}

const event = v.pipe(json, v.variant("event_type", [
  v.strictObject({ event_type: v.literal("DeliveryNewArticleToAll"), slug: name }),
  v.strictObject({ event_type: v.literal("DeliveryUpdateArticleToAll"), slug: name }),
  v.strictObject({ event_type: v.literal("DeliveryDeleteArticleToAll"), slug: name, author: name }),
]));
export type ArticleEvent = v.InferOutput<typeof event>;

export function parseEvents(text: string, sent: number) {
  const events = text.split("\n").flatMap((line, index) =>
    line ? [parse(event, line, `events.jsonl line ${index + 1}`)] : []);
  if (sent > events.length) throw new Error("Invalid delivery.json: sent exceeds the number of events");
  return events;
}

const article = v.pipe(json, v.object({
  attributedTo: v.pipe(v.string(), v.url(), v.transform(url => url.slice(url.lastIndexOf("/") + 1)), name),
}));
const row = v.strictTuple([name, name, sha256]);

export function parseAuthor(text: string, file: string) {
  return parse(article, text, file).attributedTo;
}

export function parseSnapshotRow(line: string, number: number) {
  return parse(row, line.split("\t"), `R2 article snapshot line ${number}`);
}

const report = v.pipe(json, v.object({ type: v.string(), preview_alias_url: v.optional(v.unknown()) }));
const httpsUrl = v.pipe(v.string(), v.url(), v.regex(/^https:\/\/\S+$/));

export function parsePreviewUrl(text: string) {
  for (const [index, line] of text.split("\n").entries()) {
    if (!line) continue;
    const entry = parse(report, line, `cf output line ${index + 1}`);
    if (entry.type === "version-upload") return parse(httpsUrl, entry.preview_alias_url, "cf preview alias URL");
  }
  throw new Error("cf did not return a preview alias URL");
}
